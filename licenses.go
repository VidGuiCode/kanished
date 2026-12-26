// Package kanished holds the licence texts that go along with the program ("kanished licenses").
package kanished

import _ "embed"

// License is the licence of Kanished itself.
//
//go:embed LICENSE
var License string

// ThirdPartyNotices has the licences of everything else in the program. TestThirdPartyNotices in cmd/kanished
// writes it and fails when it is out of date.
//
//go:embed THIRD-PARTY-NOTICES
var ThirdPartyNotices string
