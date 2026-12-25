package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"log/slog"
	"math"
	"os"
	"path/filepath"
	"sync/atomic"
	"time"

	"modernc.org/sqlite"

	"github.com/VidGuiCode/kanished/internal/crypto"
)

// instance.db holds what belongs to the server and not to one room: the sealed records of
// PROTOCOL.md §6.4–6.6, which the server cannot read. It holds no room id, name, address or exact
// time, and WITHOUT ROWID keeps the order in which the records were made out of the file. Sealed
// content that was replaced or deleted is overwritten: secure_delete and the column pad do it in the
// file, emptyWAL for the copies in the WAL. Of a deleted record a hash can stay in the unused part of
// a page.

// RecordKind is a kind of sealed record. Its value is the name of its table.
type RecordKind string

const (
	// AIConnections are the records behind /api/v1/ai-connection.
	AIConnections RecordKind = "ai_connections"
	// MyBoards are the records behind /api/v1/my-boards.
	MyBoards RecordKind = "my_boards"
)

// Record is one sealed record. A list of boards (MyBoards) uses only List and Version.
type Record struct {
	ConnectionID string
	TokenHash    string // input of CreateRecord only; never read back
	Wrapped      string
	Mine         string
	List         string
	Version      int64
	LastUsedDay  string // YYYY-MM-DD (UTC) of the last call by the AI app, "" = never
	SignedIn     bool   // an AI app signed in and has not lost that sign-in (signin.go); only Record sets it
}

// LogValue keeps the value out of every log line.
func (Record) LogValue() slog.Value { return slog.StringValue("[redacted]") }

var (
	// ErrRecordNotFound is returned for an unknown or expired record.
	ErrRecordNotFound = errors.New("record not found")
	// ErrRecordExpired is returned for a record that is only too old by the clock and still in the file. It
	// is an ErrRecordNotFound: who does not trust the clock yet asks for the difference (P3-REVIEW).
	ErrRecordExpired = fmt.Errorf("%w: it is over its time", ErrRecordNotFound)
	// ErrRecordRetired is returned for a code that was replaced or deleted (PROTOCOL.md §6.5).
	ErrRecordRetired = errors.New("record retired")
	// ErrRecordExists is returned by CreateRecord for a bearer secret that opens a record already. It
	// is an ErrConflict.
	ErrRecordExists = fmt.Errorf("%w: the record exists", ErrConflict)
	// ErrRecordInUse is returned when a new hash or connection id is in use already. It is an
	// ErrConflict.
	ErrRecordInUse = fmt.Errorf("%w: a hash or id is in use", ErrConflict)
	// ErrRecordLimit is returned by CreateRecord when the server holds the most records of the kind.
	ErrRecordLimit = errors.New("record limit reached")
	// ErrInstanceDamaged means that instance.db is no database, or one with damaged content. The file
	// is never replaced or repaired.
	ErrInstanceDamaged = errors.New("instance.db is damaged")
	// ErrInstanceNewer means that a newer version of Kanished wrote instance.db. The file is left as
	// it is.
	ErrInstanceNewer = errors.New("instance.db was written by a newer version of Kanished")
	// ErrInstanceOld means that a full disk stopped the upgrade of instance.db at the start: AI apps cannot
	// sign in, everything else works.
	ErrInstanceOld = errors.New("instance.db was not upgraded, because the disk was full")
)

const (
	dayMillis = 86_400_000
	// connectionDays is how long an AI connection lives after its last use or change.
	connectionDays = 90
	// myBoardsDays is how long a person's list lives after its last request.
	myBoardsDays = 365
	// retiredDays is how long a retired code is remembered.
	retiredDays = 365
	// retiredKept is how many retired codes are remembered.
	retiredKept = 10_000
)

const (
	// expireBatch is how many expired records DeleteExpired deletes at once. The other requests wait
	// for the one connection meanwhile, and the WAL grows by all that is overwritten.
	expireBatch = 50
	// vacuumPages is how many pages one step of shrink gives back (8 MB).
	vacuumPages = 2000
	// shrinkTime and checkpointTime bound the two parts of emptyWAL.
	shrinkTime     = 10 * time.Second
	checkpointTime = 10 * time.Second
)

const (
	// sqliteCorrupt is the primary result code SQLITE_CORRUPT.
	sqliteCorrupt = 11
	// sqliteNotADB is the primary result code SQLITE_NOTADB.
	sqliteNotADB = 26
)

// instanceVersion is the PRAGMA user_version of instance.db; a later version adds a migration step.
// v2 (P3-08b) adds the sign-in of an AI app to its connection (signin.go).
const instanceVersion = 2

// instanceTables is the number of tables of every version.
const instanceTables = 3

// instanceDDL creates version 1; instanceV2 makes version 2 of it, for a new file too. Every day is the
// number of days since 1970-01-01 (UTC).
//
// pad keeps what is sealed out of the pages that SQLite shares between rows. When rows move between
// such pages, SQLite can leave a copy in the unused part of a page, secure_delete or not, and nothing
// overwrites it when the row is replaced later. At most the first 1 002 bytes of a row are in a
// shared page (4 096-byte pages); the rest has pages of its own, which are zeroed when they are
// free. So every column with sealed content stands after pad.
const instanceDDL = `
CREATE TABLE ai_connections (
  auth_hash TEXT PRIMARY KEY,
  connection_id TEXT NOT NULL UNIQUE,
  token_hash TEXT NOT NULL UNIQUE,
  version INTEGER NOT NULL,
  changed_day INTEGER NOT NULL,
  last_used_day INTEGER,
  pad BLOB NOT NULL DEFAULT (zeroblob(1002)),
  wrapped TEXT NOT NULL,
  mine TEXT NOT NULL,
  list TEXT NOT NULL
) WITHOUT ROWID;
CREATE TABLE my_boards (
  auth_hash TEXT PRIMARY KEY,
  version INTEGER NOT NULL,
  seen_day INTEGER NOT NULL,
  pad BLOB NOT NULL DEFAULT (zeroblob(1002)),
  list TEXT NOT NULL
) WITHOUT ROWID;
CREATE TABLE retired_codes (
  auth_hash TEXT PRIMARY KEY,
  day INTEGER NOT NULL
) WITHOUT ROWID;
`

// instanceV2 adds the columns at the end of the table, so they stand after pad. Both are NULL while
// nobody is signed in.
const instanceV2 = `
ALTER TABLE ai_connections ADD COLUMN signin_key BLOB;
ALTER TABLE ai_connections ADD COLUMN signin_step INTEGER;
PRAGMA user_version = 2;
`

// recordLife says how long the records of a kind live: day is the SQL expression of the day that
// counts, keep the number of days after it. id is the column that names a record; of a connection it
// stays the same when the bearer secret is replaced.
var recordLife = map[RecordKind]struct {
	day  string
	keep int64
	id   string
}{
	AIConnections: {day: "MAX(changed_day, COALESCE(last_used_day, 0))", keep: connectionDays, id: "connection_id"},
	MyBoards:      {day: "seen_day", keep: myBoardsDays, id: "auth_hash"},
}

// Instance is the open instance.db. It has one connection, so its transactions run one after the
// other.
type Instance struct {
	db         *sql.DB
	log        *slog.Logger
	maxRecords int
	shrinkTime time.Duration // tests set a shorter value
	old        bool          // the file has version 1: there was no space to upgrade it
	doubt      atomic.Bool   // the clock may be wrong (DoubtClock)
	closed     atomic.Bool
}

// OpenInstance opens <dataDir>/instance.db, or creates it. maxRecords is the most records of each
// kind, now the server clock in milliseconds. A damaged file → ErrInstanceDamaged, one of a newer
// version → ErrInstanceNewer; neither is changed. A full disk stops only the creation of the file
// (ErrStorageFull), never the opening of one that exists; one of an older version is then upgraded at the
// next start. Nothing is deleted here: at the start the clock can still be wrong.
func OpenInstance(ctx context.Context, dataDir string, maxRecords int, now int64, log *slog.Logger) (*Instance, error) {
	abs, err := filepath.Abs(dataDir)
	if err != nil {
		return nil, fmt.Errorf("resolve data dir: %w", err)
	}
	path := filepath.Join(abs, "instance.db")
	f, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, mapDiskFull(fmt.Errorf("open instance.db: %w", err))
	}
	_ = f.Close() // nothing was written
	db, old, err := openInstanceFile(ctx, dsn(path, true))
	if errors.Is(err, ErrStorageFull) {
		db, old, err = openInstanceFile(ctx, dsnFullDisk(path))
	}
	if err != nil {
		return nil, err
	}
	if old {
		log.Error("the disk is full, so instance.db could not be upgraded: AI apps cannot sign in until the server is started again with free space")
	}
	in := &Instance{db: db, log: log, maxRecords: maxRecords, shrinkTime: shrinkTime, old: old}
	for kind := range recordLife {
		n, err := countRecords(ctx, db, kind, now/dayMillis)
		if err != nil {
			_ = db.Close() // the first error says more
			return nil, mapInstance(err)
		}
		if in.nearLimit(n) {
			in.warnLimit(kind, n)
		}
	}
	in.emptyWAL(ctx) // a server that stopped between a change and emptyWAL left old content there
	return in, nil
}

// openInstanceFile opens the file with one connection and creates, upgrades or checks its tables. dsn is
// one that does not switch the file to WAL, because auto_vacuum must be set before that. old is as in
// Instance.
func openInstanceFile(ctx context.Context, dsn string) (db *sql.DB, old bool, err error) {
	// secure_delete overwrites deleted content with zeros; temp_store keeps copies of it out of
	// temporary files.
	db, err = sql.Open("sqlite", dsn+"&_pragma=secure_delete(ON)&_pragma=temp_store(MEMORY)")
	if err != nil {
		return nil, false, fmt.Errorf("open instance.db: %w", err)
	}
	db.SetMaxOpenConns(1)
	if old, err = prepareInstance(ctx, db); err != nil {
		_ = db.Close() // the first error says more
		return nil, false, mapInstance(err)
	}
	return db, old, nil
}

// prepareInstance creates the tables of an empty file, upgrades an older one, refuses a file it does not
// know and switches to WAL. Tables and version are written in one transaction, so a file with tables and
// version 0 is not ours. old is as in Instance.
func prepareInstance(ctx context.Context, db *sql.DB) (old bool, err error) {
	var version, tables int
	if err := db.QueryRowContext(ctx, `PRAGMA user_version`).Scan(&version); err != nil {
		return false, fmt.Errorf("read user_version: %w", err)
	}
	if err := db.QueryRowContext(ctx, `SELECT COUNT(*) FROM sqlite_schema WHERE type = 'table'`).Scan(&tables); err != nil {
		return false, fmt.Errorf("read tables: %w", err)
	}
	switch {
	case version > instanceVersion:
		return false, ErrInstanceNewer
	case version < 0, version == 0 && tables > 0, version > 0 && tables < instanceTables:
		return false, ErrInstanceDamaged
	case version == 1:
		// Only to read the tables, on any day: damage must show before the file is changed.
		for kind := range recordLife {
			if _, err := countRecords(ctx, db, kind, 0); err != nil {
				return false, err
			}
		}
		err := writeSchema(ctx, db, instanceV2)
		if old = errors.Is(mapInstance(err), ErrStorageFull); err != nil && !old {
			return false, err
		}
	case version == 0:
		// Lets emptyWAL give the space of deleted records back; it works only before the first table.
		// The page size is SQLite's default; pad depends on it.
		if _, err := db.ExecContext(ctx, `PRAGMA page_size = 4096; PRAGMA auto_vacuum = INCREMENTAL`); err != nil {
			return false, fmt.Errorf("set page size and auto_vacuum: %w", err)
		}
		if err := writeSchema(ctx, db, instanceDDL+instanceV2); err != nil {
			return false, err
		}
	}
	var mode string
	if err := db.QueryRowContext(ctx, `PRAGMA journal_mode = WAL`).Scan(&mode); err != nil {
		return false, fmt.Errorf("set journal_mode: %w", err)
	}
	if mode != "wal" {
		return false, fmt.Errorf("journal_mode = %q, want wal", mode)
	}
	return old, nil
}

// writeSchema runs the statements that create or upgrade the tables, in one transaction.
func writeSchema(ctx context.Context, db *sql.DB, statements string) error {
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("begin: %w", err)
	}
	defer func() { _ = tx.Rollback() }()
	if _, err := tx.ExecContext(ctx, statements); err != nil {
		return fmt.Errorf("write tables: %w", err)
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("commit: %w", err)
	}
	return nil
}

// DoubtClock is Store.DoubtClock for the records: while the clock is in doubt, a new record does not take
// the place of one that is only too old by the clock.
func (in *Instance) DoubtClock(on bool) { in.doubt.Store(on) }

// Close closes the file. Later calls return ErrClosed.
func (in *Instance) Close() error {
	if in.closed.Swap(true) {
		return ErrClosed
	}
	if err := in.db.Close(); err != nil {
		return fmt.Errorf("close instance.db: %w", err)
	}
	return nil
}

// mapInstance is mapDiskFull for instance.db, which can also be damaged.
func mapInstance(err error) error {
	var se *sqlite.Error
	if errors.As(err, &se) && (se.Code()&0xff == sqliteCorrupt || se.Code()&0xff == sqliteNotADB) {
		return fmt.Errorf("%w: %w", ErrInstanceDamaged, err)
	}
	return mapDiskFull(err)
}

// begin starts a transaction.
func (in *Instance) begin(ctx context.Context) (*sql.Tx, error) {
	if in.closed.Load() {
		return nil, ErrClosed
	}
	tx, err := in.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, fmt.Errorf("begin: %w", err)
	}
	return tx, nil
}

// CreateRecord stores a new record as version 1. A retired code → ErrRecordRetired; an auth hash that
// is in use → ErrRecordExists, a token hash or connection id → ErrRecordInUse; the most records of
// the kind → ErrRecordLimit; an auth hash whose record is over its time while the clock is in doubt →
// ErrRecordExpired. Two records cannot get the same place: the checks and the write are one
// transaction.
func (in *Instance) CreateRecord(ctx context.Context, kind RecordKind, authHash string, rec Record, now int64) (err error) {
	defer func() { err = mapInstance(err) }()
	if !validHash(authHash) || !validRecord(kind, rec) {
		return ErrBadInput
	}
	today := now / dayMillis
	tx, err := in.begin(ctx)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()
	// An expired record that is not deleted yet makes way for a new one with a value of its own. The
	// others only do not count: they wait for DeleteExpired, which does not trust a clock at once.
	// While the clock is in doubt it stays, and its values are in use.
	replaced := false
	if !in.doubt.Load() {
		if replaced, err = deleteExpiredTwin(ctx, tx, kind, authHash, rec, today); err != nil {
			return err
		}
	}
	switch _, err := lookup(ctx, tx, kind, authHash, today); {
	case err == nil:
		return ErrRecordExists
	case !errors.Is(err, ErrRecordNotFound), errors.Is(err, ErrRecordExpired):
		return err
	}
	if kind == AIConnections {
		for column, value := range map[string]string{"connection_id": rec.ConnectionID, "token_hash": rec.TokenHash} {
			if err := checkUnused(ctx, tx, kind, column, value); err != nil {
				return err
			}
		}
	}
	n, err := countRecords(ctx, tx, kind, today)
	if err != nil {
		return err
	}
	if n >= in.maxRecords {
		return ErrRecordLimit
	}
	if kind == AIConnections {
		_, err = tx.ExecContext(ctx,
			`INSERT INTO ai_connections (auth_hash, connection_id, token_hash, version, changed_day, wrapped, mine, list)
			 VALUES (?, ?, ?, 1, ?, ?, ?, ?)`,
			authHash, rec.ConnectionID, rec.TokenHash, today, rec.Wrapped, rec.Mine, rec.List)
	} else {
		_, err = tx.ExecContext(ctx,
			`INSERT INTO my_boards (auth_hash, version, seen_day, list) VALUES (?, 1, ?, ?)`, authHash, today, rec.List)
	}
	if err != nil {
		return fmt.Errorf("insert record: %w", err)
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("commit: %w", err)
	}
	if replaced {
		in.emptyWAL(ctx)
	}
	if !in.nearLimit(n) && in.nearLimit(n+1) {
		in.warnLimit(kind, n+1)
	}
	return nil
}

// validRecord reports whether a new record has everything its kind needs. The form and the length of
// the blobs are checked by the HTTP layer.
func validRecord(kind RecordKind, rec Record) bool {
	switch kind {
	case AIConnections:
		return crypto.ValidConnectionID(rec.ConnectionID) && validHash(rec.TokenHash) &&
			rec.Wrapped != "" && rec.Mine != "" && rec.List != ""
	case MyBoards:
		return rec.List != ""
	}
	return false
}

// deleteExpiredTwin deletes expired records that have a value of the new record rec.
func deleteExpiredTwin(ctx context.Context, tx *sql.Tx, kind RecordKind, authHash string, rec Record, today int64) (deleted bool, err error) {
	life := recordLife[kind]
	same, args := `auth_hash = ?`, []any{today - life.keep, authHash}
	if kind == AIConnections {
		same += ` OR connection_id = ? OR token_hash = ?`
		args = append(args, rec.ConnectionID, rec.TokenHash)
	}
	res, err := tx.ExecContext(ctx, `DELETE FROM `+string(kind)+` WHERE `+life.day+` <= ? AND (`+same+`)`, args...)
	if err != nil {
		return false, fmt.Errorf("delete expired record: %w", err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return false, fmt.Errorf("delete expired record: %w", err)
	}
	return n > 0, nil
}

// CheckRecord reports whether authHash opens a record: nil, ErrRecordNotFound (ErrRecordExpired) or, for a
// code that was replaced or deleted, ErrRecordRetired. id names the record in memory, for its budget: the
// connection id, which stays when the bearer secret is replaced, or the hash of a person's list. It
// is the authentication of a request before its body is read, so it counts as a request for the life
// of a person's list.
//
// The lookup by hash goes through an index, unlike Authenticate: what its time could show is a part
// of the hash of a 256-bit random value, not of the value.
func (in *Instance) CheckRecord(ctx context.Context, kind RecordKind, authHash string, now int64) (id string, err error) {
	defer func() { err = mapInstance(err) }()
	if in.closed.Load() {
		return "", ErrClosed
	}
	if recordLife[kind].day == "" || !validHash(authHash) {
		return "", ErrBadInput
	}
	today := now / dayMillis
	found, err := lookup(ctx, in.db, kind, authHash, today)
	if err != nil {
		return "", err
	}
	in.seen(ctx, kind, authHash, found.day, today)
	return found.id, nil
}

// Record returns a record. Its errors are those of CheckRecord. A person's list can be long, so the
// server reads it with OpenList and ListPiece instead.
func (in *Instance) Record(ctx context.Context, kind RecordKind, authHash string, now int64) (rec Record, err error) {
	defer func() { err = mapInstance(err) }()
	if _, err := in.CheckRecord(ctx, kind, authHash, now); err != nil {
		return Record{}, err
	}
	if kind == MyBoards {
		err = in.db.QueryRowContext(ctx, `SELECT version, list FROM my_boards WHERE auth_hash = ?`, authHash).
			Scan(&rec.Version, &rec.List)
	} else {
		var lastUsed sql.NullInt64
		signedIn := `signin_key IS NOT NULL`
		if in.old {
			signedIn = `0` // the file has no such column yet
		}
		err = in.db.QueryRowContext(ctx,
			`SELECT connection_id, version, last_used_day, wrapped, mine, list, `+signedIn+` FROM ai_connections WHERE auth_hash = ?`, authHash).
			Scan(&rec.ConnectionID, &rec.Version, &lastUsed, &rec.Wrapped, &rec.Mine, &rec.List, &rec.SignedIn)
		rec.LastUsedDay = dayText(lastUsed)
	}
	if errors.Is(err, sql.ErrNoRows) {
		return Record{}, ErrRecordNotFound // deleted since the check
	}
	if err != nil {
		return Record{}, fmt.Errorf("read record: %w", err)
	}
	return rec, nil
}

// OpenList returns the version and the length of a person's list with its first bytes, at most size.
// ListPiece reads the rest. Its errors are those of CheckRecord.
func (in *Instance) OpenList(ctx context.Context, authHash string, size, now int64) (version, length int64, first []byte, err error) {
	defer func() { err = mapInstance(err) }()
	if _, err := in.CheckRecord(ctx, MyBoards, authHash, now); err != nil {
		return 0, 0, nil, err
	}
	err = in.db.QueryRowContext(ctx,
		`SELECT version, octet_length(list), substr(CAST(list AS BLOB), 1, ?) FROM my_boards WHERE auth_hash = ?`, size, authHash).
		Scan(&version, &length, &first)
	if errors.Is(err, sql.ErrNoRows) {
		return 0, 0, nil, ErrRecordNotFound // deleted since the check
	}
	if err != nil {
		return 0, 0, nil, fmt.Errorf("read list: %w", err)
	}
	return version, length, first, nil
}

// ListPiece returns up to size bytes of a person's list, from off on. When the list no longer has
// that version, or there is nothing at off → ErrConflict: the pieces do not belong together.
func (in *Instance) ListPiece(ctx context.Context, authHash string, version, off, size int64) (b []byte, err error) {
	defer func() { err = mapInstance(err) }()
	if in.closed.Load() {
		return nil, ErrClosed
	}
	err = in.db.QueryRowContext(ctx,
		`SELECT substr(CAST(list AS BLOB), ?, ?) FROM my_boards WHERE auth_hash = ? AND version = ?`, off+1, size, authHash, version).
		Scan(&b)
	if errors.Is(err, sql.ErrNoRows) || err == nil && len(b) == 0 {
		return nil, ErrConflict
	}
	if err != nil {
		return nil, fmt.Errorf("read list piece: %w", err)
	}
	return b, nil
}

// AIConnection returns the AI connection of a call token. An unknown or replaced token, or an expired
// connection → ErrRecordNotFound. It is no use of the connection.
func (in *Instance) AIConnection(ctx context.Context, tokenHash string, now int64) (rec Record, err error) {
	defer func() { err = mapInstance(err) }()
	if in.closed.Load() {
		return Record{}, ErrClosed
	}
	if !validHash(tokenHash) {
		return Record{}, ErrBadInput
	}
	return in.findConnection(ctx, "token_hash", tokenHash, now/dayMillis, "")
}

// findConnection returns the AI connection with the value in the column, unless it is expired. more names
// further columns, which it stores in dest.
func (in *Instance) findConnection(ctx context.Context, column, value string, today int64, more string, dest ...any) (Record, error) {
	life := recordLife[AIConnections]
	var rec Record
	var lastUsed sql.NullInt64
	err := in.db.QueryRowContext(ctx,
		`SELECT connection_id, version, last_used_day, wrapped, mine, list`+more+` FROM ai_connections
		 WHERE `+column+` = ? AND `+life.day+` > ?`, value, today-life.keep).
		Scan(append([]any{&rec.ConnectionID, &rec.Version, &lastUsed, &rec.Wrapped, &rec.Mine, &rec.List}, dest...)...)
	if errors.Is(err, sql.ErrNoRows) {
		return Record{}, ErrRecordNotFound
	}
	if err != nil {
		return Record{}, fmt.Errorf("read record: %w", err)
	}
	rec.LastUsedDay = dayText(lastUsed)
	return rec, nil
}

// UseAIConnection is AIConnection for a call: it notes the day of the use. A day that cannot be written
// is logged and does not fail the call.
func (in *Instance) UseAIConnection(ctx context.Context, tokenHash string, now int64) (Record, error) {
	rec, err := in.AIConnection(ctx, tokenHash, now)
	if err != nil {
		return Record{}, err
	}
	if today := now / dayMillis; rec.LastUsedDay < dayText(sql.NullInt64{Int64: today, Valid: true}) {
		if err := in.noteUse(ctx, tokenHash, today); err != nil {
			in.log.Warn("note the use of an AI connection", "err", err)
		}
	}
	return rec, nil
}

// noteUse stores the day an AI connection was used. A call from before midnight can come here after one
// from the next day, so a day never replaces a later one.
func (in *Instance) noteUse(ctx context.Context, tokenHash string, day int64) error {
	_, err := in.db.ExecContext(ctx,
		`UPDATE ai_connections SET last_used_day = ? WHERE token_hash = ? AND (last_used_day IS NULL OR last_used_day < ?)`,
		day, tokenHash, day)
	return err
}

// ReplaceList stores a new list and returns the new version. ifVersion must be the stored version,
// else ErrConflict and nothing changes; the comparison and the write are one transaction, here and
// in the other methods with ifVersion. Their other errors are those of CheckRecord.
func (in *Instance) ReplaceList(ctx context.Context, kind RecordKind, authHash string, ifVersion int64, list string, now int64) (int64, error) {
	if list == "" {
		return 0, ErrBadInput
	}
	return in.change(ctx, kind, authHash, ifVersion, now, func(tx *sql.Tx) error {
		return update(ctx, tx, kind, authHash, `list = ?`, list)
	})
}

// ReplaceToken gives an AI connection a new call token with everything that is sealed for it. The
// old token stops at once, and a sign-in made with it (signin.go). A token hash in use, also the one it replaces → ErrRecordInUse.
func (in *Instance) ReplaceToken(ctx context.Context, authHash string, ifVersion int64, tokenHash, wrapped, mine, list string, now int64) (int64, error) {
	if !validHash(tokenHash) || wrapped == "" || mine == "" || list == "" {
		return 0, ErrBadInput
	}
	return in.change(ctx, AIConnections, authHash, ifVersion, now, func(tx *sql.Tx) error {
		if err := checkUnused(ctx, tx, AIConnections, "token_hash", tokenHash); err != nil {
			return err
		}
		// The tokens of a sign-in open nothing any more, so it is no sign-in.
		set := `token_hash = ?, wrapped = ?, mine = ?, list = ?`
		if !in.old {
			set += `, signin_key = NULL, signin_step = NULL`
		}
		return update(ctx, tx, AIConnections, authHash, set,
			tokenHash, wrapped, mine, list)
	})
}

// ReplaceSecret gives an AI connection a new manage secret: the hash that authenticates it and the
// list key sealed for its owner. The old one stops at once. A hash in use → ErrRecordInUse.
func (in *Instance) ReplaceSecret(ctx context.Context, authHash string, ifVersion int64, newAuthHash, mine string, now int64) (int64, error) {
	if !validHash(newAuthHash) || mine == "" {
		return 0, ErrBadInput
	}
	return in.change(ctx, AIConnections, authHash, ifVersion, now, func(tx *sql.Tx) error {
		if err := checkUnused(ctx, tx, AIConnections, "auth_hash", newAuthHash); err != nil {
			return err
		}
		return update(ctx, tx, AIConnections, authHash, `auth_hash = ?, mine = ?`, newAuthHash, mine)
	})
}

// ReplaceCode puts a person's list under a new code and retires the old one, in one transaction. A
// hash in use, also a retired one → ErrRecordInUse.
func (in *Instance) ReplaceCode(ctx context.Context, authHash string, ifVersion int64, newAuthHash, list string, now int64) (int64, error) {
	if !validHash(newAuthHash) || list == "" {
		return 0, ErrBadInput
	}
	return in.change(ctx, MyBoards, authHash, ifVersion, now, func(tx *sql.Tx) error {
		for _, table := range []RecordKind{MyBoards, "retired_codes"} {
			if err := checkUnused(ctx, tx, table, "auth_hash", newAuthHash); err != nil {
				return err
			}
		}
		if err := update(ctx, tx, MyBoards, authHash, `auth_hash = ?, list = ?`, newAuthHash, list); err != nil {
			return err
		}
		return retire(ctx, tx, authHash, now/dayMillis)
	})
}

// change runs one write to an existing record in a transaction: it checks the version, lets apply
// write, raises the version and sets the day. Then the replaced content is taken out of the WAL.
func (in *Instance) change(ctx context.Context, kind RecordKind, authHash string, ifVersion, now int64, apply func(*sql.Tx) error) (version int64, err error) {
	defer func() { err = mapInstance(err) }()
	if recordLife[kind].day == "" || !validHash(authHash) {
		return 0, ErrBadInput
	}
	today := now / dayMillis
	tx, err := in.begin(ctx)
	if err != nil {
		return 0, err
	}
	defer func() { _ = tx.Rollback() }()
	found, err := lookup(ctx, tx, kind, authHash, today)
	if err != nil {
		return 0, err
	}
	if found.version != ifVersion {
		return 0, ErrConflict
	}
	dayColumn := "changed_day"
	if kind == MyBoards {
		dayColumn = "seen_day"
	}
	// The version and the day first: apply can change the hash.
	if err := update(ctx, tx, kind, authHash, `version = version + 1, `+dayColumn+` = MAX(`+dayColumn+`, ?)`, today); err != nil {
		return 0, err
	}
	if err := apply(tx); err != nil {
		return 0, err
	}
	if err := tx.Commit(); err != nil {
		return 0, fmt.Errorf("commit: %w", err)
	}
	in.emptyWAL(ctx)
	return found.version + 1, nil
}

// DeleteRecord deletes a record; the code of a person's list is retired. ifVersion is as in
// ReplaceList; 0 deletes any version. Its other errors are those of CheckRecord.
func (in *Instance) DeleteRecord(ctx context.Context, kind RecordKind, authHash string, ifVersion, now int64) (err error) {
	defer func() { err = mapInstance(err) }()
	if recordLife[kind].day == "" || !validHash(authHash) {
		return ErrBadInput
	}
	today := now / dayMillis
	tx, err := in.begin(ctx)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()
	found, err := lookup(ctx, tx, kind, authHash, today)
	if err != nil {
		return err
	}
	if ifVersion != 0 && found.version != ifVersion {
		return ErrConflict
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM `+string(kind)+` WHERE auth_hash = ?`, authHash); err != nil {
		return fmt.Errorf("delete record: %w", err)
	}
	if kind == MyBoards {
		if err := retire(ctx, tx, authHash, today); err != nil {
			return err
		}
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("commit: %w", err)
	}
	in.emptyWAL(ctx)
	return nil
}

// DeleteExpired deletes the records and retired codes whose time is over and returns how many
// records that were, also when it stops with an error. The server runs it once a day; an expired
// record is refused before that too. It works in small steps, so that requests come in between.
func (in *Instance) DeleteExpired(ctx context.Context, now int64) (deleted int64, err error) {
	defer func() { err = mapInstance(err) }()
	if in.closed.Load() {
		return 0, ErrClosed
	}
	today := now / dayMillis
	if _, err := in.db.ExecContext(ctx, `DELETE FROM retired_codes WHERE day <= ?`, today-retiredDays); err != nil {
		return 0, fmt.Errorf("delete retired codes: %w", err)
	}
	for kind, life := range recordLife {
		for n := int64(expireBatch); n == expireBatch; {
			res, err := in.db.ExecContext(ctx, `DELETE FROM `+string(kind)+` WHERE auth_hash IN
				 (SELECT auth_hash FROM `+string(kind)+` WHERE `+life.day+` <= ? LIMIT ?)`, today-life.keep, expireBatch)
			if err != nil {
				return deleted, fmt.Errorf("delete expired records: %w", err)
			}
			if n, err = res.RowsAffected(); err != nil {
				return deleted, fmt.Errorf("delete expired records: %w", err)
			}
			deleted += n
			in.emptyWAL(ctx)
		}
	}
	return deleted, nil
}

// instanceReader is the database or a transaction of it.
type instanceReader interface {
	QueryRowContext(context.Context, string, ...any) *sql.Row
}

// foundRecord is what lookup says about a record: its version, the day its life counts from and what
// names it (recordLife).
type foundRecord struct {
	version, day int64
	id           string
}

// lookup finds a record. An unknown one → ErrRecordNotFound, an expired one → ErrRecordExpired, a retired
// code → ErrRecordRetired.
func lookup(ctx context.Context, q instanceReader, kind RecordKind, authHash string, today int64) (foundRecord, error) {
	life := recordLife[kind]
	var found foundRecord
	err := q.QueryRowContext(ctx, `SELECT version, `+life.day+`, `+life.id+` FROM `+string(kind)+` WHERE auth_hash = ?`, authHash).
		Scan(&found.version, &found.day, &found.id)
	switch {
	case err == nil && found.day > today-life.keep:
		return found, nil
	case err == nil: // a code with a record is not retired
		return foundRecord{}, ErrRecordExpired
	case !errors.Is(err, sql.ErrNoRows):
		return foundRecord{}, fmt.Errorf("read record: %w", err)
	}
	if kind == MyBoards {
		var retired bool
		if err := q.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM retired_codes WHERE auth_hash = ? AND day > ?)`,
			authHash, today-retiredDays).Scan(&retired); err != nil {
			return foundRecord{}, fmt.Errorf("read retired codes: %w", err)
		}
		if retired {
			return foundRecord{}, ErrRecordRetired
		}
	}
	return foundRecord{}, ErrRecordNotFound
}

// update sets columns of one record; set names them and args are their values.
func update(ctx context.Context, tx *sql.Tx, kind RecordKind, authHash, set string, args ...any) error {
	if _, err := tx.ExecContext(ctx, `UPDATE `+string(kind)+` SET `+set+` WHERE auth_hash = ?`, append(args, authHash)...); err != nil {
		return fmt.Errorf("update record: %w", err)
	}
	return nil
}

// checkUnused returns ErrRecordInUse when a row of the table has the value in the column.
func checkUnused(ctx context.Context, tx *sql.Tx, table RecordKind, column, value string) error {
	var used bool
	if err := tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM `+string(table)+` WHERE `+column+` = ?)`, value).Scan(&used); err != nil {
		return fmt.Errorf("read %s: %w", column, err)
	}
	if used {
		return ErrRecordInUse
	}
	return nil
}

// retire remembers a code that no longer opens a list. The oldest codes leave first; the file knows
// only days, so codes of one day leave in no order.
func retire(ctx context.Context, tx *sql.Tx, authHash string, today int64) error {
	if _, err := tx.ExecContext(ctx,
		`DELETE FROM retired_codes WHERE auth_hash IN
		 (SELECT auth_hash FROM retired_codes ORDER BY day DESC, auth_hash LIMIT -1 OFFSET ?)`, retiredKept-1); err != nil {
		return fmt.Errorf("delete old retired codes: %w", err)
	}
	if _, err := tx.ExecContext(ctx, `INSERT INTO retired_codes (auth_hash, day) VALUES (?, ?)
		 ON CONFLICT (auth_hash) DO UPDATE SET day = excluded.day`, authHash, today); err != nil {
		return fmt.Errorf("retire code: %w", err)
	}
	return nil
}

// seen notes that a person's list was asked for today, at most once a day. A failure is logged: the
// request goes on.
func (in *Instance) seen(ctx context.Context, kind RecordKind, authHash string, day, today int64) {
	if kind != MyBoards || day >= today {
		return
	}
	if _, err := in.db.ExecContext(ctx,
		`UPDATE my_boards SET seen_day = ? WHERE auth_hash = ? AND seen_day < ?`, today, authHash, today); err != nil {
		in.log.Warn("note the use of a list", "err", err)
	}
}

// emptyWAL gives the space of deleted content back and empties the WAL, which still has copies of
// that content. It runs after the commit and also when the client is gone; a failure is logged, and
// the next change, the daily DeleteExpired or the next start does it again. The WAL is emptied also
// when shrinking the file fails or takes too long.
func (in *Instance) emptyWAL(ctx context.Context) {
	ctx = context.WithoutCancel(ctx)
	if err := in.shrink(ctx); err != nil {
		in.log.Warn("shrink instance.db", "err", err)
	}
	ctx, cancel := context.WithTimeout(ctx, checkpointTime)
	defer cancel()
	var busy, frames, moved int
	if err := in.db.QueryRowContext(ctx, `PRAGMA wal_checkpoint(TRUNCATE)`).Scan(&busy, &frames, &moved); err != nil || busy != 0 {
		in.log.Warn("empty the WAL of instance.db", "busy", busy != 0, "err", err)
	}
}

// shrink gives the free pages of the file back, step by step, for at most shrinkTime. What is done
// by then stays done.
func (in *Instance) shrink(ctx context.Context) error {
	ctx, cancel := context.WithTimeout(ctx, in.shrinkTime)
	defer cancel()
	for last := int64(math.MaxInt64); ; {
		var free int64
		if err := in.db.QueryRowContext(ctx, `PRAGMA freelist_count`).Scan(&free); err != nil {
			return fmt.Errorf("count free pages: %w", err)
		}
		if free == 0 || free >= last { // more than before: another change freed them and shrinks the file too
			return nil
		}
		last = free
		if _, err := in.db.ExecContext(ctx, fmt.Sprintf(`PRAGMA incremental_vacuum(%d)`, vacuumPages)); err != nil {
			return fmt.Errorf("incremental_vacuum: %w", err)
		}
	}
}

// countRecords returns how many records of a kind the file holds, without the expired ones.
func countRecords(ctx context.Context, q instanceReader, kind RecordKind, today int64) (int, error) {
	life := recordLife[kind]
	var n int
	if err := q.QueryRowContext(ctx, `SELECT COUNT(*) FROM `+string(kind)+` WHERE `+life.day+` > ?`, today-life.keep).Scan(&n); err != nil {
		return 0, fmt.Errorf("count records: %w", err)
	}
	return n, nil
}

// nearLimit reports whether n records are 80 % of the limit or more.
func (in *Instance) nearLimit(n int) bool { return n >= in.maxRecords-in.maxRecords/5 }

// warnLimit tells the operator that the records of a kind come near KANISHED_MAX_RECORDS.
func (in *Instance) warnLimit(kind RecordKind, n int) {
	in.log.Warn("80 % of KANISHED_MAX_RECORDS is used", "kind", string(kind), "records", n, "limit", in.maxRecords)
}

// dayText formats a day as YYYY-MM-DD, NULL as "".
func dayText(day sql.NullInt64) string {
	if !day.Valid {
		return ""
	}
	return time.UnixMilli(day.Int64 * dayMillis).UTC().Format(time.DateOnly)
}
