package mcp

import (
	"context"
	"errors"
	"fmt"
	"strings"

	"github.com/VidGuiCode/kanished/internal/events"
)

// AssignCardInput is the input of assign_card.
type AssignCardInput struct {
	CardID string   `json:"cardId" jsonschema:"the card id, as shown by get_board"`
	Add    []string `json:"add,omitempty" jsonschema:"members to assign: member ids, names, \"me\" or \"ai\""`
	Remove []string `json:"remove,omitempty" jsonschema:"members to unassign: member ids, names, \"me\" or \"ai\""`
}

// SetLabelsInput is the input of set_labels.
type SetLabelsInput struct {
	CardID string   `json:"cardId" jsonschema:"the card id, as shown by get_board"`
	Labels []string `json:"labels" jsonschema:"the exact list of label names; an empty list removes all labels"`
}

// UpdateChecklistInput is the input of update_checklist.
type UpdateChecklistInput struct {
	CardID  string   `json:"cardId" jsonschema:"the card id, as shown by get_board"`
	Add     []string `json:"add,omitempty" jsonschema:"texts of new checklist items"`
	Check   []string `json:"check,omitempty" jsonschema:"item ids to tick"`
	Uncheck []string `json:"uncheck,omitempty" jsonschema:"item ids to untick"`
	Remove  []string `json:"remove,omitempty" jsonschema:"item ids to delete"`
}

// AddCommentInput is the input of add_comment.
type AddCommentInput struct {
	CardID string `json:"cardId" jsonschema:"the card id, as shown by get_board"`
	Text   string `json:"text" jsonschema:"the comment in Markdown (1-5000 characters)"`
}

// DependencyInput is the input of add_dependency and remove_dependency.
type DependencyInput struct {
	CardID    string `json:"cardId" jsonschema:"the card that is blocked"`
	BlockedBy string `json:"blockedBy" jsonschema:"the card that blocks it"`
}

// AssignCard answers assign_card.
func (t *Tools) AssignCard(ctx context.Context, in AssignCardInput) (string, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	st, err := t.editState(ctx, &in.CardID)
	if err != nil {
		return "", err
	}
	cid, card, err := findCard(st, in.CardID)
	if err != nil {
		return "", err
	}
	if len(in.Add) == 0 && len(in.Remove) == 0 {
		return "", &ToolError{Msg: "Give members to add or remove."}
	}
	if err := t.checkCount(len(in.Add)+len(in.Remove), "members"); err != nil {
		return "", err
	}
	final := append([]string(nil), card.Assignees...)
	var adds, removes []string
	self := false
	for _, ref := range in.Add {
		id, isMe, err := t.resolveMember(st, ref)
		if err != nil {
			return "", err
		}
		self = self || isMe
		if !containsID(final, id) {
			final = append(final, id)
			adds = append(adds, id)
		}
	}
	for _, ref := range in.Remove {
		id, err := t.resolveAssigned(st, card, ref)
		if err != nil {
			return "", err
		}
		if containsID(card.Assignees, id) && !containsID(removes, id) && !containsID(adds, id) {
			removes = append(removes, id)
			final = removeString(final, id)
		}
	}
	note := archivedNote(card)
	s := &steps{}
	joined := false
	if self && t.needsSelfJoin(st) {
		if err := t.ensureSelfMember(ctx, st); err != nil {
			return "", err
		}
		joined, s.done = true, joinedDone
	}
	total := len(adds) + len(removes)
	for i, id := range adds {
		if _, err := t.post(ctx, events.TypeCardAssigned, events.CardAssigned{CardID: cid, MemberID: id}); err != nil {
			return "", s.fail(fmt.Sprintf("assigning %s", id), err)
		}
		s.done = fmt.Sprintf("Made %d of %d assignment changes to card %s", i+1, total, cid)
	}
	for i, id := range removes {
		if _, err := t.post(ctx, events.TypeCardUnassigned, events.CardUnassigned{CardID: cid, MemberID: id}); err != nil {
			return "", s.fail(fmt.Sprintf("unassigning %s", id), err)
		}
		s.done = fmt.Sprintf("Made %d of %d assignment changes to card %s", len(adds)+i+1, total, cid)
	}
	answer := page{max: t.maxText(), gone: t.rc.Revoked()}
	names := answer.items(", ", len(final), func(i int) string {
		if joined && final[i] == t.id.MemberID() {
			return "Agent"
		}
		return answer.listedMember(st, final[i])
	})
	text := fmt.Sprintf("Card %s is now assigned to: %s.", cid, orNone(names, "nobody"))
	if joined {
		text += selfJoinNote
	}
	return text + note, nil
}

// removeString returns ids without id.
func removeString(ids []string, id string) []string {
	out := ids[:0:0]
	for _, x := range ids {
		if x != id {
			out = append(out, x)
		}
	}
	return out
}

// labelPick is one wanted label: an existing id, or a new label to create.
type labelPick struct {
	id   string
	name string
	new  bool
}

// matchLabel finds the label for a name: the one with exactly this name by the room's own rule
// (events.LabelKey), else the only one that differs just in the case of other letters.
func matchLabel(st *events.State, name string) (string, bool) {
	if lid, ok := matchLabelName(st, name); ok {
		return lid, true
	}
	// An agent may copy the name as get_board prints it.
	if copied := fromListed(name); copied != name {
		if lid, ok := matchLabelName(st, copied); ok {
			return lid, true
		}
	}
	if plain := unescapeInline(name); plain != name {
		return matchLabelName(st, plain)
	}
	return "", false
}

// matchLabelName is matchLabel for the name, which is on one line, as it is. A stored name can hold a
// line break: the agent only sees the space in its place, so the label that is shown so is meant.
func matchLabelName(st *events.State, name string) (string, bool) {
	key := events.LabelKey(name)
	var shown, folded []string
	for _, lid := range sortedKeys(st.Labels) {
		have := st.Labels[lid].Name
		switch line := oneLine(have); {
		case events.LabelKey(have) == key:
			return lid, true
		case events.LabelKey(line) == key:
			shown = append(shown, lid)
		case strings.EqualFold(line, name):
			folded = append(folded, lid)
		}
	}
	if len(shown) > 0 { // several of them look the same: any of them is right
		return shown[0], true
	}
	if len(folded) == 1 {
		return folded[0], true
	}
	return "", false
}

// pickLabels matches existing labels, checks the names of new ones (1-40 after trimming, counted
// without the escapes of the output) and drops names that mean the same label. New labels get a
// fresh id.
func pickLabels(st *events.State, names []string) ([]labelPick, error) {
	var out []labelPick
	newKeys := map[string]bool{}
	for _, raw := range names {
		sent := events.TrimASCII(oneLine(raw))
		if lid, ok := matchLabel(st, sent); ok {
			if !pickHas(out, lid) {
				out = append(out, labelPick{id: lid, name: st.Labels[lid].Name})
			}
			continue
		}
		name, err := checkText("label name", fromListed(sent), events.MaxLabelName, true)
		if err != nil {
			return nil, err
		}
		key := events.LabelKey(name)
		if newKeys[key] {
			continue
		}
		newKeys[key] = true
		id, err := newRandomID()
		if err != nil {
			return nil, err
		}
		out = append(out, labelPick{id: id, name: name, new: true})
	}
	return out, nil
}

// createLabel posts label.created for a new label and returns its id. When someone else created a
// label with this name at the same moment, the event has no effect and that label's id is returned.
func (t *Tools) createLabel(ctx context.Context, p labelPick) (string, error) {
	_, err := t.post(ctx, events.TypeLabelCreated, events.LabelCreated{LabelID: p.id, Name: p.name, Color: "gray"})
	if !errors.Is(err, ErrNotApplied) {
		return p.id, err
	}
	st, lerr := t.rc.Load(ctx)
	if lerr != nil {
		return "", clientError(lerr, t.log)
	}
	if lid, ok := matchLabel(st, p.name); ok {
		return lid, nil
	}
	return "", err
}

// applyLabels creates the new labels (gray), removes the card's labels that are not wanted and
// adds the wanted ones it does not have. current is the card's label list (nil for a new card).
// ok runs after each posted event (may be nil). On a failure it returns what failed.
func (t *Tools) applyLabels(ctx context.Context, cardID string, picks []labelPick, current []string, ok func()) (string, error) {
	done := func() {
		if ok != nil {
			ok()
		}
	}
	for i, p := range picks {
		if p.new {
			id, err := t.createLabel(ctx, p)
			if err != nil {
				return "creating label " + p.id, err
			}
			picks[i].id = id
			done()
		}
	}
	for _, lid := range current {
		if !pickHas(picks, lid) {
			if _, err := t.post(ctx, events.TypeCardUnlabeled, events.CardUnlabeled{CardID: cardID, LabelID: lid}); err != nil {
				return "removing label " + lid, err
			}
			done()
		}
	}
	for _, p := range picks {
		if !containsID(current, p.id) {
			if _, err := t.post(ctx, events.TypeCardLabeled, events.CardLabeled{CardID: cardID, LabelID: p.id}); err != nil {
				return "adding label " + p.id, err
			}
			done()
		}
	}
	return "", nil
}

// pickHas reports whether the picks hold the label id.
func pickHas(picks []labelPick, lid string) bool {
	for _, p := range picks {
		if p.id == lid {
			return true
		}
	}
	return false
}

// SetLabels answers set_labels.
func (t *Tools) SetLabels(ctx context.Context, in SetLabelsInput) (string, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	st, err := t.editState(ctx, &in.CardID)
	if err != nil {
		return "", err
	}
	cid, card, err := findCard(st, in.CardID)
	if err != nil {
		return "", err
	}
	if err := t.checkCount(len(in.Labels), "labels"); err != nil {
		return "", err
	}
	picks, err := pickLabels(st, in.Labels)
	if err != nil {
		return "", err
	}
	current := append([]string(nil), card.Labels...)
	var names []string
	for _, lid := range current {
		for _, p := range picks {
			if p.id == lid {
				names = append(names, listed(p.name))
			}
		}
	}
	if n := len(current) - len(names); t.web && n > webRemovals {
		return "", toolErrorf("Card %s would lose %d labels, and at most %d can be removed at once. A person can do it in Kanished.", cid, n, webRemovals)
	}
	for _, p := range picks {
		if !containsID(current, p.id) {
			names = append(names, listed(p.name))
		}
	}
	note := archivedNote(card)
	s := &steps{}
	n := 0
	ok := func() { n++; s.done = fmt.Sprintf("Made %s to card %s", plural(n, "label change"), cid) }
	if what, err := t.applyLabels(ctx, cid, picks, current, ok); err != nil {
		return "", s.fail(what, err)
	}
	return fmt.Sprintf("Labels of card %s: %s.", cid, orNone(strings.Join(names, ", "), "none")) + note, nil
}

// UpdateChecklist answers update_checklist.
func (t *Tools) UpdateChecklist(ctx context.Context, in UpdateChecklistInput) (string, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	st, err := t.editState(ctx, &in.CardID)
	if err != nil {
		return "", err
	}
	cid, card, err := findCard(st, in.CardID)
	if err != nil {
		return "", err
	}
	if len(in.Add)+len(in.Check)+len(in.Uncheck)+len(in.Remove) == 0 {
		return "", &ToolError{Msg: "Give items to add, check, uncheck or remove."}
	}
	if err := t.checkCount(len(in.Add)+len(in.Check)+len(in.Uncheck)+len(in.Remove), "checklist changes"); err != nil {
		return "", err
	}
	plan, err := planChecklist(card, cid, in)
	if err != nil {
		return "", err
	}
	// The counts come from the loaded card before anything is posted: Load's state may change
	// under the tool once events are appended (RoomClient contract).
	done, total := plan.result(card)
	note := archivedNote(card)
	if err := t.runChecklist(ctx, cid, card, plan); err != nil {
		return "", err
	}
	ids := ""
	if len(plan.addIDs) > 0 {
		ids = " (" + strings.Join(plan.addIDs, ", ") + ")"
	}
	return fmt.Sprintf("Checklist of card %s: added %d%s, checked %d, unchecked %d, removed %d. Now %d/%d done.",
		cid, len(plan.addIDs), ids, len(plan.check), len(plan.uncheck), len(plan.remove), done, total) + note, nil
}

// checklistPlan is a checked update_checklist call.
type checklistPlan struct {
	addTexts, addIDs       []string
	check, uncheck, remove []string
}

// planChecklist checks every text and id before anything is posted.
func planChecklist(card *events.Card, cid string, in UpdateChecklistInput) (*checklistPlan, error) {
	p := &checklistPlan{}
	for _, raw := range in.Add {
		text, err := checkText("checklist item", oneLine(fromInline(raw)), events.MaxChecklist, true)
		if err != nil {
			return nil, err
		}
		id, err := newRandomID()
		if err != nil {
			return nil, err
		}
		p.addTexts, p.addIDs = append(p.addTexts, text), append(p.addIDs, id)
	}
	seen := map[string]bool{}
	for _, list := range []struct {
		in  []string
		out *[]string
	}{{in.Check, &p.check}, {in.Uncheck, &p.uncheck}, {in.Remove, &p.remove}} {
		mine := map[string]bool{}
		for _, raw := range list.in {
			id := cleanID(raw)
			if !hasItem(card, id) {
				return nil, toolErrorf("Checklist item %s not found on card %s.", id, cid)
			}
			if mine[id] {
				continue
			}
			if seen[id] {
				return nil, toolErrorf("Checklist item %s is listed twice.", id)
			}
			mine[id], seen[id] = true, true
			*list.out = append(*list.out, id)
		}
	}
	return p, nil
}

// hasItem reports whether the card has the checklist item.
func hasItem(card *events.Card, id string) bool {
	for _, it := range card.Checklist {
		if it.ItemID == id {
			return true
		}
	}
	return false
}

// result is done/total after the plan.
func (p *checklistPlan) result(card *events.Card) (int, int) {
	done, total := 0, len(p.addIDs)
	for _, it := range card.Checklist {
		if containsID(p.remove, it.ItemID) {
			continue
		}
		total++
		d := it.Done
		if containsID(p.check, it.ItemID) {
			d = true
		}
		if containsID(p.uncheck, it.ItemID) {
			d = false
		}
		if d {
			done++
		}
	}
	return done, total
}

// runChecklist posts the plan: adds (chained after the last existing item), checks, unchecks,
// removes.
func (t *Tools) runChecklist(ctx context.Context, cid string, card *events.Card, p *checklistPlan) error {
	var after *string
	if n := len(card.Checklist); n > 0 {
		last := card.Checklist[n-1].ItemID
		after = &last
	}
	s := &steps{}
	total := len(p.addIDs) + len(p.check) + len(p.uncheck) + len(p.remove)
	n := 0
	ok := func() { n++; s.done = fmt.Sprintf("Made %d of %d checklist changes to card %s", n, total, cid) }
	for i, id := range p.addIDs {
		if _, err := t.post(ctx, events.TypeChecklistAdded, events.ChecklistAdded{CardID: cid, ItemID: id, Text: p.addTexts[i], After: after}); err != nil {
			return s.fail("adding item "+id, err)
		}
		next := id
		after = &next
		ok()
	}
	yes, no := true, false
	for _, id := range p.check {
		if _, err := t.post(ctx, events.TypeChecklistUpdated, events.ChecklistUpdated{CardID: cid, ItemID: id, Done: &yes}); err != nil {
			return s.fail("checking item "+id, err)
		}
		ok()
	}
	for _, id := range p.uncheck {
		if _, err := t.post(ctx, events.TypeChecklistUpdated, events.ChecklistUpdated{CardID: cid, ItemID: id, Done: &no}); err != nil {
			return s.fail("unchecking item "+id, err)
		}
		ok()
	}
	for _, id := range p.remove {
		if _, err := t.post(ctx, events.TypeChecklistDeleted, events.ChecklistDeleted{CardID: cid, ItemID: id}); err != nil {
			return s.fail("removing item "+id, err)
		}
		ok()
	}
	return nil
}

// AddComment answers add_comment.
func (t *Tools) AddComment(ctx context.Context, in AddCommentInput) (string, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	st, err := t.editState(ctx, &in.CardID)
	if err != nil {
		return "", err
	}
	cid, card, err := findCard(st, in.CardID)
	if err != nil {
		return "", err
	}
	if in.Text == "" {
		return "", errMissing("text")
	}
	if _, err := checkText("text", in.Text, events.MaxComment, true); err != nil {
		return "", err
	}
	commentID, err := newRandomID()
	if err != nil {
		return "", err
	}
	note := archivedNote(card)
	// Comments are stored unchanged (PROTOCOL.md §4.3 "Trimming"): the text is sent as written.
	if _, err := t.post(ctx, events.TypeCommentAdded, events.CommentAdded{CardID: cid, CommentID: commentID, Text: in.Text}); err != nil {
		return "", err
	}
	return fmt.Sprintf("Added comment %s to card %s.", commentID, cid) + note, nil
}

// AddDependency answers add_dependency.
func (t *Tools) AddDependency(ctx context.Context, in DependencyInput) (string, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	st, err := t.editState(ctx, &in.CardID)
	if err != nil {
		return "", err
	}
	cid, card, err := findCard(st, in.CardID)
	if err != nil {
		return "", err
	}
	if cleanID(in.BlockedBy) == "" {
		return "", errMissing("blockedBy")
	}
	bid, blocker, err := findCard(st, in.BlockedBy)
	if err != nil {
		return "", err
	}
	switch {
	case bid == cid:
		return "", &ToolError{Msg: "A card cannot block itself."}
	case containsID(card.BlockedBy, bid):
		return "", toolErrorf("Card %s is already blocked by %s.", cid, bid)
	case st.WouldCreateCycle(cid, bid):
		return "", toolErrorf("That would create a cycle: %s already depends on %s.", bid, cid)
	}
	text := fmt.Sprintf("Card %s is now blocked by %s.", cid, bid)
	switch {
	case blocker.Archived:
		text = fmt.Sprintf("Card %s now lists %s as a blocker, but %s is archived, so it does not block now.", cid, bid, bid)
	case !blocksNow(st, bid):
		text = fmt.Sprintf("Card %s now lists %s as a blocker, but %s is in a done column, so it does not block now.", cid, bid, bid)
	}
	text += archivedNote(card)
	if _, err := t.post(ctx, events.TypeDependencyAdded, events.DependencyAdded{CardID: cid, BlockedBy: bid}); err != nil {
		return "", err
	}
	return text, nil
}

// RemoveDependency answers remove_dependency. The blocker may be a deleted card.
func (t *Tools) RemoveDependency(ctx context.Context, in DependencyInput) (string, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	st, err := t.editState(ctx, &in.CardID)
	if err != nil {
		return "", err
	}
	cid, card, err := findCard(st, in.CardID)
	if err != nil {
		return "", err
	}
	bid := cleanID(in.BlockedBy)
	if bid == "" {
		return "", errMissing("blockedBy")
	}
	if !containsID(card.BlockedBy, bid) {
		return "", toolErrorf("Card %s is not blocked by %s.", cid, bid)
	}
	note := archivedNote(card)
	if _, err := t.post(ctx, events.TypeDependencyRemoved, events.DependencyRemoved{CardID: cid, BlockedBy: bid}); err != nil {
		return "", err
	}
	return fmt.Sprintf("Card %s is no longer blocked by %s.", cid, bid) + note, nil
}
