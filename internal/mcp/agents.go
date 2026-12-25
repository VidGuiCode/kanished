package mcp

import (
	"fmt"
	"slices"
	"strings"

	"github.com/VidGuiCode/kanished/internal/events"
)

// revokedMark stands behind the name of an agent whose token was revoked, as in the browser.
const revokedMark = " (revoked)"

// RevokedAgents returns the member ids of the agents whose token is not among the active ones: it was
// revoked, or its time is over. The board itself does not say so (PROTOCOL.md §9.1). A token is made
// before its member joins, so st must not be newer than active: else a new agent is taken for a
// revoked one. active nil: not known, and nobody is marked.
func RevokedAgents(st *events.State, active []string) map[string]bool {
	if active == nil {
		return nil
	}
	var gone map[string]bool
	for id := range st.Members {
		if tok, ok := strings.CutPrefix(id, "tok_"); ok && !slices.Contains(active, tok) {
			if gone == nil {
				gone = map[string]bool{}
			}
			gone[id] = true
		}
	}
	return gone
}

// markOfMember is what stands behind a member's name.
func markOfMember(gone map[string]bool, id string) string {
	if gone[id] {
		return revokedMark
	}
	return ""
}

// living returns the ids that do not belong to a revoked agent, in the same order.
func living(ids []string, gone map[string]bool) []string {
	return slices.DeleteFunc(slices.Clone(ids), func(id string) bool { return gone[id] })
}

// membersMeant returns the ids a member reference can mean (P3-05 step 5): one for "me", "ai"/"@ai" and
// an exact member id, else those of every member with the name (ignoring case, a leading "@" removed),
// also as the tools show it. name is the name that was looked for, "" for the first three.
func (t *Tools) membersMeant(st *events.State, ref string) (ids []string, name string) {
	r := cleanID(ref)
	switch {
	case r == "me":
		return []string{t.id.MemberID()}, ""
	case r == "ai" || r == "@ai":
		return []string{"ai"}, ""
	}
	if _, ok := st.Members[r]; ok {
		return []string{r}, ""
	}
	name = strings.TrimPrefix(strings.TrimSpace(ref), "@")
	if ids = membersNamed(st, name); len(ids) == 0 {
		ids = membersNamed(st, unescapeInline(name))
	}
	if plain, marked := strings.CutSuffix(name, revokedMark); marked && len(ids) == 0 {
		// Copied with its mark: only revoked agents are meant.
		gone := t.rc.Revoked()
		for _, id := range membersNamed(st, unescapeInline(plain)) {
			if gone[id] {
				ids = append(ids, id)
			}
		}
	}
	return ids, name
}

// resolveMember finds the member a card is to be assigned to. A name means the living member that has it;
// a revoked agent can do no work and is refused. self reports that the reference was "me".
func (t *Tools) resolveMember(st *events.State, ref string) (id string, self bool, err error) {
	gone := t.rc.Revoked()
	ids, name := t.membersMeant(st, ref)
	switch alive := living(ids, gone); {
	case len(alive) == 1:
		return alive[0], cleanID(ref) == "me", nil
	case len(alive) > 1:
		return "", false, errMemberAmbiguous(name, alive, gone)
	case len(ids) > 0:
		return "", false, errMemberRevoked(st, ids[0], gone)
	}
	return "", false, errMemberNotFound(st, name, gone)
}

// resolveAssigned finds the member to take off a card. Members that are assigned to it come first: of
// two agents with one name, the revoked one is meant when only that one is on the card.
func (t *Tools) resolveAssigned(st *events.State, card *events.Card, ref string) (string, error) {
	gone := t.rc.Revoked()
	ids, name := t.membersMeant(st, ref)
	alive := living(ids, gone)
	if len(alive) > 1 {
		return "", errMemberAmbiguous(name, ids, gone)
	}
	on := slices.DeleteFunc(slices.Clone(ids), func(id string) bool { return !containsID(card.Assignees, id) })
	switch {
	case len(ids) == 0:
		return "", errMemberNotFound(st, name, gone)
	case len(alive) == 1 && (len(on) == 0 || containsID(on, alive[0])):
		return alive[0], nil
	case len(on) > 1:
		return "", errMemberAmbiguous(name, on, gone)
	case len(on) == 1:
		return on[0], nil
	}
	return ids[0], nil // a revoked agent that is not on the card: there is nothing to take off
}

// membersNamed returns the ids of the members with the name, as columnsTitled does it.
func membersNamed(st *events.State, name string) []string {
	var ids []string
	for _, mid := range sortedKeys(st.Members) {
		if sameName(st.Members[mid].Name, name) {
			ids = append(ids, mid)
		}
	}
	return ids
}

// assignable lists who can be assigned, for an error: every member but the revoked agents.
func assignable(st *events.State, gone map[string]bool) string {
	ids := living(sortedMembers(st, gone), gone)
	list := joinItems(errorItems, ", ", len(ids), func(i int) string {
		return fmt.Sprintf("%s (`%s`)", listed(st.Members[ids[i]].Name), ids[i])
	})
	if list != "" {
		list += ", "
	}
	return list + "any agent (`ai`)"
}

func errMemberNotFound(st *events.State, name string, gone map[string]bool) error {
	return toolErrorf("Member %q not found. Members: %s.", name, assignable(st, gone))
}

func errMemberAmbiguous(name string, ids []string, gone map[string]bool) error {
	return toolErrorf("More than one member is named %q; use a member id: %s.", name,
		joinItems(errorItems, ", ", len(ids), func(i int) string { return ids[i] + markOfMember(gone, ids[i]) }))
}

func errMemberRevoked(st *events.State, id string, gone map[string]bool) error {
	return toolErrorf("%s (`%s`) is a revoked agent: it has no access to this board any more and can do no work. "+
		"Assign someone else: %s.", inline(memberName(st, id)), id, assignable(st, gone))
}

// leftCard is an open card of an earlier agent.
type leftCard struct{ cardID, memberID string }

// cardsLeftBehind returns the open cards, in board order, that a revoked agent with the caller's name
// still has and next_task does not offer. An agent whose access was closed and opened again is a new
// member of the board, so these can be its own.
func cardsLeftBehind(st *events.State, me string, gone map[string]bool) []leftCard {
	self, ok := st.Members[me]
	if !ok {
		return nil
	}
	var left []leftCard
	for _, col := range st.Columns {
		if col.Done {
			continue
		}
		for _, cid := range col.Cards {
			c, ok := st.Cards[cid]
			if !ok || c.Archived || containsID(c.Assignees, me) || containsID(c.Assignees, "ai") {
				continue
			}
			for _, a := range c.Assignees {
				if m, ok := st.Members[a]; ok && gone[a] && sameName(m.Name, self.Name) {
					left = append(left, leftCard{cid, a})
					break
				}
			}
		}
	}
	return left
}

// leftBehindNote tells the agent about the cards of cardsLeftBehind, or is "". Another person's agent
// can have had the same name, so a person decides.
func (t *Tools) leftBehindNote(st *events.State) string {
	left := cardsLeftBehind(st, t.id.MemberID(), t.rc.Revoked())
	if len(left) == 0 {
		return ""
	}
	how := `Tell the person and offer to take them over; after a yes, use assign_card with add ["me"] and remove the old agent's id.`
	if !t.id.CanEdit() {
		how = "Tell the person: this token is read-only, so a person has to assign them again."
	}
	verb := "are"
	if len(left) == 1 {
		verb = "is"
	}
	return fmt.Sprintf("%s %s still assigned to a revoked agent with your name, perhaps you before your access was opened again: %s. %s",
		plural(len(left), "open card"), verb, joinItems(errorItems, ", ", len(left), func(i int) string {
			return fmt.Sprintf("`%s` %s (assigned to `%s`)", left[i].cardID, listed(st.Cards[left[i].cardID].Title), left[i].memberID)
		}), how)
}
