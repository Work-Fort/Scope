// SPDX-License-Identifier: Apache-2.0

package server

import (
	"encoding/json"
	"testing"
)

// TestTokenSettings: whoever is signed in gets the issuer and the address of its keys.
func TestTokenSettings(t *testing.T) {
	const path = "/forts/one/api/token-settings"
	f, _, s := setup(t)
	if w := ask(s, "GET", path, nil, ""); w.Code != 401 {
		t.Errorf("signed out: %d", w.Code)
	}
	user := cookie(f.SignIn("alice"))
	if w := ask(s, "POST", path, user, ""); w.Code != 405 && w.Code != 403 {
		t.Errorf("POST: %d", w.Code)
	}
	w := ask(s, "GET", path, user, "")
	var got map[string]string
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil || w.Code != 200 {
		t.Fatalf("%d %s", w.Code, w.Body)
	}
	if got["issuer_url"] == "" || got["jwks_url"] != got["issuer_url"]+"/jwks" {
		t.Errorf("got %v", got)
	}
}
