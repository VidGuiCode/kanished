package events

// Comment events (PROTOCOL.md §4.5 rule 12). Comments on archived cards are applied. The comment
// text is stored unchanged (§4.3 "Trimming"); `at` is the envelope ts, the payload author comes
// from the payload `by`, and every applied event appends a card history entry.

// applyCommentAdded applies comment.added: the card must exist and the commentId must be unused in
// it; the comment is appended at the end (comments are in seq order) with edited false.
func (s *State) applyCommentAdded(env Envelope, p Payload) (string, bool) {
	var d struct {
		CardID    string `json:"cardId"`
		CommentID string `json:"commentId"`
		Text      string `json:"text"`
	}
	if err := decodeData(p.Data, &d); err != nil {
		return "", false
	}
	card, ok := s.Cards[d.CardID]
	if !ok {
		return "", false
	}
	for _, c := range card.Comments {
		if c.CommentID == d.CommentID {
			return "", false
		}
	}
	card.Comments = append(card.Comments, Comment{
		CommentID: d.CommentID, By: p.By, At: env.TS, Text: d.Text, Edited: false,
	})
	addHistory(card, HistoryEntry{Seq: env.Seq, Type: p.Type, By: p.By, At: env.TS, CardID: d.CardID})
	return d.CardID, true
}

// applyCommentEdited applies comment.edited: the comment must exist and the payload by must equal
// the comment's by; the text is replaced (stored unchanged) and edited set, at stays.
func (s *State) applyCommentEdited(env Envelope, p Payload) (string, bool) {
	var d struct {
		CardID    string `json:"cardId"`
		CommentID string `json:"commentId"`
		Text      string `json:"text"`
	}
	if err := decodeData(p.Data, &d); err != nil {
		return "", false
	}
	card, ok := s.Cards[d.CardID]
	if !ok {
		return "", false
	}
	idx := -1
	for i, c := range card.Comments {
		if c.CommentID == d.CommentID {
			idx = i
			break
		}
	}
	if idx < 0 {
		return "", false
	}
	if card.Comments[idx].By != p.By {
		return "", false
	}
	card.Comments[idx].Text = d.Text
	card.Comments[idx].Edited = true
	addHistory(card, HistoryEntry{Seq: env.Seq, Type: p.Type, By: p.By, At: env.TS, CardID: d.CardID})
	return d.CardID, true
}

// applyCommentDeleted applies comment.deleted: the comment must exist; the payload by equals the
// comment's by, or the envelope actor is the owner link.
func (s *State) applyCommentDeleted(env Envelope, p Payload) (string, bool) {
	var d struct {
		CardID    string `json:"cardId"`
		CommentID string `json:"commentId"`
	}
	if err := decodeData(p.Data, &d); err != nil {
		return "", false
	}
	card, ok := s.Cards[d.CardID]
	if !ok {
		return "", false
	}
	idx := -1
	for i, c := range card.Comments {
		if c.CommentID == d.CommentID {
			idx = i
			break
		}
	}
	if idx < 0 {
		return "", false
	}
	if card.Comments[idx].By != p.By && env.Actor != "link:owner" {
		return "", false
	}
	card.Comments = append(card.Comments[:idx], card.Comments[idx+1:]...)
	addHistory(card, HistoryEntry{Seq: env.Seq, Type: p.Type, By: p.By, At: env.TS, CardID: d.CardID})
	return d.CardID, true
}
