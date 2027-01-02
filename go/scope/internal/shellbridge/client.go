// SPDX-License-Identifier: Apache-2.0

package shellbridge

import (
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"io"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/wire/shellv1"
)

// cancelGrace is how long a client waits for the end of a command that it cancelled.
const cancelGrace = 10 * time.Second

// ErrLost is a stream that ended, or broke the protocol, before the answer to a request.
var ErrLost = errors.New("the connection ended before the command did; its effects are not known, and nothing is sent again")

// Client is the agent's side of one stream, for one command at a time. It never sends
// anything twice and never connects again by itself.
type Client struct {
	Hello  *shellv1.Hello
	Limits Limits

	conn io.ReadWriteCloser
}

// Connect reads the hello. It closes conn when it can't accept that.
func Connect(conn io.ReadWriteCloser) (*Client, error) {
	c := &Client{Hello: &shellv1.Hello{}, conn: conn}
	err := ReadMessage(conn, MaxHelloBytes, c.Hello)
	if err == nil {
		c.Limits, err = AcceptHello(c.Hello)
	}
	if err != nil {
		conn.Close()
		return nil, fmt.Errorf("no valid hello: %w", err)
	}
	return c, nil
}

func (c *Client) Close() error { return c.conn.Close() }

// Send sends one request, under the session's generation.
func (c *Client) Send(r *shellv1.Request) error {
	r.SessionGeneration = c.Hello.GetSessionGeneration()
	return WriteMessage(c.conn, c.Limits.Request, r)
}

// Receive reads the next answer. An *Error is the end of the session.
func (c *Client) Receive() (*shellv1.Response, error) {
	r := &shellv1.Response{}
	if err := ReadMessage(c.conn, c.Limits.Response, r); err != nil {
		return nil, err
	}
	if r.GetSessionGeneration() != c.Hello.GetSessionGeneration() {
		return nil, errors.New("an answer of another session")
	}
	if r.GetRequestId() == "" {
		return nil, &Error{Code: r.GetError().GetCode(), Message: r.GetError().GetMessage()}
	}
	return r, nil
}

// outputs checks the chunks of one command.
type outputs struct {
	limit uint32
	seq   uint64
}

func (o *outputs) accept(k *shellv1.OutputChunk) error {
	o.seq++
	switch {
	case k.GetStream() != shellv1.Stdout && k.GetStream() != shellv1.Stderr:
		return errors.New("output of an unknown stream")
	case len(k.GetData()) == 0 || uint64(len(k.GetData())) > uint64(o.limit):
		return errors.New("a chunk of output has no size that is allowed")
	case k.GetSeq() != o.seq:
		return errors.New("a chunk of output is not the next one")
	}
	return nil
}

// Exec runs one command and passes its output on, until its terminal response. When ctx
// ends it cancels the command, once, and still waits for what became of it. The Client
// can't be used after an error, except for ErrFrameTooLarge: then nothing was sent.
func (c *Client) Exec(ctx context.Context, e *shellv1.Exec, output Output) (*shellv1.Response, error) {
	id := rand.Text()
	if err := c.Send(&shellv1.Request{RequestId: id, Payload: &shellv1.RequestExec{Exec: e}}); err != nil {
		if errors.Is(err, ErrFrameTooLarge) {
			return nil, err
		}
		c.Close()
		return nil, errors.Join(ErrLost, err)
	}
	cancelID := rand.Text()
	done := make(chan struct{})
	defer close(done)
	defer context.AfterFunc(ctx, func() {
		err := c.Send(&shellv1.Request{RequestId: cancelID, Payload: &shellv1.RequestCancel{Cancel: &shellv1.Cancel{TargetRequestId: id}}})
		if err == nil {
			select {
			case <-done:
				return
			case <-time.After(cancelGrace):
			}
		}
		c.Close()
	})()
	check := outputs{limit: c.Limits.OutputChunk}
	for {
		r, err := c.Receive()
		switch {
		case err == nil && r.GetRequestId() == cancelID:
			continue // the command has its own answer
		case err == nil && r.GetRequestId() != id:
			err = errors.New("an answer to no open request")
		case err == nil && r.GetOutput() != nil:
			if err = check.accept(r.GetOutput()); err == nil {
				err = output(r.GetOutput().GetStream(), r.GetOutput().GetData())
			}
		case err == nil:
			return r, nil
		}
		if err != nil {
			c.Close()
			return nil, errors.Join(ErrLost, err)
		}
	}
}
