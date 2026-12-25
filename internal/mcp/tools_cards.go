package mcp

import (
	"context"
	"fmt"
	"strings"

	"github.com/VidGuiCode/kanished/internal/events"
)

// CreateCardInput is the input of create_card.
type CreateCardInput struct {
	Title       string   `json:"title" jsonschema:"the card title (1-200 characters)"`
	Column      string   `json:"column" jsonschema:"the column id or the exact column title"`
	Description *string  `json:"description,omitempty" jsonschema:"the card description in Markdown"`
	Priority    *string  `json:"priority,omitempty" jsonschema:"none, low, medium, high or urgent"`
	Assignees   []string `json:"assignees,omitempty" jsonschema:"member ids or names, \"me\" or \"ai\" (any agent)"`
	Labels      []string `json:"labels,omitempty" jsonschema:"label names; missing labels are created in gray"`
	StartDate   *string  `json:"startDate,omitempty" jsonschema:"start date, YYYY-MM-DD"`
	DueDate     *string  `json:"dueDate,omitempty" jsonschema:"due date, YYYY-MM-DD"`
}

// MoveCardInput is the input of move_card.
type MoveCardInput struct {
	CardID   string `json:"cardId" jsonschema:"the card id, as shown by get_board"`
	Column   string `json:"column" jsonschema:"the target column id or the exact column title"`
	Position string `json:"position,omitempty" jsonschema:"top, bottom (default) or after:<cardId>"`
}

// UpdateCardInput is the input of update_card.
type UpdateCardInput struct {
	CardID      string  `json:"cardId" jsonschema:"the card id, as shown by get_board"`
	Title       *string `json:"title,omitempty" jsonschema:"the new title (1-200 characters)"`
	Description *string `json:"description,omitempty" jsonschema:"the new description in Markdown"`
}

// SetPriorityInput is the input of set_priority.
type SetPriorityInput struct {
	CardID   string `json:"cardId" jsonschema:"the card id, as shown by get_board"`
	Priority string `json:"priority" jsonschema:"none, low, medium, high or urgent"`
}

// SetDatesInput is the input of set_dates. A date that is absent stays as it is; null clears it.
type SetDatesInput struct {
	CardID    string             `json:"cardId" jsonschema:"the card id, as shown by get_board"`
	StartDate events.Opt[string] `json:"startDate,omitzero"`
	DueDate   events.Opt[string] `json:"dueDate,omitzero"`
}

// ArchiveCardInput is the input of archive_card.
type ArchiveCardInput struct {
	CardID  string `json:"cardId" jsonschema:"the card id, as shown by get_board"`
	Restore bool   `json:"restore,omitempty" jsonschema:"true restores an archived card"`
}

// DeleteCardInput is the input of delete_card.
type DeleteCardInput struct {
	CardID string `json:"cardId" jsonschema:"the card id, as shown by get_board"`
}

// editState starts a write tool: the edit right first, then the required card id, then Load.
func (t *Tools) editState(ctx context.Context, cardID *string) (*events.State, error) {
	if err := t.requireEdit(); err != nil {
		return nil, err
	}
	if cardID != nil && cleanID(*cardID) == "" {
		return nil, errMissing("cardId")
	}
	st, err := t.rc.Load(ctx)
	if err != nil {
		return nil, clientError(err, t.log)
	}
	return st, nil
}

// checkCardLimit uses the current room info even if the bridge started its
// incremental loader before the operator changed the limit. The count only
// needs the card map. Do not modify the loader's shared state.
func (t *Tools) checkCardLimit(st *events.State) error {
	if l := t.rc.Limits(); l.MaxCardsPerRoom > 0 && l.MaxCardsPerRoom != st.Limits().MaxCardsPerRoom {
		view := events.NewState(l)
		view.Cards = st.Cards
		st = view
	}
	if err := st.CanCreateCard(); err != nil {
		return toolErrorf("Card limit reached (%d/%d) for this room, archived cards included. "+
			"Agents cannot make room: a person must delete cards for good in the web app.", st.CardCount(), st.Limits().MaxCardsPerRoom)
	}
	return nil
}

// sizeCheckID stands for a card id, which always has 11 characters, before the card has one.
const sizeCheckID = "AAAAAAAAAAA"

// createPlan is everything create_card checked before it posts.
type createPlan struct {
	title, colID, colTitle string
	after                  *string // the last card of the column when the plan was made
	update                 *events.CardUpdated
	assignees              []string
	self                   bool
	labels                 []labelPick
}

// CreateCard answers create_card.
func (t *Tools) CreateCard(ctx context.Context, in CreateCardInput) (string, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	st, err := t.editState(ctx, nil)
	if err != nil {
		return "", err
	}
	plan, err := t.planCreate(st, in)
	if err != nil {
		return "", err
	}
	return t.runCreate(ctx, st, plan)
}

// planCreate runs every check of create_card, in the order of P3-05 step 3.
func (t *Tools) planCreate(st *events.State, in CreateCardInput) (*createPlan, error) {
	if in.Title == "" {
		return nil, errMissing("title")
	}
	title, err := checkText("title", oneLine(fromInline(in.Title)), events.MaxCardTitle, true)
	if err != nil {
		return nil, err
	}
	if strings.TrimSpace(in.Column) == "" {
		return nil, errMissing("column")
	}
	colID, err := findColumn(st, in.Column)
	if err != nil {
		return nil, err
	}
	if err := t.checkCardLimit(st); err != nil {
		return nil, err
	}
	col := columnOf(st, colID)
	if err := columnFull(st, col); err != nil {
		return nil, err
	}
	if err := t.checkCount(len(in.Assignees), "assignees"); err != nil {
		return nil, err
	}
	if err := t.checkCount(len(in.Labels), "labels"); err != nil {
		return nil, err
	}
	plan := &createPlan{title: title, colID: colID, colTitle: oneLine(col.Title), after: lastCardID(col, "")}
	if plan.update, err = t.createUpdate(in); err != nil {
		return nil, err
	}
	for _, ref := range in.Assignees {
		id, self, err := t.resolveMember(st, ref)
		if err != nil {
			return nil, err
		}
		plan.self = plan.self || self
		if !containsID(plan.assignees, id) {
			plan.assignees = append(plan.assignees, id)
		}
	}
	if plan.labels, err = pickLabels(st, in.Labels); err != nil {
		return nil, err
	}
	return plan, nil
}

// createUpdate checks the optional fields of create_card and returns the card.updated data, or
// nil when none is given. It also checks that the event fits, so that no card is created whose
// description is refused afterwards.
func (t *Tools) createUpdate(in CreateCardInput) (*events.CardUpdated, error) {
	u := &events.CardUpdated{}
	set := false
	if in.Description != nil {
		if _, err := checkText("description", *in.Description, events.MaxDescription, false); err != nil {
			return nil, err
		}
		u.Description, set = in.Description, true
	}
	if in.Priority != nil {
		if err := checkPriority(*in.Priority); err != nil {
			return nil, err
		}
		u.Priority, set = in.Priority, true
	}
	if in.StartDate != nil {
		if err := checkDate("startDate", *in.StartDate); err != nil {
			return nil, err
		}
		u.StartDate, set = events.Opt[string]{Set: true, Value: *in.StartDate}, true
	}
	if in.DueDate != nil {
		if err := checkDate("dueDate", *in.DueDate); err != nil {
			return nil, err
		}
		u.DueDate, set = events.Opt[string]{Set: true, Value: *in.DueDate}, true
	}
	if in.StartDate != nil && in.DueDate != nil && *in.StartDate > *in.DueDate {
		return nil, toolErrorf("startDate %s is after dueDate %s.", *in.StartDate, *in.DueDate)
	}
	if !set {
		return nil, nil
	}
	u.CardID = sizeCheckID
	if _, err := t.build(events.TypeCardUpdated, u); err != nil {
		return nil, err
	}
	return u, nil
}

// runCreate posts the events of create_card in order.
func (t *Tools) runCreate(ctx context.Context, st *events.State, plan *createPlan) (string, error) {
	cardID, err := newRandomID()
	if err != nil {
		return "", err
	}
	s := &steps{}
	joined := false
	if plan.self && t.needsSelfJoin(st) {
		if err := t.ensureSelfMember(ctx, st); err != nil {
			return "", err
		}
		joined, s.done = true, joinedDone
	}
	if _, err := t.post(ctx, events.TypeCardCreated, events.CardCreated{
		CardID: cardID, ColumnID: plan.colID, Title: plan.title, After: plan.after,
	}); err != nil {
		return "", s.fail("creating the card", err)
	}
	s.done = "Created card " + cardID
	if plan.update != nil {
		plan.update.CardID = cardID
		if _, err := t.post(ctx, events.TypeCardUpdated, plan.update); err != nil {
			return "", s.fail("setting its details", err)
		}
	}
	for _, a := range plan.assignees {
		if _, err := t.post(ctx, events.TypeCardAssigned, events.CardAssigned{CardID: cardID, MemberID: a}); err != nil {
			return "", s.fail("assigning it", err)
		}
	}
	if _, err := t.applyLabels(ctx, cardID, plan.labels, nil, nil); err != nil {
		return "", s.fail("labelling it", err)
	}
	text := fmt.Sprintf("Created card %s \"%s\" in %s.", cardID, oneLine(plan.title), plan.colTitle)
	if joined {
		text += selfJoinNote
	}
	return text, nil
}

// containsID reports whether ids holds id.
func containsID(ids []string, id string) bool {
	for _, x := range ids {
		if x == id {
			return true
		}
	}
	return false
}

// MoveCard answers move_card.
func (t *Tools) MoveCard(ctx context.Context, in MoveCardInput) (string, error) {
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
	if card.Archived {
		return "", toolErrorf("Card %s is archived. Restore it with archive_card first.", cid)
	}
	if strings.TrimSpace(in.Column) == "" {
		return "", errMissing("column")
	}
	colID, err := findColumn(st, in.Column)
	if err != nil {
		return "", err
	}
	col := columnOf(st, colID)
	if colID != card.ColumnID {
		if err := columnFull(st, col); err != nil {
			return "", err
		}
	}
	after, where, err := movePosition(col, cid, in.Position)
	if err != nil {
		return "", err
	}
	if _, err := t.post(ctx, events.TypeCardMoved, events.CardMoved{CardID: cid, ColumnID: colID, After: after}); err != nil {
		return "", err
	}
	return fmt.Sprintf("Moved card %s to %s (%s).", cid, oneLine(col.Title), where), nil
}

// movePosition turns "", "bottom", "top" or "after:<cardId>" into the event's after and the word
// for the answer.
func movePosition(col *events.Column, cid, pos string) (*string, string, error) {
	p := strings.TrimSpace(pos)
	switch strings.ToLower(p) {
	case "", "bottom":
		return lastCardID(col, cid), "bottom", nil
	case "top":
		return nil, "top", nil
	}
	if len(p) > len("after:") && strings.EqualFold(p[:len("after:")], "after:") {
		ref := cleanID(p[len("after:"):])
		if ref == cid || !containsID(col.Cards, ref) {
			return nil, "", toolErrorf("Card %s is not in column %s.", ref, oneLine(col.Title))
		}
		return &ref, "after " + ref, nil
	}
	return nil, "", &ToolError{Msg: "position must be top, bottom or after:<cardId>."}
}

// UpdateCard answers update_card.
func (t *Tools) UpdateCard(ctx context.Context, in UpdateCardInput) (string, error) {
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
	if in.Title == nil && in.Description == nil {
		return "", &ToolError{Msg: "Give a title or a description to change."}
	}
	u := events.CardUpdated{CardID: cid}
	if in.Title != nil {
		title, err := checkText("title", oneLine(fromInline(*in.Title)), events.MaxCardTitle, true)
		if err != nil {
			return "", err
		}
		u.Title = &title
	}
	if in.Description != nil {
		if _, err := checkText("description", *in.Description, events.MaxDescription, false); err != nil {
			return "", err
		}
		u.Description = in.Description
	}
	note := archivedNote(card)
	if _, err := t.post(ctx, events.TypeCardUpdated, u); err != nil {
		return "", err
	}
	return fmt.Sprintf("Updated card %s.", cid) + note, nil
}

// SetPriority answers set_priority.
func (t *Tools) SetPriority(ctx context.Context, in SetPriorityInput) (string, error) {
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
	p := strings.TrimSpace(in.Priority)
	if p == "" {
		return "", errMissing("priority")
	}
	if err := checkPriority(p); err != nil {
		return "", err
	}
	note := archivedNote(card)
	if _, err := t.post(ctx, events.TypeCardUpdated, events.CardUpdated{CardID: cid, Priority: &p}); err != nil {
		return "", err
	}
	return fmt.Sprintf("Priority of card %s is now %s.", cid, p) + note, nil
}

// SetDates answers set_dates.
func (t *Tools) SetDates(ctx context.Context, in SetDatesInput) (string, error) {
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
	if !in.StartDate.Set && !in.DueDate.Set {
		return "", &ToolError{Msg: "Give startDate or dueDate (null clears it)."}
	}
	start, err := resultDate("startDate", in.StartDate, card.StartDate)
	if err != nil {
		return "", err
	}
	due, err := resultDate("dueDate", in.DueDate, card.DueDate)
	if err != nil {
		return "", err
	}
	if start != "" && due != "" && start > due {
		return "", toolErrorf("startDate %s is after dueDate %s.", start, due)
	}
	u := events.CardUpdated{CardID: cid, StartDate: in.StartDate, DueDate: in.DueDate}
	if u.StartDate.Null {
		u.StartDate.Value = ""
	}
	if u.DueDate.Null {
		u.DueDate.Value = ""
	}
	note := archivedNote(card)
	if _, err := t.post(ctx, events.TypeCardUpdated, u); err != nil {
		return "", err
	}
	return fmt.Sprintf("Dates of card %s: start %s · due %s.", cid, orNone(start, "none"), orNone(due, "none")) + note, nil
}

// resultDate is the date after set_dates: the new value when given (null → ""), else the current
// one. A given value must be a calendar date.
func resultDate(field string, in events.Opt[string], cur *string) (string, error) {
	if !in.Set {
		if cur == nil {
			return "", nil
		}
		return *cur, nil
	}
	if in.Null {
		return "", nil
	}
	if err := checkDate(field, in.Value); err != nil {
		return "", err
	}
	return in.Value, nil
}

// ArchiveCard answers archive_card.
func (t *Tools) ArchiveCard(ctx context.Context, in ArchiveCardInput) (string, error) {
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
	if !in.Restore {
		if card.Archived {
			return "", toolErrorf("Card %s is already archived.", cid)
		}
		if _, err := t.post(ctx, events.TypeCardArchived, events.CardArchived{CardID: cid}); err != nil {
			return "", err
		}
		return fmt.Sprintf("Archived card %s.", cid), nil
	}
	if !card.Archived {
		return "", toolErrorf("Card %s is not archived.", cid)
	}
	target := card.ColumnID
	if st.ColumnIndex(target) < 0 {
		if len(st.Columns) == 0 {
			return "", toolErrorf("Card %s cannot be restored: the board has no column.", cid)
		}
		target = st.Columns[0].ColumnID
	}
	// An agent cannot be asked whether the card may go over the limit, so it is refused as in move_card.
	if err := columnFull(st, columnOf(st, target)); err != nil {
		return "", err
	}
	title := columnTitle(st, target)
	if _, err := t.post(ctx, events.TypeCardRestored, events.CardRestored{CardID: cid}); err != nil {
		return "", err
	}
	return fmt.Sprintf("Restored card %s to %s.", cid, title), nil
}

// DeleteCard answers delete_card: it archives the card (OQ-10), never deletes it.
func (t *Tools) DeleteCard(ctx context.Context, in DeleteCardInput) (string, error) {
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
	if card.Archived {
		return "", toolErrorf("Card %s is already archived.", cid)
	}
	title := oneLine(card.Title)
	if _, err := t.post(ctx, events.TypeCardArchived, events.CardArchived{CardID: cid}); err != nil {
		return "", err
	}
	return fmt.Sprintf("Archived card %s \"%s\". It can be restored from the Archived list.", cid, title), nil
}
