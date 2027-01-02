// SPDX-License-Identifier: Apache-2.0

// Package shellbridge runs an agent's commands in a shell of this computer that the user
// shares, over workfort.scope.v1/shell_bridge.proto.
//
// Session is the protocol, Manager the user's choice of the account that commands run as,
// and the helper (helper.go) what runs them as another account. The agent hears none of
// that choice, and nothing it sends can change it. When an account can't be used, nothing
// runs: no command ever falls back to another account.
package shellbridge

import (
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"strings"

	"github.com/Work-Fort/Scope/go/scope/internal/wire/shellv1"
)

// The bounds of the protocol. A hello can lower them for a session, never raise them.
const (
	ProtocolVersion = 1

	MaxHelloBytes    = 16 << 10
	MaxRequestBytes  = 256 << 10
	MaxResponseBytes = 1 << 20
	MaxOutputChunk   = 512 << 10
	MaxRequestID     = 128

	// maxCommand fits one argument of a Linux program, which has at most 128 KiB with its end.
	maxCommand = 128<<10 - 2
	// outputChunk is how much output this side sends at once.
	outputChunk = 64 << 10
)

// The dialects. That of a WSL distro is WSLPrefix and its name.
const (
	Posix      = "posix"
	PowerShell = "powershell"
	WSLPrefix  = "wsl:"
)

var (
	ErrFrameTooLarge = errors.New("frame is larger than the limit")
	ErrEmptyFrame    = errors.New("frame is empty")
	// ErrMalformed is a whole frame that is not the expected message.
	ErrMalformed = errors.New("the message can't be read")
)

// Error is a refusal or a failure, for the agent. Message must not have the command, its
// output, an account or how commands are isolated.
type Error struct {
	Code    shellv1.ErrorCode
	Message string
	// NotExecuted only when it is certain that the command never started.
	NotExecuted bool
	// noShell: the shell itself doesn't start, whatever the command. For the user only.
	noShell bool
}

func (e *Error) Error() string { return fmt.Sprintf("%s: %s", e.Code, e.Message) }

func refuse(code shellv1.ErrorCode, message string) *Error {
	return &Error{Code: code, Message: message, NotExecuted: true}
}

// readFrame reads a big-endian uint32 length and that many bytes. It checks the length
// before it allocates anything. io.EOF means that the stream ended between two frames.
func readFrame(r io.Reader, limit uint32) ([]byte, error) {
	var header [4]byte
	if _, err := io.ReadFull(r, header[:]); err != nil {
		return nil, err
	}
	size := binary.BigEndian.Uint32(header[:])
	switch {
	case size == 0:
		return nil, ErrEmptyFrame
	case size > limit:
		return nil, fmt.Errorf("%w: %d bytes, at most %d", ErrFrameTooLarge, size, limit)
	}
	payload := make([]byte, size)
	if _, err := io.ReadFull(r, payload); err != nil {
		if errors.Is(err, io.EOF) {
			err = io.ErrUnexpectedEOF
		}
		return nil, err
	}
	return payload, nil
}

// writeFrame writes payload as one frame, with one Write.
func writeFrame(w io.Writer, payload []byte, limit uint32) error {
	switch {
	case len(payload) == 0:
		return ErrEmptyFrame
	case uint64(len(payload)) > uint64(limit):
		return fmt.Errorf("%w: %d bytes, at most %d", ErrFrameTooLarge, len(payload), limit)
	}
	frame := binary.BigEndian.AppendUint32(make([]byte, 0, 4+len(payload)), uint32(len(payload)))
	_, err := w.Write(append(frame, payload...))
	return err
}

// ReadMessage reads one frame into m.
func ReadMessage(r io.Reader, limit uint32, m shellv1.Message) error {
	b, err := readFrame(r, limit)
	if err != nil {
		return err
	}
	if shellv1.Unmarshal(b, m) != nil {
		return ErrMalformed // the decoder's words may repeat the message
	}
	return nil
}

// WriteMessage writes m as one frame of at most limit bytes.
func WriteMessage(w io.Writer, limit uint32, m shellv1.Message) error {
	b, err := shellv1.Marshal(m)
	if err != nil {
		return err
	}
	return writeFrame(w, b, limit)
}

// Limits are what a session has after its hello.
type Limits struct{ Request, Response, Command, OutputChunk uint32 }

func knownDialect(d string) bool {
	distro, wsl := strings.CutPrefix(d, WSLPrefix)
	return d == Posix || d == PowerShell || wsl && distro != ""
}

// AcceptHello is how a client checks the first message.
func AcceptHello(h *shellv1.Hello) (Limits, error) {
	switch {
	case h.GetProtocolVersion() != ProtocolVersion:
		return Limits{}, fmt.Errorf("protocol version %d is not supported", h.GetProtocolVersion())
	case h.GetSessionGeneration() == 0:
		return Limits{}, errors.New("the hello has no session generation")
	case h.GetCapabilities() == nil:
		return Limits{}, errors.New("the hello has no capabilities")
	case h.GetMaxFrameBytes() == 0 || h.GetMaxCommandBytes() == 0 || h.GetMaxOutputChunkBytes() == 0:
		return Limits{}, errors.New("the hello has no limits")
	case !knownDialect(h.GetDialect()):
		return Limits{}, errors.New("the shell has a dialect that this version doesn't know")
	}
	request := min(MaxRequestBytes, h.GetMaxFrameBytes())
	return Limits{
		Request:     request,
		Response:    min(MaxResponseBytes, h.GetMaxFrameBytes()),
		Command:     min(request, h.GetMaxCommandBytes()),
		OutputChunk: min(MaxOutputChunk, h.GetMaxOutputChunkBytes()),
	}, nil
}

// problem is what is wrong with a request, whatever the shell is.
func problem(r *shellv1.Request, generation uint64, commandLimit uint32) *Error {
	if r.GetSessionGeneration() != generation || generation == 0 {
		return refuse(shellv1.CodeStaleSession, fmt.Sprintf("this is session %d, not %d", generation, r.GetSessionGeneration()))
	}
	invalid := func(why string) *Error { return refuse(shellv1.CodeInvalidRequest, why) }
	switch p := r.GetPayload().(type) {
	case nil:
		return invalid("the request has no payload that this version knows")
	case *shellv1.RequestCancel:
		if p.Cancel.GetTargetRequestId() == "" {
			return invalid("target_request_id is missing")
		}
	case *shellv1.RequestExec:
		e := p.Exec
		switch {
		case e.GetCommand() == "":
			return invalid("the command is missing")
		case uint64(len(e.GetCommand())) > uint64(commandLimit):
			return invalid(fmt.Sprintf("the command is longer than %d bytes", commandLimit))
		case strings.Contains(e.GetCommand()+e.GetCwd(), "\x00"):
			return invalid("the command or cwd has a NUL")
		}
		for name, value := range e.GetEnv() {
			if name == "" || strings.ContainsAny(name, "=\x00") || strings.Contains(value, "\x00") {
				return invalid("a variable in env has a name or value that can't be used")
			}
		}
	}
	return nil
}
