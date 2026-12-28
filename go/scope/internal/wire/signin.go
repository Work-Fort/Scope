// SPDX-License-Identifier: Apache-2.0

package wire

import (
	"time"

	hivev1 "github.com/Work-Fort/Proto/gen/go/workfort/hive/v1"
)

// SignInRequest is what the receiver of a provider sign-in asks for. Nothing in it is
// secret. Fields that Hive left out are empty.
type SignInRequest struct {
	Version                                 int32
	RequestID, AccountID, PublicKey, HostID string
	ExpiresAt                               time.Time
	// ClientID and Subject are set when the account signs in again.
	ClientID, Subject string
}

// SignInStatus reads Hive's answer about an account's sign-in; request is nil if
// none is open.
func SignInStatus(b []byte) (state string, request *SignInRequest, err error) {
	m, err := read[hivev1.SignInStatus](b)
	if err != nil || m.GetRequest() == nil {
		return m.GetState(), nil, err
	}
	r := m.GetRequest()
	request = &SignInRequest{Version: int32(r.GetVersion()), RequestID: r.GetRequestId(), AccountID: r.GetAccountId(),
		PublicKey: r.GetPublicKey(), HostID: r.GetHostId(), ClientID: r.GetClientId(), Subject: r.GetSubject()}
	if t := r.GetExpiresAt(); t.IsValid() {
		request.ExpiresAt = t.AsTime()
	}
	return m.GetState(), request, nil
}

// SealedSignIn delivers an encrypted sign-in to Hive.
func SealedSignIn(requestID, sealed string) ([]byte, error) {
	return agentOut.Marshal(&hivev1.SealedSignIn{RequestId: requestID, Sealed: sealed})
}
