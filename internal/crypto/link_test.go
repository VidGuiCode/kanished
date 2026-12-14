package crypto

import (
	"errors"
	"strings"
	"testing"
)

func testKey1() Key {
	k, err := KeyFromBytes(seqBytes(0x00, 32))
	if err != nil {
		panic(err)
	}
	return k
}

func seqBytes(start byte, n int) []byte {
	b := make([]byte, n)
	for i := range b {
		b[i] = start + byte(i)
	}
	return b
}

func TestParseLink(t *testing.T) {
	k := testKey1()
	secret := seqBytes(0x40, 32)
	room1 := "AAAAAAAAAAAAAAAAAAAAAA"
	room2 := "AQIDBAUGBwgJCgsMDQ4PEA"
	link1 := "https://board.example.com/r/" + room1 + "#k=" + B64U(k[:]) + "&t=" + B64U(secret)

	cases := []struct {
		name     string
		input    string
		wantHost string
		wantRoom string
	}{
		{"https", link1, "https://board.example.com", room1},
		{"http with port", "http://localhost:8080/r/" + room2 + "#k=" + B64U(k[:]) + "&t=" + B64U(secret), "http://localhost:8080", room2},
		{"uppercase scheme and host", "HTTPS://Board.Example.COM/r/" + room1 + "#k=" + B64U(k[:]) + "&t=" + B64U(secret), "https://board.example.com", room1},
		{"t before k", "https://board.example.com/r/" + room1 + "#t=" + B64U(secret) + "&k=" + B64U(k[:]), "https://board.example.com", room1},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			l, err := ParseLink(c.input)
			if err != nil {
				t.Fatalf("ParseLink error: %v", err)
			}
			if l.Host != c.wantHost || l.RoomID != c.wantRoom {
				t.Errorf("got host %q room %q, want %q %q", l.Host, l.RoomID, c.wantHost, c.wantRoom)
			}
			if l.Key != k {
				t.Error("key mismatch")
			}
			if string(l.Secret) != string(secret) {
				t.Error("secret mismatch")
			}
			// String() always puts k first and round-trips.
			formatted := l.String()
			if strings.Contains(formatted, "#t=") && strings.Index(formatted, "#t=") < strings.Index(formatted, "#k=") {
				t.Errorf("formatted link has t before k: %q", formatted)
			}
			l2, err := ParseLink(formatted)
			if err != nil {
				t.Fatalf("ParseLink(String()) error: %v", err)
			}
			if l2.String() != formatted || l2.Host != l.Host || l2.RoomID != l.RoomID || l2.Key != l.Key || string(l2.Secret) != string(l.Secret) {
				t.Error("String() round trip mismatch")
			}
		})
	}
}

func TestParseLinkErrors(t *testing.T) {
	k := testKey1()
	secret := seqBytes(0x40, 32)
	room1 := "AAAAAAAAAAAAAAAAAAAAAA"
	good := "https://board.example.com/r/" + room1 + "#k=" + B64U(k[:]) + "&t=" + B64U(secret)
	k31 := B64U(seqBytes(0x00, 31))
	s33 := B64U(seqBytes(0x00, 33))
	inputs := []string{
		"https://board.example.com/r/" + room1,                        // no fragment
		"https://board.example.com/r/" + room1 + "#t=" + B64U(secret), // missing k
		"https://board.example.com/r/" + room1 + "#k=" + B64U(k[:]),   // missing t
		good + "&x=1", // extra parameter
		"https://board.example.com/r/" + room1 + "#k=" + B64U(k[:]) + "&k=" + B64U(k[:]) + "&t=" + B64U(secret),        // duplicate k
		"https://board.example.com/r/" + room1 + "#k=" + k31 + "&t=" + B64U(secret),                                    // key of 31 bytes
		"https://board.example.com/r/" + room1 + "#k=" + B64U(k[:]) + "&t=" + s33,                                      // secret of 33 bytes
		"https://board.example.com/r/" + room1 + "#k=" + B64U(k[:]) + "=&t=" + B64U(secret),                            // = padding
		"https://board.example.com/r/" + room1 + "/#k=" + B64U(k[:]) + "&t=" + B64U(secret),                            // trailing slash in path
		"https://board.example.com/x/" + room1 + "#k=" + B64U(k[:]) + "&t=" + B64U(secret),                             // wrong path
		"https://board.example.com/r/AAAAAAAAAAAAAAAAAAAAA#k=" + B64U(k[:]) + "&t=" + B64U(secret),                     // 21-char room id
		"https://board.example.com/r/" + room1 + "?a=1#k=" + B64U(k[:]) + "&t=" + B64U(secret),                         // query before fragment
		"ftp://board.example.com/r/" + room1 + "#k=" + B64U(k[:]) + "&t=" + B64U(secret),                               // scheme ftp
		"javascript://board.example.com/r/" + room1 + "#k=" + B64U(k[:]) + "&t=" + B64U(secret),                        // scheme javascript
		"https:///r/" + room1 + "#k=" + B64U(k[:]) + "&t=" + B64U(secret),                                              // empty host
		"https://u@board.example.com/r/" + room1 + "#k=" + B64U(k[:]) + "&t=" + B64U(secret),                           // user info
		"https://board.example.com:0/r/" + room1 + "#k=" + B64U(k[:]) + "&t=" + B64U(secret),                           // port 0
		"https://board.example.com:99999/r/" + room1 + "#k=" + B64U(k[:]) + "&t=" + B64U(secret),                       // port 99999
		"https://board .example.com/r/" + room1 + "#k=" + B64U(k[:]) + "&t=" + B64U(secret),                            // space inside
		"https://board.example.com/r/" + room1 + "#k=" + B64U(k[:]) + "&t=" + B64U(secret) + strings.Repeat("a", 2100), // over 2048
	}
	for _, in := range inputs {
		if _, err := ParseLink(in); !errors.Is(err, ErrBadLink) {
			t.Errorf("ParseLink(%q…) error = %v, want ErrBadLink", in[:min(60, len(in))], err)
		}
	}
}
