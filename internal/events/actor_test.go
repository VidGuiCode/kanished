package events

import (
	"encoding/json"
	"testing"
)

// TestActorAllowed checks the token authorship rule (PROTOCOL.md §4.5 rule 18, OQ-20) on its
// own and through Apply: an event the rule refuses is counted in Ignored and changes nothing else.
func TestActorAllowed(t *testing.T) {
	const (
		tokA      = "tok_AAAAAAAAAAA"
		tokB      = "tok_BBBBBBBBBBB"
		actorTokA = ActorTokenPrefix + "AAAAAAAAAAA"
		card      = `{"cardId":"card0000001","columnId":"colTodo0001","title":"One","after":null}`
		joinA     = `{"memberId":"tok_AAAAAAAAAAA","name":"Agent A","kind":"agent"}`
		joinB     = `{"memberId":"tok_BBBBBBBBBBB","name":"Agent B","kind":"agent"}`
	)
	cases := []struct {
		name, actor, typ, by, data string
		want                       bool
	}{
		{"forged token by from link:edit", ActorLinkEdit, TypeCardCreated, tokA, card, false},
		{"forged token by from link:owner", ActorLinkOwner, TypeCardCreated, tokA, card, false},
		{"forged token by from link:view", ActorLinkView, TypeCardCreated, tokA, card, false},
		{"token with a person's by", actorTokA, TypeCardCreated, ana, card, false},
		{"token with another token's by", actorTokA, TypeCardCreated, tokB, card, false},
		{"announcement from link:edit", ActorLinkEdit, TypeMemberJoined, tokA, joinA, true},
		{"announcement from link:owner", ActorLinkOwner, TypeMemberJoined, tokA, joinA, true},
		{"announcement from link:view refused", ActorLinkView, TypeMemberJoined, tokA, joinA, false},
		{"announcement with another memberId refused", ActorLinkEdit, TypeMemberJoined, tokA, joinB, false},
		{"announcement by a person", ActorLinkEdit, TypeMemberJoined, ana, joinA, true},
		{"token acts as itself", actorTokA, TypeCardCreated, tokA, card, true},
		{"token joins itself", actorTokA, TypeMemberJoined, tokA, joinA, true},
		{"token posts member.joined for another token (its own by)", actorTokA, TypeMemberJoined, tokA, joinB, true},
		{"person under a link", ActorLinkEdit, TypeCardCreated, ana, card, true},
		{"11-character id starting with tok_ is a person", ActorLinkEdit, TypeCardCreated, "tok_AAAAAAA", card, true},
		{"token: actor with a 10-character id is no token", "token:AAAAAAAAAA", TypeCardCreated, ana, card, true},
		{"token: actor with a 12-character id is no token", "token:AAAAAAAAAAAA", TypeCardCreated, ana, card, true},
		{"token: actor with a wrong length cannot vouch for tok_", "token:AAAAAAAAAA", TypeCardCreated, tokA, card, false},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			p := Payload{V: 1, Type: c.typ, By: c.by, At: 1, Data: json.RawMessage(c.data)}
			env := Envelope{Seq: 2, ID: "evt0000000000000000002", Actor: c.actor, TS: 1795770002000}
			if got := actorAllowed(env, p); got != c.want {
				t.Fatalf("actorAllowed = %v, want %v", got, c.want)
			}
			// Through Apply on a fresh room: refused means ignored and no audit entry.
			st := NewState(Limits{})
			room := Payload{V: 1, Type: TypeRoomCreated, By: ana, At: 1,
				Data: json.RawMessage(`{"name":"R","columns":[{"columnId":"colTodo0001","title":"To do","done":false}]}`)}
			if !st.Apply(Envelope{Seq: 1, ID: "evt0000000000000000001", Actor: ActorLinkOwner, TS: 1795770001000}, room) {
				t.Fatal("room.created was ignored")
			}
			applied := st.Apply(env, p)
			// A token posting member.joined for another id: the rule allows it (by is the actor's own
			// token id); who may post member.joined is out of scope (P3-13), so it applies.
			if applied != c.want {
				t.Fatalf("Apply = %v, want %v (ignored %d)", applied, c.want, st.Ignored)
			}
			wantIgnored, wantAudit := 0, 2
			if !c.want {
				wantIgnored, wantAudit = 1, 1
			}
			if st.Ignored != wantIgnored || len(st.Audit) != wantAudit {
				t.Fatalf("ignored %d audit %d, want %d and %d", st.Ignored, len(st.Audit), wantIgnored, wantAudit)
			}
		})
	}
}

// TestTokenOfByAndActor checks the two id parsers at their edges.
func TestTokenOfByAndActor(t *testing.T) {
	if got := tokenOfBy("tok_AAAAAAAAAAA"); got != "AAAAAAAAAAA" {
		t.Errorf("tokenOfBy = %q", got)
	}
	for _, by := range []string{"", "tok_AAAAAAA", "tok_AAAAAAAAAAAA", "TOK_AAAAAAAAAAA", "memberAna01", "tok_AAAAAAAAAA!"} {
		if got := tokenOfBy(by); got != "" {
			t.Errorf("tokenOfBy(%q) = %q, want empty", by, got)
		}
	}
	if got := tokenOfActor("token:AAAAAAAAAAA"); got != "AAAAAAAAAAA" {
		t.Errorf("tokenOfActor = %q", got)
	}
	for _, a := range []string{"", "token:", "token:AAAAAAAAAA", "token:AAAAAAAAAAAA", "token:AAAAAAAAAA!", "link:edit", "Token:AAAAAAAAAAA"} {
		if got := tokenOfActor(a); got != "" {
			t.Errorf("tokenOfActor(%q) = %q, want empty", a, got)
		}
	}
}
