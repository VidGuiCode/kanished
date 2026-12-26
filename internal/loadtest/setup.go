package loadtest

import (
	"bytes"
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"os/exec"
	"strings"
	"sync"
	"time"

	"github.com/VidGuiCode/kanished/internal/ailist"
	"github.com/VidGuiCode/kanished/internal/bridge"
	"github.com/VidGuiCode/kanished/internal/crypto"
	"github.com/VidGuiCode/kanished/internal/events"
)

const (
	// maxRooms is how many new AI connections a server takes from one address in a day: every room gets one.
	maxRooms = 10
	// roomsAtOnce is how many rooms Setup makes at the same time.
	roomsAtOnce = 4
	// batchSize is the most events of one batch request (PROTOCOL.md §6.1).
	batchSize = 500
	// patience is how long one request or one tool call may take.
	patience = 60 * time.Second

	// DefaultRate is a load that one processor carries. More calls than it can answer end in errors and say
	// little about the speed.
	DefaultRate = 60

	roomsPath = "/api/v1/rooms"
	memberID  = "loadtest_01"
)

// Config is one run of the load test.
type Config struct {
	URL               string        // origin of the server
	Rooms, Cards      int           // 1–10 rooms, and the cards in each
	Subscribers       int           // open streams in each probed room
	Rate              float64       // /mcp calls offered per second
	Duration, Warmup  time.Duration // calls of the warm-up are not counted
	Concurrency       int           // the most /mcp calls that are open at once
	Program           string        // the kanished program to start as the bridge; empty: no bridge
	BridgeConcurrency int           // callers of each bridge
	HTTP              *http.Client  // nil: a client that never uses a proxy
}

func (c Config) check() error {
	switch {
	case c.Rooms < 1 || c.Rooms > maxRooms:
		return fmt.Errorf("the number of rooms must be 1 to %d", maxRooms)
	case c.Cards < 1 || c.Subscribers < 1 || c.Concurrency < 1:
		return errors.New("cards, subscribers and concurrency must be at least 1")
	case !(c.Rate > 0) || c.Rate > 1e6 || c.Duration <= 0 || c.Warmup < 0:
		return errors.New("the rate and the duration must be above 0")
	case c.Program != "" && c.BridgeConcurrency < 1:
		return errors.New("the bridge needs at least 1 caller")
	}
	if c.Program != "" {
		// Now, and not after everything else was measured.
		if _, err := exec.LookPath(c.Program); err != nil {
			return fmt.Errorf("the bridge cannot be started: %w", err)
		}
	}
	return nil
}

func (c Config) client() *http.Client {
	if c.HTTP != nil {
		return c.HTTP
	}
	return &http.Client{Transport: &http.Transport{}}
}

// Room is a room that Setup made.
type Room struct {
	ID                 string
	Key                crypto.Key
	Edit               []byte         // the secret of the edit link
	Local              crypto.Token   // for the bridge
	AI                 crypto.AIToken // for /mcp: the token of an AI connection with only this room
	CardIDs, ColumnIDs []string
	LastSeq            int64
	Snapshot           bool // Setup stored a snapshot
}

// LogValue keeps the value out of every log line.
func (Room) LogValue() slog.Value { return slog.StringValue("[redacted]") }

// Setup makes the rooms as browsers do. The last of several rooms gets no snapshot, like a room that only
// agents use: the server has to write the first one. An error names the step and the answer of the server,
// never a token.
func Setup(ctx context.Context, cfg Config) ([]Room, error) {
	if err := cfg.check(); err != nil {
		return nil, err
	}
	ctx, cancel := context.WithCancelCause(ctx)
	defer cancel(nil)
	rooms := make([]Room, cfg.Rooms)
	places := make(chan struct{}, roomsAtOnce)
	var wg sync.WaitGroup
	for i := range rooms {
		wg.Go(func() {
			places <- struct{}{}
			defer func() { <-places }()
			if ctx.Err() != nil {
				return
			}
			b := builder{api: api{cfg.URL, cfg.client()}, cards: cfg.Cards}
			if err := b.build(ctx, cfg.Rooms == 1 || i < cfg.Rooms-1); err != nil {
				cancel(fmt.Errorf("room %d: %w", i+1, err)) // the first error counts
				return
			}
			rooms[i] = b.room
		})
	}
	wg.Wait()
	if ctx.Err() != nil {
		return nil, context.Cause(ctx)
	}
	return rooms, nil
}

// api sends requests to the HTTP API.
type api struct {
	origin string
	client *http.Client
}

type object = map[string]any

// call sends one request and reads the answer into out when it is not nil. step names it in the error.
func (a api) call(ctx context.Context, step, method, path string, secret []byte, body, out any) error {
	ctx, cancel := context.WithTimeout(ctx, patience)
	defer cancel()
	var text io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			return fmt.Errorf("%s: %w", step, err)
		}
		text = bytes.NewReader(b)
	}
	req, err := http.NewRequestWithContext(ctx, method, a.origin+path, text)
	if err != nil {
		return fmt.Errorf("%s: %w", step, err)
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if secret != nil {
		req.Header.Set("Authorization", "Bearer "+crypto.B64U(secret))
	}
	res, err := a.client.Do(req)
	if err != nil {
		return fmt.Errorf("%s: %w", step, err)
	}
	defer res.Body.Close()
	if res.StatusCode < 200 || res.StatusCode > 299 {
		return fmt.Errorf("%s: %w", step, refusal(res))
	}
	if out == nil {
		_, err = io.Copy(io.Discard, res.Body) // so that the connection can be used again
	} else {
		err = json.NewDecoder(res.Body).Decode(out)
	}
	if err != nil {
		return fmt.Errorf("%s: read the answer: %w", step, err)
	}
	return nil
}

// refusal is the error of an answer that is not 2xx. The code of the server says which limit it was.
func refusal(res *http.Response) error {
	var e struct{ Error struct{ Code string } }
	_ = json.NewDecoder(io.LimitReader(res.Body, 64<<10)).Decode(&e) // without a code the status is enough
	return fmt.Errorf("status %d (%s)", res.StatusCode, cmp.Or(e.Error.Code, "no code"))
}

// builder makes one room.
type builder struct {
	api   api
	cards int
	room  Room
	owner []byte
	log   []object // events that are not sent yet
}

// build makes the room: the board, its two tokens, the snapshot and the AI connection.
func (b *builder) build(ctx context.Context, snapshot bool) error {
	if err := b.create(ctx); err != nil {
		return err
	}
	if err := b.addBoard(); err != nil {
		return err
	}
	web, err := b.token(ctx, "web", b.owner)
	if err != nil {
		return err
	}
	if b.room.Local, err = b.token(ctx, "local", b.room.Edit); err != nil {
		return err
	}
	if err := b.send(ctx); err != nil {
		return err
	}
	if err := b.finish(ctx, snapshot); err != nil {
		return err
	}
	return b.connect(ctx, web)
}

func (b *builder) path(rest string) string { return roomsPath + "/" + b.room.ID + rest }

func (b *builder) create(ctx context.Context) error {
	var err error
	if b.room.Key, err = crypto.NewKey(); err != nil {
		return err
	}
	view, err := crypto.NewSecret()
	if err != nil {
		return err
	}
	if b.room.Edit, err = crypto.NewSecret(); err != nil {
		return err
	}
	if b.owner, err = crypto.NewSecret(); err != nil {
		return err
	}
	var made struct{ RoomID string }
	hashes := map[string]string{"view": crypto.HashSecret(view), "edit": crypto.HashSecret(b.room.Edit), "owner": crypto.HashSecret(b.owner)}
	if err := b.api.call(ctx, "create the room", http.MethodPost, roomsPath, nil, object{"secretHashes": hashes}, &made); err != nil {
		return err
	}
	b.room.ID = made.RoomID
	return nil
}

// add seals one event for the next send.
func (b *builder) add(typ, by string, data any) error {
	blob, err := sealEvent(b.room, typ, by, data)
	if err != nil {
		return err
	}
	id, err := crypto.NewID(16)
	if err != nil {
		return err
	}
	b.log = append(b.log, object{"id": id, "blob": blob})
	return nil
}

func sealEvent(r Room, typ, by string, data any) (blob string, err error) {
	raw, err := json.Marshal(data)
	if err != nil {
		return "", fmt.Errorf("%s: %w", typ, err)
	}
	return events.Encrypt(r.Key, r.ID, events.Payload{V: 1, Type: typ, By: by, At: time.Now().UnixMilli(), Data: raw})
}

// addBoard makes the events of a board that is in use: every card has a description.
func (b *builder) addBoard() error {
	ids := make([]string, 3+b.cards)
	for i := range ids {
		var err error
		if ids[i], err = crypto.NewID(8); err != nil {
			return err
		}
	}
	b.room.ColumnIDs, b.room.CardIDs = ids[:3], ids[3:]
	columns := make([]events.RoomColumn, 3)
	for i, title := range []string{"To do", "Doing", "Done"} {
		columns[i] = events.RoomColumn{ColumnID: ids[i], Title: title, Done: i == 2}
	}
	if err := errors.Join(
		b.add(events.TypeRoomCreated, memberID, events.RoomCreated{Name: "Load test", Columns: columns}),
		b.add(events.TypeMemberJoined, memberID, events.MemberJoined{MemberID: memberID, Name: "load", Kind: "human"}),
	); err != nil {
		return err
	}
	for i, id := range b.room.CardIDs {
		text := fmt.Sprintf("Card %d of the load test. ", i+1)
		text += strings.Repeat("x", 200-len(text))
		if err := errors.Join(
			b.add(events.TypeCardCreated, memberID, events.CardCreated{CardID: id, ColumnID: ids[i%3], Title: fmt.Sprintf("Load test card %d", i+1)}),
			b.add(events.TypeCardUpdated, memberID, events.CardUpdated{CardID: id, Description: &text}),
		); err != nil {
			return err
		}
	}
	return nil
}

// send stores the events. A batch is much faster than one request for each event and stores the same.
func (b *builder) send(ctx context.Context) error {
	for len(b.log) > 0 {
		n := min(len(b.log), batchSize)
		if err := b.api.call(ctx, "store events", http.MethodPost, b.path("/events/batch"), b.room.Edit, object{"events": b.log[:n]}, nil); err != nil {
			return err
		}
		b.log = b.log[n:]
	}
	return nil
}

// token makes an API token to edit, and the event that says so on the board.
func (b *builder) token(ctx context.Context, kind string, link []byte) (crypto.Token, error) {
	tok := crypto.Token{Kind: kind, URL: b.api.origin, RoomID: b.room.ID, Key: b.room.Key}
	var err error
	if tok.Secret, err = crypto.NewSecret(); err != nil {
		return tok, err
	}
	name := "Load test " + kind
	text, err := json.Marshal(map[string]string{"name": name})
	if err != nil {
		return tok, err
	}
	blob, err := crypto.Seal(b.room.Key, b.room.ID, crypto.PurposeTokenName, text)
	if err != nil {
		return tok, err
	}
	var made struct{ TokenID string }
	body := object{"secretHash": crypto.HashSecret(tok.Secret), "kind": kind, "rights": "edit", "nameBlob": blob}
	if err := b.api.call(ctx, "create a token", http.MethodPost, b.path("/tokens"), link, body, &made); err != nil {
		return tok, err
	}
	tok.TokenID = made.TokenID
	agent := "tok_" + tok.TokenID
	return tok, b.add(events.TypeMemberJoined, agent, events.MemberJoined{MemberID: agent, Name: name, Kind: "agent"})
}

// finish reads the board back as the bridge does, and stores its snapshot.
func (b *builder) finish(ctx context.Context, snapshot bool) error {
	room, err := bridge.New(b.room.Local, bridge.Options{HTTPClient: b.api.client})
	if err != nil {
		return err
	}
	st, err := room.Load(ctx)
	if err != nil {
		return fmt.Errorf("read the board: %w", err)
	}
	if len(st.Cards) != b.cards {
		return fmt.Errorf("the board has %d cards, want %d", len(st.Cards), b.cards)
	}
	if b.room.LastSeq = st.LastSeq; !snapshot {
		return nil
	}
	plain, err := st.CanonicalJSON()
	if err != nil {
		return fmt.Errorf("snapshot: %w", err)
	}
	blob, err := crypto.Seal(b.room.Key, b.room.ID, crypto.PurposeSnapshot, plain)
	if err != nil {
		return fmt.Errorf("snapshot: %w", err)
	}
	b.room.Snapshot = true
	return b.api.call(ctx, "store the snapshot", http.MethodPut, b.path("/snapshot"), b.room.Edit,
		object{"upToSeq": st.LastSeq, "blob": blob, "formatVersion": events.FormatVersion}, nil)
}

// connect makes an AI connection that opens only this room (PROTOCOL.md §9.2).
func (b *builder) connect(ctx context.Context, web crypto.Token) error {
	body, auth, err := b.connection(web)
	if err != nil {
		return fmt.Errorf("the AI connection: %w", err)
	}
	return b.api.call(ctx, "create the AI connection", http.MethodPost, "/api/v1/ai-connection", auth, body, nil)
}

func (b *builder) connection(web crypto.Token) (body object, auth []byte, err error) {
	var manage crypto.ManageSecret
	secret, err := crypto.NewSecret()
	if err != nil {
		return nil, nil, err
	}
	copy(manage[:], secret)
	if auth, err = manage.Auth(); err != nil {
		return nil, nil, err
	}
	ownerKey, err := manage.OwnerKey()
	if err != nil {
		return nil, nil, err
	}
	if b.room.AI, err = crypto.NewAIToken(); err != nil {
		return nil, nil, err
	}
	wrapKey, err := b.room.AI.WrapKey()
	if err != nil {
		return nil, nil, err
	}
	listKey, err := crypto.NewKey()
	if err != nil {
		return nil, nil, err
	}
	id, err := crypto.NewID(16)
	if err != nil {
		return nil, nil, err
	}
	wrapped, err1 := crypto.SealListKey(wrapKey, id, crypto.PurposeAIKey, listKey)
	mine, err2 := crypto.SealListKey(ownerKey, id, crypto.PurposeAIOwnerKey, listKey)
	list, err3 := ailist.Seal(listKey, id, ailist.List{Boards: []ailist.Board{
		{RoomID: web.RoomID, TokenID: web.TokenID, Secret: web.Secret, Key: web.Key, Name: "Load test"}}})
	return object{"connectionId": id, "tokenHash": b.room.AI.Hash(), "wrapped": wrapped, "mine": mine, "list": list,
		"room": b.room.ID, "roomSecret": crypto.B64U(b.owner)}, auth, errors.Join(err1, err2, err3)
}
