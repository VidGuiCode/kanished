package mcp

import (
	"fmt"
	"slices"
	"sort"
	"strings"
	"time"

	"github.com/VidGuiCode/kanished/internal/events"
)

// historyShown is the number of history entries get_card prints (the newest ones).
const historyShown = 20

// fmtTime prints an envelope time (ms) as "2006-01-02 15:04 UTC".
func fmtTime(ms int64) string {
	return time.UnixMilli(ms).UTC().Format("2006-01-02 15:04 UTC")
}

// notSetNote stands once in get_board, because its card lines name only the facts that are set, and of the
// blockers only those that block now.
const notSetNote = "A card line without a priority, date, assignee, label or checklist means that the card has none; " +
	"without a blocker, that nothing blocks it now."

// plural returns "1 card" or "N cards".
func plural(n int, word string) string {
	if n == 1 {
		return fmt.Sprintf("1 %s", word)
	}
	return fmt.Sprintf("%d %ss", n, word)
}

// ListBoardsText is the list_boards answer: the one board of the room with the number of active
// cards per column and the archived total.
func ListBoardsText(st *events.State, roomID string) string {
	counts := make([]string, 0, len(st.Columns))
	for _, c := range st.Columns {
		counts = append(counts, fmt.Sprintf("%s %d", inline(c.Title), len(c.Cards)))
	}
	counts = append(counts, fmt.Sprintf("archived %d", archivedCount(st)))
	var b strings.Builder
	b.WriteString("1 board in this room:\n\n")
	fmt.Fprintf(&b, "- **%s** (room `%s`): %s\n\n", inline(st.Name), roomID, strings.Join(counts, " · "))
	b.WriteString("Use get_board to see the cards.")
	return b.String()
}

// archivedCount is the number of archived cards.
func archivedCount(st *events.State) int {
	n := 0
	for _, c := range st.Cards {
		if c.Archived {
			n++
		}
	}
	return n
}

// BoardMarkdown is the get_board answer: every column with its cards in board order, then the
// members and the labels. today is YYYY-MM-DD (for "overdue").
func BoardMarkdown(st *events.State, id Identity, today string, includeArchived bool) string {
	return boardMarkdown(st, id, nil, today, "", includeArchived, 0)
}

// boardMarkdown is BoardMarkdown with a limit in bytes (0: none). The cards get three quarters of it.
// zone stands behind the date of today, a mark behind the names of the agents in gone.
func boardMarkdown(st *events.State, id Identity, gone map[string]bool, today, zone string, includeArchived bool, limit int) string {
	b := page{max: limit, gone: gone}
	const cardsEnd, membersEnd = pageParts * 3 / 4, pageParts - 1
	fmt.Fprintf(&b, "# %s\n\n", inline(st.Name))
	fmt.Fprintf(&b, "Last change: #%d · Today: %s%s · You are: %s (`%s`)\n",
		st.LastSeq, today, zone, b.inlineMember(st, id.MemberID()), id.MemberID())
	b.WriteString(notSetNote + "\n")
	for i, col := range st.Columns {
		if b.left(cardsEnd) == 0 {
			b.WriteString("\n")
			b.notShown(plural(len(st.Columns)-i, "more column"))
			break
		}
		head := fmt.Sprintf("## %s — %s", inline(col.Title), plural(len(col.Cards), "card"))
		if col.Limit != nil {
			head += fmt.Sprintf(" · limit %d", *col.Limit)
		}
		if col.Done {
			head += " · done column"
		}
		head += fmt.Sprintf(" · column `%s`", col.ColumnID)
		fmt.Fprintf(&b, "\n%s\n", head)
		if len(col.Cards) == 0 {
			b.WriteString("_No cards._\n")
		}
		b.rows(len(col.Cards), cardsEnd, "card", func(i int) string {
			card, ok := st.Cards[col.Cards[i]]
			if !ok {
				return ""
			}
			return b.cardLine(st, col.Cards[i], card, today) + "\n"
		})
	}
	if includeArchived {
		b.writeArchived(st, today, cardsEnd)
	}
	b.WriteString("\n## Members\n")
	members := sortedMembers(st, gone)
	b.rows(len(members), membersEnd, "member", func(i int) string {
		m := st.Members[members[i]]
		return fmt.Sprintf("- %s (`%s`, %s)\n", b.inlineMember(st, members[i]), members[i], m.Kind)
	})
	b.WriteString("- any agent (`ai`)\n")
	if len(st.Labels) > 0 {
		ids := sortedKeys(st.Labels)
		fmt.Fprintf(&b, "\n## Labels\n- %s\n", b.items(" · ", len(ids), func(i int) string {
			l := st.Labels[ids[i]]
			return fmt.Sprintf("%s (%s)", inline(l.Name), l.Color)
		}))
	}
	return strings.TrimSuffix(b.String(), "\n")
}

// writeArchived adds the "## Archived" section: archived cards by id, each with its old column.
func (p *page) writeArchived(st *events.State, today string, end int) {
	var ids []string
	for cid, c := range st.Cards {
		if c.Archived {
			ids = append(ids, cid)
		}
	}
	sort.Strings(ids)
	fmt.Fprintf(p, "\n## Archived — %s\n", plural(len(ids), "card"))
	if len(ids) == 0 {
		p.WriteString("_No cards._\n")
	}
	p.rows(len(ids), end, "card", func(i int) string {
		c := st.Cards[ids[i]]
		return fmt.Sprintf("%s · was in %s\n", p.cardLine(st, ids[i], c, today), inline(columnTitle(st, c.ColumnID)))
	})
}

// cardLine is one card of get_board: id, title and the facts that are present, in a fixed order.
func (p *page) cardLine(st *events.State, cid string, c *events.Card, today string) string {
	parts := []string{fmt.Sprintf("- `%s` **%s**", cid, inline(c.Title))}
	if c.Priority != "" && c.Priority != "none" {
		parts = append(parts, "priority "+c.Priority)
	}
	if c.StartDate != nil {
		parts = append(parts, "start "+*c.StartDate)
	}
	if c.DueDate != nil {
		due := "due " + *c.DueDate
		if st.Overdue(cid, today) {
			due += " (overdue)"
		}
		parts = append(parts, due)
	}
	if len(c.Assignees) > 0 {
		parts = append(parts, "assigned: "+p.items(", ", len(c.Assignees), func(i int) string { return p.listedMember(st, c.Assignees[i]) }))
	}
	if len(c.Labels) > 0 {
		parts = append(parts, "labels: "+p.items(", ", len(c.Labels), func(i int) string { return labelName(st, c.Labels[i]) }))
	}
	if len(c.Checklist) > 0 {
		parts = append(parts, fmt.Sprintf("checklist %d/%d", checklistDone(c), len(c.Checklist)))
	}
	if active := activeBlockers(st, c); len(active) > 0 {
		parts = append(parts, "blocked by "+p.items(", ", len(active), func(i int) string { return "`" + active[i] + "`" }))
	}
	return strings.Join(parts, " · ")
}

// activeBlockers are the blockedBy cards that still block: they exist, are not archived and are
// not in a done column (PROTOCOL.md §5 "Derived").
func activeBlockers(st *events.State, c *events.Card) []string {
	var out []string
	for _, bid := range c.BlockedBy {
		if blocksNow(st, bid) {
			out = append(out, bid)
		}
	}
	return out
}

// blocksNow reports whether card bid still blocks the cards that list it.
func blocksNow(st *events.State, bid string) bool {
	b, ok := st.Cards[bid]
	return ok && !b.Archived && !st.IsDoneColumn(b.ColumnID)
}

// checklistDone counts the ticked checklist items.
func checklistDone(c *events.Card) int {
	n := 0
	for _, it := range c.Checklist {
		if it.Done {
			n++
		}
	}
	return n
}

// inlineMember is memberName for a Markdown line, with the mark of a revoked agent.
func (p *page) inlineMember(st *events.State, id string) string {
	return inline(memberName(st, id)) + markOfMember(p.gone, id)
}

// listedMember is inlineMember for a list of names.
func (p *page) listedMember(st *events.State, id string) string {
	return listed(memberName(st, id)) + markOfMember(p.gone, id)
}

// labelName is a label's name in a list, or its id when the label is unknown.
func labelName(st *events.State, lid string) string {
	if l, ok := st.Labels[lid]; ok {
		return listed(l.Name)
	}
	return lid
}

// columnTitle is a column's title on one line, or "a deleted column".
func columnTitle(st *events.State, colID string) string {
	if i := st.ColumnIndex(colID); i >= 0 {
		return oneLine(st.Columns[i].Title)
	}
	return "a deleted column"
}

// sortedMembers returns the member ids ordered by name (case-insensitive), then by id. The agents in gone
// stand last.
func sortedMembers(st *events.State, gone map[string]bool) []string {
	ids := sortedKeys(st.Members)
	sort.SliceStable(ids, func(i, j int) bool {
		if gone[ids[i]] != gone[ids[j]] {
			return gone[ids[j]]
		}
		return strings.ToLower(st.Members[ids[i]].Name) < strings.ToLower(st.Members[ids[j]].Name)
	})
	return ids
}

// sortedKeys returns the keys of a map in byte order.
func sortedKeys[V any](m map[string]V) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}

// CardMarkdown is the get_card answer: one card as a Markdown document (FR-MCP-02). A description
// and a comment are put verbatim under their own heading, never into the fact lines. Titles, names
// and checklist items stay on their one line (inline). An unknown card gives "".
func CardMarkdown(st *events.State, cardID, today string) string {
	return cardMarkdown(st, cardID, nil, today, 0)
}

// cardMarkdown is CardMarkdown with a limit in bytes (0: none) and a mark behind the agents in gone.
func cardMarkdown(st *events.State, cardID string, gone map[string]bool, today string, limit int) string {
	c, ok := st.Cards[cardID]
	if !ok || c == nil {
		return ""
	}
	b := page{max: limit, gone: gone}
	fmt.Fprintf(&b, "# %s\n\n", inline(c.Title))
	fmt.Fprintf(&b, "- **Card:** `%s`\n", cardID)
	fmt.Fprintf(&b, "- **Column:** %s (`%s`)\n", inline(columnTitle(st, c.ColumnID)), c.ColumnID)
	fmt.Fprintf(&b, "- **Status:** %s\n", cardStatus(st, cardID, c))
	fmt.Fprintf(&b, "- **Priority:** %s\n", orNone(c.Priority, "none"))
	fmt.Fprintf(&b, "- **Dates:** %s\n", cardDates(st, cardID, c, today))
	fmt.Fprintf(&b, "- **Assigned:** %s\n", b.cardAssigned(st, c))
	fmt.Fprintf(&b, "- **Labels:** %s\n", b.cardLabels(st, c))
	if len(c.BlockedBy) > 0 {
		fmt.Fprintf(&b, "- **Blocked by:** %s\n", b.items(", ", len(c.BlockedBy), func(i int) string {
			s := cardRef(st, c.BlockedBy[i])
			if !blocksNow(st, c.BlockedBy[i]) {
				s += " — no longer blocks"
			}
			return s
		}))
	}
	if blocks := blockedCards(st, cardID); len(blocks) > 0 {
		fmt.Fprintf(&b, "- **Blocks:** %s\n", b.items(", ", len(blocks), func(i int) string { return cardRef(st, blocks[i]) }))
	}
	fmt.Fprintf(&b, "- **Created:** by %s, %s\n", b.inlineMember(st, c.CreatedBy), fmtTime(c.CreatedAt))
	b.writeCardSections(st, c)
	return strings.TrimSuffix(b.String(), "\n")
}

// writeCardSections adds Description, Checklist, Links, Comments and History. On a page with a limit
// there is room for a description and a comment of full length, whatever stands before them.
func (p *page) writeCardSections(st *events.State, c *events.Card) {
	const descriptionEnd, checklistEnd, linksEnd = 10, 12, 13
	p.WriteString("\n## Description\n\n")
	if c.Description == "" {
		p.WriteString("_No description._\n")
	} else {
		p.text(c.Description, p.left(descriptionEnd))
	}
	if len(c.Checklist) == 0 {
		p.WriteString("\n## Checklist\n\n_None._\n")
	} else {
		fmt.Fprintf(p, "\n## Checklist — %d/%d done\n\n", checklistDone(c), len(c.Checklist))
		p.rows(len(c.Checklist), checklistEnd, "item", func(i int) string {
			it, box := c.Checklist[i], " "
			if it.Done {
				box = "x"
			}
			return fmt.Sprintf("- [%s] %s (`%s`)\n", box, inline(it.Text), it.ItemID)
		})
	}
	if len(c.Links) == 0 {
		p.WriteString("\n## Links\n\n_None._\n")
	} else {
		p.WriteString("\n## Links\n\n")
		p.rows(len(c.Links), linksEnd, "link", func(i int) string {
			l := c.Links[i]
			if l.Title == "" {
				return fmt.Sprintf("- %s\n", linkAddress(l.URL))
			}
			return fmt.Sprintf("- [%s](%s)\n", linkText(l.Title), linkAddress(l.URL))
		})
	}
	if len(c.Comments) == 0 {
		p.WriteString("\n## Comments\n\n_None._\n")
	} else {
		fmt.Fprintf(p, "\n## Comments — %d\n", len(c.Comments))
		p.writeComments(st, c)
	}
	p.writeHistory(st, c)
}

// writeComments adds the comments, oldest first. When not all fit, the newest ones are shown.
func (p *page) writeComments(st *events.State, c *events.Card) {
	free := p.left(pageParts - 1)
	var shown []string // newest first
	for i := len(c.Comments) - 1; i >= 0; i-- {
		cm := c.Comments[i]
		edited := ""
		if cm.Edited {
			edited = " · edited"
		}
		one := page{max: p.max}
		fmt.Fprintf(&one, "\n**%s** · %s%s · `%s`\n\n", p.inlineMember(st, cm.By), fmtTime(cm.At), edited, cm.CommentID)
		one.text(cm.Text, one.left(pageParts/8)-200) // 200: for the words that it was cut
		if free -= one.Len(); free < 0 {
			p.WriteString("\n")
			p.notShown(plural(i+1, "older comment"))
			break
		}
		shown = append(shown, one.String())
	}
	for _, text := range slices.Backward(shown) {
		p.WriteString(text)
	}
}

// writeHistory adds the last historyShown entries, oldest first.
func (p *page) writeHistory(st *events.State, c *events.Card) {
	h := c.History
	if len(h) > historyShown {
		fmt.Fprintf(p, "\n## History — last %d of %d\n\n", historyShown, len(h))
		h = h[len(h)-historyShown:]
	} else {
		p.WriteString("\n## History\n\n")
	}
	if len(h) == 0 {
		p.WriteString("_None._\n")
	}
	for _, e := range h {
		fmt.Fprintf(p, "- #%d · %s · %s · %s\n", e.Seq, fmtTime(e.At), p.inlineMember(st, e.By), p.eventType(e.Type))
	}
}

// eventType is the type of an event as the page shows it. A snapshot can hold any text there.
func (p *page) eventType(typ string) string {
	if p.max == 0 {
		return typ
	}
	return cutText(typ, 100)
}

// cardStatus is the first that applies: archived, done, blocked, open.
func cardStatus(st *events.State, cid string, c *events.Card) string {
	switch {
	case c.Archived:
		return "archived"
	case st.IsDoneColumn(c.ColumnID):
		return "done"
	case st.Blocked(cid):
		return "blocked"
	default:
		return "open"
	}
}

// cardDates is "start X · due Y (overdue)" with the parts that are set, or "none".
func cardDates(st *events.State, cid string, c *events.Card, today string) string {
	var parts []string
	if c.StartDate != nil {
		parts = append(parts, "start "+*c.StartDate)
	}
	if c.DueDate != nil {
		due := "due " + *c.DueDate
		if st.Overdue(cid, today) {
			due += " (overdue)"
		}
		parts = append(parts, due)
	}
	return orNone(strings.Join(parts, " · "), "none")
}

// cardAssigned is "Ana (`id`), any agent (`ai`)" or "nobody".
func (p *page) cardAssigned(st *events.State, c *events.Card) string {
	return orNone(p.items(", ", len(c.Assignees), func(i int) string {
		return fmt.Sprintf("%s (`%s`)", p.listedMember(st, c.Assignees[i]), c.Assignees[i])
	}), "nobody")
}

// cardLabels is "copy (blue), bug (red)" or "none".
func (p *page) cardLabels(st *events.State, c *events.Card) string {
	return orNone(p.items(", ", len(c.Labels), func(i int) string {
		if l, ok := st.Labels[c.Labels[i]]; ok {
			return fmt.Sprintf("%s (%s)", listed(l.Name), l.Color)
		}
		return c.Labels[i]
	}), "none")
}

// cardRef is "`id` Title (Column)" for a card a dependency line names.
func cardRef(st *events.State, cid string) string {
	c, ok := st.Cards[cid]
	if !ok {
		return "`" + cid + "`"
	}
	return fmt.Sprintf("`%s` %s (%s)", cid, inline(c.Title), inline(columnTitle(st, c.ColumnID)))
}

// blockedCards are the cards that list cid in their blockedBy, by id.
func blockedCards(st *events.State, cid string) []string {
	var out []string
	for id, c := range st.Cards {
		for _, b := range c.BlockedBy {
			if b == cid {
				out = append(out, id)
				break
			}
		}
	}
	sort.Strings(out)
	return out
}

// orNone returns s, or none when s is empty.
func orNone(s, none string) string {
	if s == "" {
		return none
	}
	return s
}
