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

// findColumn resolves a column id or an exact title (case-insensitive). A title shared by several
// columns asks for an id.
func findColumn(st *events.State, ref string) (string, error) {
	if id := cleanID(ref); st.ColumnIndex(id) >= 0 {
		return id, nil
	}
	title := strings.TrimSpace(ref)
	var ids []string
	for _, c := range st.Columns {
		if strings.EqualFold(c.Title, title) {
			ids = append(ids, c.ColumnID)
		}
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
