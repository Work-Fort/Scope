// SPDX-License-Identifier: Apache-2.0

package wire

import (
	hivev1 "github.com/Work-Fort/Proto/gen/go/workfort/hive/v1"
)

// TeamsOfAgent reads Hive's directory of teams: the IDs of those that the agent is in.
func TeamsOfAgent(b []byte, agent string) ([]string, error) {
	d, err := read[hivev1.TeamDirectory](b)
	if err != nil {
		return nil, err
	}
	var out []string
	for _, t := range d.GetTeams() {
		for _, m := range t.GetMembers() {
			if m.GetKind() == "agent" && m.GetPrincipal() == agent {
				out = append(out, t.GetId())
				break
			}
		}
	}
	return out, nil
}

// Grantee is an agent or a team that may use a device.
type Grantee struct{ Kind, ID string }

// ReadDeviceGrants reads who may use a device, as Hive has it.
func ReadDeviceGrants(b []byte) ([]Grantee, error) {
	d, err := read[hivev1.DeviceGrants](b)
	if err != nil {
		return nil, err
	}
	var out []Grantee
	for _, g := range d.GetGrants() {
		out = append(out, Grantee{g.GetKind(), g.GetId()})
	}
	return out, nil
}

// PutDeviceGrants replaces the whole list.
func PutDeviceGrants(all []Grantee) ([]byte, error) {
	r := &hivev1.PutDeviceGrantsRequest{}
	for _, g := range all {
		r.Grants = append(r.Grants, &hivev1.DeviceGrantee{Kind: g.Kind, Id: g.ID})
	}
	return agentOut.Marshal(r)
}
