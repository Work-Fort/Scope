// SPDX-License-Identifier: Apache-2.0

package browserbridge

import (
	"context"
	"errors"
	"fmt"
	"io"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/wire/browserv1"
)

// cancelGrace is how long a client waits for the answer to its cancel.
const cancelGrace = 10 * time.Second

// ErrLost is a stream that ended, or broke the protocol, before the answer to a
// request. Nobody knows what the action did, so it must not be sent again.
var ErrLost = errors.New("the connection ended before the answer; the effects are not known, and nothing is sent again")

// Client is the agent's side of one stream, for one goroutine. It never sends
// anything twice and never connects again by itself.
type Client struct {
	Hello  *Hello
	Limits Limits

	conn io.ReadWriteCloser
}

// Connect reads the hello. It closes conn when it can't accept that.
func Connect(conn io.ReadWriteCloser) (*Client, error) {
	c := &Client{Hello: &Hello{}, conn: conn}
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
func (c *Client) Send(r *Request) error {
	r.SessionGeneration = c.Hello.GetSessionGeneration()
	return WriteMessage(c.conn, c.Limits.Request, r)
}

// Receive reads the next answer. An *Error is the end of the session.
func (c *Client) Receive() (*Response, error) {
	r := &Response{}
	if err := ReadMessage(c.conn, c.Limits.Response, r); err != nil {
		return nil, err
	}
	if r.GetSessionGeneration() != c.Hello.GetSessionGeneration() {
		return nil, errors.New("an answer of another session")
	}
	if r.GetRequestId() == "" {
		e := r.GetError()
		return nil, &Error{Code: e.GetCode(), Message: e.GetMessage()}
	}
	return r, nil
}

// Answer is the end of a request.
type Answer struct {
	// Response is the terminal one.
	Response *Response
	// Picture is the whole screenshot; Response has its last chunk.
	Picture []byte
	// Cancel is what the client's own cancel did, when ctx ended first.
	Cancel *CancelResult
}

// Do sends a request and waits for its end. When ctx ends it cancels the request,
// once, and still waits for what became of it. The Client can't be used after an
// error.
func (c *Client) Do(ctx context.Context, r *Request) (*Answer, error) {
	if err := c.Send(r); err != nil {
		c.Close()
		if errors.Is(err, ErrFrameTooLarge) {
			return nil, err // nothing was sent
		}
		return nil, errors.Join(ErrLost, err)
	}
	received, stop := make(chan any), make(chan struct{})
	defer close(stop)
	go func() {
		for {
			var next any
			response, err := c.Receive()
			if next = response; err != nil {
				next = err
			}
			select {
			case received <- next:
			case <-stop:
				return
			}
			if err != nil {
				return
			}
			// The answer to a request ends it, except for a cancel in between; so
			// wait to be asked for more.
			select {
			case received <- nil:
			case <-stop:
				return
			}
		}
	}()

	answer := &Answer{}
	picture := &Assembler{Request: r.GetScreenshot(), MaxChunk: c.Limits.ScreenshotChunk}
	cancelID, done := "", ctx.Done()
	var late <-chan time.Time
	broken := func(err error) (*Answer, error) {
		c.Close()
		if answer.Response != nil { // only the answer to the cancel is missing
			return answer, nil
		}
		return nil, errors.Join(ErrLost, err)
	}
	for answer.Response == nil || cancelID != "" && answer.Cancel == nil {
		select {
		case <-done:
			done = nil
			cancelID = newID("cancel-")
			timer := time.NewTimer(cancelGrace)
			defer timer.Stop()
			late = timer.C
			if err := c.Send(&Request{RequestId: cancelID, Action: &browserv1.BrowserBridgeRequest_Cancel{
				Cancel: &browserv1.BrowserCancelAction{TargetRequestId: r.GetRequestId()}}}); err != nil {
				return broken(err)
			}
		case <-late:
			return broken(errors.New("no answer to the cancel"))
		case next := <-received:
			if err, ok := next.(error); ok {
				return broken(err)
			}
			response, ok := next.(*Response)
			switch {
			case !ok:
			case cancelID != "" && response.GetRequestId() == cancelID:
				if answer.Cancel = response.GetCancelResult(); answer.Cancel == nil {
					return broken(errors.New("the cancel was refused"))
				}
			case response.GetRequestId() != r.GetRequestId() || answer.Response != nil:
				return broken(errors.New("an answer to no open request"))
			case response.GetScreenshot() != nil:
				whole, err := picture.Add(response.GetScreenshot())
				if err != nil {
					return broken(err)
				}
				if whole {
					answer.Response, answer.Picture = response, picture.data
				}
			default:
				answer.Response = response
			}
		}
	}
	return answer, nil
}

// Assembler puts a screenshot together. It checks every chunk, and the size
// before it allocates anything.
type Assembler struct {
	Request  *browserv1.BrowserScreenshotAction
	MaxChunk uint32

	first *browserv1.BrowserScreenshotChunk
	data  []byte
}

// Add is true when the picture is whole. After an error there is no picture.
func (a *Assembler) Add(k *browserv1.BrowserScreenshotChunk) (whole bool, err error) {
	bound := func(asked, most uint32) uint32 {
		if asked == 0 {
			return most
		}
		return min(asked, most)
	}
	if a.first == nil {
		a.first = k
	}
	f, size := a.first, uint64(len(k.GetData()))
	switch {
	case a.Request == nil:
		err = errors.New("a screenshot that nobody asked for")
	case k.GetTotalBytes() == 0 || k.GetTotalBytes() > bound(a.Request.GetMaxBytes(), MaxScreenshotBytes) ||
		k.GetWidth() > bound(a.Request.GetMaxWidth(), MaxScreenshotSide) || k.GetHeight() > bound(a.Request.GetMaxHeight(), MaxScreenshotSide):
		err = errors.New("the screenshot is over a bound")
	case size == 0 || size > uint64(a.MaxChunk) || uint64(k.GetOffset()) != uint64(len(a.data)) || uint64(k.GetOffset())+size > uint64(k.GetTotalBytes()):
		err = errors.New("a chunk of the screenshot is not the next one")
	case k.GetTotalBytes() != f.GetTotalBytes() || k.GetFormat() != f.GetFormat() || k.GetWidth() != f.GetWidth() || k.GetHeight() != f.GetHeight():
		err = errors.New("the chunks are of different screenshots")
	}
	if err != nil {
		a.data = nil
		return false, err
	}
	if a.data == nil {
		a.data = make([]byte, 0, k.GetTotalBytes())
	}
	a.data = append(a.data, k.GetData()...)
	return uint64(len(a.data)) == uint64(k.GetTotalBytes()), nil
}
