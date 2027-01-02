// SPDX-License-Identifier: Apache-2.0

// Package shellv1 is workfort.scope.v1/shell_bridge.proto for the shell bridge and the
// guest's program: its messages, and how they become bytes.
package shellv1

import (
	"google.golang.org/protobuf/encoding/protojson"
	"google.golang.org/protobuf/proto"

	scopev1 "github.com/Work-Fort/Proto/gen/go/workfort/scope/v1"
)

type (
	Message = proto.Message

	Hello              = scopev1.ShellBridgeHello
	Request            = scopev1.ShellBridgeRequest
	Response           = scopev1.ShellBridgeResponse
	Capabilities       = scopev1.ShellCapabilities
	CapabilitiesResult = scopev1.ShellCapabilitiesResult
	Exec               = scopev1.ShellExecRequest
	Cancel             = scopev1.ShellCancelRequest
	GetCapabilities    = scopev1.ShellGetCapabilitiesRequest
	OutputChunk        = scopev1.ShellOutputChunk
	ExecResult         = scopev1.ShellExecResult
	CancelResult       = scopev1.ShellCancelResult
	Error              = scopev1.ShellBridgeError

	RequestExec            = scopev1.ShellBridgeRequest_Exec
	RequestCancel          = scopev1.ShellBridgeRequest_Cancel
	RequestGetCapabilities = scopev1.ShellBridgeRequest_GetCapabilities
	ResponseCapabilities   = scopev1.ShellBridgeResponse_Capabilities
	ResponseOutput         = scopev1.ShellBridgeResponse_Output
	ResponseExecResult     = scopev1.ShellBridgeResponse_ExecResult
	ResponseCancelResult   = scopev1.ShellBridgeResponse_CancelResult
	ResponseError          = scopev1.ShellBridgeResponse_Error

	ErrorCode     = scopev1.ShellErrorCode
	OutputStream  = scopev1.ShellOutputStream
	CancelOutcome = scopev1.ShellCancelOutcome
	Capability    = scopev1.ShellCapability
)

const (
	CapabilityExec = scopev1.ShellCapability_SHELL_CAPABILITY_EXEC

	Stdout = scopev1.ShellOutputStream_SHELL_OUTPUT_STREAM_STDOUT
	Stderr = scopev1.ShellOutputStream_SHELL_OUTPUT_STREAM_STDERR

	CodeInvalidRequest    = scopev1.ShellErrorCode_SHELL_ERROR_CODE_INVALID_REQUEST
	CodeFrameTooLarge     = scopev1.ShellErrorCode_SHELL_ERROR_CODE_FRAME_TOO_LARGE
	CodeStaleSession      = scopev1.ShellErrorCode_SHELL_ERROR_CODE_STALE_SESSION_GENERATION
	CodeTargetClosed      = scopev1.ShellErrorCode_SHELL_ERROR_CODE_TARGET_CLOSED
	CodeCancelled         = scopev1.ShellErrorCode_SHELL_ERROR_CODE_CANCELLED
	CodeQueueFull         = scopev1.ShellErrorCode_SHELL_ERROR_CODE_QUEUE_FULL
	CodeIsolationDenied   = scopev1.ShellErrorCode_SHELL_ERROR_CODE_ISOLATION_DENIED
	CodeHelperUnavailable = scopev1.ShellErrorCode_SHELL_ERROR_CODE_HELPER_UNAVAILABLE
	CodeExecFailed        = scopev1.ShellErrorCode_SHELL_ERROR_CODE_EXEC_FAILED

	CancelledBeforeExecution = scopev1.ShellCancelOutcome_SHELL_CANCEL_OUTCOME_CANCELLED_BEFORE_EXECUTION
	CancelledInFlight        = scopev1.ShellCancelOutcome_SHELL_CANCEL_OUTCOME_CANCELLED_IN_FLIGHT
	AlreadyCompleted         = scopev1.ShellCancelOutcome_SHELL_CANCEL_OUTCOME_ALREADY_COMPLETED
	CancelNotFound           = scopev1.ShellCancelOutcome_SHELL_CANCEL_OUTCOME_NOT_FOUND
)

// Numbers by name.
var (
	ErrorCode_value    = scopev1.ShellErrorCode_value
	OutputStream_value = scopev1.ShellOutputStream_value
)

// Marshal gives the same bytes for the same message.
func Marshal(m Message) ([]byte, error)   { return proto.MarshalOptions{Deterministic: true}.Marshal(m) }
func Unmarshal(b []byte, m Message) error { return proto.Unmarshal(b, m) }
func Equal(a, b Message) bool             { return proto.Equal(a, b) }

// UnmarshalJSON refuses fields that it doesn't know.
func UnmarshalJSON(b []byte, m Message) error { return protojson.Unmarshal(b, m) }
