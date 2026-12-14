package mcp

import "testing"

func TestIdentity(t *testing.T) {
	read := Identity{RoomID: "r", TokenID: "x1Yz9AbCdEf", Rights: "read"}
	if read.MemberID() != "tok_x1Yz9AbCdEf" {
		t.Errorf("MemberID = %q", read.MemberID())
	}
	if read.CanEdit() {
		t.Error("a read token can edit")
	}
	if !(Identity{Rights: "edit"}).CanEdit() {
		t.Error("an edit token cannot edit")
	}
	if (Identity{Rights: "EDIT"}).CanEdit() {
		t.Error("rights are compared exactly")
	}
}
