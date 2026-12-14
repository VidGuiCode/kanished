package events

import (
	"regexp"
	"time"
)

var calendarDateRe = regexp.MustCompile(`^\d{4}-\d{2}-\d{2}$`)

// IsCalendarDate reports whether s is a calendar date (PROTOCOL.md §1 "Date"): exactly
// YYYY-MM-DD, a real day of its month, and a year from 0001 to 9999. time.Parse alone also
// accepts year 0000, so the year is checked explicitly.
func IsCalendarDate(s string) bool {
	if !calendarDateRe.MatchString(s) {
		return false
	}
	if s[:4] == "0000" {
		return false
	}
	_, err := time.Parse("2006-01-02", s)
	return err == nil
}
