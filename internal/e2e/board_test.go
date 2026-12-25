package e2e

import (
	"encoding/json"
	"fmt"
	"slices"
	"testing"

	"github.com/VidGuiCode/kanished/internal/ailist"
	"github.com/VidGuiCode/kanished/internal/crypto"
	"github.com/VidGuiCode/kanished/internal/events"
)

// fields is a JSON object: the body of a request, the data of an event or the arguments of a tool.
type fields = map[string]any

const (
	ana     = "memberAna01"
	anaName = "Ana Example"
)

// board is a room as the browser of its owner has it: the key and all three links.
type board struct {
	in    *instance
	id    string
	name  string
	key   crypto.Key
	links map[string][]byte // access secret by role
}

// newBoard creates a room as a browser does: with the default columns, and Ana as its first member.
func newBoard(t *testing.T, in *instance, name string) *board {
	t.Helper()
	b := &board{in: in, name: name, key: newKey(t), links: map[string][]byte{}}
	hashes := map[string]string{}
	for _, role := range []string{"view", "edit", "owner"} {
		b.links[role] = newSecret(t)
		hashes[role] = crypto.HashSecret(b.links[role])
		in.hide("the "+role+" link", b.links[role])
	}
	in.hide("a room key", b.key[:])
	in.hideText(name, anaName)
	var room struct{ RoomID string }
	in.send(t, "POST", "/api/v1/rooms", "", fields{"secretHashes": hashes}).into(t, 201, &room)
	b.id = room.RoomID
	b.post(t, events.TypeRoomCreated, ana, fields{"name": name, "columns": []fields{
		{"columnId": "columnTodo1", "title": "To do", "done": false},
		{"columnId": "columnDoing", "title": "Doing", "done": false},
		{"columnId": "columnDone1", "title": "Done", "done": true},
	}})
	b.post(t, events.TypeMemberJoined, ana, fields{"memberId": ana, "name": anaName, "kind": "human"})
	return b
}

func newKey(t *testing.T) crypto.Key {
	t.Helper()
	k, err := crypto.NewKey()
	if err != nil {
		t.Fatal(err)
	}
	return k
}

func newSecret(t *testing.T) []byte {
	t.Helper()
	s, err := crypto.NewSecret()
	if err != nil {
		t.Fatal(err)
	}
	return s
}

func (b *board) path(rest string) string { return "/api/v1/rooms/" + b.id + rest }

// as is the bearer value of a link.
func (b *board) as(role string) string { return crypto.B64U(b.links[role]) }

// event seals one event, in the form in which a client sends it.
func (b *board) event(t *testing.T, typ, by string, data fields) fields {
	t.Helper()
	raw, err := json.Marshal(data)
	if err != nil {
		t.Fatal(err)
	}
	blob, err := events.Encrypt(b.key, b.id, events.Payload{V: 1, Type: typ, By: by, At: 1795770000000, Data: raw})
	if err != nil {
		t.Fatal(err)
	}
	return fields{"id": newID(t, 16), "blob": blob}
}

// post stores one event as the owner's browser does.
func (b *board) post(t *testing.T, typ, by string, data fields) {
	t.Helper()
	b.in.send(t, "POST", b.path("/events"), b.as("owner"), b.event(t, typ, by, data)).into(t, 201, nil)
}

// token makes an API token and announces it as a member, as the page for tokens does. Everybody with an
// edit link makes local tokens, and only the owner opens a board to a web AI app.
func (b *board) token(t *testing.T, kind, rights, name string) crypto.Token {
	t.Helper()
	tok := crypto.Token{Kind: kind, URL: b.in.proxyURL, RoomID: b.id, Secret: newSecret(t), Key: b.key}
	b.in.bearers.Store("Bearer "+crypto.B64U(tok.Secret), nil)
	text, err := json.Marshal(map[string]string{"name": name})
	if err != nil {
		t.Fatal(err)
	}
	nameBlob, err := crypto.Seal(b.key, b.id, crypto.PurposeTokenName, text)
	if err != nil {
		t.Fatal(err)
	}
	var made struct{ TokenID string }
	b.in.send(t, "POST", b.path("/tokens"), b.as(map[string]string{"local": "edit", "web": "owner"}[kind]),
		fields{"secretHash": crypto.HashSecret(tok.Secret), "kind": kind, "rights": rights, "nameBlob": nameBlob}).into(t, 201, &made)
	tok.TokenID = made.TokenID
	b.in.hide("the secret of a token", tok.Secret)
	b.in.hide("a token string", []byte(tok.String()[len("kan_local_"):]))
	b.in.hideText(name)
	b.post(t, events.TypeMemberJoined, "tok_"+tok.TokenID, fields{"memberId": "tok_" + tok.TokenID, "name": name, "kind": "agent"})
	return tok
}

// listedToken is a token as the page for tokens lists it.
type listedToken struct {
	TokenID, Kind, Rights, NameBlob string
	CreatedAt                       int64
	LastUsedAt                      *int64
}

func (b *board) tokens(t *testing.T) []listedToken {
	t.Helper()
	var list struct{ Tokens []listedToken }
	b.in.send(t, "GET", b.path("/tokens"), b.as("owner"), nil).into(t, 200, &list)
	return list.Tokens
}

// entry is a board in the list of an AI connection.
func (b *board) entry(tok crypto.Token) ailist.Board {
	return ailist.Board{RoomID: b.id, TokenID: tok.TokenID, Secret: tok.Secret, Key: b.key, Name: b.name}
}

func (b *board) revoke(t *testing.T, tok crypto.Token) {
	t.Helper()
	b.in.send(t, "DELETE", b.path("/tokens/"+tok.TokenID), b.as("edit"), nil).into(t, 204, nil)
}

// stored is one event as it lies on the server, and what the room key makes of it.
type stored struct {
	events.Envelope
	events.Payload
}

// log reads all events with the view link.
func (b *board) log(t *testing.T) []stored {
	t.Helper()
	var all []stored
	for {
		var page struct {
			Events  []events.Envelope
			LastSeq int64
		}
		b.in.send(t, "GET", b.path(fmt.Sprintf("/events?after=%d", len(all))), b.as("view"), nil).into(t, 200, &page)
		for _, env := range page.Events {
			if env.Seq != int64(len(all)+1) {
				t.Fatalf("event %d stands after %d events", env.Seq, len(all))
			}
			p, err := events.Decrypt(b.key, b.id, env)
			if err != nil {
				t.Fatalf("event %d: %v", env.Seq, err)
			}
			all = append(all, stored{env, p})
		}
		if int64(len(all)) == page.LastSeq {
			return all
		}
		if len(page.Events) == 0 {
			t.Fatalf("%d events of %d", len(all), page.LastSeq)
		}
	}
}

// state is the board that a browser shows after these events.
func state(log []stored) *events.State {
	st := events.NewState(events.Limits{MaxCardsPerRoom: 1000, MaxColumnsPerBoard: 20})
	for _, e := range log {
		st.Apply(e.Envelope, e.Payload)
	}
	return st
}

// view is what a person sees of a board. The tests write the expected one by hand.
type view struct {
	Name    string
	Members []string            // "name (kind)", sorted
	Labels  []string            // "name (colour)", sorted
	Columns map[string][]string // card ids by column title, in board order
	Cards   map[string]*card
	Ignored int
}

type card struct {
	Title, Description string
	Column             string
	Archived           bool
	Priority           string
	Start, Due         string // "": no date
	Assignees          []string
	Labels             []string // names, sorted
	Checklist          []string // "[x] text"
	Comments           []string // "member: text"
	BlockedBy          []string
	CreatedBy          string
}

func (b *board) view(t *testing.T) *view {
	t.Helper()
	st := state(b.log(t))
	v := &view{Name: st.Name, Columns: map[string][]string{}, Cards: map[string]*card{}, Ignored: st.Ignored}
	for _, m := range st.Members {
		v.Members = append(v.Members, m.Name+" ("+m.Kind+")")
	}
	for _, l := range st.Labels {
		v.Labels = append(v.Labels, l.Name+" ("+l.Color+")")
	}
	slices.Sort(v.Members)
	slices.Sort(v.Labels)
	titles := map[string]string{}
	for _, c := range st.Columns {
		titles[c.ColumnID], v.Columns[c.Title] = c.Title, c.Cards
	}
	date := func(d *string) string {
		if d == nil {
			return ""
		}
		return *d
	}
	for id, c := range st.Cards {
		out := &card{Title: c.Title, Description: c.Description, Column: titles[c.ColumnID], Archived: c.Archived, Priority: c.Priority,
			Start: date(c.StartDate), Due: date(c.DueDate), Assignees: c.Assignees, BlockedBy: c.BlockedBy, CreatedBy: c.CreatedBy}
		for _, l := range c.Labels {
			out.Labels = append(out.Labels, st.Labels[l].Name)
		}
		slices.Sort(out.Labels)
		for _, it := range c.Checklist {
			out.Checklist = append(out.Checklist, map[bool]string{false: "[ ] ", true: "[x] "}[it.Done]+it.Text)
		}
		for _, cm := range c.Comments {
			out.Comments = append(out.Comments, cm.By+": "+cm.Text)
		}
		v.Cards[id] = out
	}
	return v
}

// wantView reads the board back and compares all of it, so that a change nobody asked for shows too.
func (b *board) wantView(t *testing.T, step string, want *view) {
	t.Helper()
	if got, want := asText(t, b.view(t)), asText(t, want); got != want {
		t.Fatalf("%s: the board is\n%s\nwant\n%s", step, got, want)
	}
}

// asText writes a view as JSON, where an empty list and none are the same.
func asText(t *testing.T, v *view) string {
	t.Helper()
	c := *v
	c.Columns, c.Cards = map[string][]string{}, map[string]*card{}
	for title, ids := range v.Columns {
		c.Columns[title] = append([]string{}, ids...)
	}
	for id, one := range v.Cards {
		d := *one
		for _, list := range []*[]string{&d.Assignees, &d.Labels, &d.Checklist, &d.Comments, &d.BlockedBy} {
			*list = append([]string{}, *list...)
		}
		c.Cards[id] = &d
	}
	text, err := json.MarshalIndent(c, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	return string(text)
}
