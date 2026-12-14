package events

// Hand check of the Phase 2 event vectors against PROTOCOL.md (P2-FIX-08a).
//
// Each fact below is one expected value of one vector case, written from the rules before the
// file's expectedState was read. TestVectorFacts compares them with the file, so a vector can no
// longer be "whatever the reducer printed": the reducer has to agree with the rules.
//
// Difference log (step 5 of the task file). One line per difference between a fact, the file and
// the rule; 221 facts were written by hand from the rules, per file:
//
//	links.json: every case: no difference. §4.3 (link URL rule, title 200, title key required),
//	  rule 4 (url and title stored trimmed) and rule 6 (history, audit) match the file.
//	dependencies.json: every case: no difference except the case below. Rule 5 (after null goes
//	  first), rule 6, rule 8 (limit values) and rule 14 (self, twice, cycle, unknown card) match.
//	archive.json: every case: no difference. Rule 6, 8 (column.deleted archives in list order and
//	  keeps columnId) and rule 10 (restore to the end, to the first column, or ignored) match.
//
//	dependencies.json / "blocked derived: B moved to Done no longer blocks": the file created
//	  card0000002 straight in colDone0001, so its events never proved the move the case name and
//	  the task's case list describe → the `card.moved` event, its audit and history entries,
//	  lastSeq 5, the two card lists and expectedDerived {} were written by hand (step 6).
//	  Not a reducer bug: the reducer applies all five events as rules 5, 6, 9 and §5 say.
//	archive.json / "archive history": the case did not exist; added with the events of step 7 and
//	  both full histories written from rules 6, 8 and 10 before the file was read → no difference,
//	  so the reducer agrees with the rules when a deleted column archives a restored card.
//
// P2-FIX-08b added the five other Phase 2 files (fact counts: checklist 63, comments 58,
// assignees 45, labels 62, priority-dates 58). Two differences, both fact errors:
//
//	comments.json / the four cases whose expectedState holds a comment value ("comments add
//	  order", "comment edit by author", "comment edit by another member", "comment invalid
//	  events"): the facts had the payload `at` (…4100) → §5 says every time in the state is the
//	  envelope `ts` (…5000) → fact error, corrected. The file was right.
//	priority-dates.json / "overdue derived" / expectedState.columns: the fact kept card0000004 in
//	  To do → it is archived at seq 13 and an archived card is in no column list (rule 10) → fact
//	  error, corrected to card0000005, card0000002, card0000001.
//
// checklist.json, assignees.json and labels.json: no difference found. No reducer bug was found in
// any of the five files, so the log has no line for one and no PROTOCOL.md question came up.

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
)

// vectorFact is one expected value of a vector case, written from the rules before the file
// was read. path starts with "expectedState." or "expectedDerived."; segments are separated by
// "."; a segment may end with "[n]" (array index); a final "#len" gives the length of an array
// or object. want is JSON. rule names the source, e.g. "PROTOCOL.md §4.5 rule 10".
type vectorFact struct {
	file, caseName, path, want, rule string
}

// factFiles are the vector files whose every case must be covered by facts. P2-FIX-08b adds
// the five other Phase 2 files; P3-13 adds actors.json.
var factFiles = []string{
	"archive.json", "assignees.json", "checklist.json", "comments.json",
	"dependencies.json", "labels.json", "links.json", "priority-dates.json",
	"actors.json",
}

// colsDefault is the `columns` value that the three default columns of roomCreated3 produce, with
// the given card ids in To do, Doing and Done (PROTOCOL.md §5: done on Done only, limit null, and
// the cards in board order). A parameter is "" for an empty column or a JSON list of ids.
func colsDefault(todo, doing, done string) string {
	return `[{"columnId":"colTodo0001","title":"To do","done":false,"limit":null,"cards":[` + todo + `]},` +
		`{"columnId":"colDoing001","title":"Doing","done":false,"limit":null,"cards":[` + doing + `]},` +
		`{"columnId":"colDone0001","title":"Done","done":true,"limit":null,"cards":[` + done + `]}]`
}

// colsTwo is the `columns` value of the two-column room that every case of checklist.json,
// comments.json, assignees.json, labels.json and priority-dates.json creates — To do and Done,
// in that order — with the given card id in To do (PROTOCOL.md §5).
func colsTwo(todo string) string {
	return `[{"columnId":"colTodo0001","title":"To do","done":false,"limit":null,"cards":[` + todo + `]},` +
		`{"columnId":"colDone0001","title":"Done","done":true,"limit":null,"cards":[]}]`
}

// colsOne is the `columns` value of the one-column room of actors.json — To do only — with the
// given card ids (PROTOCOL.md §5).
func colsOne(todo string) string {
	return `[{"columnId":"colTodo0001","title":"To do","done":false,"limit":null,"cards":[` + todo + `]}]`
}

// vectorFacts is the hand table: one fact per expected value of the cases in factFiles. Every stored
// time in it is the envelope `ts` = 1795770000000 + seq*1000 (PROTOCOL.md §4.5 rule 3).
var vectorFacts = []vectorFact{
	// links.json / links add two and delete one
	// seq 1 room.created: applied (rule 7)
	// seq 2 member.joined: applied (rule 7)
	// seq 3 card.created: applied (rules 5, 9)
	// seq 4 link.added: applied (§4.3 link rule)
	// seq 5 link.added: applied; url and title stored trimmed (rule 4)
	// seq 6 link.deleted: applied
	{"links.json", "links add two and delete one", "expectedState.lastSeq", `6`, "PROTOCOL.md §4.5 rules 1, 2"},
	{"links.json", "links add two and delete one", "expectedState.ignored", `0`, "PROTOCOL.md §4.5 rule 2"},
	{"links.json", "links add two and delete one", "expectedState.audit#len", `6`, "PROTOCOL.md §4.5 rule 6"},
	{"links.json", "links add two and delete one", "expectedState.columns", colsDefault(`"card0000001"`, "", ""), "PROTOCOL.md §5 columns"},
	{"links.json", "links add two and delete one", "expectedState.cards.card0000001.history#len", `4`, "PROTOCOL.md §4.5 rule 6"},
	{"links.json", "links add two and delete one", "expectedState.cards.card0000001.links",
		`[{"linkId":"link0000002","url":"http://a.b","title":"Padded"}]`, "PROTOCOL.md §4.5 rule 4 (trimmed) and §5 card fields"},

	// links.json / link url rule accepted
	// seq 1 room.created: applied. seq 2 card.created: applied.
	// seq 3-7 link.added: applied (§4.3 link rule a-d; the long one is exactly 2000 code points)
	{"links.json", "link url rule accepted", "expectedState.lastSeq", `7`, "PROTOCOL.md §4.5 rules 1, 2"},
	{"links.json", "link url rule accepted", "expectedState.ignored", `0`, "PROTOCOL.md §4.3 link rule (1-2000 code points)"},
	{"links.json", "link url rule accepted", "expectedState.audit#len", `7`, "PROTOCOL.md §4.5 rule 6"},
	{"links.json", "link url rule accepted", "expectedState.columns", colsDefault(`"card0000001"`, "", ""), "PROTOCOL.md §5 columns"},
	{"links.json", "link url rule accepted", "expectedState.cards.card0000001.history#len", `6`, "PROTOCOL.md §4.5 rule 6"},
	{"links.json", "link url rule accepted", "expectedState.cards.card0000001.links#len", `5`, "PROTOCOL.md §4.3 link rule"},

	// links.json / link url rule refused
	// seq 1 room.created: applied. seq 2 card.created: applied.
	// seq 3-12 link.added: ignored, one per bad URL — no scheme (3), empty host (4, 5), a character
	//   <= U+0020 (6, 7), no "http://" prefix (8, 9, 10), empty (11), 2001 code points (12)
	{"links.json", "link url rule refused", "expectedState.lastSeq", `12`, "PROTOCOL.md §4.5 rules 1, 2"},
	{"links.json", "link url rule refused", "expectedState.ignored", `10`, "PROTOCOL.md §4.3 link rule a-d"},
	{"links.json", "link url rule refused", "expectedState.audit#len", `2`, "PROTOCOL.md §4.5 rule 6"},
	{"links.json", "link url rule refused", "expectedState.columns", colsDefault(`"card0000001"`, "", ""), "PROTOCOL.md §5 columns"},
	{"links.json", "link url rule refused", "expectedState.cards.card0000001.history#len", `1`, "PROTOCOL.md §4.5 rule 6 (ignored adds no history)"},
	{"links.json", "link url rule refused", "expectedState.cards.card0000001.links#len", `0`, "PROTOCOL.md §4.3 link rule"},

	// links.json / link title limits
	// seq 1 room.created: applied. seq 2 card.created: applied.
	// seq 3 link.added title 200: applied. seq 4 title 201: ignored (§4.3 link title 200).
	// seq 5 link.added title "": applied (empty title allowed).
	{"links.json", "link title limits", "expectedState.lastSeq", `5`, "PROTOCOL.md §4.5 rules 1, 2"},
	{"links.json", "link title limits", "expectedState.ignored", `1`, "PROTOCOL.md §4.3 link title 200"},
	{"links.json", "link title limits", "expectedState.audit#len", `4`, "PROTOCOL.md §4.5 rule 6"},
	{"links.json", "link title limits", "expectedState.columns", colsDefault(`"card0000001"`, "", ""), "PROTOCOL.md §5 columns"},
	{"links.json", "link title limits", "expectedState.cards.card0000001.history#len", `3`, "PROTOCOL.md §4.5 rule 6"},
	{"links.json", "link title limits", "expectedState.cards.card0000001.links#len", `2`, "PROTOCOL.md §4.3 link title 200"},

	// links.json / link invalid events
	// seq 1 room.created: applied. seq 2 card.created: applied.
	// seq 3 link.added on card0009999: ignored (unknown card, rule 16).
	// seq 4 link.added: applied. seq 5 same linkId twice: ignored.
	// seq 6 link.deleted of a missing linkId: ignored.
	// seq 7 link.added without the title key: ignored (§4.3 link rule requires title).
	{"links.json", "link invalid events", "expectedState.lastSeq", `7`, "PROTOCOL.md §4.5 rules 1, 2"},
	{"links.json", "link invalid events", "expectedState.ignored", `4`, "PROTOCOL.md §4.3 link rule, §4.5 rules 14, 16"},
	{"links.json", "link invalid events", "expectedState.audit#len", `3`, "PROTOCOL.md §4.5 rule 6"},
	{"links.json", "link invalid events", "expectedState.columns", colsDefault(`"card0000001"`, "", ""), "PROTOCOL.md §5 columns"},
	{"links.json", "link invalid events", "expectedState.cards.card0000001.history#len", `2`, "PROTOCOL.md §4.5 rule 6"},
	{"links.json", "link invalid events", "expectedState.cards.card0000001.links",
		`[{"linkId":"link0000001","url":"https://a.b","title":"One"}]`, "PROTOCOL.md §5 card fields"},

	// links.json / link history
	// seq 1 room.created: applied. seq 2 card.created: applied.
	// seq 3, 4 link.added: applied. seq 5 link.deleted: applied.
	{"links.json", "link history", "expectedState.lastSeq", `5`, "PROTOCOL.md §4.5 rules 1, 2"},
	{"links.json", "link history", "expectedState.ignored", `0`, "PROTOCOL.md §4.5 rule 2"},
	{"links.json", "link history", "expectedState.audit#len", `5`, "PROTOCOL.md §4.5 rule 6"},
	{"links.json", "link history", "expectedState.columns", colsDefault(`"card0000001"`, "", ""), "PROTOCOL.md §5 columns"},
	{"links.json", "link history", "expectedState.cards.card0000001.history#len", `4`, "PROTOCOL.md §4.5 rule 6"},
	{"links.json", "link history", "expectedState.cards.card0000001.history",
		`[{"seq":2,"type":"card.created","by":"memberAna01","at":1795770002000,"cardId":"card0000001","columnId":"colTodo0001"},` +
			`{"seq":3,"type":"link.added","by":"memberAna01","at":1795770003000,"cardId":"card0000001"},` +
			`{"seq":4,"type":"link.added","by":"memberAna01","at":1795770004000,"cardId":"card0000001"},` +
			`{"seq":5,"type":"link.deleted","by":"memberAna01","at":1795770005000,"cardId":"card0000001"}]`,
		"PROTOCOL.md §4.5 rule 6 and §5 history fields"},
	{"links.json", "link history", "expectedState.cards.card0000001.links",
		`[{"linkId":"link0000001","url":"https://example.com","title":"Example"}]`, "PROTOCOL.md §5 card fields"},

	// dependencies.json / dependency add and remove
	// seq 1 room.created: applied. seq 2, 3 card.created after null: applied (each goes to the top,
	//   so To do is [card0000002, card0000001], rule 5).
	// seq 4 dependency.added: applied (rule 14). seq 5 dependency.removed: applied.
	{"dependencies.json", "dependency add and remove", "expectedState.lastSeq", `5`, "PROTOCOL.md §4.5 rules 1, 2"},
	{"dependencies.json", "dependency add and remove", "expectedState.ignored", `0`, "PROTOCOL.md §4.5 rule 2"},
	{"dependencies.json", "dependency add and remove", "expectedState.audit#len", `5`, "PROTOCOL.md §4.5 rule 6"},
	{"dependencies.json", "dependency add and remove", "expectedState.columns",
		colsDefault(`"card0000002","card0000001"`, "", ""), "PROTOCOL.md §4.5 rule 5 (after null goes first)"},
	{"dependencies.json", "dependency add and remove", "expectedState.cards.card0000001.history#len", `3`, "PROTOCOL.md §4.5 rule 6"},
	{"dependencies.json", "dependency add and remove", "expectedState.cards.card0000002.history#len", `1`, "PROTOCOL.md §4.5 rule 6"},
	{"dependencies.json", "dependency add and remove", "expectedState.cards.card0000001.blockedBy", `[]`, "PROTOCOL.md §4.5 rule 14"},

	// dependencies.json / dependency on itself is ignored
	// seq 1 room.created: applied. seq 2 card.created: applied.
	// seq 3 dependency.added with cardId == blockedBy: ignored (rule 14)
	{"dependencies.json", "dependency on itself is ignored", "expectedState.lastSeq", `3`, "PROTOCOL.md §4.5 rules 1, 2"},
	{"dependencies.json", "dependency on itself is ignored", "expectedState.ignored", `1`, "PROTOCOL.md §4.5 rule 14"},
	{"dependencies.json", "dependency on itself is ignored", "expectedState.audit#len", `2`, "PROTOCOL.md §4.5 rule 6"},
	{"dependencies.json", "dependency on itself is ignored", "expectedState.columns", colsDefault(`"card0000001"`, "", ""), "PROTOCOL.md §5 columns"},
	{"dependencies.json", "dependency on itself is ignored", "expectedState.cards.card0000001.history#len", `1`, "PROTOCOL.md §4.5 rule 6"},
	{"dependencies.json", "dependency on itself is ignored", "expectedState.cards.card0000001.blockedBy", `[]`, "PROTOCOL.md §4.5 rule 14"},

	// dependencies.json / dependency twice: the second is ignored
	// seq 1 room.created. seq 2, 3 card.created after null → To do [card0000002, card0000001].
	// seq 4 dependency.added: applied. seq 5 the same pair: ignored (rule 14).
	{"dependencies.json", "dependency twice: the second is ignored", "expectedState.lastSeq", `5`, "PROTOCOL.md §4.5 rules 1, 2"},
	{"dependencies.json", "dependency twice: the second is ignored", "expectedState.ignored", `1`, "PROTOCOL.md §4.5 rule 14"},
	{"dependencies.json", "dependency twice: the second is ignored", "expectedState.audit#len", `4`, "PROTOCOL.md §4.5 rule 6"},
	{"dependencies.json", "dependency twice: the second is ignored", "expectedState.columns",
		colsDefault(`"card0000002","card0000001"`, "", ""), "PROTOCOL.md §4.5 rule 5"},
	{"dependencies.json", "dependency twice: the second is ignored", "expectedState.cards.card0000001.history#len", `2`, "PROTOCOL.md §4.5 rule 6"},
	{"dependencies.json", "dependency twice: the second is ignored", "expectedState.cards.card0000002.history#len", `1`, "PROTOCOL.md §4.5 rule 6"},
	{"dependencies.json", "dependency twice: the second is ignored", "expectedState.cards.card0000001.blockedBy",
		`["card0000002"]`, "PROTOCOL.md §4.5 rule 14"},

	// dependencies.json / direct cycle: B by A, then A by B is ignored
	// seq 1 room.created. seq 2, 3 card.created after null → To do [card0000002, card0000001].
	// seq 4 B by A: applied. seq 5 A by B: ignored (cycle, rule 14).
	{"dependencies.json", "direct cycle: B by A, then A by B is ignored", "expectedState.lastSeq", `5`, "PROTOCOL.md §4.5 rules 1, 2"},
	{"dependencies.json", "direct cycle: B by A, then A by B is ignored", "expectedState.ignored", `1`, "PROTOCOL.md §4.5 rule 14"},
	{"dependencies.json", "direct cycle: B by A, then A by B is ignored", "expectedState.audit#len", `4`, "PROTOCOL.md §4.5 rule 6"},
	{"dependencies.json", "direct cycle: B by A, then A by B is ignored", "expectedState.columns",
		colsDefault(`"card0000002","card0000001"`, "", ""), "PROTOCOL.md §4.5 rule 5"},
	{"dependencies.json", "direct cycle: B by A, then A by B is ignored", "expectedState.cards.card0000001.blockedBy", `[]`, "PROTOCOL.md §4.5 rule 14"},
	{"dependencies.json", "direct cycle: B by A, then A by B is ignored", "expectedState.cards.card0000002.blockedBy",
		`["card0000001"]`, "PROTOCOL.md §4.5 rule 14"},
	{"dependencies.json", "direct cycle: B by A, then A by B is ignored", "expectedState.cards.card0000001.history#len", `1`, "PROTOCOL.md §4.5 rule 6"},
	{"dependencies.json", "direct cycle: B by A, then A by B is ignored", "expectedState.cards.card0000002.history#len", `2`, "PROTOCOL.md §4.5 rule 6"},

	// dependencies.json / long cycle: A by B, B by C, then C by A is ignored
	// seq 1 room.created. seq 2-4 card.created after null → To do [card0000003, card0000002, card0000001].
	// seq 5 A by B: applied. seq 6 B by C: applied. seq 7 C by A: ignored (cycle, rule 14).
	{"dependencies.json", "long cycle: A by B, B by C, then C by A is ignored", "expectedState.lastSeq", `7`, "PROTOCOL.md §4.5 rules 1, 2"},
	{"dependencies.json", "long cycle: A by B, B by C, then C by A is ignored", "expectedState.ignored", `1`, "PROTOCOL.md §4.5 rule 14"},
	{"dependencies.json", "long cycle: A by B, B by C, then C by A is ignored", "expectedState.audit#len", `6`, "PROTOCOL.md §4.5 rule 6"},
	{"dependencies.json", "long cycle: A by B, B by C, then C by A is ignored", "expectedState.columns",
		colsDefault(`"card0000003","card0000002","card0000001"`, "", ""), "PROTOCOL.md §4.5 rule 5"},
	{"dependencies.json", "long cycle: A by B, B by C, then C by A is ignored", "expectedState.cards.card0000003.blockedBy", `[]`, "PROTOCOL.md §4.5 rule 14"},
	{"dependencies.json", "long cycle: A by B, B by C, then C by A is ignored", "expectedState.cards.card0000001.blockedBy",
		`["card0000002"]`, "PROTOCOL.md §4.5 rule 14"},
	{"dependencies.json", "long cycle: A by B, B by C, then C by A is ignored", "expectedState.cards.card0000001.history#len", `2`, "PROTOCOL.md §4.5 rule 6"},
	{"dependencies.json", "long cycle: A by B, B by C, then C by A is ignored", "expectedState.cards.card0000002.history#len", `2`, "PROTOCOL.md §4.5 rule 6"},
	{"dependencies.json", "long cycle: A by B, B by C, then C by A is ignored", "expectedState.cards.card0000003.history#len", `1`, "PROTOCOL.md §4.5 rule 6"},

	// dependencies.json / diamond is not a cycle: all four applied
	// seq 1 room.created. seq 2-5 card.created after null → To do [4, 3, 2, 1] (rule 5).
	// seq 6, 7 A by B and A by C: applied. seq 8, 9 B and C by D: applied (no cycle, rule 14).
	{"dependencies.json", "diamond is not a cycle: all four applied", "expectedState.lastSeq", `9`, "PROTOCOL.md §4.5 rules 1, 2"},
	{"dependencies.json", "diamond is not a cycle: all four applied", "expectedState.ignored", `0`, "PROTOCOL.md §4.5 rule 14"},
	{"dependencies.json", "diamond is not a cycle: all four applied", "expectedState.audit#len", `9`, "PROTOCOL.md §4.5 rule 6"},
	{"dependencies.json", "diamond is not a cycle: all four applied", "expectedState.columns",
		colsDefault(`"card0000004","card0000003","card0000002","card0000001"`, "", ""), "PROTOCOL.md §4.5 rule 5"},
	{"dependencies.json", "diamond is not a cycle: all four applied", "expectedState.cards.card0000001.blockedBy",
		`["card0000002","card0000003"]`, "PROTOCOL.md §4.5 rule 14"},
	{"dependencies.json", "diamond is not a cycle: all four applied", "expectedState.cards.card0000002.blockedBy",
		`["card0000004"]`, "PROTOCOL.md §4.5 rule 14"},
	{"dependencies.json", "diamond is not a cycle: all four applied", "expectedState.cards.card0000001.history#len", `3`, "PROTOCOL.md §4.5 rule 6"},
	{"dependencies.json", "diamond is not a cycle: all four applied", "expectedState.cards.card0000002.history#len", `2`, "PROTOCOL.md §4.5 rule 6"},
	{"dependencies.json", "diamond is not a cycle: all four applied", "expectedState.cards.card0000003.history#len", `2`, "PROTOCOL.md §4.5 rule 6"},
	{"dependencies.json", "diamond is not a cycle: all four applied", "expectedState.cards.card0000004.history#len", `1`, "PROTOCOL.md §4.5 rule 6"},

	// dependencies.json / blocked derived: B moved to Done no longer blocks
	// seq 1 room.created. seq 2, 3 card.created after null → To do [card0000002, card0000001].
	// seq 4 A by B: applied. seq 5 card.moved card0000002 → colDone0001 (after null): applied, so
	//   To do is [card0000001] and Done is [card0000002] (rules 5, 9).
	// B is in a done column, so A is not blocked (§5 derived).
	{"dependencies.json", "blocked derived: B moved to Done no longer blocks", "expectedState.lastSeq", `5`, "PROTOCOL.md §4.5 rules 1, 2"},
	{"dependencies.json", "blocked derived: B moved to Done no longer blocks", "expectedState.ignored", `0`, "PROTOCOL.md §4.5 rules 5, 9"},
	{"dependencies.json", "blocked derived: B moved to Done no longer blocks", "expectedState.audit#len", `5`, "PROTOCOL.md §4.5 rule 6"},
	{"dependencies.json", "blocked derived: B moved to Done no longer blocks", "expectedState.columns",
		colsDefault(`"card0000001"`, "", `"card0000002"`), "PROTOCOL.md §4.5 rules 5, 9"},
	{"dependencies.json", "blocked derived: B moved to Done no longer blocks", "expectedState.cards.card0000002.columnId",
		`"colDone0001"`, "PROTOCOL.md §5 card fields"},
	{"dependencies.json", "blocked derived: B moved to Done no longer blocks", "expectedState.cards.card0000002.history#len",
		`2`, "PROTOCOL.md §4.5 rule 6"},
	{"dependencies.json", "blocked derived: B moved to Done no longer blocks", "expectedState.cards.card0000001.history#len", `2`, "PROTOCOL.md §4.5 rule 6"},
	{"dependencies.json", "blocked derived: B moved to Done no longer blocks", "expectedDerived#len", `0`, "PROTOCOL.md §5 derived (done column does not block)"},

	// dependencies.json / blocked derived: B in Done does not block
	// seq 1 room.created. seq 2 A in To do, seq 3 B in Done. seq 4 A by B: applied.
	{"dependencies.json", "blocked derived: B in Done does not block", "expectedState.lastSeq", `4`, "PROTOCOL.md §4.5 rules 1, 2"},
	{"dependencies.json", "blocked derived: B in Done does not block", "expectedState.ignored", `0`, "PROTOCOL.md §4.5 rule 2"},
	{"dependencies.json", "blocked derived: B in Done does not block", "expectedState.audit#len", `4`, "PROTOCOL.md §4.5 rule 6"},
	{"dependencies.json", "blocked derived: B in Done does not block", "expectedState.columns", colsDefault(`"card0000001"`, "", `"card0000002"`), "PROTOCOL.md §5 columns"},
	{"dependencies.json", "blocked derived: B in Done does not block", "expectedState.cards.card0000001.history#len", `2`, "PROTOCOL.md §4.5 rule 6"},
	{"dependencies.json", "blocked derived: B in Done does not block", "expectedState.cards.card0000002.history#len", `1`, "PROTOCOL.md §4.5 rule 6"},
	{"dependencies.json", "blocked derived: B in Done does not block", "expectedDerived#len", `0`, "PROTOCOL.md §5 derived"},

	// dependencies.json / archived blocker does not block
	// seq 1 room.created. seq 2, 3 card.created after null → To do [card0000002, card0000001].
	// seq 4 A by B: applied. seq 5 card.archived B: applied, so To do is [card0000001].
	{"dependencies.json", "archived blocker does not block", "expectedState.lastSeq", `5`, "PROTOCOL.md §4.5 rules 1, 2"},
	{"dependencies.json", "archived blocker does not block", "expectedState.ignored", `0`, "PROTOCOL.md §4.5 rule 2"},
	{"dependencies.json", "archived blocker does not block", "expectedState.audit#len", `5`, "PROTOCOL.md §4.5 rule 6"},
	{"dependencies.json", "archived blocker does not block", "expectedState.columns", colsDefault(`"card0000001"`, "", ""), "PROTOCOL.md §4.5 rule 10 (archived card in no list)"},
	{"dependencies.json", "archived blocker does not block", "expectedState.cards.card0000002.archived", `true`, "PROTOCOL.md §4.5 rule 9"},
	{"dependencies.json", "archived blocker does not block", "expectedState.cards.card0000001.history#len", `2`, "PROTOCOL.md §4.5 rule 6"},
	{"dependencies.json", "archived blocker does not block", "expectedState.cards.card0000002.history#len", `2`, "PROTOCOL.md §4.5 rule 6"},
	{"dependencies.json", "archived blocker does not block", "expectedDerived#len", `0`, "PROTOCOL.md §5 derived (archived blocker does not block)"},

	// dependencies.json / deleted blocker disappears from blockedBy
	// seq 1 room.created. seq 2, 3 card.created after null → To do [card0000002, card0000001].
	// seq 4 A by B: applied. seq 5 card.deleted B: applied (rule 9), so To do is [card0000001] and
	//   B leaves A's blockedBy.
	{"dependencies.json", "deleted blocker disappears from blockedBy", "expectedState.lastSeq", `5`, "PROTOCOL.md §4.5 rules 1, 2"},
	{"dependencies.json", "deleted blocker disappears from blockedBy", "expectedState.ignored", `0`, "PROTOCOL.md §4.5 rule 9"},
	{"dependencies.json", "deleted blocker disappears from blockedBy", "expectedState.audit#len", `5`, "PROTOCOL.md §4.5 rule 6"},
	{"dependencies.json", "deleted blocker disappears from blockedBy", "expectedState.columns", colsDefault(`"card0000001"`, "", ""), "PROTOCOL.md §4.5 rule 9"},
	{"dependencies.json", "deleted blocker disappears from blockedBy", "expectedState.cards#len", `1`, "PROTOCOL.md §4.5 rule 9"},
	{"dependencies.json", "deleted blocker disappears from blockedBy", "expectedState.cards.card0000001.history#len", `2`, "PROTOCOL.md §4.5 rule 6"},
	{"dependencies.json", "deleted blocker disappears from blockedBy", "expectedState.cards.card0000001.blockedBy", `[]`, "PROTOCOL.md §4.5 rule 9"},

	// dependencies.json / done column toggle blocks and unblocks
	// seq 1 room.created. seq 2 A in To do, seq 3 B in Doing. seq 4 A by B: applied.
	// seq 5 Doing done true: applied. seq 6 Doing done false: applied, so the end state blocks.
	{"dependencies.json", "done column toggle blocks and unblocks", "expectedState.lastSeq", `6`, "PROTOCOL.md §4.5 rules 1, 2"},
	{"dependencies.json", "done column toggle blocks and unblocks", "expectedState.ignored", `0`, "PROTOCOL.md §4.5 rule 2"},
	{"dependencies.json", "done column toggle blocks and unblocks", "expectedState.audit#len", `6`, "PROTOCOL.md §4.5 rule 6"},
	{"dependencies.json", "done column toggle blocks and unblocks", "expectedState.columns", colsDefault(`"card0000001"`, `"card0000002"`, ""), "PROTOCOL.md §5 columns"},
	{"dependencies.json", "done column toggle blocks and unblocks", "expectedState.columns[1].done", `false`, "PROTOCOL.md §4.5 rule 8 (only present keys change)"},
	{"dependencies.json", "done column toggle blocks and unblocks", "expectedState.cards.card0000001.history#len", `2`, "PROTOCOL.md §4.5 rule 6"},
	{"dependencies.json", "done column toggle blocks and unblocks", "expectedState.cards.card0000002.history#len", `1`, "PROTOCOL.md §4.5 rule 6"},
	{"dependencies.json", "done column toggle blocks and unblocks", "expectedDerived.blocked", `["card0000001"]`, "PROTOCOL.md §5 derived"},

	// dependencies.json / done column toggle: done true unblocks
	// seq 1 room.created. seq 2 A in To do, seq 3 B in Doing. seq 4 A by B: applied.
	// seq 5 Doing done true: applied → B is in a done column, A is not blocked.
	{"dependencies.json", "done column toggle: done true unblocks", "expectedState.lastSeq", `5`, "PROTOCOL.md §4.5 rules 1, 2"},
	{"dependencies.json", "done column toggle: done true unblocks", "expectedState.ignored", `0`, "PROTOCOL.md §4.5 rule 2"},
	{"dependencies.json", "done column toggle: done true unblocks", "expectedState.audit#len", `5`, "PROTOCOL.md §4.5 rule 6"},
	{"dependencies.json", "done column toggle: done true unblocks", "expectedState.columns[1].done", `true`, "PROTOCOL.md §4.5 rule 8"},
	{"dependencies.json", "done column toggle: done true unblocks", "expectedState.cards.card0000001.blockedBy", `["card0000002"]`, "PROTOCOL.md §4.5 rule 14"},
	{"dependencies.json", "done column toggle: done true unblocks", "expectedState.cards.card0000001.history#len", `2`, "PROTOCOL.md §4.5 rule 6"},
	{"dependencies.json", "done column toggle: done true unblocks", "expectedState.cards.card0000002.history#len", `1`, "PROTOCOL.md §4.5 rule 6"},
	{"dependencies.json", "done column toggle: done true unblocks", "expectedState.columns",
		`[{"columnId":"colTodo0001","title":"To do","done":false,"limit":null,"cards":["card0000001"]},` +
			`{"columnId":"colDoing001","title":"Doing","done":true,"limit":null,"cards":["card0000002"]},` +
			`{"columnId":"colDone0001","title":"Done","done":true,"limit":null,"cards":[]}]`, "PROTOCOL.md §4.5 rule 8 and §5 columns"},
	{"dependencies.json", "done column toggle: done true unblocks", "expectedDerived#len", `0`, "PROTOCOL.md §5 derived (done column does not block)"},

	// dependencies.json / column limit values
	// seq 1 room.created: applied. seq 2 limit 1, seq 3 limit 999, seq 4 limit null: applied.
	// seq 5 limit 0, seq 6 limit 1000, seq 7 limit 2.5, seq 8 limit "5": invalid payload (§4.3).
	// seq 9 the column does not exist (rule 8). seq 10 no done and no limit: invalid (§4.3).
	{"dependencies.json", "column limit values", "expectedState.lastSeq", `10`, "PROTOCOL.md §4.5 rules 1, 2"},
	{"dependencies.json", "column limit values", "expectedState.ignored", `6`, "PROTOCOL.md §4.3 column.updated, §4.5 rules 2, 8"},
	{"dependencies.json", "column limit values", "expectedState.audit#len", `4`, "PROTOCOL.md §4.5 rule 6"},
	{"dependencies.json", "column limit values", "expectedState.columns", colsDefault("", "", ""), "PROTOCOL.md §5 columns"},
	{"dependencies.json", "column limit values", "expectedState.columns[1].limit", `null`, "PROTOCOL.md §4.5 rule 8 (limit null is no limit)"},
	{"dependencies.json", "column limit values", "expectedState.columns[1].title", `"Doing"`, "PROTOCOL.md §4.5 rule 8"},

	// dependencies.json / dependency unknown card and remove missing are ignored
	// seq 1 room.created. seq 2 card.created. seq 3 unknown cardId: ignored. seq 4 unknown
	// blockedBy: ignored. seq 5 dependency.removed of a pair that is not there: ignored (rule 14).
	{"dependencies.json", "dependency unknown card and remove missing are ignored", "expectedState.lastSeq", `5`, "PROTOCOL.md §4.5 rules 1, 2"},
	{"dependencies.json", "dependency unknown card and remove missing are ignored", "expectedState.ignored", `3`, "PROTOCOL.md §4.5 rule 14"},
	{"dependencies.json", "dependency unknown card and remove missing are ignored", "expectedState.audit#len", `2`, "PROTOCOL.md §4.5 rule 6"},
	{"dependencies.json", "dependency unknown card and remove missing are ignored", "expectedState.columns", colsDefault(`"card0000001"`, "", ""), "PROTOCOL.md §5 columns"},
	{"dependencies.json", "dependency unknown card and remove missing are ignored", "expectedState.cards.card0000001.history#len", `1`, "PROTOCOL.md §4.5 rule 6"},
	{"dependencies.json", "dependency unknown card and remove missing are ignored", "expectedState.cards.card0000001.blockedBy", `[]`, "PROTOCOL.md §4.5 rule 14"},

	// archive.json / archive, restore, edit while archived
	// seq 1 room.created: applied. seq 2, 3 card.created after null → To do [2, 1].
	// seq 4 card.archived 1: applied → To do [2]. seq 5 archived again: ignored (rule 9).
	// seq 6 card.moved of an archived card: ignored (rule 9). seq 7 card.updated: applied
	//   (archived edits are applied, rule 10). seq 8 card.restored: applied, to the end (rule 10).
	{"archive.json", "archive, restore, edit while archived", "expectedState.lastSeq", `8`, "PROTOCOL.md §4.5 rules 1, 2"},
	{"archive.json", "archive, restore, edit while archived", "expectedState.ignored", `2`, "PROTOCOL.md §4.5 rules 9, 10"},
	{"archive.json", "archive, restore, edit while archived", "expectedState.audit#len", `6`, "PROTOCOL.md §4.5 rule 6"},
	{"archive.json", "archive, restore, edit while archived", "expectedState.columns",
		colsDefault(`"card0000002","card0000001"`, "", ""), "PROTOCOL.md §4.5 rules 5, 10 (restore goes to the end)"},
	{"archive.json", "archive, restore, edit while archived", "expectedState.cards.card0000001.history#len", `4`, "PROTOCOL.md §4.5 rule 6"},
	{"archive.json", "archive, restore, edit while archived", "expectedState.cards.card0000002.history#len", `1`, "PROTOCOL.md §4.5 rule 6"},
	{"archive.json", "archive, restore, edit while archived", "expectedState.cards.card0000001.title", `"Renamed while archived"`, "PROTOCOL.md §4.5 rule 10"},
	{"archive.json", "archive, restore, edit while archived", "expectedState.cards.card0000001.archived", `false`, "PROTOCOL.md §4.5 rule 10"},

	// archive.json / restore after the column was deleted goes to the first column
	// seq 1 room.created. seq 2 card.created in Doing. seq 3 card.archived: applied.
	// seq 4 column.deleted Doing: applied (three columns, rule 8); the card is not in the list,
	//   so it gets no history entry and keeps columnId colDoing001.
	// seq 5 card.restored: the column is gone → first column, columnId changes (rule 10).
	{"archive.json", "restore after the column was deleted goes to the first column", "expectedState.lastSeq", `5`, "PROTOCOL.md §4.5 rules 1, 2"},
	{"archive.json", "restore after the column was deleted goes to the first column", "expectedState.ignored", `0`, "PROTOCOL.md §4.5 rule 2"},
	{"archive.json", "restore after the column was deleted goes to the first column", "expectedState.audit#len", `5`, "PROTOCOL.md §4.5 rule 6"},
	{"archive.json", "restore after the column was deleted goes to the first column", "expectedState.columns#len", `2`, "PROTOCOL.md §4.5 rule 8"},
	{"archive.json", "restore after the column was deleted goes to the first column", "expectedState.columns",
		`[{"columnId":"colTodo0001","title":"To do","done":false,"limit":null,"cards":["card0000001"]},` +
			`{"columnId":"colDone0001","title":"Done","done":true,"limit":null,"cards":[]}]`, "PROTOCOL.md §4.5 rule 10 and §5 columns"},
	{"archive.json", "restore after the column was deleted goes to the first column", "expectedState.columns[0].cards",
		`["card0000001"]`, "PROTOCOL.md §4.5 rule 10"},
	{"archive.json", "restore after the column was deleted goes to the first column", "expectedState.cards.card0000001.columnId",
		`"colTodo0001"`, "PROTOCOL.md §4.5 rule 10"},
	{"archive.json", "restore after the column was deleted goes to the first column", "expectedState.cards.card0000001.history#len",
		`3`, "PROTOCOL.md §4.5 rule 6"},

	// archive.json / archive removes the middle card and keeps the order of the others
	// seq 1 room.created. seq 2-4 card.created after the previous one → To do [1, 2, 3].
	// seq 5 card.archived 2: applied → To do [1, 3].
	{"archive.json", "archive removes the middle card and keeps the order of the others", "expectedState.lastSeq", `5`, "PROTOCOL.md §4.5 rules 1, 2"},
	{"archive.json", "archive removes the middle card and keeps the order of the others", "expectedState.ignored", `0`, "PROTOCOL.md §4.5 rule 2"},
	{"archive.json", "archive removes the middle card and keeps the order of the others", "expectedState.audit#len", `5`, "PROTOCOL.md §4.5 rule 6"},
	{"archive.json", "archive removes the middle card and keeps the order of the others", "expectedState.columns",
		colsDefault(`"card0000001","card0000003"`, "", ""), "PROTOCOL.md §4.5 rules 5, 10"},
	{"archive.json", "archive removes the middle card and keeps the order of the others", "expectedState.cards.card0000002.archived", `true`, "PROTOCOL.md §4.5 rule 9"},
	{"archive.json", "archive removes the middle card and keeps the order of the others", "expectedState.cards.card0000002.history#len", `2`, "PROTOCOL.md §4.5 rule 6"},
	{"archive.json", "archive removes the middle card and keeps the order of the others", "expectedState.cards.card0000001.history#len", `1`, "PROTOCOL.md §4.5 rule 6"},
	{"archive.json", "archive removes the middle card and keeps the order of the others", "expectedState.cards.card0000003.history#len", `1`, "PROTOCOL.md §4.5 rule 6"},

	// archive.json / restore goes to the bottom of its column
	// seq 1 room.created. seq 2-4 card.created after the previous one → To do [1, 2, 3].
	// seq 5 card.archived 1: applied → To do [2, 3]. seq 6 card.restored 1: applied, to the end.
	{"archive.json", "restore goes to the bottom of its column", "expectedState.lastSeq", `6`, "PROTOCOL.md §4.5 rules 1, 2"},
	{"archive.json", "restore goes to the bottom of its column", "expectedState.ignored", `0`, "PROTOCOL.md §4.5 rule 2"},
	{"archive.json", "restore goes to the bottom of its column", "expectedState.audit#len", `6`, "PROTOCOL.md §4.5 rule 6"},
	{"archive.json", "restore goes to the bottom of its column", "expectedState.columns",
		colsDefault(`"card0000002","card0000003","card0000001"`, "", ""), "PROTOCOL.md §4.5 rule 10"},
	{"archive.json", "restore goes to the bottom of its column", "expectedState.cards.card0000001.history#len", `3`, "PROTOCOL.md §4.5 rule 6"},
	{"archive.json", "restore goes to the bottom of its column", "expectedState.cards.card0000002.history#len", `1`, "PROTOCOL.md §4.5 rule 6"},
	{"archive.json", "restore goes to the bottom of its column", "expectedState.cards.card0000003.history#len", `1`, "PROTOCOL.md §4.5 rule 6"},
	{"archive.json", "restore goes to the bottom of its column", "expectedState.cards.card0000001.archived", `false`, "PROTOCOL.md §4.5 rule 10"},

	// archive.json / restore of a card that is not archived is ignored
	// seq 1 room.created. seq 2 card.created. seq 3 card.restored of a card that is not archived:
	//   ignored (rule 10).
	{"archive.json", "restore of a card that is not archived is ignored", "expectedState.lastSeq", `3`, "PROTOCOL.md §4.5 rules 1, 2"},
	{"archive.json", "restore of a card that is not archived is ignored", "expectedState.ignored", `1`, "PROTOCOL.md §4.5 rule 10"},
	{"archive.json", "restore of a card that is not archived is ignored", "expectedState.audit#len", `2`, "PROTOCOL.md §4.5 rule 6"},
	{"archive.json", "restore of a card that is not archived is ignored", "expectedState.columns", colsDefault(`"card0000001"`, "", ""), "PROTOCOL.md §5 columns"},
	{"archive.json", "restore of a card that is not archived is ignored", "expectedState.cards.card0000001.history#len", `1`, "PROTOCOL.md §4.5 rule 6"},
	{"archive.json", "restore of a card that is not archived is ignored", "expectedState.cards.card0000001.archived", `false`, "PROTOCOL.md §4.5 rule 10"},

	// archive.json / column deleted archives its two cards; restore goes to the first column
	// seq 1 room.created. seq 2, 3 card.created in Doing after the previous one → [1, 2].
	// seq 4 column.deleted Doing: applied; both cards archived in list order, each with a
	//   column.deleted history entry carrying columnId (rule 6, 8).
	// seq 5 card.restored 2: column gone → first column. seq 6 card.restored 1: same.
	{"archive.json", "column deleted archives its two cards; restore goes to the first column", "expectedState.lastSeq", `6`, "PROTOCOL.md §4.5 rules 1, 2"},
	{"archive.json", "column deleted archives its two cards; restore goes to the first column", "expectedState.ignored", `0`, "PROTOCOL.md §4.5 rule 2"},
	{"archive.json", "column deleted archives its two cards; restore goes to the first column", "expectedState.audit#len", `6`, "PROTOCOL.md §4.5 rule 6"},
	{"archive.json", "column deleted archives its two cards; restore goes to the first column", "expectedState.columns#len", `2`, "PROTOCOL.md §4.5 rule 8"},
	{"archive.json", "column deleted archives its two cards; restore goes to the first column", "expectedState.columns",
		`[{"columnId":"colTodo0001","title":"To do","done":false,"limit":null,"cards":["card0000002","card0000001"]},` +
			`{"columnId":"colDone0001","title":"Done","done":true,"limit":null,"cards":[]}]`, "PROTOCOL.md §4.5 rule 10 and §5 columns"},
	{"archive.json", "column deleted archives its two cards; restore goes to the first column", "expectedState.columns[0].cards",
		`["card0000002","card0000001"]`, "PROTOCOL.md §4.5 rules 5, 10"},
	{"archive.json", "column deleted archives its two cards; restore goes to the first column", "expectedState.cards.card0000001.history#len",
		`3`, "PROTOCOL.md §4.5 rules 6, 8, 10"},
	{"archive.json", "column deleted archives its two cards; restore goes to the first column", "expectedState.cards.card0000002.history#len",
		`3`, "PROTOCOL.md §4.5 rules 6, 8, 10"},
	{"archive.json", "column deleted archives its two cards; restore goes to the first column", "expectedState.cards.card0000002.archived",
		`false`, "PROTOCOL.md §4.5 rule 10"},

	// archive.json / the only column cannot be deleted; restore follows the remaining column
	// seq 1 room.created with columns A and B. seq 2 card.created in B. seq 3 card.archived:
	//   applied. seq 4 column.deleted B: applied (two columns) — the card is not in the list, so it
	//   keeps columnId colB0000001. seq 5 column.deleted A: ignored, it is the last column (rule 8).
	// seq 6 card.restored: B is gone → first column A (rule 10).
	{"archive.json", "the only column cannot be deleted; restore follows the remaining column", "expectedState.lastSeq", `6`, "PROTOCOL.md §4.5 rules 1, 2"},
	{"archive.json", "the only column cannot be deleted; restore follows the remaining column", "expectedState.ignored", `1`, "PROTOCOL.md §4.5 rule 8 (the last column is never deleted)"},
	{"archive.json", "the only column cannot be deleted; restore follows the remaining column", "expectedState.audit#len", `5`, "PROTOCOL.md §4.5 rule 6"},
	{"archive.json", "the only column cannot be deleted; restore follows the remaining column", "expectedState.columns#len", `1`, "PROTOCOL.md §4.5 rule 8"},
	{"archive.json", "the only column cannot be deleted; restore follows the remaining column", "expectedState.columns",
		`[{"columnId":"colA0000001","title":"A","done":false,"limit":null,"cards":["card0000001"]}]`, "PROTOCOL.md §4.5 rule 10 and §5 columns"},
	{"archive.json", "the only column cannot be deleted; restore follows the remaining column", "expectedState.columns[0].columnId",
		`"colA0000001"`, "PROTOCOL.md §5 columns"},
	{"archive.json", "the only column cannot be deleted; restore follows the remaining column", "expectedState.cards.card0000001.columnId",
		`"colA0000001"`, "PROTOCOL.md §4.5 rule 10"},
	{"archive.json", "the only column cannot be deleted; restore follows the remaining column", "expectedState.cards.card0000001.history#len",
		`3`, "PROTOCOL.md §4.5 rules 6, 8, 10"},

	// archive.json / archived cards and the card limit
	// The case limit is 2 cards and 4 columns; the reducer never ignores an event because of a
	// limit (§4.4, OQ-21), so all five events are applied.
	// seq 1 room.created. seq 2, 3 card.created after null → To do [2, 1]. seq 4 card.archived 1:
	//   applied → To do [2]. seq 5 card.created 3: applied → To do [3, 2].
	{"archive.json", "archived cards and the card limit", "expectedState.lastSeq", `5`, "PROTOCOL.md §4.5 rules 1, 2"},
	{"archive.json", "archived cards and the card limit", "expectedState.ignored", `0`, "PROTOCOL.md §4.4 (client limits never ignore an event)"},
	{"archive.json", "archived cards and the card limit", "expectedState.audit#len", `5`, "PROTOCOL.md §4.5 rule 6"},
	{"archive.json", "archived cards and the card limit", "expectedState.columns",
		colsDefault(`"card0000003","card0000002"`, "", ""), "PROTOCOL.md §4.4 (OQ-21)"},
	{"archive.json", "archived cards and the card limit", "expectedState.cards#len", `3`, "PROTOCOL.md §4.4 (OQ-21: no card is dropped)"},
	{"archive.json", "archived cards and the card limit", "expectedState.cards.card0000001.archived", `true`, "PROTOCOL.md §4.5 rule 9"},
	{"archive.json", "archived cards and the card limit", "expectedState.cards.card0000001.history#len", `2`, "PROTOCOL.md §4.5 rule 6"},
	{"archive.json", "archived cards and the card limit", "expectedState.cards.card0000002.history#len", `1`, "PROTOCOL.md §4.5 rule 6"},
	{"archive.json", "archived cards and the card limit", "expectedState.cards.card0000003.history#len", `1`, "PROTOCOL.md §4.5 rule 6"},

	// archive.json / archive history
	// seq 1 room.created: applied. seq 2 card.created 1 in Doing: applied.
	// seq 3 card.archived 1: applied (history entry with cardId only).
	// seq 4 card.restored 1: applied → back in Doing.
	// seq 5 card.created 2 in Doing after card0000001: applied → Doing [1, 2].
	// seq 6 column.deleted Doing: applied; both cards archived, each with a column.deleted entry
	//   that carries columnId colDoing001 (rule 6).
	// seq 7 card.restored 2: the column is gone → first column (rule 10).
	{"archive.json", "archive history", "expectedState.lastSeq", `7`, "PROTOCOL.md §4.5 rules 1, 2"},
	{"archive.json", "archive history", "expectedState.ignored", `0`, "PROTOCOL.md §4.5 rule 2"},
	{"archive.json", "archive history", "expectedState.audit#len", `7`, "PROTOCOL.md §4.5 rule 6"},
	{"archive.json", "archive history", "expectedState.columns#len", `2`, "PROTOCOL.md §4.5 rule 8"},
	{"archive.json", "archive history", "expectedState.columns[0].cards", `["card0000002"]`, "PROTOCOL.md §4.5 rule 10"},
	{"archive.json", "archive history", "expectedState.columns",
		`[{"columnId":"colTodo0001","title":"To do","done":false,"limit":null,"cards":["card0000002"]},` +
			`{"columnId":"colDone0001","title":"Done","done":true,"limit":null,"cards":[]}]`, "PROTOCOL.md §4.5 rules 8, 10 and §5 columns"},
	{"archive.json", "archive history", "expectedState.cards.card0000001.archived", `true`, "PROTOCOL.md §4.5 rules 6, 8"},
	{"archive.json", "archive history", "expectedState.cards.card0000001.columnId", `"colDoing001"`, "PROTOCOL.md §4.5 rule 10 (an archived card keeps its column id)"},
	{"archive.json", "archive history", "expectedState.cards.card0000002.columnId", `"colTodo0001"`, "PROTOCOL.md §4.5 rule 10"},
	{"archive.json", "archive history", "expectedState.cards.card0000001.history#len", `4`, "PROTOCOL.md §4.5 rule 6"},
	{"archive.json", "archive history", "expectedState.cards.card0000001.history",
		`[{"seq":2,"type":"card.created","by":"memberAna01","at":1795770002000,"cardId":"card0000001","columnId":"colDoing001"},` +
			`{"seq":3,"type":"card.archived","by":"memberAna01","at":1795770003000,"cardId":"card0000001"},` +
			`{"seq":4,"type":"card.restored","by":"memberAna01","at":1795770004000,"cardId":"card0000001"},` +
			`{"seq":6,"type":"column.deleted","by":"memberAna01","at":1795770006000,"cardId":"card0000001","columnId":"colDoing001"}]`,
		"PROTOCOL.md §4.5 rules 6, 8 and §5 history fields"},
	{"archive.json", "archive history", "expectedState.cards.card0000002.history#len", `3`, "PROTOCOL.md §4.5 rule 6"},
	{"archive.json", "archive history", "expectedState.cards.card0000002.history",
		`[{"seq":5,"type":"card.created","by":"memberAna01","at":1795770005000,"cardId":"card0000002","columnId":"colDoing001"},` +
			`{"seq":6,"type":"column.deleted","by":"memberAna01","at":1795770006000,"cardId":"card0000002","columnId":"colDoing001"},` +
			`{"seq":7,"type":"card.restored","by":"memberAna01","at":1795770007000,"cardId":"card0000002"}]`,
		"PROTOCOL.md §4.5 rules 6, 8, 10 and §5 history fields"},
	// checklist.json / checklist add order
	// seq 1 room.created: applied (rule 7). seq 2 member.joined: applied (rule 7).
	// seq 3 card.created: applied (rule 9).
	// seq 4 checklist.added after null: applied, goes first (rule 5).
	// seq 5 checklist.added after item0000001: applied, directly after it.
	// seq 6 checklist.added after null: applied, first again — so Gamma, Alpha, Beta.
	{"checklist.json", "checklist add order", "expectedState.lastSeq", `6`, "PROTOCOL.md §4.5 rules 1, 2"},
	{"checklist.json", "checklist add order", "expectedState.ignored", `0`, "PROTOCOL.md §4.5 rule 2"},
	{"checklist.json", "checklist add order", "expectedState.audit#len", `6`, "PROTOCOL.md §4.5 rule 6"},
	{"checklist.json", "checklist add order", "expectedState.columns", colsTwo(`"card0000001"`), "PROTOCOL.md §5 columns"},
	{"checklist.json", "checklist add order", "expectedState.cards.card0000001.history#len", `4`, "PROTOCOL.md §4.5 rule 6"},
	{"checklist.json", "checklist add order", "expectedState.cards.card0000001.checklist",
		`[{"itemId":"item0000003","text":"Gamma","done":false},` +
			`{"itemId":"item0000001","text":"Alpha","done":false},` +
			`{"itemId":"item0000002","text":"Beta","done":false}]`,
		"PROTOCOL.md §4.5 rule 5 (after null goes first) and §5 card fields"},

	// checklist.json / checklist concurrent insert after same item
	// seq 4 Alpha first. seq 5 Beta after Alpha. seq 6 Gamma after Alpha too: the later seq goes
	// directly after the reference, so it lands between Alpha and Beta (rule 5).
	{"checklist.json", "checklist concurrent insert after same item", "expectedState.lastSeq", `6`, "PROTOCOL.md §4.5 rules 1, 2"},
	{"checklist.json", "checklist concurrent insert after same item", "expectedState.ignored", `0`, "PROTOCOL.md §4.5 rule 2"},
	{"checklist.json", "checklist concurrent insert after same item", "expectedState.audit#len", `6`, "PROTOCOL.md §4.5 rule 6"},
	{"checklist.json", "checklist concurrent insert after same item", "expectedState.columns", colsTwo(`"card0000001"`), "PROTOCOL.md §5 columns"},
	{"checklist.json", "checklist concurrent insert after same item", "expectedState.cards.card0000001.history#len", `4`, "PROTOCOL.md §4.5 rule 6"},
	{"checklist.json", "checklist concurrent insert after same item", "expectedState.cards.card0000001.checklist",
		`[{"itemId":"item0000001","text":"Alpha","done":false},` +
			`{"itemId":"item0000003","text":"Gamma","done":false},` +
			`{"itemId":"item0000002","text":"Beta","done":false}]`,
		"PROTOCOL.md §4.5 rule 5 (later seq goes directly after the reference)"},

	// checklist.json / checklist add after missing item goes to end
	// seq 4 Alpha first, seq 5 Beta after Alpha. seq 6 Gamma after itemNope001: the reference is
	// missing, so it goes to the end (rule 5).
	{"checklist.json", "checklist add after missing item goes to end", "expectedState.lastSeq", `6`, "PROTOCOL.md §4.5 rules 1, 2"},
	{"checklist.json", "checklist add after missing item goes to end", "expectedState.ignored", `0`, "PROTOCOL.md §4.5 rule 2"},
	{"checklist.json", "checklist add after missing item goes to end", "expectedState.audit#len", `6`, "PROTOCOL.md §4.5 rule 6"},
	{"checklist.json", "checklist add after missing item goes to end", "expectedState.columns", colsTwo(`"card0000001"`), "PROTOCOL.md §5 columns"},
	{"checklist.json", "checklist add after missing item goes to end", "expectedState.cards.card0000001.history#len", `4`, "PROTOCOL.md §4.5 rule 6"},
	{"checklist.json", "checklist add after missing item goes to end", "expectedState.cards.card0000001.checklist",
		`[{"itemId":"item0000001","text":"Alpha","done":false},` +
			`{"itemId":"item0000002","text":"Beta","done":false},` +
			`{"itemId":"item0000003","text":"Gamma","done":false}]`,
		"PROTOCOL.md §4.5 rule 5 (a missing after appends)"},

	// checklist.json / checklist update text, done, both
	// seq 4 Alpha. seq 5 text only: applied. seq 6 done only: applied. seq 7 text and done:
	// applied, so the item ends "Alpha three" and not done (rule 11).
	{"checklist.json", "checklist update text, done, both", "expectedState.lastSeq", `7`, "PROTOCOL.md §4.5 rules 1, 2"},
	{"checklist.json", "checklist update text, done, both", "expectedState.ignored", `0`, "PROTOCOL.md §4.5 rule 11 (text or done is enough)"},
	{"checklist.json", "checklist update text, done, both", "expectedState.audit#len", `7`, "PROTOCOL.md §4.5 rule 6"},
	{"checklist.json", "checklist update text, done, both", "expectedState.columns", colsTwo(`"card0000001"`), "PROTOCOL.md §5 columns"},
	{"checklist.json", "checklist update text, done, both", "expectedState.cards.card0000001.history#len", `5`, "PROTOCOL.md §4.5 rule 6"},
	{"checklist.json", "checklist update text, done, both", "expectedState.cards.card0000001.checklist",
		`[{"itemId":"item0000001","text":"Alpha three","done":false}]`, "PROTOCOL.md §4.5 rule 11 and §5 card fields"},

	// checklist.json / checklist move to top, after other, after missing goes to end
	// seq 4-6 Alpha, Beta after Alpha, Gamma after Beta → Alpha, Beta, Gamma.
	// seq 7 Gamma after null: applied → Gamma, Alpha, Beta.
	// seq 8 Alpha after Beta: applied → remove Alpha, insert after Beta → Gamma, Beta, Alpha.
	// seq 9 Beta after itemNope001: applied → remove Beta, append → Gamma, Alpha, Beta.
	{"checklist.json", "checklist move to top, after other, after missing goes to end", "expectedState.lastSeq", `9`, "PROTOCOL.md §4.5 rules 1, 2"},
	{"checklist.json", "checklist move to top, after other, after missing goes to end", "expectedState.ignored", `0`, "PROTOCOL.md §4.5 rule 5"},
	{"checklist.json", "checklist move to top, after other, after missing goes to end", "expectedState.audit#len", `9`, "PROTOCOL.md §4.5 rule 6"},
	{"checklist.json", "checklist move to top, after other, after missing goes to end", "expectedState.columns", colsTwo(`"card0000001"`), "PROTOCOL.md §5 columns"},
	{"checklist.json", "checklist move to top, after other, after missing goes to end", "expectedState.cards.card0000001.history#len", `7`, "PROTOCOL.md §4.5 rule 6"},
	{"checklist.json", "checklist move to top, after other, after missing goes to end", "expectedState.cards.card0000001.checklist",
		`[{"itemId":"item0000003","text":"Gamma","done":false},` +
			`{"itemId":"item0000001","text":"Alpha","done":false},` +
			`{"itemId":"item0000002","text":"Beta","done":false}]`,
		"PROTOCOL.md §4.5 rule 5 (a move removes first, then inserts)"},

	// checklist.json / checklist delete
	// seq 4 Alpha, seq 5 Beta after Alpha → Alpha, Beta. seq 6 deletes item0000001: applied.
	{"checklist.json", "checklist delete", "expectedState.lastSeq", `6`, "PROTOCOL.md §4.5 rules 1, 2"},
	{"checklist.json", "checklist delete", "expectedState.ignored", `0`, "PROTOCOL.md §4.5 rule 2"},
	{"checklist.json", "checklist delete", "expectedState.audit#len", `6`, "PROTOCOL.md §4.5 rule 6"},
	{"checklist.json", "checklist delete", "expectedState.columns", colsTwo(`"card0000001"`), "PROTOCOL.md §5 columns"},
	{"checklist.json", "checklist delete", "expectedState.cards.card0000001.history#len", `4`, "PROTOCOL.md §4.5 rule 6"},
	{"checklist.json", "checklist delete", "expectedState.cards.card0000001.checklist",
		`[{"itemId":"item0000002","text":"Beta","done":false}]`, "PROTOCOL.md §5 card fields"},

	// checklist.json / checklist text limits
	// seq 4: 498 "a", "é" and "rocket" = 500 code points, accepted (§4.3 checklist item 500).
	// seq 5: one more "a" = 501, ignored. seq 6: three spaces are empty after trimming, ignored.
	{"checklist.json", "checklist text limits", "expectedState.lastSeq", `6`, "PROTOCOL.md §4.5 rules 1, 2"},
	{"checklist.json", "checklist text limits", "expectedState.ignored", `2`, "PROTOCOL.md §4.3 checklist item 500 and the empty rule"},
	{"checklist.json", "checklist text limits", "expectedState.audit#len", `4`, "PROTOCOL.md §4.5 rule 6"},
	{"checklist.json", "checklist text limits", "expectedState.columns", colsTwo(`"card0000001"`), "PROTOCOL.md §5 columns"},
	{"checklist.json", "checklist text limits", "expectedState.cards.card0000001.history#len", `2`, "PROTOCOL.md §4.5 rule 6"},
	{"checklist.json", "checklist text limits", "expectedState.cards.card0000001.checklist#len", `1`, "PROTOCOL.md §4.3 checklist item 500"},
	{"checklist.json", "checklist text limits", "expectedState.cards.card0000001.checklist[0].text",
		`"` + strings.Repeat("a", 498) + "é🚀" + `"`, "PROTOCOL.md §4.3 (500 code points, stored trimmed)"},

	// checklist.json / checklist invalid events
	// seq 4 Alpha: applied. seq 5 unknown card, seq 6 item id already used, seq 7-9 unknown item,
	// seq 10 no text and no done, seq 11 done "yes", seq 12 move after itself: all ignored
	// (rules 11, 16).
	{"checklist.json", "checklist invalid events", "expectedState.lastSeq", `12`, "PROTOCOL.md §4.5 rules 1, 2"},
	{"checklist.json", "checklist invalid events", "expectedState.ignored", `8`, "PROTOCOL.md §4.5 rules 11, 16 and §4.3"},
	{"checklist.json", "checklist invalid events", "expectedState.audit#len", `4`, "PROTOCOL.md §4.5 rule 6"},
	{"checklist.json", "checklist invalid events", "expectedState.columns", colsTwo(`"card0000001"`), "PROTOCOL.md §5 columns"},
	{"checklist.json", "checklist invalid events", "expectedState.cards.card0000001.history#len", `2`, "PROTOCOL.md §4.5 rule 6"},
	{"checklist.json", "checklist invalid events", "expectedState.cards.card0000001.checklist",
		`[{"itemId":"item0000001","text":"Alpha","done":false}]`, "PROTOCOL.md §4.5 rules 11, 16"},

	// checklist.json / checklist on archived card
	// seq 4 card.archived: applied → To do is empty. seq 5 checklist.added on the archived card:
	// applied (rule 11), so the card keeps its column id and gets the item.
	{"checklist.json", "checklist on archived card", "expectedState.lastSeq", `5`, "PROTOCOL.md §4.5 rules 1, 2"},
	{"checklist.json", "checklist on archived card", "expectedState.ignored", `0`, "PROTOCOL.md §4.5 rule 11 (archived cards take checklist events)"},
	{"checklist.json", "checklist on archived card", "expectedState.audit#len", `5`, "PROTOCOL.md §4.5 rule 6"},
	{"checklist.json", "checklist on archived card", "expectedState.columns", colsTwo(``), "PROTOCOL.md §4.5 rule 10 and §5 columns"},
	{"checklist.json", "checklist on archived card", "expectedState.cards.card0000001.history#len", `3`, "PROTOCOL.md §4.5 rule 6"},
	{"checklist.json", "checklist on archived card", "expectedState.cards.card0000001.checklist#len", `1`, "PROTOCOL.md §4.5 rule 11"},
	{"checklist.json", "checklist on archived card", "expectedState.cards.card0000001.archived", `true`, "PROTOCOL.md §4.5 rule 9"},

	// checklist.json / checklist history
	// seq 4 add, seq 5 done, seq 6 move after null, seq 7 delete: applied.
	// seq 8 updated of itemNope001: ignored.
	{"checklist.json", "checklist history", "expectedState.lastSeq", `8`, "PROTOCOL.md §4.5 rules 1, 2"},
	{"checklist.json", "checklist history", "expectedState.ignored", `1`, "PROTOCOL.md §4.5 rule 16"},
	{"checklist.json", "checklist history", "expectedState.audit#len", `7`, "PROTOCOL.md §4.5 rule 6"},
	{"checklist.json", "checklist history", "expectedState.columns", colsTwo(`"card0000001"`), "PROTOCOL.md §5 columns"},
	{"checklist.json", "checklist history", "expectedState.cards.card0000001.checklist#len", `0`, "PROTOCOL.md §4.5 rule 6"},
	{"checklist.json", "checklist history", "expectedState.cards.card0000001.history#len", `5`, "PROTOCOL.md §4.5 rule 6"},
	{"checklist.json", "checklist history", "expectedState.cards.card0000001.history",
		`[{"seq":3,"type":"card.created","by":"memberAna01","at":1795770004000,"cardId":"card0000001","columnId":"colTodo0001"},` +
			`{"seq":4,"type":"checklist.added","by":"memberAna01","at":1795770005000,"cardId":"card0000001"},` +
			`{"seq":5,"type":"checklist.updated","by":"memberAna01","at":1795770006000,"cardId":"card0000001"},` +
			`{"seq":6,"type":"checklist.moved","by":"memberAna01","at":1795770007000,"cardId":"card0000001"},` +
			`{"seq":7,"type":"checklist.deleted","by":"memberAna01","at":1795770008000,"cardId":"card0000001"}]`,
		"PROTOCOL.md §4.5 rule 6 and §5 history fields"},
	// comments.json / comments add order
	// seq 1 room.created, seq 2 member.joined Ana, seq 3 member.joined Bo: applied (rule 7).
	// seq 4 card.created: applied. seq 5-7 comment.added: applied, appended in seq order; the
	// comment `at` is the envelope `ts` (§5: every time in the state is the envelope ts).
	{"comments.json", "comments add order", "expectedState.lastSeq", `7`, "PROTOCOL.md §4.5 rules 1, 2"},
	{"comments.json", "comments add order", "expectedState.ignored", `0`, "PROTOCOL.md §4.5 rule 2"},
	{"comments.json", "comments add order", "expectedState.audit#len", `7`, "PROTOCOL.md §4.5 rule 6"},
	{"comments.json", "comments add order", "expectedState.columns", colsTwo(`"card0000001"`), "PROTOCOL.md §5 columns"},
	{"comments.json", "comments add order", "expectedState.cards.card0000001.history#len", `4`, "PROTOCOL.md §4.5 rule 6"},
	{"comments.json", "comments add order", "expectedState.members#len", `2`, "PROTOCOL.md §4.5 rule 7"},
	{"comments.json", "comments add order", "expectedState.cards.card0000001.comments",
		`[{"commentId":"cmt00000001","by":"memberAna01","at":1795770005000,"text":"Hello **team**","edited":false},` +
			`{"commentId":"cmt00000002","by":"memberBo001","at":1795770006000,"text":"Hi","edited":false},` +
			`{"commentId":"cmt00000003","by":"memberAna01","at":1795770007000,"text":"Third","edited":false}]`,
		"PROTOCOL.md §5 comment fields (appended in seq order, at = envelope ts)"},

	// comments.json / comment edit by author
	// seq 4 comment.added: applied. seq 5 comment.edited by the same `by`: applied — the text
	// changes, `edited` becomes true and `at` stays (rule 12).
	{"comments.json", "comment edit by author", "expectedState.lastSeq", `5`, "PROTOCOL.md §4.5 rules 1, 2"},
	{"comments.json", "comment edit by author", "expectedState.ignored", `0`, "PROTOCOL.md §4.5 rule 12"},
	{"comments.json", "comment edit by author", "expectedState.audit#len", `5`, "PROTOCOL.md §4.5 rule 6"},
	{"comments.json", "comment edit by author", "expectedState.columns", colsTwo(`"card0000001"`), "PROTOCOL.md §5 columns"},
	{"comments.json", "comment edit by author", "expectedState.cards.card0000001.history#len", `3`, "PROTOCOL.md §4.5 rule 6"},
	{"comments.json", "comment edit by author", "expectedState.cards.card0000001.comments",
		`[{"commentId":"cmt00000001","by":"memberAna01","at":1795770004000,"text":"Edited version","edited":true}]`,
		"PROTOCOL.md §4.5 rule 12 (edited true, at unchanged)"},

	// comments.json / comment edit by another member
	// seq 5 comment.added by Ana. seq 6 comment.edited by Bo: ignored, the payload `by` is not the
	// author's (rule 12).
	{"comments.json", "comment edit by another member", "expectedState.lastSeq", `6`, "PROTOCOL.md §4.5 rules 1, 2"},
	{"comments.json", "comment edit by another member", "expectedState.ignored", `1`, "PROTOCOL.md §4.5 rule 12"},
	{"comments.json", "comment edit by another member", "expectedState.audit#len", `5`, "PROTOCOL.md §4.5 rule 6"},
	{"comments.json", "comment edit by another member", "expectedState.columns", colsTwo(`"card0000001"`), "PROTOCOL.md §5 columns"},
	{"comments.json", "comment edit by another member", "expectedState.cards.card0000001.history#len", `2`, "PROTOCOL.md §4.5 rule 6"},
	{"comments.json", "comment edit by another member", "expectedState.cards.card0000001.comments",
		`[{"commentId":"cmt00000001","by":"memberAna01","at":1795770005000,"text":"Ana's comment","edited":false}]`,
		"PROTOCOL.md §4.5 rule 12"},

	// comments.json / comment delete by author
	// seq 4 comment.added. seq 5 comment.deleted by the same `by`: applied (rule 12).
	{"comments.json", "comment delete by author", "expectedState.lastSeq", `5`, "PROTOCOL.md §4.5 rules 1, 2"},
	{"comments.json", "comment delete by author", "expectedState.ignored", `0`, "PROTOCOL.md §4.5 rule 12"},
	{"comments.json", "comment delete by author", "expectedState.audit#len", `5`, "PROTOCOL.md §4.5 rule 6"},
	{"comments.json", "comment delete by author", "expectedState.columns", colsTwo(`"card0000001"`), "PROTOCOL.md §5 columns"},
	{"comments.json", "comment delete by author", "expectedState.cards.card0000001.history#len", `3`, "PROTOCOL.md §4.5 rule 6"},
	{"comments.json", "comment delete by author", "expectedState.cards.card0000001.comments#len", `0`, "PROTOCOL.md §4.5 rule 12"},

	// comments.json / comment delete by another member with edit link
	// seq 5 comment.added by Bo. seq 6 comment.deleted by Ana with actor link:edit: ignored, not
	// the author and not the owner (rule 12).
	{"comments.json", "comment delete by another member with edit link", "expectedState.lastSeq", `6`, "PROTOCOL.md §4.5 rules 1, 2"},
	{"comments.json", "comment delete by another member with edit link", "expectedState.ignored", `1`, "PROTOCOL.md §4.5 rule 12"},
	{"comments.json", "comment delete by another member with edit link", "expectedState.audit#len", `5`, "PROTOCOL.md §4.5 rule 6"},
	{"comments.json", "comment delete by another member with edit link", "expectedState.columns", colsTwo(`"card0000001"`), "PROTOCOL.md §5 columns"},
	{"comments.json", "comment delete by another member with edit link", "expectedState.cards.card0000001.history#len", `2`, "PROTOCOL.md §4.5 rule 6"},
	{"comments.json", "comment delete by another member with edit link", "expectedState.cards.card0000001.comments#len", `1`, "PROTOCOL.md §4.5 rule 12"},

	// comments.json / comment delete by another member with owner actor
	// The same events, but seq 6 has actor link:owner: applied — the owner may delete any comment.
	{"comments.json", "comment delete by another member with owner actor", "expectedState.lastSeq", `6`, "PROTOCOL.md §4.5 rules 1, 2"},
	{"comments.json", "comment delete by another member with owner actor", "expectedState.ignored", `0`, "PROTOCOL.md §4.5 rule 12 (owner-role actor deletes)"},
	{"comments.json", "comment delete by another member with owner actor", "expectedState.audit#len", `6`, "PROTOCOL.md §4.5 rule 6"},
	{"comments.json", "comment delete by another member with owner actor", "expectedState.columns", colsTwo(`"card0000001"`), "PROTOCOL.md §5 columns"},
	{"comments.json", "comment delete by another member with owner actor", "expectedState.cards.card0000001.history#len", `3`, "PROTOCOL.md §4.5 rule 6"},
	{"comments.json", "comment delete by another member with owner actor", "expectedState.cards.card0000001.comments#len", `0`, "PROTOCOL.md §4.5 rule 12"},

	// comments.json / comment text limits
	// seq 4 "  Padded  ": applied and stored unchanged (§4.3: comments are not trimmed).
	// seq 5 5000 "a": applied. seq 6 edited to 5001 "b": ignored. seq 7 "   ": empty after
	// trimming, ignored.
	{"comments.json", "comment text limits", "expectedState.lastSeq", `7`, "PROTOCOL.md §4.5 rules 1, 2"},
	{"comments.json", "comment text limits", "expectedState.ignored", `2`, "PROTOCOL.md §4.3 comment 5000 and the empty rule"},
	{"comments.json", "comment text limits", "expectedState.audit#len", `5`, "PROTOCOL.md §4.5 rule 6"},
	{"comments.json", "comment text limits", "expectedState.columns", colsTwo(`"card0000001"`), "PROTOCOL.md §5 columns"},
	{"comments.json", "comment text limits", "expectedState.cards.card0000001.history#len", `3`, "PROTOCOL.md §4.5 rule 6"},
	{"comments.json", "comment text limits", "expectedState.cards.card0000001.comments#len", `2`, "PROTOCOL.md §4.3 comment 5000"},
	{"comments.json", "comment text limits", "expectedState.cards.card0000001.comments[0].text",
		`"  Padded  "`, "PROTOCOL.md §4.3 (a comment is stored unchanged)"},
	{"comments.json", "comment text limits", "expectedState.cards.card0000001.comments[1].text",
		`"` + strings.Repeat("a", 5000) + `"`, "PROTOCOL.md §4.3 comment 5000 held exactly"},

	// comments.json / comment invalid events
	// seq 4 unknown card, seq 5 applied, seq 6 unknown comment, seq 7 unknown comment,
	// seq 8 commentId already used: ignored (rule 12, 16).
	{"comments.json", "comment invalid events", "expectedState.lastSeq", `8`, "PROTOCOL.md §4.5 rules 1, 2"},
	{"comments.json", "comment invalid events", "expectedState.ignored", `4`, "PROTOCOL.md §4.5 rules 12, 16"},
	{"comments.json", "comment invalid events", "expectedState.audit#len", `4`, "PROTOCOL.md §4.5 rule 6"},
	{"comments.json", "comment invalid events", "expectedState.columns", colsTwo(`"card0000001"`), "PROTOCOL.md §5 columns"},
	{"comments.json", "comment invalid events", "expectedState.cards.card0000001.history#len", `2`, "PROTOCOL.md §4.5 rule 6"},
	{"comments.json", "comment invalid events", "expectedState.cards.card0000001.comments",
		`[{"commentId":"cmt00000001","by":"memberAna01","at":1795770005000,"text":"Real one","edited":false}]`,
		"PROTOCOL.md §4.5 rules 12, 16"},

	// comments.json / comment history
	// seq 4 card.created, seq 5 comment.added, seq 6 comment.edited by the author: applied.
	// seq 7 comment.edited by Bo: ignored. seq 8 comment.deleted by the author: applied.
	{"comments.json", "comment history", "expectedState.lastSeq", `8`, "PROTOCOL.md §4.5 rules 1, 2"},
	{"comments.json", "comment history", "expectedState.ignored", `1`, "PROTOCOL.md §4.5 rule 12"},
	{"comments.json", "comment history", "expectedState.audit#len", `7`, "PROTOCOL.md §4.5 rule 6"},
	{"comments.json", "comment history", "expectedState.columns", colsTwo(`"card0000001"`), "PROTOCOL.md §5 columns"},
	{"comments.json", "comment history", "expectedState.cards.card0000001.comments#len", `0`, "PROTOCOL.md §4.5 rule 6"},
	{"comments.json", "comment history", "expectedState.cards.card0000001.history#len", `4`, "PROTOCOL.md §4.5 rule 6"},
	{"comments.json", "comment history", "expectedState.cards.card0000001.history",
		`[{"seq":4,"type":"card.created","by":"memberAna01","at":1795770004000,"cardId":"card0000001","columnId":"colTodo0001"},` +
			`{"seq":5,"type":"comment.added","by":"memberAna01","at":1795770005000,"cardId":"card0000001"},` +
			`{"seq":6,"type":"comment.edited","by":"memberAna01","at":1795770006000,"cardId":"card0000001"},` +
			`{"seq":8,"type":"comment.deleted","by":"memberAna01","at":1795770008000,"cardId":"card0000001"}]`,
		"PROTOCOL.md §4.5 rule 6 and §5 history fields"},

	// assignees.json / assign two members and ai
	// seq 1 room.created, seq 2 member.joined Ana, seq 3 member.joined Bo: applied (rule 7).
	// seq 4 card.created: applied. seq 5-7 card.assigned (Bo, ai, Ana): applied — `ai` needs no
	// member, the two ids exist (rule 6).
	{"assignees.json", "assign two members and ai", "expectedState.lastSeq", `7`, "PROTOCOL.md §4.5 rules 1, 2"},
	{"assignees.json", "assign two members and ai", "expectedState.ignored", `0`, "PROTOCOL.md §4.5 rule 2"},
	{"assignees.json", "assign two members and ai", "expectedState.audit#len", `7`, "PROTOCOL.md §4.5 rule 6"},
	{"assignees.json", "assign two members and ai", "expectedState.columns", colsTwo(`"card0000001"`), "PROTOCOL.md §5 columns"},
	{"assignees.json", "assign two members and ai", "expectedState.members#len", `2`, "PROTOCOL.md §4.5 rule 7"},
	{"assignees.json", "assign two members and ai", "expectedState.cards.card0000001.history#len", `4`, "PROTOCOL.md §4.5 rule 6"},
	{"assignees.json", "assign two members and ai", "expectedState.cards.card0000001.assignees",
		`["memberBo001","ai","memberAna01"]`, "PROTOCOL.md §4.3 card.assigned (memberId may be ai)"},

	// assignees.json / unassign
	// seq 5 card.assigned Bo: applied. seq 6 card.unassigned Bo: applied (the pair exists).
	{"assignees.json", "unassign", "expectedState.lastSeq", `6`, "PROTOCOL.md §4.5 rules 1, 2"},
	{"assignees.json", "unassign", "expectedState.ignored", `0`, "PROTOCOL.md §4.5 rule 2"},
	{"assignees.json", "unassign", "expectedState.audit#len", `6`, "PROTOCOL.md §4.5 rule 6"},
	{"assignees.json", "unassign", "expectedState.columns", colsTwo(`"card0000001"`), "PROTOCOL.md §5 columns"},
	{"assignees.json", "unassign", "expectedState.cards.card0000001.history#len", `3`, "PROTOCOL.md §4.5 rule 6"},
	{"assignees.json", "unassign", "expectedState.cards.card0000001.assignees", `[]`, "PROTOCOL.md §4.3 card.unassigned"},

	// assignees.json / assign unknown member ignored; tok_ agent assigned
	// seq 4 card.assigned of memberXyz01: ignored, no such member (rule 16).
	// seq 5 member.joined of a tok_ agent under link:edit: applied (rule 18 exception: memberId
	// equals by). seq 6 card.assigned by that agent under its own actor token:abcdefghijk:
	// applied (rule 18; the actor was link:edit until OQ-31).
	{"assignees.json", "assign unknown member ignored; tok_ agent assigned", "expectedState.lastSeq", `6`, "PROTOCOL.md §4.5 rules 1, 2"},
	{"assignees.json", "assign unknown member ignored; tok_ agent assigned", "expectedState.ignored", `1`, "PROTOCOL.md §4.5 rule 16"},
	{"assignees.json", "assign unknown member ignored; tok_ agent assigned", "expectedState.audit#len", `5`, "PROTOCOL.md §4.5 rule 6"},
	{"assignees.json", "assign unknown member ignored; tok_ agent assigned", "expectedState.columns", colsTwo(`"card0000001"`), "PROTOCOL.md §5 columns"},
	{"assignees.json", "assign unknown member ignored; tok_ agent assigned", "expectedState.cards.card0000001.history#len", `2`, "PROTOCOL.md §4.5 rule 6"},
	{"assignees.json", "assign unknown member ignored; tok_ agent assigned", "expectedState.cards.card0000001.assignees",
		`["tok_abcdefghijk"]`, "PROTOCOL.md §4.5 rule 16 and §4.3 card.assigned"},
	{"assignees.json", "assign unknown member ignored; tok_ agent assigned", "expectedState.members.tok_abcdefghijk.kind",
		`"agent"`, "PROTOCOL.md §4.3 member.joined kind"},
	{"assignees.json", "assign unknown member ignored; tok_ agent assigned", "expectedState.audit[4].actor",
		`"token:abcdefghijk"`, "PROTOCOL.md §4.5 rule 18 and §5 audit actor"},

	// assignees.json / assign twice and unassign not assigned
	// seq 5 card.assigned Ana: applied. seq 6 the same pair: ignored. seq 7 card.unassigned of Bo,
	// who is not assigned: ignored.
	{"assignees.json", "assign twice and unassign not assigned", "expectedState.lastSeq", `7`, "PROTOCOL.md §4.5 rules 1, 2"},
	{"assignees.json", "assign twice and unassign not assigned", "expectedState.ignored", `2`, "PROTOCOL.md §4.5 rule 16 (the pair must be new / present)"},
	{"assignees.json", "assign twice and unassign not assigned", "expectedState.audit#len", `5`, "PROTOCOL.md §4.5 rule 6"},
	{"assignees.json", "assign twice and unassign not assigned", "expectedState.columns", colsTwo(`"card0000001"`), "PROTOCOL.md §5 columns"},
	{"assignees.json", "assign twice and unassign not assigned", "expectedState.cards.card0000001.history#len", `2`, "PROTOCOL.md §4.5 rule 6"},
	{"assignees.json", "assign twice and unassign not assigned", "expectedState.cards.card0000001.assignees",
		`["memberAna01"]`, "PROTOCOL.md §4.3 card.assigned"},

	// assignees.json / assign renamed member
	// seq 5 member.renamed Bo → Bob: applied. seq 6 card.assigned of that id: applied — the id did
	// not change (rule 7).
	{"assignees.json", "assign renamed member", "expectedState.lastSeq", `6`, "PROTOCOL.md §4.5 rules 1, 2"},
	{"assignees.json", "assign renamed member", "expectedState.ignored", `0`, "PROTOCOL.md §4.5 rule 7"},
	{"assignees.json", "assign renamed member", "expectedState.audit#len", `6`, "PROTOCOL.md §4.5 rule 6"},
	{"assignees.json", "assign renamed member", "expectedState.columns", colsTwo(`"card0000001"`), "PROTOCOL.md §5 columns"},
	{"assignees.json", "assign renamed member", "expectedState.cards.card0000001.history#len", `2`, "PROTOCOL.md §4.5 rule 6"},
	{"assignees.json", "assign renamed member", "expectedState.cards.card0000001.assignees",
		`["memberBo001"]`, "PROTOCOL.md §4.3 card.assigned"},
	{"assignees.json", "assign renamed member", "expectedState.members.memberBo001.name", `"Bob"`, "PROTOCOL.md §4.5 rule 7"},

	// assignees.json / assign on unknown card
	// seq 4 card.assigned of card0000002: ignored, that card does not exist (rule 16).
	{"assignees.json", "assign on unknown card", "expectedState.lastSeq", `4`, "PROTOCOL.md §4.5 rules 1, 2"},
	{"assignees.json", "assign on unknown card", "expectedState.ignored", `1`, "PROTOCOL.md §4.5 rule 16"},
	{"assignees.json", "assign on unknown card", "expectedState.audit#len", `3`, "PROTOCOL.md §4.5 rule 6"},
	{"assignees.json", "assign on unknown card", "expectedState.columns", colsTwo(`"card0000001"`), "PROTOCOL.md §5 columns"},
	{"assignees.json", "assign on unknown card", "expectedState.cards.card0000001.history#len", `1`, "PROTOCOL.md §4.5 rule 6"},
	{"assignees.json", "assign on unknown card", "expectedState.cards.card0000001.assignees", `[]`, "PROTOCOL.md §4.5 rule 16"},

	// assignees.json / card deleted removes assignments
	// seq 5 card.assigned Bo: applied. seq 6 card.deleted: applied, so the card and its assignees
	// are gone (rule 9).
	{"assignees.json", "card deleted removes assignments", "expectedState.lastSeq", `6`, "PROTOCOL.md §4.5 rules 1, 2"},
	{"assignees.json", "card deleted removes assignments", "expectedState.lastSeq", `6`, "PROTOCOL.md §4.5 rules 1, 2"},
	{"assignees.json", "card deleted removes assignments", "expectedState.ignored", `0`, "PROTOCOL.md §4.5 rule 9"},
	{"assignees.json", "card deleted removes assignments", "expectedState.audit#len", `6`, "PROTOCOL.md §4.5 rule 6"},
	{"assignees.json", "card deleted removes assignments", "expectedState.columns", colsTwo(``), "PROTOCOL.md §4.5 rule 9"},
	{"assignees.json", "card deleted removes assignments", "expectedState.cards#len", `0`, "PROTOCOL.md §4.5 rule 9"},

	// labels.json / labels create three colours
	// seq 1 room.created, seq 2 member.joined, seq 3 card.created: applied.
	// seq 4-6 label.created (red Bug, blue ui, teal "  Padded  "): applied; the name is stored
	// trimmed (rule 4) and label events add no card history (rule 6).
	{"labels.json", "labels create three colours", "expectedState.lastSeq", `6`, "PROTOCOL.md §4.5 rules 1, 2"},
	{"labels.json", "labels create three colours", "expectedState.ignored", `0`, "PROTOCOL.md §4.5 rule 2"},
	{"labels.json", "labels create three colours", "expectedState.audit#len", `6`, "PROTOCOL.md §4.5 rule 6"},
	{"labels.json", "labels create three colours", "expectedState.columns", colsTwo(`"card0000001"`), "PROTOCOL.md §5 columns"},
	{"labels.json", "labels create three colours", "expectedState.cards.card0000001.history#len", `1`, "PROTOCOL.md §4.5 rule 6 (no card history for labels)"},
	{"labels.json", "labels create three colours", "expectedState.labels#len", `3`, "PROTOCOL.md §4.3 label.created"},
	{"labels.json", "labels create three colours", "expectedState.labels.label000003",
		`{"name":"Padded","color":"teal"}`, "PROTOCOL.md §4.5 rule 4 (label name stored trimmed) and §5 label fields"},

	// labels.json / label update name only, colour only, both
	// seq 4 label.created Bug red. seq 5 name only, seq 6 colour only, seq 7 both: applied — only
	// the present keys change (rule 8 for columns, the same shape for labels).
	{"labels.json", "label update name only, colour only, both", "expectedState.lastSeq", `7`, "PROTOCOL.md §4.5 rules 1, 2"},
	{"labels.json", "label update name only, colour only, both", "expectedState.ignored", `0`, "PROTOCOL.md §4.5 rule 13"},
	{"labels.json", "label update name only, colour only, both", "expectedState.audit#len", `7`, "PROTOCOL.md §4.5 rule 6"},
	{"labels.json", "label update name only, colour only, both", "expectedState.columns", colsTwo(`"card0000001"`), "PROTOCOL.md §5 columns"},
	{"labels.json", "label update name only, colour only, both", "expectedState.cards.card0000001.history#len", `1`, "PROTOCOL.md §4.5 rule 6"},
	{"labels.json", "label update name only, colour only, both", "expectedState.labels.label000001",
		`{"name":"Defect","color":"orange"}`, "PROTOCOL.md §4.3 label.updated"},

	// labels.json / label duplicate name ascii folding
	// seq 4 Bug. seq 5 " bug " folds to the same name: ignored. seq 6 "BUG" too: ignored.
	// seq 7 "Ä" and seq 8 "ä" differ — only A-Z fold (§4.3): both applied.
	{"labels.json", "label duplicate name ascii folding", "expectedState.lastSeq", `8`, "PROTOCOL.md §4.5 rules 1, 2"},
	{"labels.json", "label duplicate name ascii folding", "expectedState.ignored", `2`, "PROTOCOL.md §4.3 (ASCII-only folding of label names)"},
	{"labels.json", "label duplicate name ascii folding", "expectedState.audit#len", `6`, "PROTOCOL.md §4.5 rule 6"},
	{"labels.json", "label duplicate name ascii folding", "expectedState.columns", colsTwo(`"card0000001"`), "PROTOCOL.md §5 columns"},
	{"labels.json", "label duplicate name ascii folding", "expectedState.cards.card0000001.history#len", `1`, "PROTOCOL.md §4.5 rule 6"},
	{"labels.json", "label duplicate name ascii folding", "expectedState.labels#len", `3`, "PROTOCOL.md §4.3 label name folding"},

	// labels.json / label rename to own name other case
	// seq 4 Bug. seq 5 renames the same label to "BUG": only its own name folds equal, so the
	// event is applied (§4.3: a name is unique per room; a label is not its own duplicate).
	{"labels.json", "label rename to own name other case", "expectedState.lastSeq", `5`, "PROTOCOL.md §4.5 rules 1, 2"},
	{"labels.json", "label rename to own name other case", "expectedState.ignored", `0`, "PROTOCOL.md §4.3 label name rule"},
	{"labels.json", "label rename to own name other case", "expectedState.audit#len", `5`, "PROTOCOL.md §4.5 rule 6"},
	{"labels.json", "label rename to own name other case", "expectedState.columns", colsTwo(`"card0000001"`), "PROTOCOL.md §5 columns"},
	{"labels.json", "label rename to own name other case", "expectedState.cards.card0000001.history#len", `1`, "PROTOCOL.md §4.5 rule 6"},
	{"labels.json", "label rename to own name other case", "expectedState.labels.label000001",
		`{"name":"BUG","color":"red"}`, "PROTOCOL.md §4.3 label.updated"},

	// labels.json / label rename to another label name
	// seq 4 Bug, seq 5 ui. seq 6 renames Bug to "UI": it folds equal to the other label's name, so
	// it is ignored (§4.3).
	{"labels.json", "label rename to another label name", "expectedState.lastSeq", `6`, "PROTOCOL.md §4.5 rules 1, 2"},
	{"labels.json", "label rename to another label name", "expectedState.ignored", `1`, "PROTOCOL.md §4.3 label name rule"},
	{"labels.json", "label rename to another label name", "expectedState.audit#len", `5`, "PROTOCOL.md §4.5 rule 6"},
	{"labels.json", "label rename to another label name", "expectedState.columns", colsTwo(`"card0000001"`), "PROTOCOL.md §5 columns"},
	{"labels.json", "label rename to another label name", "expectedState.cards.card0000001.history#len", `1`, "PROTOCOL.md §4.5 rule 6"},
	{"labels.json", "label rename to another label name", "expectedState.labels.label000001",
		`{"name":"Bug","color":"red"}`, "PROTOCOL.md §4.3 label name rule"},

	// labels.json / label invalid events
	// seq 4 Bug: applied. seq 5 colour "mauve" not in the palette, seq 6 empty name, seq 7 name 41
	// code points, seq 8 and 9 unknown label id: all ignored (§4.3, rule 16).
	{"labels.json", "label invalid events", "expectedState.lastSeq", `9`, "PROTOCOL.md §4.5 rules 1, 2"},
	{"labels.json", "label invalid events", "expectedState.ignored", `5`, "PROTOCOL.md §4.3 label colours and name 40, §4.5 rule 16"},
	{"labels.json", "label invalid events", "expectedState.audit#len", `4`, "PROTOCOL.md §4.5 rule 6"},
	{"labels.json", "label invalid events", "expectedState.columns", colsTwo(`"card0000001"`), "PROTOCOL.md §5 columns"},
	{"labels.json", "label invalid events", "expectedState.cards.card0000001.history#len", `1`, "PROTOCOL.md §4.5 rule 6"},
	{"labels.json", "label invalid events", "expectedState.labels#len", `1`, "PROTOCOL.md §4.3"},
	{"labels.json", "label invalid events", "expectedState.labels.label000001", `{"name":"Bug","color":"red"}`, "PROTOCOL.md §4.3"},

	// labels.json / card labeled and unlabeled
	// seq 4, 5 two labels. seq 6 labeled label000001, seq 7 labeled label000002: applied.
	// seq 8 labeled label000002 again: ignored. seq 9 unlabeled label000001: applied.
	// seq 10 unlabeled it again: ignored. seq 11 labeled label000099, no such label: ignored.
	{"labels.json", "card labeled and unlabeled", "expectedState.lastSeq", `11`, "PROTOCOL.md §4.5 rules 1, 2"},
	{"labels.json", "card labeled and unlabeled", "expectedState.ignored", `3`, "PROTOCOL.md §4.5 rule 16 (the pair must be new / present)"},
	{"labels.json", "card labeled and unlabeled", "expectedState.audit#len", `8`, "PROTOCOL.md §4.5 rule 6"},
	{"labels.json", "card labeled and unlabeled", "expectedState.columns", colsTwo(`"card0000001"`), "PROTOCOL.md §5 columns"},
	{"labels.json", "card labeled and unlabeled", "expectedState.cards.card0000001.history#len", `4`, "PROTOCOL.md §4.5 rule 6"},
	{"labels.json", "card labeled and unlabeled", "expectedState.cards.card0000001.labels",
		`["label000002"]`, "PROTOCOL.md §4.3 card.labeled / card.unlabeled"},

	// labels.json / label deleted removes it from cards
	// seq 5 card0000002 in Done. seq 6 column.deleted Done: applied — the card is archived and
	// keeps its column id (rules 8, 10). seq 7 label Bug. seq 8 and 9 label the two cards: applied
	// (an archived card takes card.labeled, rule 10). seq 10 label.deleted: applied and removes
	// the label from both cards; it adds an audit entry only (rule 6).
	{"labels.json", "label deleted removes it from cards", "expectedState.lastSeq", `10`, "PROTOCOL.md §4.5 rules 1, 2"},
	{"labels.json", "label deleted removes it from cards", "expectedState.ignored", `0`, "PROTOCOL.md §4.5 rule 13"},
	{"labels.json", "label deleted removes it from cards", "expectedState.audit#len", `10`, "PROTOCOL.md §4.5 rule 6"},
	{"labels.json", "label deleted removes it from cards", "expectedState.columns#len", `1`, "PROTOCOL.md §4.5 rule 8"},
	{"labels.json", "label deleted removes it from cards", "expectedState.columns",
		`[{"columnId":"colTodo0001","title":"To do","done":false,"limit":null,"cards":["card0000001"]}]`, "PROTOCOL.md §4.5 rule 8 and §5 columns"},
	{"labels.json", "label deleted removes it from cards", "expectedState.cards.card0000001.history#len", `2`, "PROTOCOL.md §4.5 rule 6"},
	{"labels.json", "label deleted removes it from cards", "expectedState.columns[0].cards",
		`["card0000001"]`, "PROTOCOL.md §5 columns"},
	{"labels.json", "label deleted removes it from cards", "expectedState.labels#len", `0`, "PROTOCOL.md §4.3 label.deleted"},
	{"labels.json", "label deleted removes it from cards", "expectedState.cards.card0000001.labels", `[]`, "PROTOCOL.md §4.3 label.deleted"},
	{"labels.json", "label deleted removes it from cards", "expectedState.cards.card0000002.labels", `[]`, "PROTOCOL.md §4.3 label.deleted"},
	{"labels.json", "label deleted removes it from cards", "expectedState.cards.card0000002.history#len", `3`,
		"PROTOCOL.md §4.5 rule 6 (created, column.deleted, labeled)"},

	// labels.json / label history
	// seq 4 card.created. seq 5 label.created: applied, audit only. seq 6 card.labeled: applied.
	{"labels.json", "label history", "expectedState.lastSeq", `6`, "PROTOCOL.md §4.5 rules 1, 2"},
	{"labels.json", "label history", "expectedState.ignored", `0`, "PROTOCOL.md §4.5 rule 2"},
	{"labels.json", "label history", "expectedState.audit#len", `6`, "PROTOCOL.md §4.5 rule 6"},
	{"labels.json", "label history", "expectedState.columns", colsTwo(`"card0000001"`), "PROTOCOL.md §5 columns"},
	{"labels.json", "label history", "expectedState.cards.card0000001.labels", `["label000001"]`, "PROTOCOL.md §4.3 card.labeled"},
	{"labels.json", "label history", "expectedState.cards.card0000001.history#len", `2`, "PROTOCOL.md §4.5 rule 6"},
	{"labels.json", "label history", "expectedState.cards.card0000001.history",
		`[{"seq":4,"type":"card.created","by":"memberAna01","at":1795770004000,"cardId":"card0000001","columnId":"colTodo0001"},` +
			`{"seq":6,"type":"card.labeled","by":"memberAna01","at":1795770006000,"cardId":"card0000001"}]`,
		"PROTOCOL.md §4.5 rule 6 and §5 history fields"},

	// priority-dates.json / priority each value
	// seq 1 room.created, seq 2 member.joined, seq 3 card.created: applied.
	// seq 4-8 card.updated with low, medium, high, urgent, none: each in the §4.3 list, so all
	// applied.
	{"priority-dates.json", "priority each value", "expectedState.lastSeq", `8`, "PROTOCOL.md §4.5 rules 1, 2"},
	{"priority-dates.json", "priority each value", "expectedState.ignored", `0`, "PROTOCOL.md §4.3 priority values"},
	{"priority-dates.json", "priority each value", "expectedState.audit#len", `8`, "PROTOCOL.md §4.5 rule 6"},
	{"priority-dates.json", "priority each value", "expectedState.columns", colsTwo(`"card0000001"`), "PROTOCOL.md §5 columns"},
	{"priority-dates.json", "priority each value", "expectedState.cards.card0000001.history#len", `6`, "PROTOCOL.md §4.5 rule 6"},
	{"priority-dates.json", "priority each value", "expectedState.cards.card0000001.priority", `"none"`, "PROTOCOL.md §4.3 card.updated priority"},

	// priority-dates.json / dates set and clear
	// seq 4 start 2026-12-01 with due 2026-12-10: applied, start is not after due.
	// seq 5 due null: applied, so only the start remains.
	{"priority-dates.json", "dates set and clear", "expectedState.lastSeq", `5`, "PROTOCOL.md §4.5 rules 1, 2"},
	{"priority-dates.json", "dates set and clear", "expectedState.ignored", `0`, "PROTOCOL.md §4.3 card.updated dates"},
	{"priority-dates.json", "dates set and clear", "expectedState.audit#len", `5`, "PROTOCOL.md §4.5 rule 6"},
	{"priority-dates.json", "dates set and clear", "expectedState.columns", colsTwo(`"card0000001"`), "PROTOCOL.md §5 columns"},
	{"priority-dates.json", "dates set and clear", "expectedState.cards.card0000001.history#len", `3`, "PROTOCOL.md §4.5 rule 6"},
	{"priority-dates.json", "dates set and clear", "expectedState.cards.card0000001.startDate", `"2026-12-01"`, "PROTOCOL.md §4.3 card.updated startDate"},
	{"priority-dates.json", "dates set and clear", "expectedState.cards.card0000001.dueDate", `null`, "PROTOCOL.md §4.3 card.updated dueDate null"},

	// priority-dates.json / start after due refused
	// seq 4 due 2026-12-01: applied. seq 5 start 2026-12-10 is after it: ignored, and so is
	// seq 6 (start 2027-01-01 with a new title) — the whole event is refused (rule 9).
	{"priority-dates.json", "start after due refused", "expectedState.lastSeq", `6`, "PROTOCOL.md §4.5 rules 1, 2"},
	{"priority-dates.json", "start after due refused", "expectedState.ignored", `2`, "PROTOCOL.md §4.5 rule 9 (start > due refuses the event)"},
	{"priority-dates.json", "start after due refused", "expectedState.audit#len", `4`, "PROTOCOL.md §4.5 rule 6"},
	{"priority-dates.json", "start after due refused", "expectedState.columns", colsTwo(`"card0000001"`), "PROTOCOL.md §5 columns"},
	{"priority-dates.json", "start after due refused", "expectedState.cards.card0000001.history#len", `2`, "PROTOCOL.md §4.5 rule 6"},
	{"priority-dates.json", "start after due refused", "expectedState.cards.card0000001.startDate", `null`, "PROTOCOL.md §4.5 rule 9"},
	{"priority-dates.json", "start after due refused", "expectedState.cards.card0000001.dueDate", `"2026-12-01"`, "PROTOCOL.md §4.3 card.updated"},
	{"priority-dates.json", "start after due refused", "expectedState.cards.card0000001.title", `"card0000001"`, "PROTOCOL.md §4.5 rule 9 (an ignored event changes nothing)"},

	// priority-dates.json / start equals due accepted
	// seq 4 start and due both 2026-12-05: applied — only start > due is refused (rule 9).
	{"priority-dates.json", "start equals due accepted", "expectedState.lastSeq", `4`, "PROTOCOL.md §4.5 rules 1, 2"},
	{"priority-dates.json", "start equals due accepted", "expectedState.ignored", `0`, "PROTOCOL.md §4.5 rule 9"},
	{"priority-dates.json", "start equals due accepted", "expectedState.audit#len", `4`, "PROTOCOL.md §4.5 rule 6"},
	{"priority-dates.json", "start equals due accepted", "expectedState.columns", colsTwo(`"card0000001"`), "PROTOCOL.md §5 columns"},
	{"priority-dates.json", "start equals due accepted", "expectedState.cards.card0000001.history#len", `2`, "PROTOCOL.md §4.5 rule 6"},
	{"priority-dates.json", "start equals due accepted", "expectedState.cards.card0000001.startDate", `"2026-12-05"`, "PROTOCOL.md §4.3 card.updated"},
	{"priority-dates.json", "start equals due accepted", "expectedState.cards.card0000001.dueDate", `"2026-12-05"`, "PROTOCOL.md §4.3 card.updated"},

	// priority-dates.json / due earlier than existing start refused
	// seq 4 start 2026-12-10 with due 2026-12-20: applied. seq 5 due 2026-12-01 would leave the
	// start after the due: ignored (rule 9).
	{"priority-dates.json", "due earlier than existing start refused", "expectedState.lastSeq", `5`, "PROTOCOL.md §4.5 rules 1, 2"},
	{"priority-dates.json", "due earlier than existing start refused", "expectedState.ignored", `1`, "PROTOCOL.md §4.5 rule 9"},
	{"priority-dates.json", "due earlier than existing start refused", "expectedState.audit#len", `4`, "PROTOCOL.md §4.5 rule 6"},
	{"priority-dates.json", "due earlier than existing start refused", "expectedState.columns", colsTwo(`"card0000001"`), "PROTOCOL.md §5 columns"},
	{"priority-dates.json", "due earlier than existing start refused", "expectedState.cards.card0000001.history#len", `2`, "PROTOCOL.md §4.5 rule 6"},
	{"priority-dates.json", "due earlier than existing start refused", "expectedState.cards.card0000001.dueDate", `"2026-12-20"`, "PROTOCOL.md §4.5 rule 9"},

	// priority-dates.json / invalid dates
	// seq 4 2026-02-29 does not exist, seq 6 month 13, seq 7 and 8 wrong shape, seq 9 empty,
	// seq 10 year 0000, seq 11 a number: all ignored (§4.3 date rule). seq 5 2028-02-29 is a real
	// leap day: applied.
	{"priority-dates.json", "invalid dates", "expectedState.lastSeq", `11`, "PROTOCOL.md §4.5 rules 1, 2"},
	{"priority-dates.json", "invalid dates", "expectedState.ignored", `7`, "PROTOCOL.md §4.3 date rule (real YYYY-MM-DD, year 0001-9999)"},
	{"priority-dates.json", "invalid dates", "expectedState.audit#len", `4`, "PROTOCOL.md §4.5 rule 6"},
	{"priority-dates.json", "invalid dates", "expectedState.columns", colsTwo(`"card0000001"`), "PROTOCOL.md §5 columns"},
	{"priority-dates.json", "invalid dates", "expectedState.cards.card0000001.history#len", `2`, "PROTOCOL.md §4.5 rule 6"},
	{"priority-dates.json", "invalid dates", "expectedState.cards.card0000001.dueDate", `"2028-02-29"`, "PROTOCOL.md §4.3 date rule"},

	// priority-dates.json / invalid priority
	// seq 4 "critical", seq 5 "" and seq 6 null are not in the §4.3 list: all ignored.
	{"priority-dates.json", "invalid priority", "expectedState.lastSeq", `6`, "PROTOCOL.md §4.5 rules 1, 2"},
	{"priority-dates.json", "invalid priority", "expectedState.ignored", `3`, "PROTOCOL.md §4.3 priority values"},
	{"priority-dates.json", "invalid priority", "expectedState.audit#len", `3`, "PROTOCOL.md §4.5 rule 6"},
	{"priority-dates.json", "invalid priority", "expectedState.columns", colsTwo(`"card0000001"`), "PROTOCOL.md §5 columns"},
	{"priority-dates.json", "invalid priority", "expectedState.cards.card0000001.history#len", `1`, "PROTOCOL.md §4.5 rule 6"},
	{"priority-dates.json", "invalid priority", "expectedState.cards.card0000001.priority", `"none"`, "PROTOCOL.md §4.3 card fields"},

	// priority-dates.json / overdue derived
	// seq 3-7 five cards in To do, each after null → card0000005 first, card0000001 last.
	// seq 8 card0000001 due 2026-11-30, seq 9 card0000002 due 2026-12-01 (today), seq 10
	// card0000003 due 2026-11-30: applied. seq 11 moves card0000003 to Done: applied, so it is not
	// overdue (§5 derived). seq 12 card0000004 due 2026-11-01, seq 13 archives it: applied, so it
	// is not overdue either. Overdue on 2026-12-01 is card0000001 only.
	{"priority-dates.json", "overdue derived", "expectedState.lastSeq", `13`, "PROTOCOL.md §4.5 rules 1, 2"},
	{"priority-dates.json", "overdue derived", "expectedState.ignored", `0`, "PROTOCOL.md §4.5 rule 2"},
	{"priority-dates.json", "overdue derived", "expectedState.audit#len", `13`, "PROTOCOL.md §4.5 rule 6"},
	{"priority-dates.json", "overdue derived", "expectedState.columns",
		`[{"columnId":"colTodo0001","title":"To do","done":false,"limit":null,"cards":["card0000005","card0000002","card0000001"]},` +
			`{"columnId":"colDone0001","title":"Done","done":true,"limit":null,"cards":["card0000003"]}]`,
		"PROTOCOL.md §4.5 rules 5, 9, 10 and §5 columns (an archived card is in no list)"},
	{"priority-dates.json", "overdue derived", "expectedState.cards.card0000003.history#len", `3`, "PROTOCOL.md §4.5 rule 6"},
	{"priority-dates.json", "overdue derived", "expectedState.cards.card0000004.history#len", `3`, "PROTOCOL.md §4.5 rule 6"},
	{"priority-dates.json", "overdue derived", "expectedState.cards.card0000001.history#len", `2`, "PROTOCOL.md §4.5 rule 6"},
	{"priority-dates.json", "overdue derived", "expectedState.cards.card0000002.history#len", `2`, "PROTOCOL.md §4.5 rule 6"},
	{"priority-dates.json", "overdue derived", "expectedState.cards.card0000005.history#len", `1`, "PROTOCOL.md §4.5 rule 6"},
	{"priority-dates.json", "overdue derived", "expectedState.cards.card0000004.archived", `true`, "PROTOCOL.md §4.5 rule 9"},
	{"priority-dates.json", "overdue derived", "expectedDerived.today", `"2026-12-01"`, "PROTOCOL.md §13 expectedDerived"},
	{"priority-dates.json", "overdue derived", "expectedDerived.overdue", `["card0000001"]`,
		"PROTOCOL.md §5 derived (due before today, not archived, not in a done column)"},
	// actors.json — token authorship (PROTOCOL.md §4.5 rule 18, OQ-20, P3-13). Every case starts
	// with room.created at seq 1 (link:owner, by Ana): one column To do, no member.
	// The one-column list below is the §5 shape of that room.

	// actors.json / forged token by from a join link
	// seq 2 card.created by tok_AAAAAAAAAAA under link:edit: ignored (B1, not a member.joined).
	{"actors.json", "forged token by from a join link", "expectedState.lastSeq", `2`, "PROTOCOL.md §4.5 rules 1, 2"},
	{"actors.json", "forged token by from a join link", "expectedState.ignored", `1`, "PROTOCOL.md §4.5 rule 18 (B1)"},
	{"actors.json", "forged token by from a join link", "expectedState.audit#len", `1`, "PROTOCOL.md §4.5 rule 6 (ignored adds no audit)"},
	{"actors.json", "forged token by from a join link", "expectedState.columns", colsOne(""), "PROTOCOL.md §5 columns"},
	{"actors.json", "forged token by from a join link", "expectedState.cards#len", `0`, "PROTOCOL.md §4.5 rule 18 (B1)"},

	// actors.json / token posting as a person
	// seq 2 card.created by Ana under token:AAAAAAAAAAA: ignored (B2).
	// seq 3 card.created by tok_BBBBBBBBBBB under token:AAAAAAAAAAA: ignored (B1 and B2).
	{"actors.json", "token posting as a person", "expectedState.lastSeq", `3`, "PROTOCOL.md §4.5 rules 1, 2"},
	{"actors.json", "token posting as a person", "expectedState.ignored", `2`, "PROTOCOL.md §4.5 rule 18 (B2)"},
	{"actors.json", "token posting as a person", "expectedState.audit#len", `1`, "PROTOCOL.md §4.5 rule 6 (ignored adds no audit)"},
	{"actors.json", "token posting as a person", "expectedState.columns", colsOne(""), "PROTOCOL.md §5 columns"},
	{"actors.json", "token posting as a person", "expectedState.cards#len", `0`, "PROTOCOL.md §4.5 rule 18 (B2)"},

	// actors.json / browser announces a new token
	// seq 2 member.joined tok_AAAAAAAAAAA by Ana under link:edit: applied (by is not a token id).
	// seq 3 member.joined tok_AAAAAAAAAAA by tok_AAAAAAAAAAA under link:edit: applied (the rule 18
	//   exception; re-join with the same name and kind).
	// seq 4 member.joined tok_BBBBBBBBBBB by tok_AAAAAAAAAAA under link:edit: ignored (memberId is
	//   not by, so no exception: B1).
	{"actors.json", "browser announces a new token", "expectedState.lastSeq", `4`, "PROTOCOL.md §4.5 rules 1, 2"},
	{"actors.json", "browser announces a new token", "expectedState.ignored", `1`, "PROTOCOL.md §4.5 rule 18 (B1, exception needs memberId == by)"},
	{"actors.json", "browser announces a new token", "expectedState.audit#len", `3`, "PROTOCOL.md §4.5 rule 6"},
	{"actors.json", "browser announces a new token", "expectedState.columns", colsOne(""), "PROTOCOL.md §5 columns"},
	{"actors.json", "browser announces a new token", "expectedState.members",
		`{"tok_AAAAAAAAAAA":{"name":"Agent A","kind":"agent"}}`, "PROTOCOL.md §4.5 rules 7 and 18 (exception)"},
	{"actors.json", "browser announces a new token", "expectedState.audit[2].by", `"tok_AAAAAAAAAAA"`, "PROTOCOL.md §4.5 rule 18 (exception)"},
	{"actors.json", "browser announces a new token", "expectedState.audit[2].actor", `"link:edit"`, "PROTOCOL.md §5 audit actor"},

	// actors.json / token acts as itself
	// seq 2 card.created by tok_AAAAAAAAAAA under token:AAAAAAAAAAA: applied (rule 9, createdBy is
	//   the token member). seq 3 card.moved by Ana under link:edit: applied (rule 18 does not
	//   touch a person's by under a link actor).
	{"actors.json", "token acts as itself", "expectedState.lastSeq", `3`, "PROTOCOL.md §4.5 rules 1, 2"},
	{"actors.json", "token acts as itself", "expectedState.ignored", `0`, "PROTOCOL.md §4.5 rule 18"},
	{"actors.json", "token acts as itself", "expectedState.audit#len", `3`, "PROTOCOL.md §4.5 rule 6"},
	{"actors.json", "token acts as itself", "expectedState.columns", colsOne(`"card0000001"`), "PROTOCOL.md §5 columns"},
	{"actors.json", "token acts as itself", "expectedState.cards.card0000001.history#len", `2`, "PROTOCOL.md §4.5 rule 6"},
	{"actors.json", "token acts as itself", "expectedState.cards.card0000001.createdBy", `"tok_AAAAAAAAAAA"`, "PROTOCOL.md §4.5 rule 9"},
	{"actors.json", "token acts as itself", "expectedState.audit[1].actor", `"token:AAAAAAAAAAA"`, "PROTOCOL.md §5 audit actor"},
}

// readVectorCases returns the decoded cases of testdata/vectors/events/<file>, by case name.
func readVectorCases(t *testing.T, file string) map[string]map[string]any {
	t.Helper()
	data, err := os.ReadFile(filepath.Join(vectorsDir, file))
	if err != nil {
		t.Fatalf("%s: %v", file, err)
	}
	var vf struct {
		Cases []map[string]any `json:"cases"`
	}
	if err := json.Unmarshal(data, &vf); err != nil {
		t.Fatalf("%s: %v", file, err)
	}
	out := make(map[string]map[string]any, len(vf.Cases))
	for _, c := range vf.Cases {
		name, _ := c["name"].(string)
		out[name] = c
	}
	return out
}

// lookupFact returns the canonical JSON at path in the case object c (a decoded case of a vector
// file), or an error when a segment is missing or has the wrong type.
func lookupFact(c map[string]any, path string) ([]byte, error) {
	var cur any = c
	for _, seg := range strings.Split(path, ".") {
		if seg == "" {
			return nil, fmt.Errorf("%s: empty segment", path)
		}
		wantLen := false
		if strings.HasSuffix(seg, "#len") {
			wantLen = true
			seg = strings.TrimSuffix(seg, "#len")
		}
		idx := -1
		if i := strings.IndexByte(seg, '['); i >= 0 {
			if !strings.HasSuffix(seg, "]") {
				return nil, fmt.Errorf("%s: bad index in %q", path, seg)
			}
			n, err := strconv.Atoi(seg[i+1 : len(seg)-1])
			if err != nil || n < 0 {
				return nil, fmt.Errorf("%s: bad index in %q", path, seg)
			}
			idx = n
			seg = seg[:i]
		}
		if seg != "" {
			m, ok := cur.(map[string]any)
			if !ok {
				return nil, fmt.Errorf("%s: %q is not an object", path, seg)
			}
			v, ok := m[seg]
			if !ok {
				return nil, fmt.Errorf("%s: key %q is missing", path, seg)
			}
			cur = v
		}
		if idx >= 0 {
			arr, ok := cur.([]any)
			if !ok {
				return nil, fmt.Errorf("%s: %q is not an array", path, seg)
			}
			if idx >= len(arr) {
				return nil, fmt.Errorf("%s: index %d past the end (%d)", path, idx, len(arr))
			}
			cur = arr[idx]
		}
		if wantLen {
			switch v := cur.(type) {
			case []any:
				cur = float64(len(v))
			case map[string]any:
				cur = float64(len(v))
			default:
				return nil, fmt.Errorf("%s: #len on %T", path, cur)
			}
		}
	}
	raw, err := json.Marshal(cur)
	if err != nil {
		return nil, err
	}
	return raw, nil
}

// factMismatch returns an error when the fact value want differs from the value got found in the
// file; both are canonicalised first, so key order and spacing do not matter.
func factMismatch(want, got []byte) error {
	w, err := canonicalize(want)
	if err != nil {
		return fmt.Errorf("fact value %s is not JSON: %w", want, err)
	}
	g, err := canonicalize(got)
	if err != nil {
		return fmt.Errorf("file value %s is not JSON: %w", got, err)
	}
	if !bytes.Equal(w, g) {
		return fmt.Errorf("want %s, file has %s", w, g)
	}
	return nil
}

// TestVectorFacts checks every fact of vectorFacts against the file on disk (PROTOCOL.md §13). The
// facts were written from the rules, so a failure is a difference between the rule and the file.
func TestVectorFacts(t *testing.T) {
	cache := map[string]map[string]map[string]any{}
	for _, fact := range vectorFacts {
		fact := fact
		t.Run(fact.file+" / "+fact.caseName+" / "+fact.path, func(t *testing.T) {
			cases, ok := cache[fact.file]
			if !ok {
				cases = readVectorCases(t, fact.file)
				cache[fact.file] = cases
			}
			c, ok := cases[fact.caseName]
			if !ok {
				t.Fatalf("%s has no case %q", fact.file, fact.caseName)
			}
			got, err := lookupFact(c, fact.path)
			if err != nil {
				t.Fatalf("%s / %s: %v", fact.file, fact.caseName, err)
			}
			if err := factMismatch([]byte(fact.want), got); err != nil {
				t.Errorf("%s / %s / %s: %v\nrule: %s", fact.file, fact.caseName, fact.path, err, fact.rule)
			}
		})
	}
}

// TestVectorFactsCoverEveryCase makes the fact table binding: every case of every file in
// factFiles has the shape facts, at least one outcome fact, and every fact names a case that
// exists and carries a rule.
func TestVectorFactsCoverEveryCase(t *testing.T) {
	inFactFiles := map[string]bool{}
	for _, f := range factFiles {
		inFactFiles[f] = true
	}
	all := map[string]map[string]map[string]any{}
	for _, f := range factFiles {
		all[f] = readVectorCases(t, f)
	}
	byCase := map[string][]vectorFact{}
	for _, fact := range vectorFacts {
		byCase[fact.file+"\x00"+fact.caseName] = append(byCase[fact.file+"\x00"+fact.caseName], fact)
		if !inFactFiles[fact.file] {
			t.Errorf("fact on %s: not a file of factFiles", fact.file)
			continue
		}
		if _, ok := all[fact.file][fact.caseName]; !ok {
			t.Errorf("fact on %s: there is no case %q", fact.file, fact.caseName)
		}
		if !strings.HasPrefix(fact.rule, "PROTOCOL.md §") && !strings.HasPrefix(fact.rule, "P2-") {
			t.Errorf("%s / %s / %s: rule %q must start with \"PROTOCOL.md §\" or \"P2-\"", fact.file, fact.caseName, fact.path, fact.rule)
		}
		if fact.want == "" {
			t.Errorf("%s / %s / %s: empty fact value", fact.file, fact.caseName, fact.path)
		}
	}
	for _, file := range factFiles {
		for name, c := range all[file] {
			facts := byCase[file+"\x00"+name]
			have := map[string]bool{}
			for _, f := range facts {
				have[f.path] = true
			}
			required := []string{
				"expectedState.lastSeq",
				"expectedState.ignored",
				"expectedState.audit#len",
				"expectedState.columns",
			}
			if state, ok := c["expectedState"].(map[string]any); ok {
				if cards, ok := state["cards"].(map[string]any); ok {
					for id := range cards {
						required = append(required, "expectedState.cards."+id+".history#len")
					}
				}
			} else {
				t.Errorf("%s / %s: expectedState is not an object", file, name)
			}
			for _, p := range required {
				if !have[p] {
					t.Errorf("%s / %s: no fact for %s", file, name, p)
				}
			}
			outcome := false
			for _, f := range facts {
				if !slices.Contains(required, f.path) {
					outcome = true
					break
				}
			}
			if !outcome {
				t.Errorf("%s / %s: no outcome fact beyond the shape facts", file, name)
			}
		}
	}
}

// TestVectorFactsDetectWrongValue proves the checker above is not empty: a changed number, a
// changed array order and a missing key are reported, an index past the end and #len on a number
// are errors, and equal values compare equal.
func TestVectorFactsDetectWrongValue(t *testing.T) {
	c := map[string]any{
		"expectedState": map[string]any{
			"lastSeq": float64(3),
			"columns": []any{"a", "b"},
			"cards": map[string]any{
				"card0000001": map[string]any{"archived": false},
			},
		},
	}
	got, err := lookupFact(c, "expectedState.lastSeq")
	if err != nil {
		t.Fatal(err)
	}
	if factMismatch([]byte(`4`), got) == nil {
		t.Error("a changed number was not reported")
	}
	if err := factMismatch([]byte(`3`), got); err != nil {
		t.Errorf("an equal number was reported: %v", err)
	}

	got, err = lookupFact(c, "expectedState.columns")
	if err != nil {
		t.Fatal(err)
	}
	if factMismatch([]byte(`["b","a"]`), got) == nil {
		t.Error("a changed array order was not reported")
	}
	if err := factMismatch([]byte(`["a","b"]`), got); err != nil {
		t.Errorf("an equal array was reported: %v", err)
	}

	if _, err := lookupFact(c, "expectedState.cards.card0000002.archived"); err == nil {
		t.Error("a missing key was accepted")
	}
	if _, err := lookupFact(c, "expectedState.columns[2]"); err == nil {
		t.Error("an index past the end was accepted")
	}
	if _, err := lookupFact(c, "expectedState.lastSeq#len"); err == nil {
		t.Error("#len on a number was accepted")
	}
	got, err = lookupFact(c, "expectedState.columns#len")
	if err != nil {
		t.Fatal(err)
	}
	if err := factMismatch([]byte(`2`), got); err != nil {
		t.Errorf("#len: %v", err)
	}
}
