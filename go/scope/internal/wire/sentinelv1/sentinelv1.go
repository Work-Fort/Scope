// SPDX-License-Identifier: Apache-2.0

package sentinelv1

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"strings"
	"time"

	protowire "github.com/Work-Fort/Proto/wire"
	"google.golang.org/protobuf/encoding/protojson"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/types/known/timestamppb"
)

// Encode gives m as one line of snake_case ProtoJSON.
func Encode(m Message) ([]byte, error) { return protowire.Marshal(m) }

// Decode reads an answer: fields that it doesn't know are ignored.
func Decode(b []byte, m Message) error { return protowire.Unmarshal(b, m) }

// DecodeStrict refuses fields and enum values that it doesn't know.
func DecodeStrict(b []byte, m Message) error { return protojson.Unmarshal(b, m) }

// Name is the full name of a message, which stands for the route in a signature.
func Name(m Message) string { return string(proto.MessageName(m)) }

// Clone copies m.
func Clone[M Message](m M) M { return proto.CloneOf(m) }

// Equal compares two messages.
func Equal(a, b Message) bool { return proto.Equal(a, b) }

// At is t as a message has it. The zero time is absent.
func At(t time.Time) *Timestamp {
	if t.IsZero() {
		return nil
	}
	return timestamppb.New(t)
}

// Time is the other way round.
func Time(t *Timestamp) time.Time {
	if t == nil {
		return time.Time{}
	}
	return t.AsTime()
}

// Digest is that of a NormalizedAction: the SHA-256 of its ProtoJSON without unset fields,
// in the form of RFC 8785.
func Digest(a *NormalizedAction) (string, error) {
	b, err := protowire.Marshal(a)
	if err != nil {
		return "", err
	}
	var v any
	d := json.NewDecoder(bytes.NewReader(b))
	d.UseNumber() // whole numbers only, which are written alike
	if err := d.Decode(&v); err != nil {
		return "", err
	}
	var out bytes.Buffer
	e := json.NewEncoder(&out)
	e.SetEscapeHTML(false)
	// Go sorts keys by their bytes. Names of parameters are the only ones that may not be
	// ASCII, where RFC 8785 sorts by UTF-16: the two differ above U+FFFF only.
	if err := e.Encode(v); err != nil {
		return "", err
	}
	text := strings.TrimSuffix(out.String(), "\n")
	// Two that Go escapes and RFC 8785 doesn't.
	text = unescape(text)
	sum := sha256.Sum256([]byte(text))
	return hex.EncodeToString(sum[:]), nil
}

// unescape puts U+2028 and U+2029 back, but not where a backslash was escaped itself.
func unescape(s string) string {
	if !strings.Contains(s, `\u202`) {
		return s
	}
	var out strings.Builder
	for i := 0; i < len(s); i++ {
		if s[i] != '\\' {
			out.WriteByte(s[i])
			continue
		}
		switch {
		case strings.HasPrefix(s[i:], `\u2028`):
			out.WriteString("\u2028")
			i += 5
		case strings.HasPrefix(s[i:], `\u2029`):
			out.WriteString("\u2029")
			i += 5
		default:
			out.WriteString(s[i : i+2])
			i++
		}
	}
	return out.String()
}
