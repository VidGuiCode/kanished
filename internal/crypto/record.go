package crypto

import "crypto/sha256"

// Sealed records (PROTOCOL.md §3.1): lists of boards that the server stores and cannot read. Their
// plaintext is JSON filled up with spaces, so that its length says little about what is in it.
const (
	// RecordPadding is the unit: the length of a list is a multiple of it.
	RecordPadding = 4096
	// MaxAIListBytes is the longest plaintext of the list of an AI connection.
	MaxAIListBytes = 16_384
	// MaxMyBoardsBytes is the longest plaintext of a person's list of boards.
	MaxMyBoardsBytes = 184_320
)

// RecordID returns the id that a person's list is bound to: the first 16 bytes of SHA-256(auth), in
// the form of a room id. auth is the secret that authenticates the record.
func RecordID(auth []byte) string {
	sum := sha256.Sum256(auth)
	return B64U(sum[:16])
}

// maxRecordBytes returns the longest plaintext of a list purpose, or 0 for any other purpose.
func maxRecordBytes(purpose string) int {
	switch purpose {
	case PurposeAIList:
		return MaxAIListBytes
	case PurposeMyBoards:
		return MaxMyBoardsBytes
	}
	return 0
}

// SealRecord fills the JSON text of a list up with spaces and encrypts it. id is the connection id
// (PurposeAIList) or the record id (PurposeMyBoards). A text that is empty or over the limit of its
// purpose returns ErrBadBlob.
func SealRecord(k Key, id, purpose string, text []byte) (string, error) {
	padded, err := padRecord(purpose, text)
	if err != nil {
		return "", err
	}
	return Seal(k, id, purpose, padded)
}

// padRecord returns text followed by spaces up to the next multiple of RecordPadding.
func padRecord(purpose string, text []byte) ([]byte, error) {
	limit := maxRecordBytes(purpose)
	if limit == 0 {
		return nil, ErrBadPurpose
	}
	if len(text) == 0 || len(text) > limit {
		return nil, ErrBadBlob
	}
	size := (len(text) + RecordPadding - 1) / RecordPadding * RecordPadding
	padded := make([]byte, size)
	for i := copy(padded, text); i < size; i++ {
		padded[i] = ' '
	}
	return padded, nil
}

// OpenRecord opens a blob made by SealRecord and returns the text with its spaces; JSON readers skip
// them. Its errors are those of Open, and ErrBadBlob when the text is empty, over the limit of its
// purpose or no multiple of RecordPadding long.
func OpenRecord(k Key, id, purpose, blob string) ([]byte, error) {
	limit := maxRecordBytes(purpose)
	if limit == 0 {
		return nil, ErrBadPurpose
	}
	text, err := Open(k, id, purpose, blob)
	if err != nil {
		return nil, err
	}
	if len(text) == 0 || len(text) > limit || len(text)%RecordPadding != 0 {
		return nil, ErrBadBlob
	}
	return text, nil
}
