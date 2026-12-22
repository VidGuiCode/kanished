package mcp

import (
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

// inlineSpecials are the characters that would end or start Markdown inside a line of get_board or
// get_card: bold, code and link text, and the escape character itself.
const inlineSpecials = "\\*`[]"

// inline puts a title or a name on one line and escapes inlineSpecials, so that the text cannot pass
// for a fact of the line it stands in.
func inline(s string) string {
	s = oneLine(s)
	if !strings.ContainsAny(s, inlineSpecials) {
		return s
	}
	var b strings.Builder
	for _, r := range s {
		if strings.ContainsRune(inlineSpecials, r) {
			b.WriteByte('\\')
		}
		b.WriteRune(r)
	}
	return b.String()
}

// unescapeInline takes the escapes of inline out again, for a name an agent copied from the text.
func unescapeInline(s string) string {
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		if s[i] == '\\' && i+1 < len(s) && strings.IndexByte(inlineSpecials, s[i+1]) >= 0 {
			i++
		}
		b.WriteByte(s[i])
	}
	return b.String()
}
