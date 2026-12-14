package crypto

import (
	"crypto/hkdf"
	"crypto/sha256"
	"fmt"
	"strconv"
)

// Link-secret derivation (PROTOCOL.md §2 "Derived link secrets"). The salt and the info prefix
// are fixed strings of the protocol; the info carries the role and the decimal link version.
const (
	linkSecretSalt = "kanished link secret v1"
	// MaxLinkVersion is the highest link version DeriveLinkSecret accepts (1 … 1 000 000).
	MaxLinkVersion = 1_000_000
)

// DeriveLinkSecret derives the access secret of a room's edit or view link from the owner secret
// and the link version: HKDF-SHA256(IKM = S_owner, salt = "kanished link secret v1",
// info = "<role>/<version>", L = 32). Version 0 means a random Phase 1 secret and is refused.
// The owner secret must be 32 bytes and role must be "edit" or "view".
func DeriveLinkSecret(owner []byte, role string, version int) ([]byte, error) {
	if len(owner) != 32 {
		return nil, fmt.Errorf("owner secret must be 32 bytes, got %d", len(owner))
	}
	if role != "edit" && role != "view" {
		return nil, fmt.Errorf("unknown link role %q", role)
	}
	if version < 1 || version > MaxLinkVersion {
		return nil, fmt.Errorf("link version must be 1..%d, got %d", MaxLinkVersion, version)
	}
	info := role + "/" + strconv.Itoa(version)
	out, err := hkdf.Key(sha256.New, owner, []byte(linkSecretSalt), info, 32)
	if err != nil {
		return nil, fmt.Errorf("derive link secret: %w", err)
	}
	return out, nil
}
