// SPDX-License-Identifier: Apache-2.0

package nativemessaging

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"reflect"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf16"
	"unicode/utf8"

	"github.com/Work-Fort/Scope/go/scope/internal/wire"
)

const (
	// HostName is the name of the host, by which the extension starts it.
	HostName = "app.workfort.browser_bridge"
	// ProtocolVersion is the version of extensions/chrome/PROTOCOL.md.
	ProtocolVersion = 1
	// What an extension knows besides the first messages. They are in the build part of its
	// version, such as "0.1.0+tab_title.open_device_access", as older hosts take any version
	// but no other field.
	tellsTitles   = "tab_title"
	opensSettings = "open_device_access"

	// MaxRequest and MaxResponse are the limits of workfort.scope.v1, in bytes of
	// binary Protobuf.
	MaxRequest  = 256 << 10
	MaxResponse = 1 << 20
	// MaxUnasked is the longest file that goes out without waiting, in bytes. Of a longer one,
	// at most FileWindow bytes are on their way that the extension hasn't told of with
	// file_received. Extensions from before that message refuse such a file.
	MaxUnasked = 32 << 20
	FileWindow = 4 << 20
	// maxSafe is the greatest whole number that JavaScript counts to.
	maxSafe = 1<<53 - 1
	// MaxFileChunk is how much of a file goes into one message, in bytes before base64.
	MaxFileChunk = 512 << 10
)

// ErrProtocol is a message that isn't in PROTOCOL.md. The error never repeats what was
// in the message.
var ErrProtocol = errors.New("not a message of the browser bridge protocol")

func invalid(what string) error { return fmt.Errorf("%w: %s is not valid", ErrProtocol, what) }

// Message is one message of the protocol: a pointer to one of the types below.
type Message interface {
	// name is the only key of the message's envelope.
	name() string
	// check looks at the values, on the way out as on the way in.
	check() error
}

// The extension's messages.
type (
	// ExtensionHello: the build part of ExtensionVersion says what else the extension knows.
	ExtensionHello struct {
		ProtocolVersion  uint32 `json:"protocol_version"`
		ExtensionVersion string `json:"extension_version"`
	}
	// Share is a tab that the user shares from now on. It never becomes another tab.
	Share struct {
		ShareID      string `json:"share_id"`
		TargetOrigin string `json:"target_origin"`
	}
	SessionReady struct {
		ShareID           string     `json:"share_id"`
		SessionGeneration Generation `json:"session_generation"`
		// TargetOrigin is empty when the user hasn't approved it.
		TargetOrigin string `json:"target_origin"`
	}
	Response struct{ *wire.BrowserResponse }
	// Blocked is a step to another website that waits for the user.
	Blocked struct {
		ShareID string    `json:"share_id"`
		BlockID string    `json:"block_id"`
		Kind    BlockKind `json:"kind"`
		Origin  string    `json:"origin"`
		// URL is for the user's eyes: never pass it on to the agent, or log it.
		URL string `json:"url"`
	}
	BlockGone struct {
		ShareID string `json:"share_id"`
		BlockID string `json:"block_id"`
	}
	FileRequest struct {
		TransferID        string     `json:"transfer_id"`
		RequestID         string     `json:"request_id"`
		SessionGeneration Generation `json:"session_generation"`
		FileID            string     `json:"file_id"`
		Origin            string     `json:"origin"`
	}
	FileCancel struct {
		TransferID string `json:"transfer_id"`
	}
	// FileReceived: the page has the file up to Offset. Only for files over MaxUnasked.
	FileReceived struct {
		TransferID string `json:"transfer_id"`
		Offset     int64  `json:"offset"`
	}
	// ShareFiles: the user wants to choose files for the share.
	ShareFiles struct {
		ShareID string `json:"share_id"`
	}
	// TabTitle is the title of the shared tab's page and its website, which is empty for a page
	// without one. Both are for the user only. It comes after Share and whenever one of them
	// changes, to a host that wants it.
	TabTitle struct {
		ShareID string `json:"share_id"`
		Title   string `json:"title"`
		Origin  string `json:"origin"`
	}
	// OpenDeviceAccess: the user wants to choose who may use the share. Only after
	// DeviceAccessOffered.
	OpenDeviceAccess struct {
		ShareID string `json:"share_id"`
	}
	ShareEnded struct {
		ShareID string    `json:"share_id"`
		Reason  EndReason `json:"reason"`
	}
)

// The host's messages.
type (
	HostHello struct {
		ProtocolVersion uint32 `json:"protocol_version"`
	}
	// TabTitleWanted asks for TabTitle. Only for an extension that knows it: each side ends
	// the connection when it gets a message that it doesn't know.
	TabTitleWanted struct{}
	// DeviceAccessOffered says that the host takes OpenDeviceAccess. As TabTitleWanted, only
	// for an extension that knows it.
	DeviceAccessOffered struct{}
	SessionStart        struct {
		ShareID           string     `json:"share_id"`
		SessionGeneration Generation `json:"session_generation"`
		AgentName         string     `json:"agent_name,omitempty"`
		Policy            Policy     `json:"policy"`
	}
	PolicyChange struct {
		ShareID string `json:"share_id"`
		Policy  Policy `json:"policy"`
	}
	Request  struct{ *wire.BrowserRequest }
	Decision struct {
		ShareID  string `json:"share_id"`
		BlockID  string `json:"block_id"`
		Approved bool   `json:"approved"`
	}
	FileChunk struct {
		TransferID string `json:"transfer_id"`
		Name       string `json:"name"`
		MIMEType   string `json:"mime_type,omitempty"`
		TotalBytes int64  `json:"total_bytes"`
		Offset     int64  `json:"offset"`
		Data       []byte `json:"data"`
	}
	FileRefused struct {
		TransferID string `json:"transfer_id"`
		// Code is one of the two file errors, by its name in Proto.
		Code string `json:"code"`
	}
	SessionEnd struct {
		ShareID           string     `json:"share_id"`
		SessionGeneration Generation `json:"session_generation"`
	}
	ShareEnd struct {
		ShareID string `json:"share_id"`
	}
)

// Policy is what the user allows. What is left out is not allowed, the origin of the
// shared page included.
type Policy struct {
	Capabilities    Capabilities   `json:"capabilities,omitempty"`
	ApprovedOrigins []string       `json:"approved_origins,omitempty"`
	Files           []ApprovedFile `json:"files,omitempty"`
	// AllowAnyOrigin lets the tab, and what would be a popup, go to every http and https
	// website without asking. Files still go only where their own entries say.
	AllowAnyOrigin bool `json:"allow_any_origin,omitempty"`
}

// ApprovedFile is a file by its opaque ID, with the websites that may get it.
type ApprovedFile struct {
	FileID  string   `json:"file_id"`
	Origins []string `json:"origins"`
	// Folder: it stands for every file whose ID begins with FileID and a dot, and is none
	// itself. Which files there are is for Files.Open to know.
	Folder bool `json:"folder,omitempty"`
	// AllowAnyOrigin: every http and https website may get it. Origins may then be empty.
	AllowAnyOrigin bool `json:"allow_any_origin,omitempty"`
}

func (f ApprovedFile) covers(fileID string) bool {
	if f.Folder {
		return len(fileID) > len(f.FileID)+1 && strings.HasPrefix(fileID, f.FileID+".")
	}
	return fileID == f.FileID
}

type BlockKind string

const (
	BlockNavigation BlockKind = "NAVIGATION"
	BlockPopup      BlockKind = "POPUP"
)

// EndReason says why a share or a session is over.
type EndReason string

const (
	UserStopped EndReason = "USER_STOPPED"
	TabClosed   EndReason = "TAB_CLOSED"
	HostEnded   EndReason = "HOST_ENDED"
	Failed      EndReason = "FAILED"
	// Disconnected is never in a message: the connection to the extension is gone.
	Disconnected EndReason = "DISCONNECTED"
)

// Generation is a session_generation: a decimal string in JSON, and never 0.
type Generation uint64

var decimal = regexp.MustCompile(`^[1-9][0-9]{0,19}$`)

func (g Generation) MarshalJSON() ([]byte, error) {
	return strconv.AppendQuote(nil, strconv.FormatUint(uint64(g), 10)), nil
}

func (g *Generation) UnmarshalJSON(b []byte) error {
	var s string
	if err := json.Unmarshal(b, &s); err != nil {
		return err
	}
	n, err := strconv.ParseUint(s, 10, 64)
	if err != nil || !decimal.MatchString(s) {
		return invalid("session_generation")
	}
	*g = Generation(n)
	return nil
}

// Capabilities go by their names in Proto.
type Capabilities []wire.BrowserCapability

func (c Capabilities) MarshalJSON() ([]byte, error) {
	names := make([]string, len(c))
	for i, one := range c {
		names[i] = one.String()
	}
	return json.Marshal(names)
}

func (c *Capabilities) UnmarshalJSON(b []byte) error {
	var names []string
	if err := json.Unmarshal(b, &names); err != nil {
		return err
	}
	*c = make(Capabilities, len(names))
	for i, name := range names {
		var ok bool
		if (*c)[i], ok = wire.BrowserCapabilityNamed(name); !ok {
			return invalid("capabilities")
		}
	}
	return nil
}

func (*ExtensionHello) name() string   { return "hello" }
func (*Share) name() string            { return "share" }
func (*SessionReady) name() string     { return "session_ready" }
func (*Response) name() string         { return "response" }
func (*Blocked) name() string          { return "blocked" }
func (*BlockGone) name() string        { return "block_gone" }
func (*FileRequest) name() string      { return "file_request" }
func (*FileCancel) name() string       { return "file_cancel" }
func (*FileReceived) name() string     { return "file_received" }
func (*ShareFiles) name() string       { return "share_files" }
func (*TabTitle) name() string         { return "tab_title" }
func (*OpenDeviceAccess) name() string { return "open_device_access" }
func (*ShareEnded) name() string       { return "share_ended" }

func (*HostHello) name() string           { return "hello" }
func (*TabTitleWanted) name() string      { return "tab_title_wanted" }
func (*DeviceAccessOffered) name() string { return "device_access_offered" }
func (*SessionStart) name() string        { return "session_start" }
func (*PolicyChange) name() string        { return "policy" }
func (*Request) name() string             { return "request" }
func (*Decision) name() string            { return "decision" }
func (*FileChunk) name() string           { return "file_chunk" }
func (*FileRefused) name() string         { return "file_refused" }
func (*SessionEnd) name() string          { return "session_end" }
func (*ShareEnd) name() string            { return "share_end" }

// knows tells what is in the build part of the version.
func (m *ExtensionHello) knows(what string) bool {
	_, build, _ := strings.Cut(m.ExtensionVersion, "+")
	return slices.Contains(strings.Split(build, "."), what)
}

// units is the length of s as the extension counts it.
func units(s string) (n int) {
	for _, r := range s {
		n += utf16.RuneLen(r)
	}
	return n
}

// first is the first of the errors.
func first(errs ...error) error {
	for _, err := range errs {
		if err != nil {
			return err
		}
	}
	return nil
}

func when(bad bool, what string) error {
	if bad {
		return invalid(what)
	}
	return nil
}

func text(s string, least, most int, what string) error {
	return when(!utf8.ValidString(s) || units(s) < least || units(s) > most, what)
}

func id(s, what string) error                { return text(s, 1, 128, what) }
func origin(s string) error                  { return when(!isOrigin(s), "an origin") }
func generation(g Generation) error          { return when(g == 0, "session_generation") }
func oneOf[T comparable](v T, all ...T) bool { return slices.Contains(all, v) }

func (m *ExtensionHello) check() error { return text(m.ExtensionVersion, 1, 128, "extension_version") }
func (m *Share) check() error          { return first(id(m.ShareID, "share_id"), origin(m.TargetOrigin)) }

func (m *SessionReady) check() error {
	if m.TargetOrigin != "" {
		if err := origin(m.TargetOrigin); err != nil {
			return err
		}
	}
	return first(id(m.ShareID, "share_id"), generation(m.SessionGeneration))
}

func (m *Response) check() error {
	return when(m.BrowserResponse == nil || m.GetResult() == nil || m.GetRequestId() == "" && m.GetError() == nil ||
		m.GetSessionGeneration() == 0 || wire.Size(m.BrowserResponse) > MaxResponse, "response")
}

func (m *Blocked) check() error {
	return first(id(m.ShareID, "share_id"), id(m.BlockID, "block_id"), origin(m.Origin), when(!utf8.ValidString(m.URL), "url"),
		when(!oneOf(m.Kind, BlockNavigation, BlockPopup), "kind"))
}

func (m *BlockGone) check() error {
	return first(id(m.ShareID, "share_id"), id(m.BlockID, "block_id"))
}

func (m *FileRequest) check() error {
	return first(id(m.TransferID, "transfer_id"), id(m.RequestID, "request_id"), generation(m.SessionGeneration),
		text(m.FileID, 1, MaxRequest, "file_id"), origin(m.Origin))
}

func (m *FileCancel) check() error { return id(m.TransferID, "transfer_id") }

func (m *FileReceived) check() error {
	return first(id(m.TransferID, "transfer_id"), when(m.Offset < 0 || m.Offset > maxSafe, "offset"))
}

func (m *ShareFiles) check() error { return id(m.ShareID, "share_id") }

func (m *TabTitle) check() error {
	return first(id(m.ShareID, "share_id"), text(m.Title, 0, 300, "title"), when(m.Origin != "" && !isOrigin(m.Origin), "origin"))
}

func (m *OpenDeviceAccess) check() error { return id(m.ShareID, "share_id") }

func (m *ShareEnded) check() error {
	return first(id(m.ShareID, "share_id"), when(!oneOf(m.Reason, UserStopped, TabClosed, HostEnded, Failed), "reason"))
}

func (m *HostHello) check() error           { return nil }
func (m *TabTitleWanted) check() error      { return nil }
func (m *DeviceAccessOffered) check() error { return nil }

func (m *SessionStart) check() error {
	return first(id(m.ShareID, "share_id"), generation(m.SessionGeneration), text(m.AgentName, 0, 200, "agent_name"), m.Policy.check())
}

func (m *PolicyChange) check() error { return first(id(m.ShareID, "share_id"), m.Policy.check()) }

func (p *Policy) check() error {
	for i, c := range p.Capabilities {
		_, known := wire.BrowserCapabilityNamed(c.String())
		if !known || c == wire.BrowserCapabilityUnspecified || slices.Contains(p.Capabilities[:i], c) {
			return invalid("capabilities")
		}
	}
	for _, o := range p.ApprovedOrigins {
		if err := origin(o); err != nil {
			return err
		}
	}
	seen := map[string]bool{}
	for _, f := range p.Files {
		// A file for no website is one that isn't approved.
		if err := first(id(f.FileID, "file_id"), when(seen[f.FileID] || len(f.Origins) == 0 && !f.AllowAnyOrigin, "files")); err != nil {
			return err
		}
		seen[f.FileID] = true
		for _, o := range f.Origins {
			if err := origin(o); err != nil {
				return err
			}
		}
	}
	return nil
}

// refusal is why the policy keeps a file from a website, or "".
func (p *Policy) refusal(fileID, origin string) string {
	i := slices.IndexFunc(p.Files, func(f ApprovedFile) bool { return f.covers(fileID) })
	switch {
	case i < 0:
		return wire.BrowserErrorFileNotApproved.String()
	case !slices.Contains(p.Files[i].Origins, origin) && !(p.Files[i].AllowAnyOrigin && isOrigin(origin)):
		return wire.BrowserErrorFileOriginMismatch.String()
	}
	return ""
}

func (p *Policy) approves(origin string) bool {
	return slices.Contains(p.ApprovedOrigins, origin) || p.AllowAnyOrigin && isOrigin(origin)
}

func (p Policy) clone() Policy {
	p.Capabilities = slices.Clone(p.Capabilities)
	p.ApprovedOrigins = slices.Clone(p.ApprovedOrigins)
	p.Files = slices.Clone(p.Files)
	for i := range p.Files {
		p.Files[i].Origins = append([]string{}, p.Files[i].Origins...) // never null in JSON
	}
	return p
}

// check leaves the action itself to the extension, which answers a bad one.
func (m *Request) check() error {
	return when(m.BrowserRequest == nil || wire.Size(m.BrowserRequest) > MaxRequest, "request")
}

func (m *Decision) check() error {
	return first(id(m.ShareID, "share_id"), id(m.BlockID, "block_id"))
}

func (m *FileChunk) check() error {
	return first(id(m.TransferID, "transfer_id"), fileName(m.Name), text(m.MIMEType, 0, 255, "mime_type"),
		when(m.Data == nil || len(m.Data) > MaxFileChunk || m.TotalBytes < 0 || m.TotalBytes > maxSafe ||
			m.Offset < 0 || m.Offset > m.TotalBytes-int64(len(m.Data)) || len(m.Data) == 0 && m.TotalBytes > 0, "file_chunk"))
}

// fileName: websites see it. It is a name, never a path.
func fileName(s string) error {
	return first(text(s, 1, 255, "name"), when(s == "." || s == ".." || strings.ContainsAny(s, `/\`) || strings.ContainsFunc(s, unicode.IsControl), "name"))
}

func (m *FileRefused) check() error {
	return first(id(m.TransferID, "transfer_id"),
		when(!oneOf(m.Code, wire.BrowserErrorFileNotApproved.String(), wire.BrowserErrorFileOriginMismatch.String()), "code"))
}

func (m *SessionEnd) check() error {
	return first(id(m.ShareID, "share_id"), generation(m.SessionGeneration))
}

func (m *ShareEnd) check() error { return id(m.ShareID, "share_id") }

// Encode writes a message as JSON, if the protocol allows it.
func Encode(m Message) ([]byte, error) {
	if err := m.check(); err != nil {
		return nil, err
	}
	var body bytes.Buffer
	var err error
	switch m := m.(type) {
	case *Request:
		err = embed(&body, m.BrowserRequest)
	case *Response:
		err = embed(&body, m.BrowserResponse)
	default:
		e := json.NewEncoder(&body)
		e.SetEscapeHTML(false) // it would only make the message longer
		err = e.Encode(m)
	}
	if err != nil {
		return nil, fmt.Errorf("%w: %s can't be written", ErrProtocol, m.name())
	}
	return fmt.Appendf(nil, `{"%s":%s}`, m.name(), bytes.TrimSpace(body.Bytes())), nil
}

func embed(to *bytes.Buffer, m wire.Message) error {
	b, err := wire.EncodeKnown(m)
	to.Write(b)
	return err
}

// DecodeExtension reads a message of the extension, and refuses whatever isn't in
// PROTOCOL.md.
func DecodeExtension(b []byte) (Message, error) {
	return decode(b, &ExtensionHello{}, &Share{}, &SessionReady{}, &Response{}, &Blocked{}, &BlockGone{}, &FileRequest{}, &FileCancel{}, &FileReceived{}, &ShareFiles{}, &TabTitle{}, &OpenDeviceAccess{}, &ShareEnded{})
}

// DecodeHost reads a message of the host as strictly, for whatever stands in for the
// extension.
func DecodeHost(b []byte) (Message, error) {
	return decode(b, &HostHello{}, &TabTitleWanted{}, &DeviceAccessOffered{}, &SessionStart{}, &PolicyChange{}, &Request{}, &Decision{}, &FileChunk{}, &FileRefused{}, &SessionEnd{}, &ShareEnd{})
}

func decode(b []byte, known ...Message) (Message, error) {
	if !utf8.Valid(b) || plain(b) != nil {
		return nil, ErrProtocol
	}
	var envelope map[string]json.RawMessage
	if err := json.Unmarshal(b, &envelope); err != nil || len(envelope) != 1 {
		return nil, ErrProtocol
	}
	for _, m := range known {
		body, ok := envelope[m.name()]
		if !ok {
			continue
		}
		// The words of the JSON reader can repeat what was in the message.
		if err := read(body, m); err != nil {
			return nil, invalid(m.name())
		}
		return m, m.check()
	}
	return nil, ErrProtocol
}

func read(body []byte, m Message) error {
	switch m := m.(type) {
	case *Request:
		m.BrowserRequest = &wire.BrowserRequest{}
		return wire.DecodeKnown(body, m.BrowserRequest)
	case *Response:
		m.BrowserResponse = &wire.BrowserResponse{}
		if bytes.Contains(body, []byte(`\u`)) {
			// A page's text can have half of a surrogate pair, which JavaScript writes and
			// ProtoJSON refuses. Reading it here makes it U+FFFD.
			var v any
			d := json.NewDecoder(bytes.NewReader(body))
			d.UseNumber()
			if err := d.Decode(&v); err != nil {
				return err
			}
			var err error
			if body, err = json.Marshal(v); err != nil {
				return err
			}
		}
		return wire.DecodeKnown(body, m.BrowserResponse)
	}
	var there map[string]json.RawMessage
	if err := json.Unmarshal(body, &there); err != nil {
		return err
	}
	for f := range reflect.TypeOf(m).Elem().Fields() {
		field, options, _ := strings.Cut(f.Tag.Get("json"), ",")
		if _, ok := there[field]; !ok && options != "omitempty" {
			return errors.New("a field is missing")
		}
	}
	d := json.NewDecoder(bytes.NewReader(body))
	d.DisallowUnknownFields()
	return d.Decode(m)
}

// plain refuses what JSON readers understand in different ways: a key that comes twice
// or isn't in snake_case (encoding/json takes any case, ProtoJSON camelCase too), null,
// and anything after the value.
func plain(b []byte) error {
	d := json.NewDecoder(bytes.NewReader(b))
	d.UseNumber()
	if err := plainValue(d, 0); err != nil {
		return err
	}
	if _, err := d.Token(); err != io.EOF {
		return ErrProtocol
	}
	return nil
}

func plainValue(d *json.Decoder, depth int) error {
	t, err := d.Token()
	if err != nil {
		return err
	}
	if t == nil || depth > 16 {
		return ErrProtocol
	}
	open, ok := t.(json.Delim)
	if !ok {
		return nil
	}
	keys := map[string]bool{}
	for d.More() {
		if open == '{' {
			t, err := d.Token()
			if err != nil {
				return err
			}
			key, _ := t.(string)
			if keys[key] || key == "" || strings.Trim(key, "abcdefghijklmnopqrstuvwxyz0123456789_") != "" {
				return ErrProtocol
			}
			keys[key] = true
		}
		if err := plainValue(d, depth+1); err != nil {
			return err
		}
	}
	_, err = d.Token()
	return err
}
