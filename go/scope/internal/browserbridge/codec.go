// SPDX-License-Identifier: Apache-2.0

package browserbridge

import (
	"errors"
	"fmt"
	"io"

	"github.com/Work-Fort/Scope/go/scope/internal/wire/browserv1"
)

// ErrMalformed is a whole frame that is not the expected message.
var ErrMalformed = errors.New("the message can't be read")

// ReadMessage reads one frame into m, in binary Protobuf. The length is checked
// against limit before anything is allocated.
func ReadMessage(r io.Reader, limit uint32, m browserv1.Message) error {
	b, err := ReadFrame(r, limit)
	if err != nil {
		return err
	}
	if err := browserv1.Unmarshal(b, m); err != nil {
		return ErrMalformed // the decoder's words may repeat the message
	}
	return nil
}

// WriteMessage writes m as one frame of at most limit bytes.
func WriteMessage(w io.Writer, limit uint32, m browserv1.Message) error {
	b, err := browserv1.Marshal(m)
	if err != nil {
		return err
	}
	return WriteFrame(w, b, limit)
}

// Limits are what a session has after its hello.
type Limits struct {
	Request, Response, ScreenshotChunk uint32
}

// AcceptHello is how a client checks the first message.
func AcceptHello(h *Hello) (Limits, error) {
	origin := h.GetTargetOrigin()
	switch {
	case h.GetProtocolVersion() != ProtocolVersion:
		return Limits{}, fmt.Errorf("protocol version %d is not supported", h.GetProtocolVersion())
	case h.GetSessionGeneration() == 0:
		return Limits{}, errors.New("the hello has no session generation")
	case h.GetCapabilities() == nil:
		return Limits{}, errors.New("the hello has no capabilities")
	case h.GetMaxFrameBytes() == 0 || h.GetMaxScreenshotChunkBytes() == 0:
		return Limits{}, errors.New("the hello has no limits")
	case origin != "" && originOrNone(origin) != origin:
		return Limits{}, errors.New("target_origin is not an origin")
	}
	return Limits{
		Request:         min(MaxRequestBytes, h.GetMaxFrameBytes()),
		Response:        min(MaxResponseBytes, h.GetMaxFrameBytes()),
		ScreenshotChunk: min(MaxScreenshotChunkBytes, h.GetMaxScreenshotChunkBytes()),
	}, nil
}
