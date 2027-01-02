// SPDX-License-Identifier: Apache-2.0

package hardwarekey

import (
	"encoding/json"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"github.com/Work-Fort/Scope/go/scope/internal/wire"
)

// renewalRecord is what has to outlive the app: which renewal is unfinished, and the
// certificates that were signed for it. Without them, a certificate that is signed but
// not delivered would be lost, and the key would have to sign again.
type renewalRecord struct {
	// IdempotencyKey is on disk before Prepare is sent, so that a lost answer gives the
	// same operation again.
	IdempotencyKey string          `json:"idempotency_key,omitempty"`
	Operator       operator        `json:"operator"`
	OperationID    string          `json:"operation_id,omitempty"`
	Generation     int64           `json:"generation,omitempty"`
	Entries        []renewalSigned `json:"entries,omitempty"`
	// State is the last word for web content.
	State Status `json:"state,omitempty"`
	// Stopped: the issuer doesn't go on installing by itself.
	Stopped bool `json:"stopped,omitempty"`
	// Since is when the issuer began to install, in Unix seconds. 0: it doesn't.
	Since int64 `json:"installing_since,omitempty"`
	// Lost: the issuer had every certificate, and ended the renewal without them in use.
	Lost bool `json:"lost,omitempty"`
	// NotAfter is when the first certificate of the last completed renewal ends, in Unix
	// seconds. It outlives the records of later renewals.
	NotAfter int64 `json:"not_after,omitempty"`
}

// renewalSigned is bound to the operation and generation of its record, and by the
// digest to every byte of the entry.
type renewalSigned struct {
	EntryID     string `json:"entry_id"`
	EntryDigest string `json:"entry_digest"`
	// Certificate is the DER, once it is signed and checked.
	Certificate []byte `json:"certificate,omitempty"`
}

// request is the name of the entry's own ceremony, in the journal and for its screen.
func (e renewalSigned) request() RequestID {
	return RequestID{strings.TrimPrefix(e.EntryDigest, digestVersion)}
}

func (r *renewalRecord) signed() bool {
	return len(r.Entries) > 0 && !slices.ContainsFunc(r.Entries, func(e renewalSigned) bool { return len(e.Certificate) == 0 })
}

func (r *renewalRecord) installing() bool { return r.State == StatusInstalling && !r.Stopped }

// lost is the record after the issuer ended the renewal.
func (r *renewalRecord) lost() renewalRecord {
	return renewalRecord{State: Status(codeStale), Lost: r.State == StatusInstalling || r.State == StatusPartialInstall}
}

// ends is when the first of the signed certificates ends, or 0 if one isn't here.
func (r *renewalRecord) ends() (first int64) {
	for _, e := range r.Entries {
		c, err := readCertificate(e.Certificate)
		if err != nil {
			return 0
		}
		if t := c.tbs.notAfter.Unix(); first == 0 || t < first {
			first = t
		}
	}
	return first
}

func (r renewalRecord) clone() renewalRecord {
	r.Entries = slices.Clone(r.Entries)
	return r
}

// matches: the live operation is still the one that was signed for.
func (r *renewalRecord) matches(o *wire.RenewalOperation) bool {
	return o.GetOperationId() == r.OperationID && o.GetGeneration() == r.Generation &&
		slices.EqualFunc(r.Entries, o.GetEntries(), func(a renewalSigned, b *wire.RenewalEntry) bool {
			return a.EntryID == b.GetEntryId() && a.EntryDigest == b.GetEntryDigest()
		})
}

func readRecord(path string) (rec renewalRecord, err error) {
	text, err := os.ReadFile(path)
	if errors.Is(err, fs.ErrNotExist) {
		return rec, nil
	}
	if err != nil || json.Unmarshal(text, &rec) != nil {
		return rec, ErrStorage
	}
	return rec, nil
}

// writeRecord replaces the file in one step. It is on disk when this returns.
func (j *FileJournal) writeRecord(path string, rec renewalRecord) error {
	text, err := json.Marshal(rec)
	if err != nil {
		return ErrStorage
	}
	f, err := os.CreateTemp(j.folder, filepath.Base(path)+".*.tmp") // 0600
	if err != nil {
		return ErrStorage
	}
	_, err = f.Write(text)
	if err = errors.Join(err, f.Sync(), f.Close()); err == nil {
		err = os.Rename(f.Name(), path)
	}
	if err != nil {
		os.Remove(f.Name())
		return ErrStorage
	}
	if j.syncFolder() != nil {
		return ErrStorage
	}
	return nil
}
