// SPDX-License-Identifier: Apache-2.0

package browserbridge

import (
	"errors"
	"fmt"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/wire/browserv1"
)

// The protocol is workfort.scope.v1/browser_bridge.proto, which has its rules.
// These are its bounds. A hello can lower them for a session, never raise them.
const (
	ProtocolVersion = 1

	MaxHelloBytes           = 16 << 10
	MaxRequestBytes         = 256 << 10
	MaxResponseBytes        = 1 << 20
	MaxScreenshotChunkBytes = 512 << 10
	MaxScreenshotBytes      = 32 << 20
	MaxScreenshotSide       = 8192
	MaxRequestID            = 128

	// DefaultTimeout is for a request without timeout_ms.
	DefaultTimeout = 30 * time.Second
)

type (
	Hello        = browserv1.BrowserBridgeHello
	Request      = browserv1.BrowserBridgeRequest
	Response     = browserv1.BrowserBridgeResponse
	Capability   = browserv1.BrowserCapability
	ErrorCode    = browserv1.BrowserErrorCode
	CancelResult = browserv1.BrowserCancelResult
)

const (
	CodeStaleSession           = browserv1.BrowserErrorCode_BROWSER_ERROR_CODE_STALE_SESSION_GENERATION
	CodeOriginApprovalRequired = browserv1.BrowserErrorCode_BROWSER_ERROR_CODE_ORIGIN_APPROVAL_REQUIRED
	CodePopupBlocked           = browserv1.BrowserErrorCode_BROWSER_ERROR_CODE_POPUP_BLOCKED
	CodeFileNotApproved        = browserv1.BrowserErrorCode_BROWSER_ERROR_CODE_FILE_NOT_APPROVED
	CodeFileOriginMismatch     = browserv1.BrowserErrorCode_BROWSER_ERROR_CODE_FILE_ORIGIN_MISMATCH
	CodeCancelled              = browserv1.BrowserErrorCode_BROWSER_ERROR_CODE_CANCELLED
	CodeTargetClosed           = browserv1.BrowserErrorCode_BROWSER_ERROR_CODE_TARGET_CLOSED
	CodeCapabilityDenied       = browserv1.BrowserErrorCode_BROWSER_ERROR_CODE_CAPABILITY_DENIED
	CodeTimeout                = browserv1.BrowserErrorCode_BROWSER_ERROR_CODE_TIMEOUT
	CodeInvalidRequest         = browserv1.BrowserErrorCode_BROWSER_ERROR_CODE_INVALID_REQUEST
	CodeFrameTooLarge          = browserv1.BrowserErrorCode_BROWSER_ERROR_CODE_FRAME_TOO_LARGE
	CodeQueueFull              = browserv1.BrowserErrorCode_BROWSER_ERROR_CODE_QUEUE_FULL
)

const (
	CancelledBeforeExecution = browserv1.BrowserCancelOutcome_BROWSER_CANCEL_OUTCOME_CANCELLED_BEFORE_EXECUTION
	CancelledInFlight        = browserv1.BrowserCancelOutcome_BROWSER_CANCEL_OUTCOME_CANCELLED_IN_FLIGHT
	AlreadyCompleted         = browserv1.BrowserCancelOutcome_BROWSER_CANCEL_OUTCOME_ALREADY_COMPLETED
	CancelNotFound           = browserv1.BrowserCancelOutcome_BROWSER_CANCEL_OUTCOME_NOT_FOUND
)

// everything is each capability there is. Placing orders unattended is not one of
// them: Scope can't tell which click places an order.
var everything = []Capability{
	browserv1.BrowserCapability_BROWSER_CAPABILITY_SNAPSHOT,
	browserv1.BrowserCapability_BROWSER_CAPABILITY_SCREENSHOT,
	browserv1.BrowserCapability_BROWSER_CAPABILITY_NAVIGATE,
	browserv1.BrowserCapability_BROWSER_CAPABILITY_CLICK,
	browserv1.BrowserCapability_BROWSER_CAPABILITY_TYPE,
	browserv1.BrowserCapability_BROWSER_CAPABILITY_SELECT,
	browserv1.BrowserCapability_BROWSER_CAPABILITY_SCROLL,
	browserv1.BrowserCapability_BROWSER_CAPABILITY_UPLOAD_APPROVED_FILE,
	browserv1.BrowserCapability_BROWSER_CAPABILITY_WAIT,
}

// Error is a refusal or a failure, for the agent. Message must not have a path, a
// full address, text of the page or the browser's own words.
type Error struct {
	Code    ErrorCode
	Message string
	// NotExecuted only when it is certain that the action never touched the page.
	NotExecuted bool
}

func (e *Error) Error() string { return fmt.Sprintf("%s: %s", e.Code, e.Message) }

// fail is for an action whose effects are not known.
func fail(code ErrorCode, format string, args ...any) *Error {
	return &Error{Code: code, Message: fmt.Sprintf(format, args...)}
}

// refuse is for an action that never touched the page.
func refuse(code ErrorCode, format string, args ...any) *Error {
	return &Error{Code: code, Message: fmt.Sprintf(format, args...), NotExecuted: true}
}

// CodeOf is the code in err, or 0.
func CodeOf(err error) ErrorCode {
	var e *Error
	if errors.As(err, &e) {
		return e.Code
	}
	return 0
}

// capabilityOf is what an action needs; 0 for what is always allowed.
func capabilityOf(r *Request) Capability {
	switch r.GetAction().(type) {
	case *browserv1.BrowserBridgeRequest_Snapshot:
		return browserv1.BrowserCapability_BROWSER_CAPABILITY_SNAPSHOT
	case *browserv1.BrowserBridgeRequest_Screenshot:
		return browserv1.BrowserCapability_BROWSER_CAPABILITY_SCREENSHOT
	case *browserv1.BrowserBridgeRequest_Navigate:
		return browserv1.BrowserCapability_BROWSER_CAPABILITY_NAVIGATE
	case *browserv1.BrowserBridgeRequest_Click:
		return browserv1.BrowserCapability_BROWSER_CAPABILITY_CLICK
	case *browserv1.BrowserBridgeRequest_Type:
		return browserv1.BrowserCapability_BROWSER_CAPABILITY_TYPE
	case *browserv1.BrowserBridgeRequest_Select:
		return browserv1.BrowserCapability_BROWSER_CAPABILITY_SELECT
	case *browserv1.BrowserBridgeRequest_Scroll:
		return browserv1.BrowserCapability_BROWSER_CAPABILITY_SCROLL
	case *browserv1.BrowserBridgeRequest_UploadApprovedFile, *browserv1.BrowserBridgeRequest_ListApprovedFiles:
		return browserv1.BrowserCapability_BROWSER_CAPABILITY_UPLOAD_APPROVED_FILE
	case *browserv1.BrowserBridgeRequest_Wait:
		return browserv1.BrowserCapability_BROWSER_CAPABILITY_WAIT
	}
	return 0
}

// elementOf is the element_ref of an action, or "".
func elementOf(r *Request) string {
	switch a := r.GetAction().(type) {
	case *browserv1.BrowserBridgeRequest_Click:
		return a.Click.GetElementRef()
	case *browserv1.BrowserBridgeRequest_Type:
		return a.Type.GetElementRef()
	case *browserv1.BrowserBridgeRequest_Select:
		return a.Select.GetElementRef()
	case *browserv1.BrowserBridgeRequest_Scroll:
		return a.Scroll.GetElementRef()
	case *browserv1.BrowserBridgeRequest_UploadApprovedFile:
		return a.UploadApprovedFile.GetElementRef()
	}
	return ""
}

// filesOf are the IDs of an upload, in either field.
func filesOf(a *browserv1.BrowserUploadApprovedFileAction) []string {
	if ids := a.GetFileIds(); len(ids) > 0 {
		return ids
	}
	return []string{a.GetFileId()}
}

// problem is what is wrong with a request, whatever the page is.
func problem(r *Request, generation uint64) *Error {
	if r.GetSessionGeneration() != generation || generation == 0 {
		return refuse(CodeStaleSession, "this is session %d, not %d", generation, r.GetSessionGeneration())
	}
	invalid := func(why string) *Error { return refuse(CodeInvalidRequest, "%s", why) }
	const noElement = "element_ref is missing"
	switch a := r.GetAction().(type) {
	case nil:
		return invalid("the request has no action that this version knows")
	case *browserv1.BrowserBridgeRequest_Screenshot:
		s := a.Screenshot
		if _, known := browserv1.BrowserImageFormat_name[int32(s.GetFormat())]; !known {
			return invalid("unknown image format")
		}
		if max(s.GetMaxWidth(), s.GetMaxHeight()) > MaxScreenshotSide || s.GetMaxBytes() > MaxScreenshotBytes {
			return invalid("the bounds of the screenshot are too large")
		}
	case *browserv1.BrowserBridgeRequest_Navigate:
		if _, err := OriginOf(a.Navigate.GetUrl()); err != nil {
			return invalid(err.Error())
		}
	case *browserv1.BrowserBridgeRequest_Click:
		if a.Click.GetElementRef() == "" {
			return invalid(noElement)
		}
	case *browserv1.BrowserBridgeRequest_Type:
		if a.Type.GetElementRef() == "" {
			return invalid(noElement)
		}
	case *browserv1.BrowserBridgeRequest_Select:
		if a.Select.GetElementRef() == "" {
			return invalid(noElement)
		}
	case *browserv1.BrowserBridgeRequest_UploadApprovedFile:
		if a.UploadApprovedFile.GetElementRef() == "" {
			return invalid(noElement)
		}
		if (a.UploadApprovedFile.GetFileId() == "") == (len(a.UploadApprovedFile.GetFileIds()) == 0) {
			return invalid("an upload needs either file_id or file_ids")
		}
	case *browserv1.BrowserBridgeRequest_Wait:
		if a.Wait.GetDurationMs() == 0 && a.Wait.GetVisibleText() == "" {
			return invalid("a wait needs a time or a text")
		}
	case *browserv1.BrowserBridgeRequest_Cancel:
		if a.Cancel.GetTargetRequestId() == "" {
			return invalid("target_request_id is missing")
		}
	}
	return nil
}
