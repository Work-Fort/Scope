// SPDX-License-Identifier: Apache-2.0

// Package endpointsv1 is workfort.nexus.v1/remote_device_endpoints.proto for the
// guest's program: the file in which Nexus lists what is lent to this machine now.
package endpointsv1

import (
	nexusv1 "github.com/Work-Fort/Proto/gen/go/workfort/nexus/v1"
	protowire "github.com/Work-Fort/Proto/wire"
)

type (
	Snapshot = nexusv1.RemoteDeviceEndpointSnapshot
	Endpoint = nexusv1.RemoteDeviceEndpoint
)

// Read ignores fields that it doesn't know, from a newer Nexus.
func Read(b []byte) (*Snapshot, error) {
	s := &Snapshot{}
	if err := protowire.Unmarshal(b, s); err != nil {
		return nil, err
	}
	return s, nil
}

// Write is for tests, which play Nexus.
func Write(s *Snapshot) ([]byte, error) { return protowire.Marshal(s) }
