// SPDX-License-Identifier: Apache-2.0

//go:build desktop && (linux || darwin || windows)

package main

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/json"
	"math/big"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/hardwarekey"
)

// The page gives an ID and gets a word. Until a service is connected, nothing runs.
func TestThePageGetsOneWordAboutAHardwareKey(t *testing.T) {
	var shown []string
	none := func(context.Context) *hardwarekey.Renewal { return nil }
	answer, err := hardwareKeys(t.TempDir(), none, hardwarekey.NotConnected{}, func(c *hardwarekey.Ceremony, id hardwarekey.RequestID) {
		shown = append(shown, id.String())
		if _, err := c.Prepare(id, 0); err == nil {
			t.Error("a request without a service")
		}
	}, func(*hardwarekey.Renewal) { t.Error("a renewal without an issuer") })
	if err != nil {
		t.Fatal(err)
	}
	for _, x := range []struct{ command, args, want, fails string }{
		{"hardware_key_status", `{"requestId":"req_1"}`, `"none"`, ""},
		{"hardware_key_open", `{"requestId":"req_1"}`, `null`, ""},
		{"hardware_key_status", `{"requestId":"req_1"}`, `"service"`, ""},
		{"hardware_key_open", `{"requestId":"../req"}`, `null`, "rejected"},
		{"hardware_key_open", `{}`, `null`, "rejected"},
		{"hardware_key_open", ``, `null`, "invalid arguments"},
	} {
		got, err := answer(t.Context(), x.command, json.RawMessage(x.args))
		text, _ := json.Marshal(got)
		if string(text) != x.want || (err == nil) != (x.fails == "") || err != nil && err.Error() != x.fails {
			t.Errorf("%s %s: %s, %v", x.command, x.args, text, err)
		}
	}
	// Also a renewal, for a fort without an issuer.
	if _, err := answer(t.Context(), "hardware_key_open", json.RawMessage(`{"requestId":"certificate-renewal"}`)); err != nil {
		t.Error(err)
	}
	if len(shown) != 2 || shown[0] != "req_1" {
		t.Errorf("shown: %q", shown)
	}
}

func TestTheIssuerOfARenewalComesFromTheSettings(t *testing.T) {
	config, data := t.TempDir(), t.TempDir()
	browse := func(string) error { t.Error("the browser opened"); return nil }
	if all := openRenewals(t.Context(), config, data, browse); len(all) != 0 {
		t.Error("an issuer without settings")
	}
	key, err := ecdsa.GenerateKey(elliptic.P384(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	ca := &x509.Certificate{SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "Synthetic CA"}, NotBefore: time.Now(), NotAfter: time.Now().Add(time.Hour),
		IsCA: true, BasicConstraintsValid: true, KeyUsage: x509.KeyUsageCertSign, SignatureAlgorithm: x509.ECDSAWithSHA384}
	der, err := x509.CreateCertificate(rand.Reader, ca, ca, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	public, err := x509.MarshalPKIXPublicKey(&key.PublicKey)
	if err != nil {
		t.Fatal(err)
	}
	issuer := hardwarekey.RenewalIssuer{Fort: "https://fort.test.invalid/", API: "https://issuer.test.invalid", Issuer: "synthetic", Audience: "https://issuer.test.invalid",
		Scopes: []string{"renew"}, IdentityIssuer: "https://id.test.invalid", ClientID: "synthetic", RedirectURI: "http://127.0.0.1:1/callback",
		Profiles: []hardwarekey.Profile{{Name: "online", Issuers: [][]byte{der}, Root: der, SubjectPublicKey: public, MaxValiditySecs: 60}},
		Keys:     []hardwarekey.RenewalKey{{KeyID: "one", Label: "One", Serial: 1, Slot: 0x83, PublicKey: public}}}
	write := func() {
		text, err := json.Marshal([]hardwarekey.RenewalIssuer{issuer})
		if err == nil {
			err = os.WriteFile(filepath.Join(config, renewalSettings), text, 0o600)
		}
		if err != nil {
			t.Fatal(err)
		}
	}
	write()
	all := openRenewals(t.Context(), config, data, browse)
	r := all["https://fort.test.invalid"]
	if len(all) != 1 || r == nil {
		t.Fatalf("%d issuers", len(all))
	}
	var shown int
	answer, err := hardwareKeys(data, func(context.Context) *hardwarekey.Renewal { return r }, hardwarekey.NotConnected{},
		func(*hardwarekey.Ceremony, hardwarekey.RequestID) { t.Error("shown as another request") }, func(*hardwarekey.Renewal) { shown++ })
	if err != nil {
		t.Fatal(err)
	}
	args := json.RawMessage(`{"requestId":"certificate-renewal"}`)
	if word, err := answer(t.Context(), "hardware_key_status", args); err != nil || word != hardwarekey.StatusNone {
		t.Errorf("%v, %v", word, err)
	}
	if got, err := answer(t.Context(), "hardware_key_open", args); err != nil || got != nil || shown != 1 {
		t.Errorf("%v, %v, shown %d times", got, err, shown)
	}
	issuer.Scopes = []string{"renew", "openid"}
	write()
	if all := openRenewals(t.Context(), config, data, browse); len(all) != 0 {
		t.Error("settings that ask for a sign-in token were accepted")
	}
}
