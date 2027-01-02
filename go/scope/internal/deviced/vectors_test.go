// SPDX-License-Identifier: Apache-2.0

//go:build linux

package deviced

import (
	"bytes"
	"crypto/ed25519"
	"crypto/x509"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/Work-Fort/Scope/go/scope/internal/wire/sentinelv1"
)

// These tests run the contract vectors of Work-Fort/Proto: contract-tests/sentinel_v1.json.

type contractVectors struct {
	Signatures []struct {
		ID, Purpose string
		Key         json.RawMessage
		Valid       bool
		Request     json.RawMessage
		Lines       []string
	}
	Actions []struct {
		ID         string
		Normalized json.RawMessage
		SHA256     string
	}
	RestartDecisions []struct {
		ID               string
		Notice, Decision json.RawMessage
		Valid            bool
	} `json:"restart_decisions"`
}

func contract(t *testing.T) (v contractVectors) {
	t.Helper()
	dir, err := exec.Command("go", "list", "-m", "-f", "{{.Dir}}", "github.com/Work-Fort/Proto").Output()
	if err != nil {
		t.Fatal(err)
	}
	b, err := os.ReadFile(filepath.Join(strings.TrimSpace(string(dir)), "contract-tests", "sentinel_v1.json"))
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(b, &v); err != nil {
		t.Fatal(err)
	}
	return v
}

func TestContractClaimSignatures(t *testing.T) {
	n := 0
	for _, v := range contract(t).Signatures {
		var in sentinelv1.ClaimEnrollmentRequest
		if v.Purpose != "claim" || !v.Valid || sentinelv1.Decode(v.Request, &in) != nil || in.DeviceKey.Algorithm != sentinelv1.KeyEd25519 {
			continue
		}
		n++
		lines, err := claimLines(in.EnrollmentCode, digest(in.DeviceKey.SpkiDer), in.KeyProtection)
		if err != nil || string(lines) != strings.Join(v.Lines, "\n") {
			t.Errorf("%s: %q, %v", v.ID, lines, err)
		}
		key, err := x509.ParsePKIXPublicKey(in.DeviceKey.SpkiDer)
		if err != nil || !ed25519.Verify(key.(ed25519.PublicKey), lines, in.ProofSignature) {
			t.Errorf("%s: the signature doesn't fit: %v", v.ID, err)
		}
	}
	if n == 0 {
		t.Error("the contract has no claim")
	}
}

func TestContractActionDigests(t *testing.T) {
	vectors := contract(t).Actions
	for _, v := range vectors {
		if len(v.Normalized) == 0 || bytes.Equal(v.Normalized, []byte("null")) {
			continue
		}
		var a sentinelv1.NormalizedAction
		if err := sentinelv1.DecodeStrict(v.Normalized, &a); err != nil {
			t.Errorf("%s: %v", v.ID, err)
			continue
		}
		if got, err := sentinelv1.Digest(&a); err != nil || got != v.SHA256 {
			t.Errorf("%s: %s, %v", v.ID, got, err)
		}
	}
	if len(vectors) == 0 {
		t.Error("the contract has no actions")
	}
}

func TestContractRestartDecisions(t *testing.T) {
	vectors := contract(t).RestartDecisions
	for _, v := range vectors {
		var n sentinelv1.RestartNotice
		var c sentinelv1.RestartDecision
		if err := sentinelv1.Decode(v.Notice, &n); err != nil {
			t.Fatal(err)
		}
		err := sentinelv1.DecodeStrict(v.Decision, &c)
		if err == nil {
			err = allowed(&n, sentinelv1.Time(n.ScheduledAt), &c)
		}
		if (err == nil) != v.Valid {
			t.Errorf("%s: %v", v.ID, err)
		}
	}
	if len(vectors) == 0 {
		t.Error("the contract has no decisions")
	}
}
