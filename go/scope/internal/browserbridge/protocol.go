// SPDX-License-Identifier: Apache-2.0

package browserbridge

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"time"
)

const (
	ProtocolVersion = 1

	// MaxFrameBytes limits a frame in both directions.
	MaxFrameBytes = 1 << 20
	// MaxScreenshotChunkBytes leaves room for the envelope, and for base64 in JSON.
	MaxScreenshotChunkBytes = 256 << 10

	maxScreenshotBytes = 32 << 20
	maxRequestID       = 128
	maxText            = 64 << 10
	maxWait            = 60 * time.Second
	maxScroll          = 100_000
	maxSelectValues    = 100
)

// ClientMessage is what the agent's side sends: exactly one of the fields.
// There is no way to name a CDP command, a tab or a path on this computer.
type ClientMessage struct {
	Action *ActionRequest `json:"action,omitempty"`
	Cancel *CancelRequest `json:"cancel,omitempty"`
}

// ServerMessage is what Scope sends: exactly one of the fields.
type ServerMessage struct {
	Hello           *BrowserBridgeHello `json:"hello,omitempty"`
	Result          *ActionResult       `json:"result,omitempty"`
	ScreenshotChunk *ScreenshotChunk    `json:"screenshot_chunk,omitempty"`
	CancelResult    *CancelResult       `json:"cancel_result,omitempty"`
	// Error is about a message that belongs to no request, or the whole stream.
	Error *Error `json:"error,omitempty"`
}

// BrowserBridgeHello is the first message on every stream, without being asked for.
type BrowserBridgeHello struct {
	ProtocolVersion         uint32       `json:"protocol_version"`
	SessionGeneration       uint64       `json:"session_generation"`
	Capabilities            []Capability `json:"capabilities"`
	MaxFrameBytes           uint32       `json:"max_frame_bytes"`
	MaxScreenshotChunkBytes uint32       `json:"max_screenshot_chunk_bytes"`
	// TargetOrigin is where the tab is now; empty on a page without a web origin.
	TargetOrigin string `json:"target_origin"`
}

type Capability string

const (
	CapSnapshot           Capability = "snapshot"
	CapScreenshot         Capability = "screenshot"
	CapNavigate           Capability = "navigate"
	CapClick              Capability = "click"
	CapType               Capability = "type"
	CapSelect             Capability = "select"
	CapScroll             Capability = "scroll"
	CapUploadApprovedFile Capability = "upload_approved_file"
	CapWait               Capability = "wait"
	CapCancel             Capability = "cancel"
	// CapUnattendedOrdering says that the owner allows orders without asking. It is
	// a statement of the owner's policy: Scope can't tell which click places an
	// order, so without it nothing here stops one.
	CapUnattendedOrdering Capability = "unattended_ordering"
)

// ActionRequest has exactly one action.
type ActionRequest struct {
	// RequestID is the client's, and may be used once per session generation.
	RequestID string `json:"request_id"`
	// SessionGeneration is the one from the hello.
	SessionGeneration uint64 `json:"session_generation"`

	Snapshot           *SnapshotAction   `json:"snapshot,omitempty"`
	Screenshot         *ScreenshotAction `json:"screenshot,omitempty"`
	Navigate           *NavigateAction   `json:"navigate,omitempty"`
	Click              *ClickAction      `json:"click,omitempty"`
	Type               *TypeAction       `json:"type,omitempty"`
	Select             *SelectAction     `json:"select,omitempty"`
	Scroll             *ScrollAction     `json:"scroll,omitempty"`
	UploadApprovedFile *UploadAction     `json:"upload_approved_file,omitempty"`
	Wait               *WaitAction       `json:"wait,omitempty"`
}

type (
	// SnapshotAction reads the accessibility tree. The refs in it are valid until
	// the next snapshot or page.
	SnapshotAction   struct{}
	ScreenshotAction struct{}
	NavigateAction   struct {
		URL string `json:"url"`
	}
	ClickAction struct {
		Ref string `json:"ref"`
	}
	TypeAction struct {
		Ref  string `json:"ref"`
		Text string `json:"text"`
		// Clear replaces what the field has.
		Clear bool `json:"clear,omitempty"`
	}
	// SelectAction chooses options of a <select> by value or label.
	SelectAction struct {
		Ref    string   `json:"ref"`
		Values []string `json:"values"`
	}
	// ScrollAction scrolls the page, or brings Ref into view and scrolls it.
	ScrollAction struct {
		Ref    string `json:"ref,omitempty"`
		DeltaX int    `json:"delta_x,omitempty"`
		DeltaY int    `json:"delta_y,omitempty"`
	}
	// UploadAction puts a file that the owner registered into a file field.
	UploadAction struct {
		Ref    string `json:"ref"`
		FileID string `json:"file_id"`
	}
	// WaitAction waits for Text to appear, or, without Text, for the whole time.
	WaitAction struct {
		Milliseconds uint32 `json:"milliseconds"`
		Text         string `json:"text,omitempty"`
	}
)

// ActionResult ends a request. A screenshot's chunks come before it.
type ActionResult struct {
	RequestID         string `json:"request_id"`
	SessionGeneration uint64 `json:"session_generation"`
	Error             *Error `json:"error,omitempty"`
	// TargetOrigin is where the tab was after the action.
	TargetOrigin string            `json:"target_origin,omitempty"`
	Snapshot     *SnapshotResult   `json:"snapshot,omitempty"`
	Screenshot   *ScreenshotResult `json:"screenshot,omitempty"`
}

type SnapshotResult struct {
	Title string         `json:"title"`
	Nodes []SnapshotNode `json:"nodes"`
	// Truncated: the page has more than fits.
	Truncated bool `json:"truncated,omitempty"`
}

type SnapshotNode struct {
	// Ref is empty for what no action can use.
	Ref      string `json:"ref,omitempty"`
	Role     string `json:"role"`
	Name     string `json:"name,omitempty"`
	Value    string `json:"value,omitempty"`
	Depth    uint32 `json:"depth"`
	Disabled bool   `json:"disabled,omitempty"`
	Checked  bool   `json:"checked,omitempty"`
}

type ScreenshotResult struct {
	MIMEType   string `json:"mime_type"`
	TotalBytes uint32 `json:"total_bytes"`
	Chunks     uint32 `json:"chunks"`

	data []byte
}

type ScreenshotChunk struct {
	RequestID         string `json:"request_id"`
	SessionGeneration uint64 `json:"session_generation"`
	Index             uint32 `json:"index"`
	Offset            uint32 `json:"offset"`
	TotalBytes        uint32 `json:"total_bytes"`
	Last              bool   `json:"last,omitempty"`
	Data              []byte `json:"data"`
}

type CancelRequest struct {
	TargetRequestID string `json:"target_request_id"`
}

type CancelOutcome string

const (
	// CancelledBeforeExecution: nothing of the action has happened.
	CancelledBeforeExecution CancelOutcome = "CANCELLED_BEFORE_EXECUTION"
	// CancelledInFlight: it had begun, so part of it may have happened.
	CancelledInFlight CancelOutcome = "CANCELLED_IN_FLIGHT"
	// AlreadyCompleted: it ran to its end, also when it ended with an error.
	AlreadyCompleted CancelOutcome = "ALREADY_COMPLETED"
	CancelNotFound   CancelOutcome = "NOT_FOUND"
)

type CancelResult struct {
	TargetRequestID string        `json:"target_request_id"`
	Outcome         CancelOutcome `json:"outcome"`
}

type ErrorCode string

const (
	CodeInvalidRequest   ErrorCode = "INVALID_REQUEST"
	CodeFrameTooLarge    ErrorCode = "FRAME_TOO_LARGE"
	CodeStaleSession     ErrorCode = "STALE_SESSION"
	CodeDuplicateRequest ErrorCode = "DUPLICATE_REQUEST"
	CodeQueueFull        ErrorCode = "QUEUE_FULL"
	CodeNotGranted       ErrorCode = "NOT_GRANTED"
	// CodeStopped: the owner pressed Stop and has not resumed yet.
	CodeStopped   ErrorCode = "STOPPED"
	CodeCancelled ErrorCode = "CANCELLED"
	CodeTimeout   ErrorCode = "TIMEOUT"
	// CodeTabClosed: this session is over. It never moves to another tab.
	CodeTabClosed ErrorCode = "TAB_CLOSED"
	// CodeOriginNotApproved and CodePopupBlocked wait for the owner.
	CodeOriginNotApproved ErrorCode = "ORIGIN_NOT_APPROVED"
	CodePopupBlocked      ErrorCode = "POPUP_BLOCKED"
	CodeFileNotApproved   ErrorCode = "FILE_NOT_APPROVED"
	CodeStaleRef          ErrorCode = "STALE_REF"
	CodeNotActionable     ErrorCode = "NOT_ACTIONABLE"
	CodeNavigationFailed  ErrorCode = "NAVIGATION_FAILED"
	CodeTooLarge          ErrorCode = "TOO_LARGE"
	CodeInternal          ErrorCode = "INTERNAL"
)

// Error is a refusal or a failure, for the agent.
type Error struct {
	Code    ErrorCode `json:"code"`
	Message string    `json:"message"`
	// Origin is the one that isn't approved. The full address stays with the owner.
	Origin string `json:"origin,omitempty"`
	// MayHaveExecuted: the action had begun when it was cut off.
	MayHaveExecuted bool `json:"may_have_executed,omitempty"`
}

func (e *Error) Error() string { return fmt.Sprintf("%s: %s", e.Code, e.Message) }

func fail(code ErrorCode, format string, args ...any) *Error {
	return &Error{Code: code, Message: fmt.Sprintf(format, args...)}
}

// CodeOf is the code in err, or "".
func CodeOf(err error) ErrorCode {
	var e *Error
	if errors.As(err, &e) {
		return e.Code
	}
	return ""
}

// check refuses what no page could make valid.
func (r *ActionRequest) check() *Error {
	if r.RequestID == "" || len(r.RequestID) > maxRequestID {
		return fail(CodeInvalidRequest, "request_id must have 1 to %d bytes", maxRequestID)
	}
	actions := 0
	for _, set := range []bool{r.Snapshot != nil, r.Screenshot != nil, r.Navigate != nil, r.Click != nil, r.Type != nil,
		r.Select != nil, r.Scroll != nil, r.UploadApprovedFile != nil, r.Wait != nil} {
		if set {
			actions++
		}
	}
	if actions != 1 {
		return fail(CodeInvalidRequest, "a request has exactly one action, not %d", actions)
	}
	switch {
	case r.Type != nil && len(r.Type.Text) > maxText:
		return fail(CodeInvalidRequest, "text is longer than %d bytes", maxText)
	case r.Select != nil && (len(r.Select.Values) == 0 || len(r.Select.Values) > maxSelectValues):
		return fail(CodeInvalidRequest, "select needs 1 to %d values", maxSelectValues)
	case r.Scroll != nil && (max(r.Scroll.DeltaX, r.Scroll.DeltaY) > maxScroll || min(r.Scroll.DeltaX, r.Scroll.DeltaY) < -maxScroll):
		return fail(CodeInvalidRequest, "a scroll moves at most %d pixels", maxScroll)
	case r.Wait != nil && time.Duration(r.Wait.Milliseconds)*time.Millisecond > maxWait:
		return fail(CodeInvalidRequest, "a wait lasts at most %s", maxWait)
	case r.Wait != nil && len(r.Wait.Text) > maxText:
		return fail(CodeInvalidRequest, "text is longer than %d bytes", maxText)
	}
	return nil
}

// Codec turns messages into the payload of a frame and back.
type Codec interface {
	EncodeServer(ServerMessage) ([]byte, error)
	DecodeServer([]byte) (ServerMessage, error)
	EncodeClient(ClientMessage) ([]byte, error)
	DecodeClient([]byte) (ClientMessage, error)
}

// JSONCodec is the codec until the messages are in Proto (workfort.scope.v1).
type JSONCodec struct{}

func (JSONCodec) EncodeServer(m ServerMessage) ([]byte, error) { return json.Marshal(m) }
func (JSONCodec) EncodeClient(m ClientMessage) ([]byte, error) { return json.Marshal(m) }

func (JSONCodec) DecodeServer(b []byte) (m ServerMessage, err error) {
	err = strictJSON(b, &m)
	return m, err
}

// DecodeClient refuses fields it doesn't know: a request that asks for a path or
// a CDP method must fail, not run without it.
func (JSONCodec) DecodeClient(b []byte) (m ClientMessage, err error) {
	if err = strictJSON(b, &m); err == nil && (m.Action == nil) == (m.Cancel == nil) {
		err = errors.New("a message is one action or one cancel")
	}
	return m, err
}

func strictJSON(b []byte, to any) error {
	d := json.NewDecoder(bytes.NewReader(b))
	d.DisallowUnknownFields()
	if err := d.Decode(to); err != nil {
		return err
	}
	if _, err := d.Token(); !errors.Is(err, io.EOF) {
		return errors.New("more than one JSON value")
	}
	return nil
}
