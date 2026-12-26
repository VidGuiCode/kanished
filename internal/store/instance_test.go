package store

import (
	"bytes"
	"context"
	"crypto/rand"
	"database/sql"
	"errors"
	"fmt"
	"io"
	"log/slog"
	mathrand "math/rand/v2"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"testing"

	"github.com/VidGuiCode/kanished/internal/crypto"
)

// day0 is a moment in the middle of 2026-12-23 (UTC); days counts from there.
const day0 = 1_798_027_200_000

func days(n int64) int64 { return day0 + n*dayMillis }

// openTestInstance opens the instance.db of dir with a limit of 100 records at day0.
func openTestInstance(t *testing.T, dir string) *Instance {
	t.Helper()
	in, err := OpenInstance(t.Context(), dir, 100, day0, slog.New(slog.DiscardHandler))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = in.Close() })
	return in
}

// randomText returns n random base64url characters.
func randomText(t *testing.T, n int) string {
	t.Helper()
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		t.Fatal(err)
	}
	return crypto.B64U(b)[:n]
}

func randomHash(t *testing.T) string {
	t.Helper()
	return crypto.HashSecret([]byte(randomText(t, 32)))
}

func randomRecord(t *testing.T, kind RecordKind, listLen int) Record {
	t.Helper()
	if kind == MyBoards {
		return Record{List: randomText(t, listLen)}
	}
	id, err := crypto.DecodeB64U(randomText(t, 24)[:20])
	if err != nil {
		t.Fatal(err)
	}
	return Record{
		ConnectionID: crypto.B64U(append(id, 1)), TokenHash: randomHash(t),
		Wrapped: randomText(t, 82), Mine: randomText(t, 82), List: randomText(t, listLen),
	}
}

// addRecord creates a record at now and returns the hash that opens it.
func addRecord(t *testing.T, in *Instance, kind RecordKind, now int64) (string, Record) {
	t.Helper()
	hash, rec := randomHash(t), randomRecord(t, kind, 5500)
	if err := in.CreateRecord(t.Context(), kind, hash, rec, now); err != nil {
		t.Fatalf("CreateRecord: %v", err)
	}
	return hash, rec
}

// stored is rec as Record returns it: version 1, never used, without the token hash.
func stored(rec Record) Record {
	rec.TokenHash, rec.Version = "", 1
	return rec
}

func wantRecord(t *testing.T, in *Instance, kind RecordKind, hash string, now int64, want Record) {
	t.Helper()
	got, err := in.Record(t.Context(), kind, hash, now)
	if err != nil || got != want {
		t.Errorf("%s at day %d: record %+v, %v; want version %d", kind, (now-day0)/dayMillis, got.Version, err, want.Version)
	}
}

func wantRecordErr(t *testing.T, in *Instance, kind RecordKind, hash string, now int64, want error) {
	t.Helper()
	if _, err := in.Record(t.Context(), kind, hash, now); !errors.Is(err, want) {
		t.Errorf("Record of %s at day %d: %v, want %v", kind, (now-day0)/dayMillis, err, want)
	}
	if _, err := in.CheckRecord(t.Context(), kind, hash, now); !errors.Is(err, want) {
		t.Errorf("CheckRecord of %s at day %d: %v, want %v", kind, (now-day0)/dayMillis, err, want)
	}
}

// TestRecordLife walks one record of each kind through create, read, replace, conflict, reopen and
// delete.
func TestRecordLife(t *testing.T) {
	for _, kind := range []RecordKind{AIConnections, MyBoards} {
		t.Run(string(kind), func(t *testing.T) {
			ctx, dir := t.Context(), t.TempDir()
			in := openTestInstance(t, dir)
			wantRecordErr(t, in, kind, randomHash(t), day0, ErrRecordNotFound)
			hash, rec := addRecord(t, in, kind, day0)
			want := stored(rec)
			wantRecord(t, in, kind, hash, day0, want)

			// The same record again: every value of it is in use.
			if err := in.CreateRecord(ctx, kind, hash, rec, day0); !errors.Is(err, ErrConflict) {
				t.Errorf("create twice: %v, want ErrConflict", err)
			}
			for _, wrong := range []int64{0, 2, -1} {
				if v, err := in.ReplaceList(ctx, kind, hash, wrong, "x", day0); !errors.Is(err, ErrConflict) || v != 0 {
					t.Errorf("ReplaceList with version %d: %d, %v; want ErrConflict", wrong, v, err)
				}
			}
			wantRecord(t, in, kind, hash, day0, want)
			for v := int64(1); v < 4; v++ {
				want.List, want.Version = randomText(t, 4000*int(v)), v+1
				got, err := in.ReplaceList(ctx, kind, hash, v, want.List, day0)
				if err != nil || got != v+1 {
					t.Fatalf("ReplaceList %d: %d, %v", v, got, err)
				}
				wantRecord(t, in, kind, hash, day0, want)
			}
			if _, err := in.ReplaceList(ctx, kind, randomHash(t), 1, "x", day0); !errors.Is(err, ErrRecordNotFound) {
				t.Errorf("ReplaceList of an unknown record: %v, want ErrRecordNotFound", err)
			}
			if err := in.DeleteRecord(ctx, kind, randomHash(t), 0, day0); !errors.Is(err, ErrRecordNotFound) {
				t.Errorf("DeleteRecord of an unknown record: %v, want ErrRecordNotFound", err)
			}

			if err := in.Close(); err != nil {
				t.Fatal(err)
			}
			in = openTestInstance(t, dir)
			wantRecord(t, in, kind, hash, day0, want)

			for _, wrong := range []int64{1, 3, 5, -1} { // it has version 4
				if err := in.DeleteRecord(ctx, kind, hash, wrong, day0); !errors.Is(err, ErrConflict) {
					t.Errorf("DeleteRecord with version %d: %v, want ErrConflict", wrong, err)
				}
			}
			wantRecord(t, in, kind, hash, day0, want)
			if err := in.DeleteRecord(ctx, kind, hash, 4, day0); err != nil {
				t.Fatal(err)
			}
			gone := ErrRecordNotFound
			if kind == MyBoards {
				gone = ErrRecordRetired
			}
			wantRecordErr(t, in, kind, hash, day0, gone)
			if err := in.DeleteRecord(ctx, kind, hash, 0, day0); !errors.Is(err, gone) {
				t.Errorf("DeleteRecord twice: %v, want %v", err, gone)
			}
			if _, err := in.ReplaceList(ctx, kind, hash, 4, "x", day0); !errors.Is(err, gone) {
				t.Errorf("ReplaceList after the delete: %v, want %v", err, gone)
			}
		})
	}
}

func TestRecordBadInput(t *testing.T) {
	ctx := t.Context()
	in := openTestInstance(t, t.TempDir())
	hash, _ := addRecord(t, in, AIConnections, day0)
	other := randomHash(t)
	create := func(kind RecordKind, hash string, change func(*Record)) func() error {
		return func() error {
			rec := randomRecord(t, AIConnections, 100)
			change(&rec)
			return in.CreateRecord(ctx, kind, hash, rec, day0)
		}
	}
	keep := func(*Record) {}
	for name, call := range map[string]func() error{
		"create kind":       create("retired_codes", other, keep),
		"create hash":       create(AIConnections, "x", keep),
		"create id":         create(AIConnections, other, func(r *Record) { r.ConnectionID = "x" }),
		"create token hash": create(AIConnections, other, func(r *Record) { r.TokenHash = "" }),
		"create wrapped":    create(AIConnections, other, func(r *Record) { r.Wrapped = "" }),
		"create mine":       create(AIConnections, other, func(r *Record) { r.Mine = "" }),
		"create list":       create(MyBoards, other, func(r *Record) { r.List = "" }),
		"check kind":        func() error { _, err := in.CheckRecord(ctx, "retired_codes", hash, day0); return err },
		"check hash":        func() error { _, err := in.CheckRecord(ctx, AIConnections, strings.ToUpper(hash), day0); return err },
		"use hash":          func() error { _, err := in.UseAIConnection(ctx, "", day0); return err },
		"list":              func() error { _, err := in.ReplaceList(ctx, AIConnections, hash, 1, "", day0); return err },
		"list kind":         func() error { _, err := in.ReplaceList(ctx, "x", hash, 1, "l", day0); return err },
		"token":             func() error { _, err := in.ReplaceToken(ctx, hash, 1, "x", "w", "m", "l", day0); return err },
		"token mine":        func() error { _, err := in.ReplaceToken(ctx, hash, 1, other, "w", "", "l", day0); return err },
		"secret":            func() error { _, err := in.ReplaceSecret(ctx, hash, 1, "x", "m", day0); return err },
		"secret mine":       func() error { _, err := in.ReplaceSecret(ctx, hash, 1, other, "", day0); return err },
		"code":              func() error { _, err := in.ReplaceCode(ctx, hash, 1, "x", "l", day0); return err },
		"code list":         func() error { _, err := in.ReplaceCode(ctx, hash, 1, other, "", day0); return err },
		"delete kind":       func() error { return in.DeleteRecord(ctx, "retired_codes", hash, 0, day0) },
	} {
		if err := call(); !errors.Is(err, ErrBadInput) {
			t.Errorf("%s: %v, want ErrBadInput", name, err)
		}
	}
}

// TestCreateRecordInUse: a token hash or connection id of another connection is refused and leaves
// nothing behind. The error says that it is no other version, and so does the one for a hash that
// opens a record already.
func TestCreateRecordInUse(t *testing.T) {
	in := openTestInstance(t, t.TempDir())
	firstHash, first := addRecord(t, in, AIConnections, day0)
	sameToken, sameID := randomRecord(t, AIConnections, 100), randomRecord(t, AIConnections, 100)
	sameToken.TokenHash = first.TokenHash
	sameID.ConnectionID = first.ConnectionID
	for name, rec := range map[string]Record{"token hash": sameToken, "connection id": sameID} {
		hash := randomHash(t)
		if err := in.CreateRecord(t.Context(), AIConnections, hash, rec, day0); !errors.Is(err, ErrRecordInUse) || !errors.Is(err, ErrConflict) {
			t.Errorf("%s in use: %v, want ErrRecordInUse, an ErrConflict", name, err)
		}
		wantRecordErr(t, in, AIConnections, hash, day0, ErrRecordNotFound)
	}
	if err := in.CreateRecord(t.Context(), AIConnections, firstHash, randomRecord(t, AIConnections, 100), day0); !errors.Is(err, ErrRecordExists) || !errors.Is(err, ErrConflict) {
		t.Errorf("auth hash in use: %v, want ErrRecordExists, an ErrConflict", err)
	}
}

func TestReplaceToken(t *testing.T) {
	ctx := t.Context()
	in := openTestInstance(t, t.TempDir())
	hash, rec := addRecord(t, in, AIConnections, day0)
	_, other := addRecord(t, in, AIConnections, day0)
	next := randomRecord(t, AIConnections, 5500)
	for name, used := range map[string]string{"its own": rec.TokenHash, "another": other.TokenHash} {
		if _, err := in.ReplaceToken(ctx, hash, 1, used, next.Wrapped, next.Mine, next.List, day0); !errors.Is(err, ErrRecordInUse) {
			t.Errorf("%s token hash: %v, want ErrRecordInUse", name, err)
		}
	}
	if _, err := in.ReplaceToken(ctx, hash, 2, next.TokenHash, next.Wrapped, next.Mine, next.List, day0); !errors.Is(err, ErrConflict) {
		t.Errorf("wrong version: %v, want ErrConflict", err)
	}
	wantRecord(t, in, AIConnections, hash, day0, stored(rec)) // a refused change changes nothing, the version included
	if v, err := in.ReplaceToken(ctx, hash, 1, next.TokenHash, next.Wrapped, next.Mine, next.List, day0); err != nil || v != 2 {
		t.Fatalf("ReplaceToken: %d, %v", v, err)
	}
	want := Record{ConnectionID: rec.ConnectionID, Wrapped: next.Wrapped, Mine: next.Mine, List: next.List, Version: 2}
	wantRecord(t, in, AIConnections, hash, day0, want)
	if _, err := in.UseAIConnection(ctx, rec.TokenHash, day0); !errors.Is(err, ErrRecordNotFound) {
		t.Errorf("the old token: %v, want ErrRecordNotFound", err)
	}
	if got, err := in.UseAIConnection(ctx, next.TokenHash, day0); err != nil || got != want {
		t.Errorf("the new token: version %d, %v", got.Version, err)
	}
}

// TestUseOfAnEarlierDay: two calls around midnight can note their days in the wrong order. The later day
// stays, because the 90 days without use count from it.
func TestUseOfAnEarlierDay(t *testing.T) {
	ctx := t.Context()
	in := openTestInstance(t, t.TempDir())
	_, rec := addRecord(t, in, AIConnections, day0)
	today := int64(day0) / dayMillis
	for _, day := range []int64{today + 1, today} {
		if err := in.noteUse(ctx, rec.TokenHash, day); err != nil {
			t.Fatal(err)
		}
	}
	got, err := in.UseAIConnection(ctx, rec.TokenHash, day0)
	if want := dayText(sql.NullInt64{Int64: today + 1, Valid: true}); err != nil || got.LastUsedDay != want {
		t.Errorf("last used %v, %v; want %v", got.LastUsedDay, err, want)
	}
}

func TestReplaceSecret(t *testing.T) {
	ctx := t.Context()
	in := openTestInstance(t, t.TempDir())
	hash, rec := addRecord(t, in, AIConnections, day0)
	other, _ := addRecord(t, in, AIConnections, day0)
	for name, used := range map[string]string{"its own": hash, "another": other} {
		if _, err := in.ReplaceSecret(ctx, hash, 1, used, "bWluZQ", day0); !errors.Is(err, ErrRecordInUse) {
			t.Errorf("%s auth hash: %v, want ErrRecordInUse", name, err)
		}
	}
	next := randomHash(t)
	if v, err := in.ReplaceSecret(ctx, hash, 1, next, "bWluZQ", day0); err != nil || v != 2 {
		t.Fatalf("ReplaceSecret: %d, %v", v, err)
	}
	// What names the connection stays, so its budget does too.
	if id, err := in.CheckRecord(ctx, AIConnections, next, day0); err != nil || id != rec.ConnectionID {
		t.Errorf("CheckRecord names another connection (%v)", err)
	}
	want := stored(rec)
	want.Mine, want.Version = "bWluZQ", 2
	wantRecord(t, in, AIConnections, next, day0, want)
	wantRecordErr(t, in, AIConnections, hash, day0, ErrRecordNotFound)
	if _, err := in.UseAIConnection(ctx, rec.TokenHash, day0); err != nil {
		t.Errorf("the call token goes on working: %v", err)
	}
}

func TestReplaceCode(t *testing.T) {
	ctx := t.Context()
	in := openTestInstance(t, t.TempDir())
	hash, _ := addRecord(t, in, MyBoards, day0)
	other, _ := addRecord(t, in, MyBoards, day0)
	deleted, _ := addRecord(t, in, MyBoards, day0)
	if err := in.DeleteRecord(ctx, MyBoards, deleted, 0, day0); err != nil {
		t.Fatal(err)
	}
	for name, used := range map[string]string{"its own": hash, "another": other, "a retired": deleted} {
		if _, err := in.ReplaceCode(ctx, hash, 1, used, "bGlzdA", day0); !errors.Is(err, ErrRecordInUse) {
			t.Errorf("%s hash: %v, want ErrRecordInUse", name, err)
		}
	}
	next := randomHash(t)
	if _, err := in.ReplaceCode(ctx, hash, 7, next, "bGlzdA", day0); !errors.Is(err, ErrConflict) || errors.Is(err, ErrRecordInUse) {
		t.Errorf("wrong version: %v, want ErrConflict alone", err)
	}
	if v, err := in.ReplaceCode(ctx, hash, 1, next, "bGlzdA", day0); err != nil || v != 2 {
		t.Fatalf("ReplaceCode: %d, %v", v, err)
	}
	wantRecord(t, in, MyBoards, next, day0, Record{List: "bGlzdA", Version: 2})
	// The old code says what happened, also to a new list, for 365 days.
	wantRecordErr(t, in, MyBoards, hash, day0, ErrRecordRetired)
	wantRecordErr(t, in, MyBoards, hash, days(364), ErrRecordRetired)
	if err := in.CreateRecord(ctx, MyBoards, hash, Record{List: "bGlzdA"}, days(364)); !errors.Is(err, ErrRecordRetired) {
		t.Errorf("create with a retired code: %v, want ErrRecordRetired", err)
	}
	wantRecordErr(t, in, MyBoards, hash, days(365), ErrRecordNotFound)
	if _, err := in.DeleteExpired(ctx, days(365)); err != nil {
		t.Fatal(err)
	}
	if n, err := countRetired(ctx, in); err != nil || n != 0 {
		t.Errorf("retired codes after a year: %d, %v; want 0", n, err)
	}
}

func countRetired(ctx context.Context, in *Instance) (n int, err error) {
	err = in.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM retired_codes`).Scan(&n)
	return n, err
}

// TestRetiredCodesLimit: of the retired codes the oldest leave first, never the one retired now.
func TestRetiredCodesLimit(t *testing.T) {
	ctx := t.Context()
	in := openTestInstance(t, t.TempDir())
	first, _ := addRecord(t, in, MyBoards, day0)
	if err := in.DeleteRecord(ctx, MyBoards, first, 0, day0); err != nil {
		t.Fatal(err)
	}
	if _, err := in.db.ExecContext(ctx, `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i < ?)
		INSERT INTO retired_codes SELECT printf('%064x', i), ? FROM n`, retiredKept-1, day0/dayMillis+1); err != nil {
		t.Fatal(err)
	}
	wantRecordErr(t, in, MyBoards, first, days(1), ErrRecordRetired)
	second, _ := addRecord(t, in, MyBoards, days(1))
	if err := in.DeleteRecord(ctx, MyBoards, second, 0, days(1)); err != nil {
		t.Fatal(err)
	}
	wantRecordErr(t, in, MyBoards, second, days(1), ErrRecordRetired)
	wantRecordErr(t, in, MyBoards, first, days(1), ErrRecordNotFound)
	if n, err := countRetired(ctx, in); err != nil || n != retiredKept {
		t.Errorf("retired codes: %d, %v; want %d", n, err, retiredKept)
	}
}

// TestConnectionExpiry: an AI connection lives for 90 days after its last use or change, whichever
// is later. Reading it changes neither.
func TestConnectionExpiry(t *testing.T) {
	ctx := t.Context()
	in := openTestInstance(t, t.TempDir())
	idle, idleRec := addRecord(t, in, AIConnections, day0)
	used, usedRec := addRecord(t, in, AIConnections, day0)
	changed, _ := addRecord(t, in, AIConnections, day0)
	if _, err := in.UseAIConnection(ctx, usedRec.TokenHash, days(10)); err != nil {
		t.Fatal(err)
	}
	if _, err := in.ReplaceList(ctx, AIConnections, changed, 1, "bGlzdA", days(20)); err != nil {
		t.Fatal(err)
	}
	wantRecord(t, in, AIConnections, idle, days(89), stored(idleRec))
	if got, err := in.Record(ctx, AIConnections, used, days(89)); err != nil || got.LastUsedDay != "2027-01-02" {
		t.Errorf("last used day = %q, %v; want 2027-01-02", got.LastUsedDay, err)
	}
	for _, c := range []struct {
		hash string
		last int64
	}{{idle, 89}, {used, 99}, {changed, 109}} {
		if _, err := in.CheckRecord(ctx, AIConnections, c.hash, days(c.last)); err != nil {
			t.Errorf("day %d: %v, want nil", c.last, err)
		}
		wantRecordErr(t, in, AIConnections, c.hash, days(c.last+1), ErrRecordNotFound)
	}
	// Refused before it is deleted, for every request.
	if _, err := in.UseAIConnection(ctx, idleRec.TokenHash, days(90)); !errors.Is(err, ErrRecordNotFound) {
		t.Errorf("use of an expired connection: %v, want ErrRecordNotFound", err)
	}
	if _, err := in.ReplaceList(ctx, AIConnections, idle, 1, "bGlzdA", days(90)); !errors.Is(err, ErrRecordNotFound) {
		t.Errorf("change of an expired connection: %v, want ErrRecordNotFound", err)
	}
	for _, c := range []struct{ day, deleted int64 }{{89, 0}, {90, 1}, {99, 0}, {110, 2}} {
		if n, err := in.DeleteExpired(ctx, days(c.day)); err != nil || n != c.deleted {
			t.Errorf("DeleteExpired at day %d: %d, %v; want %d", c.day, n, err, c.deleted)
		}
	}
}

// TestMyBoardsExpiry: a person's list lives for 365 days after its last request of any kind, a
// refused change included.
func TestMyBoardsExpiry(t *testing.T) {
	ctx := t.Context()
	for name, request := range map[string]func(in *Instance, hash string) error{
		"check": func(in *Instance, hash string) error {
			_, err := in.CheckRecord(ctx, MyBoards, hash, days(100))
			return err
		},
		"read": func(in *Instance, hash string) error { _, err := in.Record(ctx, MyBoards, hash, days(100)); return err },
		"write": func(in *Instance, hash string) error {
			_, err := in.ReplaceList(ctx, MyBoards, hash, 1, "bGlzdA", days(100))
			return err
		},
		"none": func(*Instance, string) error { return nil },
	} {
		t.Run(name, func(t *testing.T) {
			in := openTestInstance(t, t.TempDir())
			hash, _ := addRecord(t, in, MyBoards, day0)
			if err := request(in, hash); err != nil {
				t.Fatal(err)
			}
			last := int64(364)
			if name != "none" {
				last += 100
			}
			if n, err := in.DeleteExpired(ctx, days(last)); err != nil || n != 0 {
				t.Errorf("DeleteExpired at day %d: %d, %v; want 0", last, n, err)
			}
			wantRecordErr(t, in, MyBoards, hash, days(last+1), ErrRecordNotFound)
			if n, err := in.DeleteExpired(ctx, days(last+1)); err != nil || n != 1 {
				t.Errorf("DeleteExpired at day %d: %d, %v; want 1", last+1, n, err)
			}
		})
	}
}

// TestWrongClockAtStart: a server that starts with a clock years ahead refuses the records and deletes
// none, also when somebody makes a new one then. With the right clock they are there again.
func TestWrongClockAtStart(t *testing.T) {
	ctx, dir := t.Context(), t.TempDir()
	in := openTestInstance(t, dir)
	recs := map[RecordKind]Record{}
	hashes := map[RecordKind]string{}
	for _, kind := range []RecordKind{AIConnections, MyBoards} {
		hashes[kind], recs[kind] = addRecord(t, in, kind, day0)
	}
	code, _ := addRecord(t, in, MyBoards, day0)
	if err := in.DeleteRecord(ctx, MyBoards, code, 0, day0); err != nil {
		t.Fatal(err)
	}
	if err := in.Close(); err != nil {
		t.Fatal(err)
	}
	in, err := OpenInstance(ctx, dir, 1, days(5*365), slog.New(slog.DiscardHandler))
	if err != nil {
		t.Fatal(err)
	}
	for kind, hash := range hashes {
		wantRecordErr(t, in, kind, hash, days(5*365), ErrRecordNotFound)
		wantRecordErr(t, in, kind, hash, days(5*365), ErrRecordExpired)
		addRecord(t, in, kind, days(5*365)) // with a limit of 1: the expired record does not count
		if err := in.CreateRecord(ctx, kind, randomHash(t), randomRecord(t, kind, 100), days(5*365)); !errors.Is(err, ErrRecordLimit) {
			t.Errorf("a second %s: %v, want ErrRecordLimit", kind, err)
		}
	}
	if err := in.Close(); err != nil {
		t.Fatal(err)
	}
	in = openTestInstance(t, dir)
	for kind, hash := range hashes {
		wantRecord(t, in, kind, hash, day0, stored(recs[kind]))
	}
	wantRecordErr(t, in, MyBoards, code, day0, ErrRecordRetired)
}

// TestCreateOverExpired: an expired record that is not deleted yet does not stop a new one with a
// value of its own, and its content is gone from the file.
func TestCreateOverExpired(t *testing.T) {
	ctx, dir := t.Context(), t.TempDir()
	in := openTestInstance(t, dir)
	for _, kind := range []RecordKind{AIConnections, MyBoards} {
		hash, rec := addRecord(t, in, kind, day0)
		again := randomRecord(t, kind, 3000)
		later := days(recordLife[kind].keep)
		if err := in.CreateRecord(ctx, kind, hash, again, later-dayMillis); !errors.Is(err, ErrRecordExists) {
			t.Errorf("%s, a day before it expires: %v, want ErrRecordExists", kind, err)
		}
		if err := in.CreateRecord(ctx, kind, hash, again, later); err != nil {
			t.Errorf("%s with the same hash: %v", kind, err)
		}
		wantRecord(t, in, kind, hash, later, stored(again))
		old := fragments{}
		old.add(rec.List)
		if n := old.in(instanceBytes(t, dir)); n != 0 {
			t.Errorf("%s: %d pieces of the expired list are in the file", kind, n)
		}
	}
	_, rec := addRecord(t, in, AIConnections, day0)
	next := randomRecord(t, AIConnections, 100)
	next.ConnectionID = rec.ConnectionID
	if err := in.CreateRecord(ctx, AIConnections, randomHash(t), next, days(90)); err != nil {
		t.Errorf("connection id of an expired connection: %v", err)
	}
	_, rec = addRecord(t, in, AIConnections, day0)
	next = randomRecord(t, AIConnections, 100)
	next.TokenHash = rec.TokenHash
	if err := in.CreateRecord(ctx, AIConnections, randomHash(t), next, days(90)); err != nil {
		t.Errorf("token hash of an expired connection: %v", err)
	}
}

// TestCreateOverExpiredInDoubt: while the clock is in doubt, no new record takes the place of one that is
// only too old by it. With the right clock that one is there again.
func TestCreateOverExpiredInDoubt(t *testing.T) {
	ctx := t.Context()
	in := openTestInstance(t, t.TempDir())
	in.DoubtClock(true)
	for _, kind := range []RecordKind{AIConnections, MyBoards} {
		hash, rec := addRecord(t, in, kind, day0)
		later := days(recordLife[kind].keep)
		if err := in.CreateRecord(ctx, kind, hash, randomRecord(t, kind, 100), later); !errors.Is(err, ErrRecordExpired) {
			t.Errorf("%s with the same hash: %v, want ErrRecordExpired", kind, err)
		}
		if kind == AIConnections {
			sameID, sameToken := randomRecord(t, kind, 100), randomRecord(t, kind, 100)
			sameID.ConnectionID, sameToken.TokenHash = rec.ConnectionID, rec.TokenHash
			for what, next := range map[string]Record{"connection id": sameID, "token hash": sameToken} {
				if err := in.CreateRecord(ctx, kind, randomHash(t), next, later); !errors.Is(err, ErrRecordInUse) {
					t.Errorf("the same %s: %v, want ErrRecordInUse", what, err)
				}
			}
		}
		wantRecord(t, in, kind, hash, day0, stored(rec))
	}
}

// TestDeleteManyExpired: more expired records than one step deletes all go, those that live stay, and
// the file gets smaller.
func TestDeleteManyExpired(t *testing.T) {
	ctx, dir := t.Context(), t.TempDir()
	in, err := OpenInstance(ctx, dir, 1000, day0, slog.New(slog.DiscardHandler))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = in.Close() }()
	old := fragments{}
	for range 2*expireBatch + 7 {
		_, rec := addRecord(t, in, MyBoards, day0)
		old.add(rec.List)
	}
	hash, rec := addRecord(t, in, MyBoards, days(1))
	if n, err := in.DeleteExpired(ctx, days(365)); err != nil || n != 2*expireBatch+7 {
		t.Errorf("DeleteExpired: %d, %v; want %d", n, err, 2*expireBatch+7)
	}
	wantRecord(t, in, MyBoards, hash, days(365), stored(rec))
	raw := instanceBytes(t, dir)
	if n := old.in(raw); n != 0 {
		t.Errorf("%d pieces of expired lists are in the file", n)
	}
	if len(raw) > 200_000 { // the -shm file has 32 KB
		t.Errorf("the files have %d bytes with one record left", len(raw))
	}
}

// TestWALEmptiedWhenShrinkingIsSlow: when there is no time to shrink the file, the WAL is emptied all
// the same, and a later change shrinks the file.
func TestWALEmptiedWhenShrinkingIsSlow(t *testing.T) {
	ctx, dir := t.Context(), t.TempDir()
	var logged bytes.Buffer
	in, err := OpenInstance(ctx, dir, 100, day0, slog.New(slog.NewTextHandler(&logged, nil)))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = in.Close() }()
	old := fragments{}
	hash := randomHash(t)
	rec := Record{List: randomText(t, 200_000)}
	old.add(rec.List)
	if err := in.CreateRecord(ctx, MyBoards, hash, rec, day0); err != nil {
		t.Fatal(err)
	}
	size := func(name string) int64 {
		t.Helper()
		info, err := os.Stat(filepath.Join(dir, name))
		if err != nil {
			t.Fatal(err)
		}
		return info.Size()
	}
	in.shrinkTime = 0
	if err := in.DeleteRecord(ctx, MyBoards, hash, 0, day0); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(logged.String(), "shrink instance.db") {
		t.Errorf("shrinking had no time, but the log does not say so: %s", &logged)
	}
	if n := size("instance.db-wal"); n != 0 {
		t.Errorf("the WAL has %d bytes, want 0", n)
	}
	if n := old.in(instanceBytes(t, dir)); n != 0 {
		t.Errorf("%d pieces of the deleted list are in the files", n)
	}
	if n := size("instance.db"); n < 200_000 {
		t.Fatalf("the file has %d bytes: it was shrunk without time, so this test shows nothing", n)
	}
	in.shrinkTime = shrinkTime
	other, _ := addRecord(t, in, MyBoards, day0)
	if err := in.DeleteRecord(ctx, MyBoards, other, 0, day0); err != nil {
		t.Fatal(err)
	}
	if n := size("instance.db"); n > 100_000 {
		t.Errorf("the file has %d bytes after the next change", n)
	}
}

// TestListPieces reads a list piece by piece, as the server sends it. Pieces of two versions never
// come together.
func TestListPieces(t *testing.T) {
	ctx := t.Context()
	in := openTestInstance(t, t.TempDir())
	hash, rec := randomHash(t), Record{List: randomText(t, 10_000)}
	if err := in.CreateRecord(ctx, MyBoards, hash, rec, day0); err != nil {
		t.Fatal(err)
	}
	version, length, first, err := in.OpenList(ctx, hash, 4096, day0)
	if err != nil || version != 1 || length != 10_000 || string(first) != rec.List[:4096] {
		t.Fatalf("OpenList: version %d, length %d, %d bytes, %v", version, length, len(first), err)
	}
	if b, err := in.ListPiece(ctx, hash, 1, 8192, 4096); err != nil || string(b) != rec.List[8192:] {
		t.Errorf("last piece: %d bytes, %v", len(b), err)
	}
	if _, _, first, err := in.OpenList(ctx, hash, 20_000, day0); err != nil || string(first) != rec.List {
		t.Errorf("a list shorter than the piece: %d bytes, %v", len(first), err)
	}
	if _, err := in.ListPiece(ctx, hash, 1, 10_000, 4096); !errors.Is(err, ErrConflict) {
		t.Errorf("behind the end: %v, want ErrConflict", err)
	}
	if _, err := in.ReplaceList(ctx, MyBoards, hash, 1, randomText(t, 10_000), day0); err != nil {
		t.Fatal(err)
	}
	if _, err := in.ListPiece(ctx, hash, 1, 4096, 4096); !errors.Is(err, ErrConflict) {
		t.Errorf("piece of a replaced list: %v, want ErrConflict", err)
	}
	if _, _, _, err := in.OpenList(ctx, hash, 4096, days(365)); !errors.Is(err, ErrRecordNotFound) {
		t.Errorf("expired list: %v, want ErrRecordNotFound", err)
	}
	if err := in.DeleteRecord(ctx, MyBoards, hash, 0, day0); err != nil {
		t.Fatal(err)
	}
	if _, _, _, err := in.OpenList(ctx, hash, 4096, day0); !errors.Is(err, ErrRecordRetired) {
		t.Errorf("deleted list: %v, want ErrRecordRetired", err)
	}
	if _, err := in.ListPiece(ctx, hash, 2, 4096, 4096); !errors.Is(err, ErrConflict) {
		t.Errorf("piece of a deleted list: %v, want ErrConflict", err)
	}
}

// TestDayWrittenOnce: the day of a request is written at most once a day, and a day that cannot be
// written is logged and fails nothing.
func TestDayWrittenOnce(t *testing.T) {
	ctx := t.Context()
	var logged bytes.Buffer
	in, err := OpenInstance(ctx, t.TempDir(), 100, day0, slog.New(slog.NewTextHandler(&logged, nil)))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = in.Close() }()
	list, listRec := addRecord(t, in, MyBoards, day0)
	conn, connRec := addRecord(t, in, AIConnections, day0)
	changes := func() (n int) {
		t.Helper()
		if err := in.db.QueryRowContext(ctx, `SELECT total_changes()`).Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n
	}
	request := func(now int64) {
		t.Helper()
		wantRecord(t, in, MyBoards, list, now, stored(listRec))
		if _, err := in.UseAIConnection(ctx, connRec.TokenHash, now); err != nil {
			t.Error(err)
		}
	}
	for _, c := range []struct {
		now  int64
		want int
	}{{day0, 1}, {day0 + 1000, 0}, {days(1), 2}, {days(1) + 1000, 0}, {day0, 0}} { // the list was made at day0
		before := changes()
		request(c.now)
		if got := changes() - before; got != c.want {
			t.Errorf("requests at %d wrote %d rows, want %d", c.now-day0, got, c.want)
		}
	}
	if logged.Len() != 0 {
		t.Errorf("logged: %s", &logged)
	}
	if _, err := in.db.ExecContext(ctx, `PRAGMA query_only = ON`); err != nil {
		t.Fatal(err)
	}
	request(days(2))
	if n := strings.Count(logged.String(), "level=WARN"); n != 2 {
		t.Errorf("%d warnings, want 2: %s", n, &logged)
	}
	for _, secret := range []string{list, conn, connRec.TokenHash, connRec.ConnectionID, listRec.List[:20]} {
		if strings.Contains(logged.String(), secret) {
			t.Error("the log holds a hash, an id or a list")
		}
	}
}

// TestRecordLimit: each kind has its own limit, expired records do not count, and the log warns once
// when 80 % is reached, and at the start.
func TestRecordLimit(t *testing.T) {
	ctx, dir := t.Context(), t.TempDir()
	for _, kind := range []RecordKind{AIConnections, MyBoards} {
		var logged bytes.Buffer
		log := slog.New(slog.NewTextHandler(&logged, nil))
		in, err := OpenInstance(ctx, dir, 10, day0, log)
		if err != nil {
			t.Fatal(err)
		}
		logged.Reset() // the start can warn about the other kind: its expired records are not deleted yet
		for i := range 10 {
			addRecord(t, in, kind, days(int64(i/9))) // nine at day 0, one at day 1
			if got := strings.Count(logged.String(), "KANISHED_MAX_RECORDS"); got != min(1, (i+1)/8) {
				t.Errorf("%s: %d warnings with %d records", kind, got, i+1)
			}
		}
		full := randomRecord(t, kind, 100)
		if err := in.CreateRecord(ctx, kind, randomHash(t), full, days(1)); !errors.Is(err, ErrRecordLimit) {
			t.Errorf("%s: record 11: %v, want ErrRecordLimit", kind, err)
		}
		if err := in.CreateRecord(ctx, kind, randomHash(t), full, days(recordLife[kind].keep)); err != nil {
			t.Errorf("%s: after nine expired: %v", kind, err)
		}
		if n, err := countRecords(ctx, in.db, kind, days(recordLife[kind].keep)/dayMillis); err != nil || n != 2 {
			t.Errorf("%s: %d records, %v; want 2", kind, n, err)
		}
		if err := in.Close(); err != nil {
			t.Fatal(err)
		}
	}
	var logged bytes.Buffer
	in, err := OpenInstance(ctx, dir, 2, day0, slog.New(slog.NewTextHandler(&logged, nil)))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = in.Close() }()
	if n := strings.Count(logged.String(), "KANISHED_MAX_RECORDS"); n != 2 {
		t.Errorf("%d warnings at the start, want one per kind: %s", n, &logged)
	}
}

// TestTwoWriters: of several writers with the same version exactly one wins, and of several
// creations of one record too.
func TestTwoWriters(t *testing.T) {
	const writers = 8
	in := openTestInstance(t, t.TempDir())
	list, _ := addRecord(t, in, MyBoards, day0)
	conn, _ := addRecord(t, in, AIConnections, day0)
	next := randomRecord(t, MyBoards, 3000)
	nextHash := randomHash(t)
	for name, write := range map[string]func(ctx context.Context, i int) error{
		"list": func(ctx context.Context, i int) error {
			_, err := in.ReplaceList(ctx, MyBoards, list, 1, strings.Repeat("a", 1000+i), day0)
			return err
		},
		"token": func(ctx context.Context, i int) error {
			_, err := in.ReplaceToken(ctx, conn, 1, crypto.HashSecret([]byte{byte(i)}), "w", "m", "l", day0)
			return err
		},
		"create": func(ctx context.Context, _ int) error { return in.CreateRecord(ctx, MyBoards, nextHash, next, day0) },
	} {
		start := make(chan struct{})
		errs := make([]error, writers)
		var wg sync.WaitGroup
		for i := range writers {
			wg.Go(func() {
				<-start
				errs[i] = write(t.Context(), i)
			})
		}
		close(start)
		wg.Wait()
		won := 0
		for _, err := range errs {
			if err == nil {
				won++
			} else if !errors.Is(err, ErrConflict) {
				t.Errorf("%s: %v, want ErrConflict", name, err)
			}
		}
		if won != 1 {
			t.Errorf("%s: %d writers won, want 1", name, won)
		}
	}
}

// instanceBytes returns every byte of instance.db and the files beside it.
func instanceBytes(t *testing.T, dir string) []byte {
	t.Helper()
	files, err := filepath.Glob(filepath.Join(dir, "instance.db*"))
	if err != nil || len(files) == 0 {
		t.Fatalf("files: %v, %v", files, err)
	}
	var all []byte
	for _, f := range files {
		b, err := os.ReadFile(f)
		if err != nil {
			t.Fatal(err)
		}
		all = append(all, b...)
	}
	return all
}

// fragments is a set of pieces of texts. A copy of 2 × fragment characters or more of any of the
// texts holds at least one of the pieces, wherever it starts.
type fragments map[[fragment]byte]bool

const fragment = 16

func (f fragments) add(texts ...string) {
	for _, s := range texts {
		for ; len(s) >= fragment; s = s[fragment:] {
			if s[:fragment] == strings.Repeat("\x00", fragment) { // no key; the file is full of zeros
				continue
			}
			f[[fragment]byte([]byte(s))] = true
		}
	}
}

// in returns how many of the pieces stand in b.
func (f fragments) in(b []byte) (n int) {
	for i := 0; i+fragment <= len(b); i++ {
		if f[[fragment]byte(b[i:])] {
			n++
		}
	}
	return n
}

// TestReplacedContentIsGone changes and deletes records of many lengths in a file with many others,
// so that pages are split and merged, and looks for what was replaced in the raw bytes of the files.
func TestReplacedContentIsGone(t *testing.T) {
	ctx, dir := t.Context(), t.TempDir()
	in, err := OpenInstance(ctx, dir, 1000, day0, slog.New(slog.DiscardHandler))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = in.Close() }()
	type entry struct {
		kind    RecordKind
		hash    string
		rec     Record
		version int64
		signIn  SignIn
	}
	rnd := mathrand.New(mathrand.NewPCG(3, 6))
	length := func() int { return []int{40, 300, 700, 1100, 2500, 5500, 21000, 60000}[rnd.IntN(8)] + rnd.IntN(200) }
	old := fragments{}
	var live []*entry
	steps := 600
	if testing.Short() {
		steps = 200
	}
	for step := range steps {
		if len(live) < 30 || rnd.IntN(3) == 0 {
			kind := []RecordKind{AIConnections, MyBoards}[rnd.IntN(2)]
			e := &entry{kind, randomHash(t), randomRecord(t, kind, length()), 1, SignIn{}}
			if err := in.CreateRecord(ctx, kind, e.hash, e.rec, day0); err != nil {
				t.Fatal(err)
			}
			live = append(live, e)
			continue
		}
		i := rnd.IntN(len(live))
		e, next := live[i], randomRecord(t, live[i].kind, length())
		op := rnd.IntN(5)
		switch {
		case op == 4 && e.kind == AIConnections:
			old.add(string(e.signIn.Key[:]))
			at := SignIn{}
			if rnd.IntN(3) > 0 {
				at = SignIn{Key: randomKey(t), Step: rnd.Int64N(1 << 40)}
			}
			err = in.ChangeSignIn(ctx, e.rec.ConnectionID, day0, func(SignInState) (SignIn, error) { return at, nil })
			e.signIn = at
			e.version-- // a sign-in is no change of the record
		case op == 0 && e.kind == AIConnections:
			old.add(e.rec.Wrapped, e.rec.Mine, e.rec.List, string(e.signIn.Key[:]))
			_, err = in.ReplaceToken(ctx, e.hash, e.version, next.TokenHash, next.Wrapped, next.Mine, next.List, day0)
			e.rec.TokenHash, e.rec.Wrapped, e.rec.Mine, e.rec.List = next.TokenHash, next.Wrapped, next.Mine, next.List
			e.signIn = SignIn{}
		case op == 1 && e.kind == AIConnections:
			old.add(e.rec.Mine)
			hash := randomHash(t)
			_, err = in.ReplaceSecret(ctx, e.hash, e.version, hash, next.Mine, day0)
			e.hash, e.rec.Mine = hash, next.Mine
		case op == 0:
			old.add(e.rec.List)
			hash := randomHash(t)
			_, err = in.ReplaceCode(ctx, e.hash, e.version, hash, next.List, day0)
			e.hash, e.rec.List = hash, next.List
		case op == 2:
			old.add(e.rec.List)
			_, err = in.ReplaceList(ctx, e.kind, e.hash, e.version, next.List, day0)
			e.rec.List = next.List
		default:
			old.add(e.rec.Wrapped, e.rec.Mine, e.rec.List, string(e.signIn.Key[:]))
			err = in.DeleteRecord(ctx, e.kind, e.hash, 0, day0)
			live = slices.Delete(live, i, i+1)
		}
		if err != nil {
			t.Fatalf("step %d: %v", step, err)
		}
		e.version++
		if step%50 == 0 || step > steps-5 {
			if n := old.in(instanceBytes(t, dir)); n != 0 {
				t.Fatalf("step %d: %d pieces of replaced content are in the file", step, n)
			}
		}
	}
	// The search finds content that is there, and nothing that lives was lost.
	present := fragments{}
	for _, e := range live {
		want := stored(e.rec)
		want.Version, want.SignedIn = e.version, e.signIn != (SignIn{})
		wantRecord(t, in, e.kind, e.hash, day0, want)
		present.add(e.rec.List)
		if e.signIn != (SignIn{}) {
			wantSignIn(t, in, e.rec.ConnectionID, e.signIn)
		}
	}
	if n := present.in(instanceBytes(t, dir)); n < len(present)*9/10 {
		t.Errorf("found %d of %d pieces of the stored lists", n, len(present))
	}
	var check string
	if err := in.db.QueryRowContext(ctx, `PRAGMA integrity_check`).Scan(&check); err != nil || check != "ok" {
		t.Errorf("integrity_check: %q, %v", check, err)
	}
}

// TestReplacedContentAfterCrash: a server that stops between the change and emptying the WAL leaves
// old lists in it and in the file; the next start removes them.
func TestReplacedContentAfterCrash(t *testing.T) {
	ctx, dir := t.Context(), t.TempDir()
	in := openTestInstance(t, dir)
	hash, rec := addRecord(t, in, MyBoards, day0)
	// Without emptyWAL: the second list is in the WAL only, and the first one still in the file.
	second := randomRecord(t, MyBoards, 5500)
	for _, list := range []string{second.List, "bmV3"} {
		if _, err := in.db.ExecContext(ctx, `UPDATE my_boards SET list = ? WHERE auth_hash = ?`, list, hash); err != nil {
			t.Fatal(err)
		}
	}
	crashed := t.TempDir()
	for _, name := range []string{"instance.db", "instance.db-wal"} {
		b, err := os.ReadFile(filepath.Join(dir, name))
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(crashed, name), b, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	old := fragments{}
	for _, r := range []Record{rec, second} {
		one := fragments{}
		one.add(r.List)
		if one.in(instanceBytes(t, crashed)) == 0 {
			t.Fatal("the copy does not hold the old lists, so this test shows nothing")
		}
		old.add(r.List)
	}
	in = openTestInstance(t, crashed)
	if n := old.in(instanceBytes(t, crashed)); n != 0 {
		t.Errorf("%d pieces of the old lists after the next start", n)
	}
	wantRecord(t, in, MyBoards, hash, day0, Record{List: "bmV3", Version: 1})
}

// TestInstanceGivesSpaceBack: the file shrinks when records are deleted, and the store counts it.
func TestInstanceGivesSpaceBack(t *testing.T) {
	ctx, dir := t.Context(), t.TempDir()
	st, err := Open(dir, slog.New(slog.DiscardHandler))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = st.Close() }()
	in := openTestInstance(t, dir)
	total := func() int64 {
		t.Helper()
		n, err := st.TotalSize(ctx)
		if err != nil {
			t.Fatal(err)
		}
		return n
	}
	empty := total()
	var hashes []string
	for range 20 {
		hash := randomHash(t)
		if err := in.CreateRecord(ctx, MyBoards, hash, Record{List: randomText(t, 100_000)}, day0); err != nil {
			t.Fatal(err)
		}
		hashes = append(hashes, hash)
	}
	if n := total() - empty; n < 2_000_000 {
		t.Errorf("20 lists of 100 KB took %d bytes of the total", n)
	}
	for _, hash := range hashes {
		if err := in.DeleteRecord(ctx, MyBoards, hash, 0, day0); err != nil {
			t.Fatal(err)
		}
	}
	if n := total() - empty; n > 100_000 {
		t.Errorf("%d bytes are still used after the lists were deleted", n)
	}
}

// TestInstanceHoldsNoDetails: the file has no readable time, and its columns are the ones the
// specification names.
func TestInstanceHoldsNoDetails(t *testing.T) {
	ctx, dir := t.Context(), t.TempDir()
	in := openTestInstance(t, dir)
	addRecord(t, in, AIConnections, day0)
	hash, _ := addRecord(t, in, MyBoards, day0)
	if err := in.DeleteRecord(ctx, MyBoards, hash, 0, day0); err != nil {
		t.Fatal(err)
	}
	addRecord(t, in, MyBoards, day0)
	raw := instanceBytes(t, dir)
	for _, text := range []string{fmt.Sprint(int64(day0)), fmt.Sprint(int64(day0) / 1000), "2026-12-23"} {
		if bytes.Contains(raw, []byte(text)) {
			t.Errorf("the file holds the time %q", text)
		}
	}
	for table, want := range map[string]string{
		"ai_connections": "auth_hash connection_id token_hash version changed_day last_used_day pad wrapped mine list signin_key signin_step",
		"my_boards":      "auth_hash version seen_day pad list",
		"retired_codes":  "auth_hash day",
	} {
		var got string
		if err := in.db.QueryRowContext(ctx, `SELECT group_concat(name, ' ') FROM pragma_table_info(?)`, table).Scan(&got); err != nil || got != want {
			t.Errorf("columns of %s: %q, %v; want %q", table, got, err, want)
		}
		if err := in.db.QueryRowContext(ctx, `SELECT rowid FROM `+table).Scan(new(int64)); err == nil {
			t.Errorf("%s has row ids, which show the order of the records", table)
		}
	}
	for _, column := range []string{"changed_day FROM ai_connections", "seen_day FROM my_boards", "day FROM retired_codes"} {
		var got int64
		if err := in.db.QueryRowContext(ctx, `SELECT `+column).Scan(&got); err != nil || got != 20810 {
			t.Errorf("%s: %d, %v; want 20810, the days until 2026-12-23", column, got, err)
		}
	}
	info, err := os.Stat(filepath.Join(dir, "instance.db"))
	if err != nil {
		t.Fatal(err)
	}
	if runtime.GOOS != "windows" && info.Mode().Perm() != 0o600 { // Windows has no such modes
		t.Errorf("file mode %v, want 0600", info.Mode())
	}
}

// TestInstanceUnusableFile: a damaged or newer file is refused with an error that says which, and is
// left as it is.
func TestInstanceUnusableFile(t *testing.T) {
	good := t.TempDir()
	in := openTestInstance(t, good)
	addRecord(t, in, MyBoards, day0)
	if err := in.Close(); err != nil {
		t.Fatal(err)
	}
	valid := instanceBytes(t, good)
	withSQL := func(stmt string) func(string) []byte {
		return func(path string) []byte {
			if stmt != `CREATE TABLE notes (a)` {
				if err := os.WriteFile(path, valid, 0o600); err != nil {
					t.Fatal(err)
				}
			}
			db, err := sql.Open("sqlite", path)
			if err != nil {
				t.Fatal(err)
			}
			if _, err := db.Exec(stmt); err != nil {
				t.Fatal(err)
			}
			if err := db.Close(); err != nil {
				t.Fatal(err)
			}
			b, err := os.ReadFile(path)
			if err != nil {
				t.Fatal(err)
			}
			return b
		}
	}
	// A file of version 1 whose first page of a table has noise in it.
	oldWithNoise := func(table string) func(string) []byte {
		return func(path string) []byte {
			oldInstance(t, filepath.Dir(path))
			db, err := sql.Open("sqlite", path)
			if err != nil {
				t.Fatal(err)
			}
			var page int
			if err := db.QueryRow(`SELECT rootpage FROM sqlite_schema WHERE name = ?`, table).Scan(&page); err != nil {
				t.Fatal(err)
			}
			if err := db.Close(); err != nil {
				t.Fatal(err)
			}
			b, err := os.ReadFile(path)
			if err != nil {
				t.Fatal(err)
			}
			copy(b[(page-1)*4096:], bytes.Repeat([]byte{0xa5}, 4096))
			return b
		}
	}
	bytesOf := func(b []byte) func(string) []byte { return func(string) []byte { return b } }
	for name, c := range map[string]struct {
		file func(path string) []byte
		want error
	}{
		"no database":      {bytesOf(bytes.Repeat([]byte("hello "), 2000)), ErrInstanceDamaged},
		"short text":       {bytesOf([]byte("hello")), ErrInstanceDamaged},
		"cut off":          {bytesOf(valid[:4096*2]), ErrInstanceDamaged},
		"pages with noise": {bytesOf(append(slices.Clone(valid[:4096]), bytes.Repeat([]byte{0xa5}, len(valid)-4096)...)), ErrInstanceDamaged},
		"missing table":    {withSQL(`DROP TABLE my_boards`), ErrInstanceDamaged},
		"another database": {withSQL(`CREATE TABLE notes (a)`), ErrInstanceDamaged},
		"newer version":    {withSQL(`PRAGMA user_version = 3`), ErrInstanceNewer},
		"negative version": {withSQL(`PRAGMA user_version = -1`), ErrInstanceDamaged},
		"version 1, AI":    {oldWithNoise("ai_connections"), ErrInstanceDamaged},
		"version 1, lists": {oldWithNoise("my_boards"), ErrInstanceDamaged},
	} {
		t.Run(name, func(t *testing.T) {
			dir := t.TempDir()
			path := filepath.Join(dir, "instance.db")
			before := c.file(path)
			if err := os.WriteFile(path, before, 0o600); err != nil {
				t.Fatal(err)
			}
			in, err := OpenInstance(t.Context(), dir, 100, day0, slog.New(slog.DiscardHandler))
			if err == nil {
				_ = in.Close()
				t.Fatal("opened, want an error")
			}
			if !errors.Is(err, c.want) {
				t.Errorf("error %v, want %v", err, c.want)
			}
			if after, err := os.ReadFile(path); err != nil || !bytes.Equal(after, before) {
				t.Errorf("the file was changed (%v)", err)
			}
		})
	}
}

// TestInstanceUnfinishedFile: an empty file, as a server leaves it that stopped while it was made,
// gets its tables.
func TestInstanceUnfinishedFile(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "instance.db"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	addRecord(t, openTestInstance(t, dir), MyBoards, day0)
}

// TestInstanceDamagedWhileOpen: damage met by a request is an error of that request.
func TestInstanceDamagedWhileOpen(t *testing.T) {
	ctx := t.Context()
	in := openTestInstance(t, t.TempDir())
	hash, _ := addRecord(t, in, MyBoards, day0)
	if _, err := in.db.ExecContext(ctx, `PRAGMA writable_schema = ON; UPDATE sqlite_schema SET rootpage = 99999 WHERE name = 'my_boards';
		PRAGMA writable_schema = RESET`); err != nil {
		t.Fatal(err)
	}
	wantRecordErr(t, in, MyBoards, hash, day0, ErrInstanceDamaged)
	if _, err := in.ReplaceList(ctx, MyBoards, hash, 1, "bGlzdA", day0); !errors.Is(err, ErrInstanceDamaged) {
		t.Errorf("ReplaceList: %v, want ErrInstanceDamaged", err)
	}
}

func TestInstanceOpenErrors(t *testing.T) {
	log := slog.New(slog.DiscardHandler)
	if _, err := OpenInstance(t.Context(), filepath.Join(t.TempDir(), "missing"), 1, day0, log); err == nil {
		t.Error("without the data directory: nil error")
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := OpenInstance(ctx, t.TempDir(), 1, day0, log); err == nil {
		t.Error("with a cancelled context: nil error")
	}
}

func TestClosedInstance(t *testing.T) {
	ctx := t.Context()
	in := openTestInstance(t, t.TempDir())
	hash, rec := addRecord(t, in, AIConnections, day0)
	if err := in.Close(); err != nil {
		t.Fatal(err)
	}
	for name, call := range map[string]func() error{
		"Close":        in.Close,
		"CreateRecord": func() error { return in.CreateRecord(ctx, AIConnections, hash, rec, day0) },
		"CheckRecord":  func() error { _, err := in.CheckRecord(ctx, AIConnections, hash, day0); return err },
		"Record":       func() error { _, err := in.Record(ctx, AIConnections, hash, day0); return err },
		"OpenList":     func() error { _, _, _, err := in.OpenList(ctx, hash, 10, day0); return err },
		"ListPiece":    func() error { _, err := in.ListPiece(ctx, hash, 1, 0, 10); return err },
		"AIConnection": func() error { _, err := in.AIConnection(ctx, rec.TokenHash, day0); return err },
		"SignedInConnection": func() error {
			_, _, err := in.SignedInConnection(ctx, rec.ConnectionID, day0)
			return err
		},
		"ChangeSignIn":    func() error { return in.ChangeSignIn(ctx, rec.ConnectionID, day0, nil) },
		"UseAIConnection": func() error { _, err := in.UseAIConnection(ctx, rec.TokenHash, day0); return err },
		"ReplaceList":     func() error { _, err := in.ReplaceList(ctx, AIConnections, hash, 1, "l", day0); return err },
		"DeleteRecord":    func() error { return in.DeleteRecord(ctx, AIConnections, hash, 0, day0) },
		"DeleteExpired":   func() error { _, err := in.DeleteExpired(ctx, day0); return err },
	} {
		if err := call(); !errors.Is(err, ErrClosed) {
			t.Errorf("%s: %v, want ErrClosed", name, err)
		}
	}
}

// TestRecordCancelledRequest: a request whose client is gone changes nothing, and one whose client
// leaves after the change still empties the WAL.
func TestRecordCancelledRequest(t *testing.T) {
	dir := t.TempDir()
	in := openTestInstance(t, dir)
	hash, rec := addRecord(t, in, MyBoards, day0)
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := in.ReplaceList(ctx, MyBoards, hash, 1, "bGlzdA", day0); !errors.Is(err, context.Canceled) {
		t.Errorf("cancelled change: %v, want context.Canceled", err)
	}
	wantRecord(t, in, MyBoards, hash, day0, stored(rec))
	in.emptyWAL(ctx)
	if info, err := os.Stat(filepath.Join(dir, "instance.db-wal")); err != nil || info.Size() != 0 {
		t.Errorf("WAL after emptyWAL with a cancelled context: %v, %v; want 0 bytes", info, err)
	}
}

func TestRecordLogValue(t *testing.T) {
	var logged bytes.Buffer
	rec := randomRecord(t, AIConnections, 100)
	slog.New(slog.NewTextHandler(io.Writer(&logged), nil)).Info("x", "record", rec)
	if !strings.Contains(logged.String(), "[redacted]") || strings.Contains(logged.String(), rec.List) {
		t.Errorf("logged: %s", &logged)
	}
}
