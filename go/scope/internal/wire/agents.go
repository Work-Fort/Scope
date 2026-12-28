// SPDX-License-Identifier: Apache-2.0

package wire

import (
	"encoding/json"

	flowv1 "github.com/Work-Fort/Proto/gen/go/workfort/flow/v1"
	hivev1 "github.com/Work-Fort/Proto/gen/go/workfort/hive/v1"
	"google.golang.org/protobuf/encoding/protojson"
	"google.golang.org/protobuf/proto"
)

// What Local WorkFort asks of its own Flow and Hive about agents, as they write it:
// snake_case, unknown fields ignored.

var (
	agentOut = protojson.MarshalOptions{UseProtoNames: true}
	agentIn  = protojson.UnmarshalOptions{DiscardUnknown: true}
)

func read[M any, P interface {
	*M
	proto.Message
}](b []byte) (P, error) {
	m := P(new(M))
	return m, agentIn.Unmarshal(b, m)
}

// ActiveHold is Flow's answer whether an agent has an open hold; nil if it doesn't say.
func ActiveHold(b []byte) (*bool, error) {
	m, err := read[flowv1.ActiveHoldResponse](b)
	return m.Active, err
}

// StopAgent asks Flow to stop an agent.
func StopAgent(agent string) ([]byte, error) {
	return agentOut.Marshal(&flowv1.StopRuntimeAgentRequest{AgentId: agent})
}

// StoppedAgent is the answer: whether the agent ran; nil if Flow doesn't say.
func StoppedAgent(b []byte) (wasRunning *bool, err error) {
	m, err := read[flowv1.RuntimeAgentResponse](b)
	return m.WasRunning, err
}

// WakeAgent asks Hive to start an agent. channel may be "".
func WakeAgent(reason, channel string) ([]byte, error) {
	return agentOut.Marshal(&hivev1.WakeAgentRequest{Reason: reason, Channel: channel})
}

// WokenAgent is the answer's status, "" without one.
func WokenAgent(b []byte) (status string, err error) {
	m, err := read[hivev1.WakeAgentResponse](b)
	return m.GetStatus(), err
}

// WakeSpec is how Hive starts an agent.
func WakeSpec(cores, memoryGiB int32) ([]byte, error) {
	return agentOut.Marshal(&hivev1.PutWakeSpecRequest{Cores: cores, MemoryGib: memoryGiB})
}

// BuiltinRole finds a built-in role in Hive's list by its name; "" without one.
func BuiltinRole(b []byte, name string) (id string, err error) {
	var list []json.RawMessage
	if err := json.Unmarshal(b, &list); err != nil {
		return "", err
	}
	for _, raw := range list {
		r, err := read[hivev1.RoleRecord](raw)
		if err != nil {
			return "", err
		}
		if id == "" && r.GetBuiltin() && r.GetName() == name {
			id = r.GetId()
		}
	}
	return id, nil
}

// AgentRole is a role that an agent has.
type AgentRole struct {
	RoleID   string `json:"role_id"`
	Priority int32  `json:"priority"`
}

// AgentRoles are the roles in Hive's record of an agent; never nil.
func AgentRoles(b []byte) ([]AgentRole, error) {
	m, err := read[hivev1.AgentRecord](b)
	out := []AgentRole{}
	for _, r := range m.GetRoles() {
		out = append(out, AgentRole{r.GetRoleId(), r.GetPriority()})
	}
	return out, err
}
