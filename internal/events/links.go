package events

// Link events (PROTOCOL.md §4.3 "Link URL rule", §4.5). A card holds a list of links (URL plus
// an optional title); only http:// and https:// URLs are accepted, by the same rule in both
// languages. Link events add card history.

// IsLinkURL reports whether s is a link URL (PROTOCOL.md §4.3 "Link URL rule"): after trimming,
// (a) 1–2000 code points, (b) it starts with http:// or https:// compared with ASCII-only case
// folding, (c) it contains no character with code point <= U+0020 or U+007F, and (d) it has a
// non-empty host part: at least one character between "://" and the first '/', '?', '#' or the
// end. Nothing else is checked — no URL parser, so Go and TypeScript agree.
func IsLinkURL(s string) bool {
	s = TrimASCII(s)
	if s == "" || runeLen(s) > MaxLinkURL {
		return false
	}
	fold := asciiFold(s)
	if !hasFoldPrefix(fold) {
		return false
	}
	for _, r := range s {
		if r <= 0x20 || r == 0x7F {
			return false
		}
	}
	rest := s[schemeEnd(fold):]
	host := rest
	for i := 0; i < len(rest); i++ {
		if rest[i] == '/' || rest[i] == '?' || rest[i] == '#' {
			host = rest[:i]
			break
		}
	}
	return host != ""
}

// hasFoldPrefix reports whether the ASCII-case-folded URL starts with http:// or https://.
func hasFoldPrefix(fold string) bool {
	return len(fold) >= 7 && (fold[:7] == "http://" || (len(fold) >= 8 && fold[:8] == "https://"))
}

// schemeEnd returns the index just past the "://" of the scheme (7 for http://, 8 for https://).
// The caller has checked the folded prefix.
func schemeEnd(fold string) int {
	if len(fold) >= 8 && fold[:8] == "https://" {
		return 8
	}
	return 7
}

// asciiFold lowercases only ASCII A–Z (no Unicode case folding).
func asciiFold(s string) string {
	b := []byte(s)
	for i, c := range b {
		if c >= 'A' && c <= 'Z' {
			b[i] = c + ('a' - 'A')
		}
	}
	return string(b)
}

// applyLinkAdded applies link.added: the card must exist and the linkId must be new on it. The URL
// and title are stored trimmed; the same URL twice on one card is allowed. Archived cards allowed.
func (s *State) applyLinkAdded(env Envelope, p Payload) (string, bool) {
	var d struct {
		CardID string `json:"cardId"`
		LinkID string `json:"linkId"`
		URL    string `json:"url"`
		Title  string `json:"title"`
	}
	if err := decodeData(p.Data, &d); err != nil {
		return "", false
	}
	card, ok := s.Cards[d.CardID]
	if !ok {
		return "", false
	}
	for _, l := range card.Links {
		if l.LinkID == d.LinkID {
			return "", false
		}
	}
	card.Links = append(card.Links, CardLink{LinkID: d.LinkID, URL: TrimASCII(d.URL), Title: TrimASCII(d.Title)})
	addHistory(card, HistoryEntry{Seq: env.Seq, Type: p.Type, By: p.By, At: env.TS, CardID: d.CardID})
	return d.CardID, true
}

// applyLinkDeleted applies link.deleted: the linkId must be on the card. Archived cards allowed.
func (s *State) applyLinkDeleted(env Envelope, p Payload) (string, bool) {
	var d struct {
		CardID string `json:"cardId"`
		LinkID string `json:"linkId"`
	}
	if err := decodeData(p.Data, &d); err != nil {
		return "", false
	}
	card, ok := s.Cards[d.CardID]
	if !ok {
		return "", false
	}
	for i, l := range card.Links {
		if l.LinkID == d.LinkID {
			card.Links = append(card.Links[:i], card.Links[i+1:]...)
			addHistory(card, HistoryEntry{Seq: env.Seq, Type: p.Type, By: p.By, At: env.TS, CardID: d.CardID})
			return d.CardID, true
		}
	}
	return "", false
}
