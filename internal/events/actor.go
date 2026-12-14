package events

import "strings"

// tokenMemberPrefix starts the member id of an API token: "tok_" + the 11-character token id
// (PROTOCOL.md §1).
const tokenMemberPrefix = "tok_"

// tokenOfBy returns the 11-character token id of a by value "tok_<id>", or "" when by is not a
// token member id. A person's 11-character id never matches (wrong length).
func tokenOfBy(by string) string {
	if !tokenIDRe.MatchString(by) {
		return ""
	}
	return by[len(tokenMemberPrefix):]
}

// tokenOfActor returns the 11-character token id of an actor "token:<id>", or "" for any other
// actor (a link actor, or "token:" with a wrong id).
func tokenOfActor(actor string) string {
	id, ok := strings.CutPrefix(actor, ActorTokenPrefix)
	if !ok || !shortIDRe.MatchString(id) {
		return ""
	}
	return id
}

// actorAllowed reports whether the payload's author matches the server-assigned actor
// (PROTOCOL.md §4.5 rule 18, OQ-20). B1: a by "tok_X" counts only under the actor "token:X",
// except the creator's browser announcing the token (member.joined for that same id from
// link:edit or link:owner). B2: under the actor "token:X" only the by "tok_X" counts.
// The payload has passed Validate.
func actorAllowed(env Envelope, p Payload) bool {
	byTok := tokenOfBy(p.By)
	actorTok := tokenOfActor(env.Actor)
	if byTok != "" && byTok != actorTok && !tokenAnnouncement(env, p) {
		return false
	}
	if actorTok != "" && p.By != tokenMemberPrefix+actorTok {
		return false
	}
	return true
}

// tokenAnnouncement is the B1 exception: a member.joined whose memberId equals by, posted under
// link:edit or link:owner.
func tokenAnnouncement(env Envelope, p Payload) bool {
	if p.Type != TypeMemberJoined || (env.Actor != ActorLinkEdit && env.Actor != ActorLinkOwner) {
		return false
	}
	var d struct {
		MemberID string `json:"memberId"`
	}
	if err := decodeData(p.Data, &d); err != nil {
		return false
	}
	return d.MemberID == p.By
}
