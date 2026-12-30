// SPDX-License-Identifier: Apache-2.0

package wire

import (
	"errors"

	scopev1 "github.com/Work-Fort/Proto/gen/go/workfort/scope/v1"
	"google.golang.org/protobuf/encoding/protojson"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/reflect/protoreflect"
)

// The messages of the browser co-pilot, between an agent and the shared tab.
type (
	BrowserRequest      = scopev1.BrowserBridgeRequest
	BrowserResponse     = scopev1.BrowserBridgeResponse
	BrowserUploadAction = scopev1.BrowserUploadApprovedFileAction
	BrowserCapability   = scopev1.BrowserCapability
	BrowserErrorCode    = scopev1.BrowserErrorCode
)

const (
	BrowserErrorCancelled           = scopev1.BrowserErrorCode_BROWSER_ERROR_CODE_CANCELLED
	BrowserErrorTargetClosed        = scopev1.BrowserErrorCode_BROWSER_ERROR_CODE_TARGET_CLOSED
	BrowserErrorFileNotApproved     = scopev1.BrowserErrorCode_BROWSER_ERROR_CODE_FILE_NOT_APPROVED
	BrowserErrorFileOriginMismatch  = scopev1.BrowserErrorCode_BROWSER_ERROR_CODE_FILE_ORIGIN_MISMATCH
	BrowserCapabilityUnspecified    = scopev1.BrowserCapability_BROWSER_CAPABILITY_UNSPECIFIED
	BrowserCapabilityClick          = scopev1.BrowserCapability_BROWSER_CAPABILITY_CLICK
	BrowserCapabilitySnapshot       = scopev1.BrowserCapability_BROWSER_CAPABILITY_SNAPSHOT
	BrowserCapabilityScreenshot     = scopev1.BrowserCapability_BROWSER_CAPABILITY_SCREENSHOT
	BrowserCapabilityNavigate       = scopev1.BrowserCapability_BROWSER_CAPABILITY_NAVIGATE
	BrowserCapabilityType           = scopev1.BrowserCapability_BROWSER_CAPABILITY_TYPE
	BrowserCapabilitySelect         = scopev1.BrowserCapability_BROWSER_CAPABILITY_SELECT
	BrowserCapabilityScroll         = scopev1.BrowserCapability_BROWSER_CAPABILITY_SCROLL
	BrowserCapabilityUploadApproved = scopev1.BrowserCapability_BROWSER_CAPABILITY_UPLOAD_APPROVED_FILE
	BrowserCapabilityWait           = scopev1.BrowserCapability_BROWSER_CAPABILITY_WAIT
)

// BrowserCapabilityNamed is the capability with this name in Proto, if there is one.
func BrowserCapabilityNamed(name string) (BrowserCapability, bool) {
	n, ok := scopev1.BrowserCapability_value[name]
	return BrowserCapability(n), ok
}

// ErrUnknownFields is a message with a field that this version of Proto doesn't have.
var ErrUnknownFields = errors.New("message has unknown fields")

// EncodeKnown is Encode for a message that must not lose anything on the way: ProtoJSON
// leaves out the unknown fields of a binary message without a word.
func EncodeKnown(m Message) ([]byte, error) {
	if hasUnknown(m.ProtoReflect()) {
		return nil, ErrUnknownFields
	}
	return Encode(m)
}

// DecodeKnown is DecodeStrict that refuses unknown fields too.
func DecodeKnown(b []byte, m Message) error { return protojson.Unmarshal(b, m) }

// Size is the length of a message in binary Protobuf.
func Size(m Message) int { return proto.Size(m) }

func hasUnknown(m protoreflect.Message) (found bool) {
	if len(m.GetUnknown()) > 0 {
		return true
	}
	m.Range(func(f protoreflect.FieldDescriptor, v protoreflect.Value) bool {
		switch {
		case f.IsMap():
			if f.MapValue().Message() != nil {
				v.Map().Range(func(_ protoreflect.MapKey, v protoreflect.Value) bool {
					found = hasUnknown(v.Message())
					return !found
				})
			}
		case f.Message() == nil:
		case f.IsList():
			for i := range v.List().Len() {
				found = found || hasUnknown(v.List().Get(i).Message())
			}
		default:
			found = hasUnknown(v.Message())
		}
		return !found
	})
	return found
}
