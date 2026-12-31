// SPDX-License-Identifier: Apache-2.0

package server

import (
	"context"
	"encoding/json"
	"testing"
)

// TestInstallOIDCDefaultsEmbeddedConnectedFlowWorker is the server's half: the shell gets
// what Pylon tells apps to check tokens with, and only when signed in. The install window's
// half, with the embedded fort's own addresses, is in web/shell/src/components/app-store.test.tsx.
func TestInstallOIDCDefaultsEmbeddedConnectedFlowWorker(t *testing.T) {
	f, _, s := setup(t)
	user := cookie(f.SignIn("alice"))
	get := func(signedIn bool) map[string]any {
		t.Helper()
		h := user
		if !signedIn {
			h = nil
		}
		w := ask(s, "GET", "/forts/one/api/services", h, "")
		var got map[string]any
		if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil || w.Code != 200 {
			t.Fatalf("%d %s", w.Code, w.Body)
		}
		return got
	}
	want := func(got map[string]any, audience, keys any) {
		t.Helper()
		if got["oidc_audience"] != audience || got["oidc_jwks_url"] != keys {
			t.Errorf("got %v and %v, want %v and %v", got["oidc_audience"], got["oidc_jwks_url"], audience, keys)
		}
	}

	want(get(true), nil, nil) // an older Pylon

	const keys = "https://id.example/jwks"
	f.Audience, f.JWKSURL = "workfort", keys
	s.refresh(context.Background(), "one", "")
	want(get(true), "workfort", keys)
	want(get(false), nil, nil)

	f.JWKSURL = "" // started offline
	s.refresh(context.Background(), "one", "")
	want(get(true), "workfort", nil)

	s.Forget("one")
	f.Audience = ""
	want(get(true), nil, nil)
}
