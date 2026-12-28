// SPDX-License-Identifier: Apache-2.0

package hardwarekey_test

import (
	"bytes"
	"crypto/sha256"
	"slices"
	"sync"
	"testing"

	. "github.com/Work-Fort/Scope/go/scope/internal/hardwarekey"
)

// Synthetic test data and keys in software. Nothing here is, or resembles, a
// production key.

const (
	now     = 1_800_000_000
	day     = 86_400
	thePIN  = "271828"
	hidden  = "synthetic-secret-value-7f3a"
	another = "synthetic-other-value-91bc"
)

func pin(text string) *PIN { return NewPIN([]byte(text)) }

// touch is what the software key does when it is asked for the private key.
type touch int

const (
	given touch = iota
	timesOut
	// removed: pulled away before it did anything the app can know of.
	removed
	// cancelled on the screen while the key waits.
	cancelled
)

func check(err error) {
	if err != nil {
		panic(err)
	}
}

func get[T any](x T, err error) T {
	check(err)
	return x
}

func concat(parts ...[]byte) []byte { return slices.Concat(parts...) }

func sha(b []byte) []byte {
	h := sha256.Sum256(b)
	return h[:]
}

// service stands in for the one that owns the requests.
type service struct {
	t         *testing.T
	mu        sync.Mutex
	binding   Binding
	remote    RemoteOutcome
	delivered []Outcome
	fetches   int
	// losesAnswer: the result arrives, but the answer to that gets lost.
	losesAnswer bool
	// changeAt changes the request before the n-th fetch.
	changeAt      int
	challengeUsed bool
}

func newService(t *testing.T, o Operation) *service {
	return &service{t: t, binding: Binding{RequestID: "req_1", Revision: 3, IssuedAt: now - 10, ExpiresAt: now + 300,
		Identity: "tester@test.invalid", Target: "synthetic-host", Operation: o}}
}

func (s *service) Fetch(RequestID) (*Binding, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.fetches++
	if s.changeAt == s.fetches {
		s.binding.Target = "another-host"
	}
	b := s.binding
	return &b, nil
}

func (s *service) Status(RequestID) (RemoteOutcome, error) { return s.remote, nil }

func (s *service) Deliver(_ RequestID, revision uint64, outcome Outcome) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if revision != s.binding.Revision || len(s.delivered) > 0 {
		s.t.Errorf("revision %d delivered, after %d results", revision, len(s.delivered))
	}
	if a, ok := outcome.(Approved); ok {
		// The verifier builds the hash itself and takes a challenge once.
		if s.challengeUsed {
			s.t.Error("the challenge was used twice")
		}
		s.challengeUsed = true
		o := s.binding.Operation.(Approve)
		at := slices.IndexFunc(o.Keys, func(k FIDOKey) bool { return bytes.Equal(k.CredentialID, a.CredentialID) })
		hash := ClientDataHash(get(s.binding.Digest()), o.Approval)
		if err := VerifyApproval(o.Keys[at], hash, Assertion{AuthenticatorData: a.AuthenticatorData, Signature: a.Signature}); err != nil {
			return err
		}
	}
	s.delivered = append(s.delivered, outcome)
	s.remote = Completed
	if s.losesAnswer {
		return Service("connection lost")
	}
	return nil
}
