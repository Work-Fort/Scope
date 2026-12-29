// SPDX-License-Identifier: Apache-2.0

package domain

import "testing"

func TestOIDCOwner(t *testing.T) {
	const issuer = "https://id.example"
	a, ok := OIDCOwner(issuer, "x", "one")
	if !ok {
		t.Fatal("control")
	}
	if _, ok := UserOwner(a.UserID, "one"); ok {
		t.Error("the fort's own sign-in service can name an OpenID Connect user")
	}
	for _, x := range [][3]string{{issuer + "/", "x", "one"}, {issuer, "y", "one"}, {issuer, "x", "two"}, {issuer, "#x", "one"}} {
		if b, ok := OIDCOwner(x[0], x[1], x[2]); !ok || a == b {
			t.Errorf("%q is the same user: %v", x, b)
		}
	}
	for _, x := range [][3]string{{"", "x", "one"}, {issuer, " ", "one"}, {issuer, "x", ""}, {issuer + "#a", "x", "one"}} {
		if _, ok := OIDCOwner(x[0], x[1], x[2]); ok {
			t.Errorf("%q is a user", x)
		}
	}
}
