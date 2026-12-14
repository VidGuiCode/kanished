package events

import "strings"

// LabelKey is the comparison key of a label name (PROTOCOL.md §4.3 "Label names"): the name is
// ASCII-trimmed, then A–Z is folded to a–z; every other character is compared exactly. ASCII-only
// on purpose: Go strings.ToLower and JS toLowerCase differ for some Unicode letters, and both
// reducers must agree.
func LabelKey(name string) string {
	t := TrimASCII(name)
	var b strings.Builder
	b.Grow(len(t))
	for i := 0; i < len(t); i++ {
		c := t[i]
		if c >= 'A' && c <= 'Z' {
			c += 'a' - 'A'
		}
		b.WriteByte(c)
	}
	return b.String()
}
