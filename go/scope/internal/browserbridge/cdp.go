// SPDX-License-Identifier: Apache-2.0

package browserbridge

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"sync"
)

// maxCDPMessage is far above a screenshot in base64.
const maxCDPMessage = 128 << 20

var errBrowserGone = errors.New("the browser has closed")

// transport carries whole CDP messages. Send and Receive are each used by one
// goroutine at a time; Close ends both.
type transport interface {
	Send(message []byte) error
	Receive() ([]byte, error)
	Close() error
}

// pipes is Chrome's --remote-debugging-pipe: JSON, each message with a NUL behind it.
type pipes struct {
	in   *os.File
	out  *os.File
	r    *bufio.Reader
	once sync.Once
}

func newPipes(in, out *os.File) *pipes {
	return &pipes{in: in, out: out, r: bufio.NewReaderSize(in, 64<<10)}
}

func (p *pipes) Send(message []byte) error {
	_, err := p.out.Write(append(message, 0))
	return err
}

func (p *pipes) Receive() ([]byte, error) {
	var message []byte
	for {
		part, err := p.r.ReadSlice(0)
		if len(message)+len(part) > maxCDPMessage {
			return nil, errors.New("the browser sent a message that is too large")
		}
		message = append(message, part...)
		if err == nil {
			return message[:len(message)-1], nil
		}
		if !errors.Is(err, bufio.ErrBufferFull) {
			if errors.Is(err, io.EOF) {
				err = errBrowserGone
			}
			return nil, err
		}
	}
}

func (p *pipes) Close() error {
	var err error
	p.once.Do(func() { err = errors.Join(p.out.Close(), p.in.Close()) })
	return err
}

type cdpError struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
}

func (e *cdpError) Error() string { return "browser: " + e.Message }

type cdpMessage struct {
	ID        int64           `json:"id,omitempty"`
	SessionID string          `json:"sessionId,omitempty"`
	Method    string          `json:"method,omitempty"`
	Params    json.RawMessage `json:"params,omitempty"`
	Result    json.RawMessage `json:"result,omitempty"`
	Error     *cdpError       `json:"error,omitempty"`

	// mark is closed when dispatch gets here; see caughtUp.
	mark chan struct{}
}

// cdp is the connection to one browser. It stays inside this package: the
// protocol has typed actions only.
type cdp struct {
	transport transport
	out       chan []byte
	closed    chan struct{}
	closeOnce sync.Once

	mu      sync.Mutex
	next    int64
	waiting map[int64]chan cdpMessage
	events  []cdpMessage
	wake    chan struct{}
}

// newCDP hands events to handle, one after the other and apart from the answers,
// so that handle may use the connection.
func newCDP(t transport, handle func(session, method string, params json.RawMessage)) *cdp {
	c := &cdp{transport: t, out: make(chan []byte, 256), closed: make(chan struct{}), waiting: map[int64]chan cdpMessage{},
		wake: make(chan struct{}, 1)}
	go c.write()
	go c.read()
	go c.dispatch(handle)
	return c
}

func (c *cdp) close() {
	c.closeOnce.Do(func() {
		close(c.closed)
		c.transport.Close()
	})
}

func (c *cdp) write() {
	defer c.close()
	for {
		select {
		case m := <-c.out:
			if c.transport.Send(m) != nil {
				return
			}
		case <-c.closed:
			return
		}
	}
}

func (c *cdp) read() {
	defer c.close()
	for {
		b, err := c.transport.Receive()
		if err != nil {
			return
		}
		var m cdpMessage
		if json.Unmarshal(b, &m) != nil {
			return
		}
		c.mu.Lock()
		if m.ID != 0 {
			answer := c.waiting[m.ID]
			delete(c.waiting, m.ID)
			c.mu.Unlock()
			if answer != nil {
				answer <- m // has room for it
			}
			continue
		}
		c.events = append(c.events, m)
		c.mu.Unlock()
		select {
		case c.wake <- struct{}{}:
		default:
		}
	}
}

func (c *cdp) dispatch(handle func(session, method string, params json.RawMessage)) {
	for {
		select {
		case <-c.wake:
		case <-c.closed:
			return
		}
		c.mu.Lock()
		events := c.events
		c.events = nil
		c.mu.Unlock()
		for _, e := range events {
			if e.mark != nil {
				close(e.mark)
				continue
			}
			handle(e.SessionID, e.Method, e.Params)
		}
	}
}

// caughtUp returns once every event that has arrived was handled. An event that
// the browser sent before an answer arrives before it.
func (c *cdp) caughtUp(ctx context.Context) error {
	mark := make(chan struct{})
	c.mu.Lock()
	c.events = append(c.events, cdpMessage{mark: mark})
	c.mu.Unlock()
	select {
	case c.wake <- struct{}{}:
	default:
	}
	select {
	case <-mark:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	case <-c.closed:
		return errBrowserGone
	}
}

// start sends a command; its answer comes on the channel.
func (c *cdp) start(session, method string, params any) (<-chan cdpMessage, error) {
	if params == nil {
		params = struct{}{}
	}
	p, err := json.Marshal(params)
	if err != nil {
		return nil, err
	}
	answer := make(chan cdpMessage, 1)
	c.mu.Lock()
	c.next++
	id := c.next
	c.waiting[id] = answer
	c.mu.Unlock()
	b, err := json.Marshal(cdpMessage{ID: id, SessionID: session, Method: method, Params: p})
	if err != nil {
		return nil, err
	}
	select {
	case c.out <- b:
		return answer, nil
	case <-c.closed:
		return nil, errBrowserGone
	}
}

// post sends a command whose answer nobody needs.
func (c *cdp) post(session, method string, params any) { _, _ = c.start(session, method, params) }

// finish waits for an answer. A command that ctx cuts off may still take effect.
func (c *cdp) finish(ctx context.Context, answer <-chan cdpMessage, result any) error {
	select {
	case m := <-answer:
		if m.Error != nil {
			return m.Error
		}
		if result == nil {
			return nil
		}
		if err := json.Unmarshal(m.Result, result); err != nil {
			return fmt.Errorf("browser: unexpected answer: %w", err)
		}
		return nil
	case <-ctx.Done():
		return ctx.Err()
	case <-c.closed:
		return errBrowserGone
	}
}

func (c *cdp) invoke(ctx context.Context, session, method string, params, result any) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	answer, err := c.start(session, method, params)
	if err != nil {
		return err
	}
	return c.finish(ctx, answer, result)
}
