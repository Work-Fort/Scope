// SPDX-License-Identifier: Apache-2.0

package nativemessaging

import (
	"context"
	"errors"
	"fmt"
	"io"
	"slices"
	"sync"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/wire"
)

// HelloTimeout is how long either side waits for the other's hello.
const HelloTimeout = 5 * time.Second

// maxTransfers is how many files can be on their way at once. The extension runs one
// action at a time, so more than one is rare.
const maxTransfers = 4

var (
	// ErrNoHello is an extension that didn't say hello in time.
	ErrNoHello = errors.New("the extension did not say hello")
	// ErrVersion is an extension with another version of the protocol.
	ErrVersion = errors.New("the extension has another protocol version")
	// ErrNoShare is a share that isn't there (any more).
	ErrNoShare = errors.New("this tab is not shared")
	// ErrNoSession is a session that isn't there (any more), or isn't ready yet.
	ErrNoSession = errors.New("no such browser session")
	// ErrOldGeneration is a session_generation that isn't greater than all before it.
	ErrOldGeneration = errors.New("session generation was used already")
	// ErrNoBlock is a question that nobody has to answer any more.
	ErrNoBlock = errors.New("nothing waits for this decision")
	// ErrInvalidRequest is a request that can't go to the extension: it has fields that
	// the protocol doesn't know, or is too long. Nothing of it was sent. Answer the agent
	// with INVALID_REQUEST.
	ErrInvalidRequest = errors.New("browser request is not valid")

	// ErrFileNotApproved and ErrFileOriginMismatch are for Files.Open.
	ErrFileNotApproved    = errors.New("file is not approved")
	ErrFileOriginMismatch = errors.New("file is not approved for this website")
)

// Events is told what happens in the browser: one call at a time, in order. A call may
// use the Bridge, but as long as it lasts nothing more is read, a stop by the user
// included. So it must not wait for anything.
type Events interface {
	// Shared: the user shares a tab. There is at most one, until its ShareEnded.
	Shared(Share)
	// SessionReady: requests may begin. targetOrigin is for the agent's
	// BrowserBridgeHello; it is empty unless the user approved it.
	SessionReady(shareID string, generation uint64, targetOrigin string)
	// Response is an answer for the agent of this session.
	Response(generation uint64, r *wire.BrowserResponse)
	// Blocked asks the user. A newer one takes the place of an older one.
	Blocked(Blocked)
	// BlockGone: the question is settled without an answer. The end of a session
	// settles its questions too, without this call.
	BlockGone(shareID, blockID string)
	// SessionEnded: the session is over, though nobody here ended it. Not called after
	// EndSession, EndShare, or a StartSession that took its place.
	SessionEnded(shareID string, generation uint64, reason EndReason)
	// ShareFiles: the user wants to choose files for this share.
	ShareFiles(shareID string)
	// TabTitle is the title of the shared tab's page and its website, or "", for the user only.
	TabTitle(shareID, title, origin string)
	// OpenDeviceAccess: the user wants to choose who may use this share.
	OpenDeviceAccess(shareID string)
	// ShareEnded comes once for every Shared, after SessionEnded.
	ShareEnded(shareID string, reason EndReason)
}

// Files opens what the user approved.
type Files interface {
	// Open is asked after the policy allowed the file for this origin, and checks that
	// again. It returns ErrFileNotApproved or ErrFileOriginMismatch if it doesn't hold
	// any more. ctx ends when nobody needs the file, and Open must return then.
	Open(ctx context.Context, fileID, origin string) (*File, error)
}

// File is what a website gets.
type File struct {
	// Name is a file name, never a path.
	Name     string
	MIMEType string
	// Size must be the exact length of Content. Reading Content must fail at its end if the
	// file has changed meanwhile.
	Size    int64
	Content io.ReadCloser
}

// Bridge is one connection to the extension. Run it once.
//
// At most one tab is shared at a time, and a share never becomes another tab. A share
// has at most one session, for one stream of an agent.
type Bridge struct {
	in     io.ReadCloser
	out    io.Closer
	frames *FrameWriter
	events Events
	files  Files
	hello  time.Duration
	failed chan error
	work   sync.WaitGroup

	// mu is held while a message is written, so the extension gets them in the order in
	// which they took effect here. It is never held during a call of Events or Files.
	mu       sync.Mutex
	over     bool
	share    *share
	lastGen  Generation
	shareIDs map[string]bool // all so far
}

type share struct {
	id      string
	ending  bool // share_end is sent
	session *session
}

type session struct {
	generation Generation
	ready      bool
	policy     Policy
	block      string              // the open question
	uploads    map[string][]string // the file IDs by the request_id of an open upload
	transfers  map[string]*transfer
}

type transfer struct {
	fileID, origin string
	cancel         context.CancelFunc
	// sent and received are the bytes that went out, and those that the page has already.
	sent, received int64
	// taken has room for one signal: received is greater.
	taken chan struct{}
}

// NewBridge makes the bridge between the extension, at the other end of in and out, and
// events and files. For the host that the browser starts, these are stdin and stdout.
// Go ends a program that writes to a stdout which nobody reads any more: ignore SIGPIPE
// there to get an error instead.
func NewBridge(in io.ReadCloser, out io.WriteCloser, events Events, files Files) *Bridge {
	return &Bridge{in: in, out: out, frames: NewFrameWriter(out), events: events, files: files, hello: HelloTimeout,
		failed: make(chan error, 1), shareIDs: map[string]bool{}}
}

// Run greets the extension and serves it until it disconnects (nil), breaks the
// protocol, or ctx ends. Then it closes both streams, and the share and its session are
// over. Closing doesn't always end a read from stdin that is under way, so the program
// should exit after Run.
func (b *Bridge) Run(ctx context.Context) error {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	// Also frees whoever holds mu in a write that doesn't end.
	closed := make(chan struct{})
	context.AfterFunc(ctx, func() {
		b.in.Close()
		b.out.Close()
		close(closed)
	})

	reason := Disconnected
	err := b.serve(ctx)
	if errors.Is(err, ErrProtocol) || errors.Is(err, ErrFrameTooLarge) || errors.Is(err, ErrEmptyFrame) {
		reason = Failed
	}
	cancel()
	<-closed
	b.mu.Lock()
	b.over = true
	b.mu.Unlock()
	b.endShare(reason)
	b.work.Wait()
	return err
}

func (b *Bridge) serve(ctx context.Context) error {
	type frame struct {
		payload []byte
		err     error
	}
	frames := make(chan frame)
	go func() {
		for {
			payload, err := ReadFrame(b.in, MaxFromExtension)
			select {
			case frames <- frame{payload, err}:
			case <-ctx.Done():
				return
			}
			if err != nil {
				return
			}
		}
	}()

	timer := time.NewTimer(b.hello)
	defer timer.Stop()
	// Before everything else, but not here, as a write can take as long as it likes.
	b.mu.Lock()
	b.work.Go(func() {
		defer b.mu.Unlock()
		b.send(&HostHello{ProtocolVersion: ProtocolVersion})
	})
	greeted := false
	for {
		var f frame
		select {
		case <-ctx.Done():
			return ctx.Err()
		case err := <-b.failed:
			return err
		case <-timer.C:
			if !greeted {
				return ErrNoHello
			}
			continue
		case f = <-frames:
		}
		switch {
		case ctx.Err() != nil:
			return ctx.Err()
		case f.err == io.EOF && greeted:
			return nil
		case f.err != nil:
			return fmt.Errorf("read from the extension: %w", f.err)
		}
		m, err := DecodeExtension(f.payload)
		if err != nil {
			return err
		}
		hello, isHello := m.(*ExtensionHello)
		switch {
		case isHello == greeted:
			return fmt.Errorf("%w: hello comes first, and once", ErrProtocol)
		case !isHello:
			err = b.receive(ctx, m)
		case hello.ProtocolVersion != ProtocolVersion:
			err = ErrVersion
		default:
			greeted = true
			b.work.Go(func() {
				b.mu.Lock()
				defer b.mu.Unlock()
				if hello.knows(tellsTitles) {
					_ = b.send(&TabTitleWanted{})
				}
				if hello.knows(opensSettings) {
					_ = b.send(&DeviceAccessOffered{})
				}
			})
		}
		if err != nil {
			return err
		}
	}
}

// send writes a message. With mu held.
func (b *Bridge) send(m Message) error {
	payload, err := Encode(m)
	if err != nil {
		return err
	}
	err = b.frames.Write(payload)
	if err != nil && !errors.Is(err, ErrFrameTooLarge) {
		err = fmt.Errorf("write to the extension: %w", err)
		select {
		case b.failed <- err:
		default:
		}
	}
	return err
}

// shared is the share with this ID, unless it ends. With mu held.
func (b *Bridge) shared(id string) *share {
	if b.over || b.share == nil || b.share.id != id || b.share.ending {
		return nil
	}
	return b.share
}

// current is the session with this generation. With mu held.
func (b *Bridge) current(g Generation) *session {
	if b.over || b.share == nil || b.share.session == nil || b.share.session.generation != g {
		return nil
	}
	return b.share.session
}

// drop ends the session, if there is one. With mu held.
func (s *share) drop() (ended Generation) {
	if s.session == nil {
		return 0
	}
	for _, t := range s.session.transfers {
		t.cancel()
	}
	ended = s.session.generation
	s.session = nil
	return ended
}

func (b *Bridge) endShare(reason EndReason) {
	b.mu.Lock()
	s := b.share
	b.share = nil
	var ended Generation
	if s != nil {
		ended = s.drop()
	}
	b.mu.Unlock()
	if s == nil {
		return
	}
	if ended != 0 {
		b.events.SessionEnded(s.id, uint64(ended), reason)
	}
	b.events.ShareEnded(s.id, reason)
}

// receive handles a message after the hello. What is about another share or session than
// the current one was sent before the extension knew of its end, and is ignored.
func (b *Bridge) receive(ctx context.Context, m Message) error {
	switch m := m.(type) {
	case *Share:
		return b.shareTab(m)
	case *SessionReady:
		b.ready(m)
	case *Response:
		b.response(m.BrowserResponse)
	case *Blocked:
		b.mu.Lock()
		s := b.shared(m.ShareID)
		// Where every website is allowed, the extension sent this before it knew, and goes on
		// by itself.
		ok := s != nil && s.session != nil && !s.session.policy.AllowAnyOrigin
		if ok {
			s.session.block = m.BlockID
		}
		b.mu.Unlock()
		if ok {
			b.events.Blocked(*m)
		}
	case *BlockGone:
		b.mu.Lock()
		s := b.shared(m.ShareID)
		ok := s != nil && s.session != nil && s.session.block == m.BlockID
		if ok {
			s.session.block = ""
		}
		b.mu.Unlock()
		if ok {
			b.events.BlockGone(m.ShareID, m.BlockID)
		}
	case *FileRequest:
		return b.fileRequest(ctx, m)
	case *FileCancel:
		b.mu.Lock()
		defer b.mu.Unlock()
		if b.share != nil && b.share.session != nil {
			if t := b.share.session.transfers[m.TransferID]; t != nil {
				t.cancel()
				delete(b.share.session.transfers, m.TransferID)
			}
		}
	case *FileReceived:
		return b.fileReceived(m)
	case *ShareFiles:
		b.mu.Lock()
		ok := b.shared(m.ShareID) != nil
		b.mu.Unlock()
		if ok {
			b.events.ShareFiles(m.ShareID)
		}
	case *TabTitle:
		b.mu.Lock()
		ok := b.shared(m.ShareID) != nil
		b.mu.Unlock()
		if ok {
			b.events.TabTitle(m.ShareID, m.Title, m.Origin)
		}
	case *OpenDeviceAccess:
		b.mu.Lock()
		ok := b.shared(m.ShareID) != nil
		b.mu.Unlock()
		if ok {
			b.events.OpenDeviceAccess(m.ShareID)
		}
	case *ShareEnded:
		b.mu.Lock()
		ours := b.share != nil && b.share.id == m.ShareID
		b.mu.Unlock()
		if ours {
			b.endShare(m.Reason)
		}
	}
	return nil
}

func (b *Bridge) shareTab(m *Share) error {
	b.mu.Lock()
	// The old share must have ended first, and what ended doesn't come back.
	if b.share != nil || b.shareIDs[m.ShareID] {
		b.mu.Unlock()
		return fmt.Errorf("%w: a share can't take the place of another", ErrProtocol)
	}
	b.share = &share{id: m.ShareID}
	b.shareIDs[m.ShareID] = true
	b.mu.Unlock()
	b.events.Shared(*m)
	return nil
}

func (b *Bridge) ready(m *SessionReady) {
	b.mu.Lock()
	s := b.current(m.SessionGeneration)
	if s == nil || s.ready || b.share.id != m.ShareID {
		b.mu.Unlock()
		return
	}
	s.ready = true
	origin := m.TargetOrigin
	if !s.policy.approves(origin) {
		origin = "" // the policy has changed meanwhile
	}
	b.mu.Unlock()
	b.events.SessionReady(m.ShareID, uint64(m.SessionGeneration), origin)
}

func (b *Bridge) response(r *wire.BrowserResponse) {
	b.mu.Lock()
	g := Generation(r.GetSessionGeneration())
	s := b.current(g)
	if s == nil {
		b.mu.Unlock()
		return
	}
	shareID := b.share.id
	last := r.GetRequestId() == ""
	if last {
		b.share.drop()
	}
	delete(s.uploads, r.GetRequestId())
	b.mu.Unlock()

	b.events.Response(uint64(g), r)
	if last {
		reason := Failed
		switch r.GetError().GetCode() {
		case wire.BrowserErrorCancelled:
			reason = UserStopped
		case wire.BrowserErrorTargetClosed:
			reason = TabClosed
		}
		b.events.SessionEnded(shareID, uint64(g), reason)
	}
}

// StartSession tells the extension that an agent may begin, once its stream is verified.
// It ends the session before. The generation must be greater than all before it, also
// those before a restart. Requests can go after SessionReady.
func (b *Bridge) StartSession(shareID string, gen uint64, agentName string, p Policy) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	s := b.shared(shareID)
	if s == nil {
		return ErrNoShare
	}
	if Generation(gen) <= b.lastGen {
		return ErrOldGeneration
	}
	p = p.clone()
	if err := b.send(&SessionStart{ShareID: shareID, SessionGeneration: Generation(gen), AgentName: agentName, Policy: p}); err != nil {
		return err
	}
	b.lastGen = Generation(gen)
	s.drop()
	s.session = &session{generation: Generation(gen), policy: p, uploads: map[string][]string{}, transfers: map[string]*transfer{}}
	return nil
}

// SetPolicy replaces what the user allows, at once and as a whole. So it has to repeat
// the origins that the user approved with Decide. With AllowAnyOrigin it also settles the
// open question: the extension goes on with what it held, and BlockGone isn't called.
func (b *Bridge) SetPolicy(shareID string, p Policy) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	s := b.shared(shareID)
	if s == nil {
		return ErrNoShare
	}
	if s.session == nil {
		return ErrNoSession
	}
	p = p.clone()
	if err := b.send(&PolicyChange{ShareID: shareID, Policy: p}); err != nil {
		return err
	}
	s.session.policy = p
	if p.AllowAnyOrigin {
		s.session.block = ""
	}
	for id, t := range s.session.transfers {
		if code := p.refusal(t.fileID, t.origin); code != "" {
			t.cancel()
			delete(s.session.transfers, id)
			if err := b.send(&FileRefused{TransferID: id, Code: code}); err != nil {
				return err
			}
		}
	}
	return nil
}

// Request passes on what the agent of this session sent. The extension checks and
// answers it, also when it names another generation.
func (b *Bridge) Request(generation uint64, r *wire.BrowserRequest) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	s := b.current(Generation(generation))
	if s == nil || !s.ready {
		return ErrNoSession
	}
	err := b.send(&Request{r})
	if errors.Is(err, ErrProtocol) || errors.Is(err, ErrFrameTooLarge) {
		return fmt.Errorf("%w: %w", ErrInvalidRequest, err)
	}
	if err != nil {
		return err
	}
	if upload := r.GetUploadApprovedFile(); upload != nil {
		s.uploads[r.GetRequestId()] = append(slices.Clone(upload.GetFileIds()), upload.GetFileId())
	}
	return nil
}

// Decide sends the user's answer to Blocked.
func (b *Bridge) Decide(shareID, blockID string, approved bool) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	s := b.shared(shareID)
	if s == nil {
		return ErrNoShare
	}
	if s.session == nil || blockID == "" || s.session.block != blockID {
		return ErrNoBlock
	}
	s.session.block = ""
	return b.send(&Decision{ShareID: shareID, BlockID: blockID, Approved: approved})
}

// EndSession is for an agent's stream that ended. The tab stays shared.
func (b *Bridge) EndSession(shareID string, generation uint64) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	if s := b.shared(shareID); s == nil {
		return ErrNoShare
	}
	if b.current(Generation(generation)) == nil {
		return ErrNoSession
	}
	b.share.drop()
	return b.send(&SessionEnd{ShareID: shareID, SessionGeneration: Generation(generation)})
}

// EndShare lets go of the tab. Its session is over at once; ShareEnded comes when the
// extension has confirmed it.
func (b *Bridge) EndShare(shareID string) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	s := b.shared(shareID)
	if s == nil {
		return ErrNoShare
	}
	s.drop()
	s.ending = true
	return b.send(&ShareEnd{ShareID: shareID})
}

func (b *Bridge) fileRequest(ctx context.Context, m *FileRequest) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	s := b.current(m.SessionGeneration)
	if s == nil {
		return nil // the extension has dropped it, or is about to
	}
	if s.transfers[m.TransferID] != nil {
		return fmt.Errorf("%w: transfer_id is in use", ErrProtocol)
	}
	code := s.policy.refusal(m.FileID, m.Origin)
	// Only for an upload that the agent asked for.
	if !slices.Contains(s.uploads[m.RequestID], m.FileID) || len(s.transfers) >= maxTransfers {
		code = wire.BrowserErrorFileNotApproved.String()
	}
	if code != "" {
		b.send(&FileRefused{TransferID: m.TransferID, Code: code})
		return nil
	}
	ctx, cancel := context.WithCancel(ctx)
	t := &transfer{fileID: m.FileID, origin: m.Origin, cancel: cancel, taken: make(chan struct{}, 1)}
	s.transfers[m.TransferID] = t
	b.work.Go(func() {
		defer cancel()
		b.transfer(ctx, s, m.TransferID, t)
	})
	return nil
}

// fileReceived lets more of a large file go out.
func (b *Bridge) fileReceived(m *FileReceived) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.share == nil || b.share.session == nil {
		return nil
	}
	t := b.share.session.transfers[m.TransferID]
	if t == nil {
		return nil // it is over
	}
	if m.Offset > t.sent {
		return fmt.Errorf("%w: more was received than sent", ErrProtocol)
	}
	t.received = max(t.received, m.Offset)
	select {
	case t.taken <- struct{}{}:
	default:
	}
	return nil
}

// transfer sends the file, or why not. The page gets nothing before the last chunk, so a
// file that turns out to be another one meanwhile never reaches it.
func (b *Bridge) transfer(ctx context.Context, s *session, id string, t *transfer) {
	file, err := b.files.Open(ctx, t.fileID, t.origin)
	shut := func() {}
	if err == nil {
		shut = sync.OnceFunc(func() { file.Content.Close() })
		if file.Size < 0 {
			err = errors.New("file has no size")
		}
	}
	defer shut()
	defer context.AfterFunc(ctx, shut)()
	for {
		var data []byte
		if err == nil {
			data, err = nextChunk(file, t.sent)
		}
		b.mu.Lock()
		// Cancelled, refused by a new policy, or the session is over.
		if s.transfers[id] != t || ctx.Err() != nil {
			b.mu.Unlock()
			return
		}
		if err == nil {
			err = b.send(&FileChunk{TransferID: id, Name: file.Name, MIMEType: file.MIMEType, TotalBytes: file.Size, Offset: t.sent, Data: data})
			t.sent += int64(len(data))
		}
		done := err != nil || t.sent == file.Size
		if done {
			delete(s.transfers, id)
		}
		if err != nil {
			code := wire.BrowserErrorFileNotApproved
			if errors.Is(err, ErrFileOriginMismatch) {
				code = wire.BrowserErrorFileOriginMismatch
			}
			b.send(&FileRefused{TransferID: id, Code: code.String()})
		}
		b.mu.Unlock()
		if done || !b.waitForRoom(ctx, t, file.Size) {
			return
		}
	}
}

// waitForRoom keeps a large file from piling up in the browser's memory. It is false when
// nobody needs the file any more.
func (b *Bridge) waitForRoom(ctx context.Context, t *transfer, size int64) bool {
	for {
		b.mu.Lock()
		room := size <= MaxUnasked || t.sent-t.received < FileWindow
		b.mu.Unlock()
		if room {
			return true
		}
		select {
		case <-t.taken:
		case <-ctx.Done():
			return false
		}
	}
}

// nextChunk reads what comes at offset. With the last one it makes sure that there is no more.
func nextChunk(f *File, offset int64) ([]byte, error) {
	data := make([]byte, min(MaxFileChunk, f.Size-offset))
	if _, err := io.ReadFull(f.Content, data); err != nil {
		return nil, err
	}
	if offset+int64(len(data)) == f.Size {
		if n, err := io.ReadFull(f.Content, make([]byte, 1)); n != 0 || err != io.EOF {
			return nil, errors.New("file is not as it was")
		}
	}
	return data, nil
}
