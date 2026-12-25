package mcp

import (
	"fmt"
	"math"
	"strings"
	"unicode/utf8"
)

// What one tool call may ask for on a server for several boards. That server shares its memory and its
// time between many people; the bridge works for one person on their own computer and has no limits.
const (
	// webText is the size of an answer in bytes, without its board line. A card can hold as much text as
	// its whole room.
	webText = 256 << 10
	// webChanges is how many members, labels or checklist items a call may name.
	webChanges = 50
	// webRemovals is how many labels set_labels takes off a card: it is told the ones that stay.
	webRemovals = 200
)

// errorItems is the size of a list of names in an error, for every server.
const errorItems = 8 << 10

// page is the text of an answer. When it has a limit, it stops there and says what is not shown, so a
// large board is never built as one text first.
type page struct {
	strings.Builder
	max  int             // in bytes; 0: no limit
	gone map[string]bool // the revoked agents, whose names get a mark
}

// pageParts divides a page: every section has to end at a certain part of it, so one long section leaves
// room for those after it.
const pageParts = 16

// left returns the bytes that are free in the first n parts of the page.
func (p *page) left(n int) int {
	if p.max == 0 {
		return math.MaxInt
	}
	return max(0, p.max/pageParts*n-p.Len())
}

// notShown writes what the page leaves out.
func (p *page) notShown(what string) {
	fmt.Fprintf(p, "_Not shown, because the answer would be too long: %s._\n", what)
}

// rows writes n rows as long as they fit into the first end parts of the page.
func (p *page) rows(n, end int, word string, row func(i int) string) {
	for i := range n {
		s := row(i)
		if len(s) > p.left(end) {
			p.notShown(plural(n-i, "more "+word))
			return
		}
		p.WriteString(s)
	}
}

// text writes a text of a person, cut when it is longer than limit bytes.
func (p *page) text(s string, limit int) {
	short := cutText(s, limit)
	p.WriteString(short + "\n")
	if len(short) < len(s) {
		p.WriteString("\n")
		p.notShown("the rest of this text")
	}
}

// items is a list on one line. On a page with a limit it has at most half a part.
func (p *page) items(sep string, n int, item func(i int) string) string {
	return joinItems(p.max/pageParts/2, sep, n, item)
}

// joinItems joins n texts. With limit > 0 it stops before the list is longer than that many bytes and
// says how many are left out.
func joinItems(limit int, sep string, n int, item func(i int) string) string {
	var b strings.Builder
	for i := range n {
		s := item(i)
		if limit > 0 && b.Len()+len(sep)+len(s) > limit {
			fmt.Fprintf(&b, "%sand %d more", sep, n-i)
			break
		}
		if i > 0 {
			b.WriteString(sep)
		}
		b.WriteString(s)
	}
	return b.String()
}

// cutText returns the first bytes of s, at most limit, without half a character at the end.
func cutText(s string, limit int) string {
	if len(s) <= limit {
		return s
	}
	for limit > 0 && !utf8.RuneStart(s[limit]) {
		limit--
	}
	return s[:limit]
}
