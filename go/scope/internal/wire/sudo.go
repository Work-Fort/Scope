// SPDX-License-Identifier: Apache-2.0

package wire

import (
	"encoding/json"
	"time"

	flowv1 "github.com/Work-Fort/Proto/gen/go/workfort/flow/v1"
	scopev1 "github.com/Work-Fort/Proto/gen/go/workfort/scope/v1"
	protowire "github.com/Work-Fort/Proto/wire"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/types/known/structpb"
	"google.golang.org/protobuf/types/known/timestamppb"
)

// The messages of the sudo approver: with WorkFort over its socket, and with Flow.
type (
	SudoRequest             = scopev1.SudoApprovalRequestFrame
	SudoAnswer              = scopev1.SudoApprovalAnswerFrame
	SudoResolved            = scopev1.SudoApprovalResolvedFrame
	SudoFinished            = scopev1.SudoApprovalFinishedFrame
	SudoFinishedAck         = scopev1.SudoApprovalFinishedAckFrame
	SudoDeviceKey           = scopev1.SudoApprovalDeviceKeyFrame
	SudoSign                = scopev1.SudoApprovalSignFrame
	SudoSignJobOff          = scopev1.SudoApprovalSignJobOffFrame
	SudoSigned              = scopev1.SudoApprovalSignedFrame
	SudoError               = scopev1.SudoApprovalErrorFrame
	RemoteApprovalRequest   = scopev1.RemoteApprovalRequest
	RemoteApprovalStatement = scopev1.RemoteApprovalStatement
	RemoteJobOffStatement   = scopev1.RemoteJobDisableStatement
	FixedJobState           = scopev1.FixedJobState
	FixedJobRun             = scopev1.FixedJobRun
	FixedJobInput           = scopev1.FixedJobInput

	ApprovalSignature  = flowv1.ApprovalSignature
	FlowItem           = flowv1.WorkItem
	FlowApproval       = flowv1.WorkItemApproval
	FlowAttachment     = flowv1.WorkItemAttachment
	FlowCreateItem     = flowv1.CreateWorkItemRequest
	FlowUpdateItem     = flowv1.UpdateWorkItemRequest
	FlowTransitionItem = flowv1.TransitionWorkItemRequest

	Timestamp = timestamppb.Timestamp
	Struct    = structpb.Struct
)

// Message is any of them.
type Message = proto.Message

// Encode writes a message as compact snake_case ProtoJSON.
func Encode(m Message) ([]byte, error) { return protowire.Marshal(m) }

// DecodeStrict reads exactly what is there: a key that comes twice, or text that isn't
// valid UTF-8, is an error. Unknown fields are ignored.
func DecodeStrict(b []byte, m Message) error { return protowire.Unmarshal(b, m) }

// Decode reads what a service such as Flow sent, in which null means "not set".
func Decode(b []byte, m Message) error { return decode(b, m) }

// DecodeList reads a list that comes as a bare array, or as the field name of an object.
func DecodeList[M any, P interface {
	*M
	Message
}](b []byte, name string) ([]P, error) {
	var all []json.RawMessage
	if err := json.Unmarshal(b, &all); err != nil {
		var object map[string]json.RawMessage
		if err := json.Unmarshal(b, &object); err != nil {
			return nil, err
		}
		if list, ok := object[name]; ok {
			if err := json.Unmarshal(list, &all); err != nil {
				return nil, err
			}
		}
	}
	found := make([]P, 0, len(all))
	for _, one := range all {
		m := P(new(M))
		if err := decode(one, m); err != nil {
			return nil, err
		}
		found = append(found, m)
	}
	return found, nil
}

// At is a time as a message has it.
func At(t time.Time) *Timestamp { return timestamppb.New(t) }

// TextFields are fields of a Flow item, all text.
func TextFields(fields map[string]string) *Struct {
	s := &Struct{Fields: map[string]*structpb.Value{}}
	for k, v := range fields {
		s.Fields[k] = structpb.NewStringValue(v)
	}
	return s
}

// TextField is the field name of a Flow item. "": it isn't there, or no text.
func TextField(s *Struct, name string) string { return s.GetFields()[name].GetStringValue() }
