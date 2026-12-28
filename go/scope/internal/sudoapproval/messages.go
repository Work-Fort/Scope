// SPDX-License-Identifier: Apache-2.0

package sudoapproval

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"reflect"
	"strings"
	"time"
	"unicode/utf8"
)

// What travels over the socket, one JSON object per line, and what of Flow's API is used
// here: the messages workfort.scope.v1 and workfort.flow.v1 of Work-Fort/Proto, as far as
// they matter. Binary fields are Base64.

// requestFrame is an open request ("request").
type requestFrame struct {
	Type          string     `json:"type"`
	ID            string     `json:"id"`
	Host          string     `json:"host"`
	Requester     string     `json:"requester"`
	Cwd           string     `json:"cwd"`
	Executable    string     `json:"executable"`
	Argv          []string   `json:"argv"`
	Script        *string    `json:"script"`
	Warnings      []string   `json:"warnings"`
	InlineApprove bool       `json:"inline_approve"`
	ExpiresAt     *time.Time `json:"expires_at"`
	CreatedAt     *time.Time `json:"created_at"`
	Details       *string    `json:"details"`
}

// remoteRequest is what another machine asks, as its approvers sign for it.
type remoteRequest struct {
	Version       int32      `json:"version"`
	MachineID     string     `json:"machine_id"`
	ID            string     `json:"id"`
	Host          string     `json:"host"`
	Requester     string     `json:"requester"`
	Cwd           string     `json:"cwd"`
	Executable    string     `json:"executable"`
	Argv          []string   `json:"argv"`
	Script        *string    `json:"script"`
	Warnings      []string   `json:"warnings"`
	InlineApprove bool       `json:"inline_approve"`
	ExpiresAt     *time.Time `json:"expires_at"`
	CreatedAt     *time.Time `json:"created_at"`
	Details       *string    `json:"details"`
}

type resolvedFrame struct {
	ID string `json:"id"`
}

type finishedFrame struct {
	ID            string `json:"id"`
	NotifyAgentID string `json:"notify_agent_id"`
	Result        string `json:"result"`
}

type errorFrame struct {
	ID      string `json:"id"`
	Code    string `json:"code"`
	Message string `json:"message"`
}

type deviceKeyFrame struct {
	KeyID     string `json:"key_id"`
	Algorithm string `json:"algorithm"`
	PublicKey []byte `json:"public_key"`
}

type signedFrame struct {
	ID        string `json:"id"`
	Statement []byte `json:"statement"`
	Signature []byte `json:"signature"`
	KeyID     string `json:"key_id"`
	Algorithm string `json:"algorithm"`
}

type answerFrame struct {
	Type     string `json:"type"` // "answer"
	ID       string `json:"id"`
	Decision string `json:"decision"`
}

type finishedAckFrame struct {
	Type string `json:"type"` // "finished_ack"
	ID   string `json:"id"`
}

type signFrame struct {
	Type     string `json:"type"` // "sign"
	Request  []byte `json:"request"`
	Decision string `json:"decision"`
}

type signJobOffFrame struct {
	Type      string `json:"type"` // "sign_job_off"
	MachineID string `json:"machine_id"`
	JobName   string `json:"job_name"`
	Nonce     string `json:"nonce"`
}

// approvalStatement is what the root service signs for a decision.
type approvalStatement struct {
	Version       int32  `json:"version"`
	Purpose       string `json:"purpose"`
	MachineID     string `json:"machine_id"`
	RequestID     string `json:"request_id"`
	RequestSHA256 string `json:"request_sha256"`
	Decision      string `json:"decision"`
}

// jobOffStatement is what it signs for an Off.
type jobOffStatement struct {
	Version   int32  `json:"version"`
	Purpose   string `json:"purpose"`
	MachineID string `json:"machine_id"`
	JobName   string `json:"job_name"`
	Nonce     string `json:"nonce"`
}

// ---- Flow ----

type itemRows struct {
	Items []*itemRow `json:"items"`
}

type itemRow struct {
	ID        string     `json:"id"`
	UpdatedAt *time.Time `json:"updated_at"`
	Subject   struct {
		Kind   string `json:"kind"`
		Ref    string `json:"ref"`
		Digest string `json:"digest"`
	} `json:"subject"`
}

type workItem struct {
	Fields map[string]any `json:"fields"`
}

// text is a field of the item that is a string.
func (i *workItem) text(field string) (string, bool) {
	s, ok := i.Fields[field].(string)
	return s, ok
}

type attachment struct {
	Filename  string      `json:"filename"`
	SizeBytes json.Number `json:"size_bytes"` // a string, as every int64
	URL       string      `json:"url"`
}

type approvalSignature struct {
	KeyID     string `json:"key_id,omitempty"`
	Algorithm string `json:"algorithm,omitempty"`
	Statement []byte `json:"statement,omitempty"`
	Signature []byte `json:"signature,omitempty"`
}

// verdict approves an item, or rejects it: then there is no digest.
type verdict struct {
	SubjectDigest string             `json:"subject_digest,omitempty"`
	Signature     *approvalSignature `json:"signature"`
}

type itemUpdate struct {
	FieldsPatch map[string]string `json:"fields_patch"`
}

type createWake struct {
	AgentID string `json:"agent_id"`
	Name    string `json:"name"`
	Reason  string `json:"reason"`
	Prompt  string `json:"prompt"`
}

type keepalive struct {
	Type string `json:"type"`
}

// ---- Reading and writing ----

func encode(v any) ([]byte, error) {
	var b bytes.Buffer
	e := json.NewEncoder(&b)
	e.SetEscapeHTML(false)
	err := e.Encode(v)
	return bytes.TrimSuffix(b.Bytes(), []byte("\n")), err
}

// decode reads one JSON object into a struct. Unknown names are for newer versions; null
// means "not set". Unlike encoding/json it takes a name only as it is written in the tag,
// and only once: what is shown must be what everybody else reads in the same bytes.
func decode(b []byte, into any) error {
	if !utf8.Valid(b) {
		return errors.New("not valid UTF-8")
	}
	d := json.NewDecoder(bytes.NewReader(b))
	if t, err := d.Token(); err != nil || t != json.Delim('{') {
		return errors.New("not a JSON object")
	}
	v := reflect.ValueOf(into).Elem()
	fields := make(map[string]any, v.NumField())
	for i := range v.NumField() {
		name, _, _ := strings.Cut(v.Type().Field(i).Tag.Get("json"), ",")
		fields[name] = v.Field(i).Addr().Interface()
	}
	seen := map[string]bool{}
	for d.More() {
		t, err := d.Token()
		if err != nil {
			return err
		}
		name, _ := t.(string)
		if seen[name] {
			return fmt.Errorf("%q is there twice", name)
		}
		seen[name] = true
		var raw json.RawMessage
		if err := d.Decode(&raw); err != nil {
			return err
		}
		if field, ok := fields[name]; ok {
			if err := json.Unmarshal(raw, field); err != nil {
				return fmt.Errorf("%q: %w", name, err)
			}
		}
	}
	if _, err := d.Token(); err != nil {
		return err
	}
	if _, err := d.Token(); err != io.EOF {
		return errors.New("more than one JSON object")
	}
	return nil
}
