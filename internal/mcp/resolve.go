package mcp

import (
	"regexp"
	"slices"
	"strings"

	"github.com/VidGuiCode/kanished/internal/events"
)

// cleanID trims what an agent tends to copy around an id from Markdown: spaces, then backticks,
// then a leading "#".
func cleanID(s string) string {
	s = strings.TrimSpace(s)
	s = strings.Trim(s, "`")
	return strings.TrimPrefix(s, "#")
}

// findCard returns the card with the (cleaned) id, archived cards included.
func findCard(st *events.State, id string) (string, *events.Card, error) {
	cid := cleanID(id)
	card, ok := st.Cards[cid]
	if !ok || card == nil {
		return "", nil, errCardNotFound(cid)
	}
	return cid, card, nil
}

// findColumn resolves a column id or an exact title (case-insensitive), also a title as get_board
// prints it. A title shared by several columns asks for an id.
func findColumn(st *events.State, ref string) (string, error) {
	if id := cleanID(ref); st.ColumnIndex(id) >= 0 {
		return id, nil
	}
	title := strings.TrimSpace(ref)
	ids := columnsTitled(st, title)
	if len(ids) == 0 {
		ids = columnsTitled(st, unescapeInline(title))
	}
	switch len(ids) {
	case 0:
		return "", errColumnNotFound(title, st)
	case 1:
		return ids[0], nil
	default:
		return "", errColumnAmbiguous(title, ids)
	}
}

// columnsTitled returns the ids of the columns with the title (case-insensitive).
func columnsTitled(st *events.State, title string) []string {
	var ids []string
	for _, c := range st.Columns {
		if strings.EqualFold(c.Title, title) {
			ids = append(ids, c.ColumnID)
		}
	}
	return ids
}

// memberName is the name shown for a member id: "any agent" for ai, the member's name when it is
// known, else the id itself.
func memberName(st *events.State, id string) string {
	if id == "ai" {
		return "any agent"
	}
	if m, ok := st.Members[id]; ok {
		return oneLine(m.Name)
	}
	return id
}

// oneLine puts a title or a name on one line: every CR and LF becomes a space.
func oneLine(s string) string {
	return strings.NewReplacer("\r", " ", "\n", " ").Replace(s)
}

// escaper marks the characters that could end the place of a text in a line of get_board or
// get_card. unescapable holds the same ones, the comma of listed and the brackets of linkText.
var escaper = strings.NewReplacer(`\`, `\\`, `*`, `\*`, "`", "\\`", `·`, `\·`)

const unescapable = "\\*`·,[]"

// shownID is an id as the output prints it: a code span with a short id, a token's member id or "ai".
var shownID = regexp.MustCompile("`((tok_)?[A-Za-z0-9_-]{11}|ai)`")

// inline puts a title, a name or a checklist item on one line. When the text holds one of the marks
// that separate the facts of a line (see forges), it is escaped. Every other text stays as it is,
// because agents copy it back into the tools; fromInline is the exact inverse for both.
func inline(s string) string {
	s = oneLine(s)
	if forges(s) || fromInline(s) != s {
		return escaper.Replace(s)
	}
	return s
}

// forges reports whether a one-line text holds a mark that the lines of the output use themselves:
// the end of bold, the dot between two facts, an id in backticks, or a last backslash, which would
// escape the mark after it.
func forges(s string) bool {
	if strings.Contains(s, "**") || shownID.MatchString(s) || slices.Contains(strings.Fields(s), "·") {
		return true
	}
	return (len(s)-len(strings.TrimRight(s, `\`)))%2 == 1
}

// fromInline returns the text an agent means by a title, a name or a checklist item: the text without
// its escapes when inline or withoutBoardLines would have escaped it, else the text as it is. So "C:\*"
// stays "C:\*".
func fromInline(s string) string {
	plain := unescapeInline(s)
	if plain == s || forges(oneLine(s)) || likeBoardLine(oneLine(s)) {
		return s
	}
	if forges(oneLine(plain)) || likeBoardLine(oneLine(plain)) || fromInline(plain) != plain {
		return plain
	}
	return s
}

// listed is inline for a name in a list, where a comma would start another entry.
func listed(s string) string { return strings.ReplaceAll(inline(s), ",", `\,`) }

// fromListed is fromInline for a name that listed printed: its commas lose their backslash first.
func fromListed(s string) string { return fromInline(strings.ReplaceAll(s, `\,`, ",")) }

// linkText is a title inside the brackets of a Markdown link.
func linkText(s string) string {
	return strings.NewReplacer(`[`, `\[`, `]`, `\]`).Replace(escaper.Replace(oneLine(s)))
}

// unescapeInline takes every escape out, for a name an agent copied from the text.
func unescapeInline(s string) string {
	var b strings.Builder
	escaped := false
	for _, r := range s {
		if escaped && !strings.ContainsRune(unescapable, r) {
			b.WriteByte('\\')
		}
		if escaped = !escaped && r == '\\'; !escaped {
			b.WriteRune(r)
		}
	}
	if escaped {
		b.WriteByte('\\')
	}
	return b.String()
}
