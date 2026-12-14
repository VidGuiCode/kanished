package server

import (
	"crypto/sha256"
	"crypto/subtle"
)

// maxCreatePasswordBytes is the longest accepted password (UTF-8 bytes).
const maxCreatePasswordBytes = 256

// Messages of the 403 create_password_required answer (PROTOCOL.md §6.1, FR-LIMIT-05).
const (
	createPasswordMissing = "This server needs a password to create rooms. Ask the server's operator for it."
	createPasswordWrong   = "The room creation password is not correct."
)

// checkCreatePassword returns ok=true when creation may continue, else ok=false and the message.
// It compares SHA-256 digests with subtle.ConstantTimeCompare, so length and content do not leak.
// The comparison is on the exact UTF-8 bytes: no trimming, no Unicode normalization.
func checkCreatePassword(configured, given string) (ok bool, message string) {
	if configured == "" {
		return true, ""
	}
	if given == "" {
		return false, createPasswordMissing
	}
	want := sha256.Sum256([]byte(configured))
	got := sha256.Sum256([]byte(given))
	match := subtle.ConstantTimeCompare(want[:], got[:]) == 1
	if len(given) > maxCreatePasswordBytes || !match {
		return false, createPasswordWrong
	}
	return true, ""
}
