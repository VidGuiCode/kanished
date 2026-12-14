package events

// FormatVersion is the version of the event format and reducer rules (PROTOCOL.md §4.6).
const FormatVersion = 1

// FormatTypes returns every event type of this format version, sorted. The current format has
// exactly the types of PROTOCOL.md §4.3, so it is AllTypes (P3-03).
func FormatTypes() []string {
	return AllTypes()
}
