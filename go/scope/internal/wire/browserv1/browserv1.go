// SPDX-License-Identifier: Apache-2.0

// Package browserv1 is workfort.scope.v1/browser_bridge.proto for the browser
// bridge and the guest's program: its messages, and how they become bytes.
package browserv1

import (
	"google.golang.org/protobuf/encoding/protojson"
	"google.golang.org/protobuf/encoding/protowire"
	"google.golang.org/protobuf/proto"

	scopev1 "github.com/Work-Fort/Proto/gen/go/workfort/scope/v1"
)

type (
	Message = proto.Message

	BrowserActionOk                         = scopev1.BrowserActionOk
	BrowserApprovedFile                     = scopev1.BrowserApprovedFile
	BrowserBridgeError                      = scopev1.BrowserBridgeError
	BrowserBridgeHello                      = scopev1.BrowserBridgeHello
	BrowserBridgeRequest                    = scopev1.BrowserBridgeRequest
	BrowserBridgeRequest_Cancel             = scopev1.BrowserBridgeRequest_Cancel
	BrowserBridgeRequest_Click              = scopev1.BrowserBridgeRequest_Click
	BrowserBridgeRequest_GetCapabilities    = scopev1.BrowserBridgeRequest_GetCapabilities
	BrowserBridgeRequest_ListApprovedFiles  = scopev1.BrowserBridgeRequest_ListApprovedFiles
	BrowserBridgeRequest_Navigate           = scopev1.BrowserBridgeRequest_Navigate
	BrowserBridgeRequest_Screenshot         = scopev1.BrowserBridgeRequest_Screenshot
	BrowserBridgeRequest_Scroll             = scopev1.BrowserBridgeRequest_Scroll
	BrowserBridgeRequest_Select             = scopev1.BrowserBridgeRequest_Select
	BrowserBridgeRequest_Snapshot           = scopev1.BrowserBridgeRequest_Snapshot
	BrowserBridgeRequest_Type               = scopev1.BrowserBridgeRequest_Type
	BrowserBridgeRequest_UploadApprovedFile = scopev1.BrowserBridgeRequest_UploadApprovedFile
	BrowserBridgeRequest_Wait               = scopev1.BrowserBridgeRequest_Wait
	BrowserBridgeResponse                   = scopev1.BrowserBridgeResponse
	BrowserBridgeResponse_ActionOk          = scopev1.BrowserBridgeResponse_ActionOk
	BrowserBridgeResponse_ApprovedFiles     = scopev1.BrowserBridgeResponse_ApprovedFiles
	BrowserBridgeResponse_CancelResult      = scopev1.BrowserBridgeResponse_CancelResult
	BrowserBridgeResponse_Capabilities      = scopev1.BrowserBridgeResponse_Capabilities
	BrowserBridgeResponse_Error             = scopev1.BrowserBridgeResponse_Error
	BrowserBridgeResponse_Screenshot        = scopev1.BrowserBridgeResponse_Screenshot
	BrowserBridgeResponse_Snapshot          = scopev1.BrowserBridgeResponse_Snapshot
	BrowserCancelAction                     = scopev1.BrowserCancelAction
	BrowserCancelOutcome                    = scopev1.BrowserCancelOutcome
	BrowserCancelResult                     = scopev1.BrowserCancelResult
	BrowserCapabilities                     = scopev1.BrowserCapabilities
	BrowserCapability                       = scopev1.BrowserCapability
	BrowserClickAction                      = scopev1.BrowserClickAction
	BrowserErrorCode                        = scopev1.BrowserErrorCode
	BrowserGetCapabilitiesAction            = scopev1.BrowserGetCapabilitiesAction
	BrowserImageFormat                      = scopev1.BrowserImageFormat
	BrowserListApprovedFilesAction          = scopev1.BrowserListApprovedFilesAction
	BrowserListApprovedFilesResult          = scopev1.BrowserListApprovedFilesResult
	BrowserNavigateAction                   = scopev1.BrowserNavigateAction
	BrowserScreenshotAction                 = scopev1.BrowserScreenshotAction
	BrowserScreenshotChunk                  = scopev1.BrowserScreenshotChunk
	BrowserScrollAction                     = scopev1.BrowserScrollAction
	BrowserSelectAction                     = scopev1.BrowserSelectAction
	BrowserSnapshot                         = scopev1.BrowserSnapshot
	BrowserSnapshotAction                   = scopev1.BrowserSnapshotAction
	BrowserSnapshotNode                     = scopev1.BrowserSnapshotNode
	BrowserTypeAction                       = scopev1.BrowserTypeAction
	BrowserUploadApprovedFileAction         = scopev1.BrowserUploadApprovedFileAction
	BrowserWaitAction                       = scopev1.BrowserWaitAction
	BrowserWaitAction_DurationMs            = scopev1.BrowserWaitAction_DurationMs
	BrowserWaitAction_VisibleText           = scopev1.BrowserWaitAction_VisibleText
)

const (
	BrowserCancelOutcome_BROWSER_CANCEL_OUTCOME_ALREADY_COMPLETED          = scopev1.BrowserCancelOutcome_BROWSER_CANCEL_OUTCOME_ALREADY_COMPLETED
	BrowserCancelOutcome_BROWSER_CANCEL_OUTCOME_CANCELLED_BEFORE_EXECUTION = scopev1.BrowserCancelOutcome_BROWSER_CANCEL_OUTCOME_CANCELLED_BEFORE_EXECUTION
	BrowserCancelOutcome_BROWSER_CANCEL_OUTCOME_CANCELLED_IN_FLIGHT        = scopev1.BrowserCancelOutcome_BROWSER_CANCEL_OUTCOME_CANCELLED_IN_FLIGHT
	BrowserCancelOutcome_BROWSER_CANCEL_OUTCOME_NOT_FOUND                  = scopev1.BrowserCancelOutcome_BROWSER_CANCEL_OUTCOME_NOT_FOUND
	BrowserCapability_BROWSER_CAPABILITY_CLICK                             = scopev1.BrowserCapability_BROWSER_CAPABILITY_CLICK
	BrowserCapability_BROWSER_CAPABILITY_NAVIGATE                          = scopev1.BrowserCapability_BROWSER_CAPABILITY_NAVIGATE
	BrowserCapability_BROWSER_CAPABILITY_SCREENSHOT                        = scopev1.BrowserCapability_BROWSER_CAPABILITY_SCREENSHOT
	BrowserCapability_BROWSER_CAPABILITY_SCROLL                            = scopev1.BrowserCapability_BROWSER_CAPABILITY_SCROLL
	BrowserCapability_BROWSER_CAPABILITY_SELECT                            = scopev1.BrowserCapability_BROWSER_CAPABILITY_SELECT
	BrowserCapability_BROWSER_CAPABILITY_SNAPSHOT                          = scopev1.BrowserCapability_BROWSER_CAPABILITY_SNAPSHOT
	BrowserCapability_BROWSER_CAPABILITY_TYPE                              = scopev1.BrowserCapability_BROWSER_CAPABILITY_TYPE
	BrowserCapability_BROWSER_CAPABILITY_UPLOAD_APPROVED_FILE              = scopev1.BrowserCapability_BROWSER_CAPABILITY_UPLOAD_APPROVED_FILE
	BrowserCapability_BROWSER_CAPABILITY_WAIT                              = scopev1.BrowserCapability_BROWSER_CAPABILITY_WAIT
	BrowserErrorCode_BROWSER_ERROR_CODE_CANCELLED                          = scopev1.BrowserErrorCode_BROWSER_ERROR_CODE_CANCELLED
	BrowserErrorCode_BROWSER_ERROR_CODE_CAPABILITY_DENIED                  = scopev1.BrowserErrorCode_BROWSER_ERROR_CODE_CAPABILITY_DENIED
	BrowserErrorCode_BROWSER_ERROR_CODE_FILE_NOT_APPROVED                  = scopev1.BrowserErrorCode_BROWSER_ERROR_CODE_FILE_NOT_APPROVED
	BrowserErrorCode_BROWSER_ERROR_CODE_FILE_ORIGIN_MISMATCH               = scopev1.BrowserErrorCode_BROWSER_ERROR_CODE_FILE_ORIGIN_MISMATCH
	BrowserErrorCode_BROWSER_ERROR_CODE_FRAME_TOO_LARGE                    = scopev1.BrowserErrorCode_BROWSER_ERROR_CODE_FRAME_TOO_LARGE
	BrowserErrorCode_BROWSER_ERROR_CODE_INVALID_REQUEST                    = scopev1.BrowserErrorCode_BROWSER_ERROR_CODE_INVALID_REQUEST
	BrowserErrorCode_BROWSER_ERROR_CODE_ORIGIN_APPROVAL_REQUIRED           = scopev1.BrowserErrorCode_BROWSER_ERROR_CODE_ORIGIN_APPROVAL_REQUIRED
	BrowserErrorCode_BROWSER_ERROR_CODE_POPUP_BLOCKED                      = scopev1.BrowserErrorCode_BROWSER_ERROR_CODE_POPUP_BLOCKED
	BrowserErrorCode_BROWSER_ERROR_CODE_QUEUE_FULL                         = scopev1.BrowserErrorCode_BROWSER_ERROR_CODE_QUEUE_FULL
	BrowserErrorCode_BROWSER_ERROR_CODE_STALE_SESSION_GENERATION           = scopev1.BrowserErrorCode_BROWSER_ERROR_CODE_STALE_SESSION_GENERATION
	BrowserErrorCode_BROWSER_ERROR_CODE_TARGET_CLOSED                      = scopev1.BrowserErrorCode_BROWSER_ERROR_CODE_TARGET_CLOSED
	BrowserErrorCode_BROWSER_ERROR_CODE_TIMEOUT                            = scopev1.BrowserErrorCode_BROWSER_ERROR_CODE_TIMEOUT
	BrowserImageFormat_BROWSER_IMAGE_FORMAT_JPEG                           = scopev1.BrowserImageFormat_BROWSER_IMAGE_FORMAT_JPEG
	BrowserImageFormat_BROWSER_IMAGE_FORMAT_PNG                            = scopev1.BrowserImageFormat_BROWSER_IMAGE_FORMAT_PNG
)

// The enums' names and numbers.
var (
	BrowserCapability_name  = scopev1.BrowserCapability_name
	BrowserCapability_value = scopev1.BrowserCapability_value
	BrowserErrorCode_value  = scopev1.BrowserErrorCode_value
	BrowserImageFormat_name = scopev1.BrowserImageFormat_name
)

func Marshal(m Message) ([]byte, error)   { return proto.Marshal(m) }
func Unmarshal(b []byte, m Message) error { return proto.Unmarshal(b, m) }
func Equal(a, b Message) bool             { return proto.Equal(a, b) }
func Clone[M Message](m M) M              { return proto.CloneOf(m) }

// Size is that of m as a message of its own, and FieldSize as one in a list of
// another message, whose field has a number below 16.
func Size(m Message) int      { return proto.Size(m) }
func FieldSize(m Message) int { return 1 + protowire.SizeBytes(proto.Size(m)) }

// MarshalJSON uses the names of the .proto file.
func MarshalJSON(m Message) ([]byte, error) {
	return protojson.MarshalOptions{UseProtoNames: true}.Marshal(m)
}

// UnmarshalJSON refuses fields that it doesn't know.
func UnmarshalJSON(b []byte, m Message) error { return protojson.Unmarshal(b, m) }
