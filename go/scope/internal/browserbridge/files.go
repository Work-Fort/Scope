// SPDX-License-Identifier: Apache-2.0

package browserbridge

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"unicode"

	"github.com/Work-Fort/Scope/go/scope/internal/wire/browserv1"
)

func newID(prefix string) string {
	var b [16]byte
	rand.Read(b[:]) // never fails
	return prefix + hex.EncodeToString(b[:])
}

// SharedItem is a file, or a folder with all that is in it, that the owner lets an agent
// upload. It says nothing about the path to anyone but this package.
type SharedItem struct {
	// ID is opaque. That of a folder is no file's: its files have IDs that begin with it
	// and a dot.
	ID     string
	Folder bool
	// Origins are the websites that may get it. AnyOrigin is every http and https one.
	Origins   []string
	AnyOrigin bool

	// seq is greater than that of every item before it in its FileSet.
	seq  int
	path string
	info fs.FileInfo
}

// NewSharedItem is what the owner chose, for no website yet: see Allow.
func NewSharedItem(path string, folder bool) (i SharedItem, err error) {
	if path, err = filepath.Abs(path); err != nil {
		return i, err
	}
	// What the owner sees now is what is shared, not what a link leads to later.
	if path, err = filepath.EvalSymlinks(path); err != nil {
		return i, err
	}
	info, err := os.Lstat(path)
	if err != nil {
		return i, err
	}
	i = SharedItem{ID: newID("bfile_"), path: path, info: info}
	switch {
	case folder && !info.IsDir():
		return i, fmt.Errorf("%s is not a folder", path)
	case folder:
		i.ID, i.Folder = newID("bfolder_"), true
	case !info.Mode().IsRegular():
		return i, fmt.Errorf("%s is not a file", path)
	}
	return i, nil
}

// Allow sets the websites that may get the item.
func (i *SharedItem) Allow(addresses []string, anyOrigin bool) error {
	list, err := origins(addresses)
	if err != nil {
		return err
	}
	if len(list) == 0 && !anyOrigin {
		return errors.New("a file needs a website that it may go to")
	}
	i.Origins, i.AnyOrigin = append([]string{}, list...), anyOrigin
	return nil
}

// Again is the item as it is now, under the same ID. It fails when it isn't there any more.
func (i SharedItem) Again() (SharedItem, error) {
	now, err := NewSharedItem(i.path, i.Folder)
	if err != nil {
		return i, err
	}
	if now.path != i.path {
		return i, errors.New("a link has taken its place")
	}
	i.info = now.info
	return i, nil
}

// Name is that of the file or folder, without its path.
func (i SharedItem) Name() string { return filepath.Base(i.path) }

// Same: both are the same file or folder of this computer.
func (i SharedItem) Same(other SharedItem) bool {
	return i.Folder == other.Folder && i.path == other.path
}

// Size counts the files that are in it now, and their bytes.
func (i SharedItem) Size(ctx context.Context) (files int, bytes int64, err error) {
	err = i.each(ctx, "", func(_ string, info fs.FileInfo) error {
		files++
		bytes += info.Size()
		return nil
	})
	return files, bytes, err
}

func (i SharedItem) allows(origin string) bool {
	return origin != "" && (slices.Contains(i.Origins, origin) || i.AnyOrigin && originOrNone(origin) == origin)
}

// unchanged: a file is still what it was.
func unchanged(was, now fs.FileInfo) bool {
	return now.Mode().IsRegular() && os.SameFile(now, was) && now.Size() == was.Size() && now.ModTime().Equal(was.ModTime())
}

// root is the folder, if it is still the one that the owner chose. Nothing outside of it can
// be reached through it, whatever links are in it.
func (i SharedItem) root() (*os.Root, error) {
	root, err := os.OpenRoot(i.path)
	if err != nil {
		return nil, err
	}
	if now, err := root.Stat("."); err != nil || !os.SameFile(now, i.info) {
		root.Close()
		return nil, errors.New("the folder is another one now")
	}
	return root, nil
}

// each gives the files that are there now: for a folder its regular files and those of its
// subfolders, by their path in it with slashes, in the order of compare and only those behind
// after. A link is never followed, and what can't be read is left out.
func (i SharedItem) each(ctx context.Context, after string, f func(rel string, info fs.FileInfo) error) error {
	if !i.Folder {
		if now, err := os.Lstat(i.path); after != "" || err != nil || !unchanged(i.info, now) {
			return ctx.Err()
		}
		return f(fileItself, i.info)
	}
	root, err := i.root()
	if err != nil {
		return ctx.Err() // it is gone, with all that was in it
	}
	defer root.Close()
	return fs.WalkDir(root.FS(), ".", func(rel string, d fs.DirEntry, err error) error {
		if err := ctx.Err(); err != nil {
			return err
		}
		switch {
		case err != nil && d != nil && d.IsDir():
			return fs.SkipDir
		case err != nil:
			return nil
		case d.IsDir():
			if rel != "." && after != "" && !strings.HasPrefix(after, rel+"/") && compare(rel, after) < 0 {
				return fs.SkipDir // the pages before had all of it
			}
			return nil
		case !d.Type().IsRegular() || after != "" && compare(rel, after) <= 0:
			return nil
		}
		info, err := root.Lstat(rel)
		if err != nil || !info.Mode().IsRegular() {
			return nil
		}
		return f(rel, info)
	})
}

// fileItself is in place of the path in a folder for a file that is shared by itself.
const fileItself = "."

// compare is the order of fs.WalkDir.
func compare(a, b string) int { return slices.Compare(strings.Split(a, "/"), strings.Split(b, "/")) }

// cleanName is a file name as others may see it: valid text, and never more than one part
// of a path on any system.
func cleanName(name string) string {
	name = strings.Map(func(r rune) rune {
		if r == '/' || r == '\\' || unicode.IsControl(r) {
			return '_'
		}
		return r
	}, strings.ToValidUTF8(name, "\uFFFD"))
	if len(name) == 2 && name[1] == ':' { // a drive
		name = name[:1] + "_"
	}
	return name
}

// display is BrowserApprovedFile.relative_path.
func (i SharedItem) display(rel string) string {
	parts := []string{cleanName(i.Name())}
	if rel != fileItself {
		for part := range strings.SplitSeq(rel, "/") {
			parts = append(parts, cleanName(part))
		}
	}
	return strings.Join(parts, "/")
}

// member is one file of an item.
type member struct {
	item string
	rel  string
}

// FileSet is what the owner shares with whoever uses one tab. Agents know the opaque IDs
// only. It is gone after a restart.
type FileSet struct {
	mu    sync.Mutex
	last  int
	items []SharedItem
	// ids are those that files in folders have got so far, and members the other way round.
	ids     map[member]string
	members map[string]member
}

// Items is what is shared now.
func (s *FileSet) Items() []SharedItem {
	s.mu.Lock()
	defer s.mu.Unlock()
	return slices.Clone(s.items)
}

// Set replaces what is shared. What stays keeps its IDs.
func (s *FileSet) Set(items []SharedItem) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.items = slices.Clone(items)
	for i := range s.items {
		if s.items[i].seq == 0 {
			s.last++
			s.items[i].seq = s.last
		}
	}
	slices.SortStableFunc(s.items, func(a, b SharedItem) int { return a.seq - b.seq })
	for id, m := range s.members {
		if s.find(m.item) == nil {
			delete(s.members, id)
			delete(s.ids, m)
		}
	}
}

// Add shares one more item.
func (s *FileSet) Add(i SharedItem) { s.Set(append(s.Items(), i)) }

// find needs the lock.
func (s *FileSet) find(id string) *SharedItem {
	if i := slices.IndexFunc(s.items, func(i SharedItem) bool { return i.ID == id }); i >= 0 {
		return &s.items[i]
	}
	return nil
}

// idOf is the ID of a file, the same each time. It is "" when the item isn't shared any more.
func (s *FileSet) idOf(item, rel string) string {
	s.mu.Lock()
	defer s.mu.Unlock()
	m := member{item, rel}
	switch {
	case s.find(item) == nil:
		return ""
	case rel == fileItself:
		return item
	case s.ids[m] != "":
		return s.ids[m]
	case s.ids == nil:
		s.ids, s.members = map[member]string{}, map[string]member{}
	}
	id := newID(item + ".")
	s.ids[m], s.members[id] = id, m
	return id
}

// lookup is the only way from an ID to a file. origin is that of the document with the
// file field.
func (s *FileSet) lookup(id, origin string) (i SharedItem, rel string, err error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	m, ok := s.members[id]
	if !ok {
		m = member{id, fileItself}
	}
	item := s.find(m.item)
	if item == nil || item.Folder == (m.rel == fileItself) {
		return i, "", errNotApproved()
	}
	if !item.allows(origin) {
		return i, "", refuse(CodeFileOriginMismatch, "the owner has not approved this file for this website")
	}
	return *item, m.rel, nil
}

func errNotApproved() *Error {
	return refuse(CodeFileNotApproved, "the owner has not approved this file, or it is not there any more")
}

// Content is a file while a website gets it. Reading fails at the end if the file has
// changed meanwhile.
type Content struct {
	// Name is a file name, never a path.
	Name string
	Size int64

	file *os.File
	info fs.FileInfo
}

func (c *Content) Close() error { return c.file.Close() }

func (c *Content) Read(b []byte) (int, error) {
	n, err := c.file.Read(b)
	if err == io.EOF {
		if now, e := c.file.Stat(); e != nil || !unchanged(c.info, now) {
			return n, errors.New("the file has changed")
		}
	}
	return n, err
}

// Open opens a file for a website. The error is an *Error.
func (s *FileSet) Open(id, origin string) (*Content, error) {
	i, rel, err := s.lookup(id, origin)
	if err != nil {
		return nil, err
	}
	lstat, open := func() (fs.FileInfo, error) { return os.Lstat(i.path) }, func() (*os.File, error) { return os.Open(i.path) }
	if i.Folder {
		root, err := i.root()
		if err != nil {
			return nil, errNotApproved()
		}
		defer root.Close()
		lstat, open = func() (fs.FileInfo, error) { return root.Lstat(rel) }, func() (*os.File, error) { return root.Open(rel) }
	}
	// Before it is opened, which could wait for ever for something else; and after, as it may
	// have been replaced in between.
	was, err := lstat()
	if err != nil || !was.Mode().IsRegular() || !i.Folder && !unchanged(i.info, was) {
		return nil, errNotApproved()
	}
	file, err := open()
	if err != nil {
		return nil, errNotApproved()
	}
	if now, err := file.Stat(); err != nil || !unchanged(was, now) {
		file.Close()
		return nil, errNotApproved()
	}
	name := i.Name()
	if i.Folder {
		name = path.Base(rel)
	}
	return &Content{Name: cleanName(name), Size: was.Size(), file: file, info: was}, nil
}

// Path is for a browser that reads the file itself, right after this.
func (s *FileSet) Path(id, origin string) (string, error) {
	c, err := s.Open(id, origin)
	if err != nil {
		return "", err
	}
	defer c.Close()
	i, rel, err := s.lookup(id, origin)
	if err != nil {
		return "", err
	}
	if !i.Folder {
		return i.path, nil
	}
	full := filepath.Join(i.path, filepath.FromSlash(rel))
	// The browser follows links, also one inside the folder that took the place of a subfolder.
	if real, err := filepath.EvalSymlinks(full); err != nil || real != full {
		return "", errNotApproved()
	}
	return full, nil
}

// position is a place in the list of files. The zero one is before all of them.
type position struct {
	seq int
	rel string
}

// fileSource gives the approved files behind a position, in an order that doesn't change,
// until yield is false.
type fileSource func(ctx context.Context, after position, yield func(*browserv1.BrowserApprovedFile, position) bool) error

var errGone = errors.New("it is not shared any more")

func (s *FileSet) list(ctx context.Context, after position, yield func(*browserv1.BrowserApprovedFile, position) bool) error {
	for _, i := range s.Items() {
		if i.seq < after.seq {
			continue
		}
		rel := ""
		if i.seq == after.seq {
			rel = after.rel
		}
		err := i.each(ctx, rel, func(rel string, info fs.FileInfo) error {
			id := s.idOf(i.ID, rel)
			if id == "" { // the owner has just taken it back
				return errGone
			}
			if !yield(&browserv1.BrowserApprovedFile{FileId: id, RelativePath: i.display(rel), SizeBytes: info.Size()}, position{i.seq, rel}) {
				return fs.SkipAll
			}
			return nil
		})
		switch {
		case errors.Is(err, fs.SkipAll): // from a file by itself
			return nil
		case err != nil && !errors.Is(err, errGone):
			return err
		}
	}
	return nil
}

// Listing answers list_approved_files in one session of the protocol. Its cursors are of no
// use in another one.
type Listing struct {
	generation uint64
	source     fileSource

	mu      sync.Mutex
	cursors map[string]position
}

func NewListing(s *FileSet, generation uint64) *Listing {
	return &Listing{generation: generation, source: s.list}
}

// Page is the answer to a request: as many files as fit in a frame of limit bytes. The
// session asks for one page at a time.
func (l *Listing) Page(ctx context.Context, requestID, cursor string, limit int) (*Response, error) {
	var after position
	if cursor != "" {
		l.mu.Lock()
		at, ok := l.cursors[cursor]
		l.mu.Unlock()
		if !ok {
			return nil, refuse(CodeInvalidRequest, "this session has made no such cursor")
		}
		after = at
	}
	page := &browserv1.BrowserListApprovedFilesResult{}
	answer := &Response{RequestId: requestID, SessionGeneration: l.generation,
		Result: &browserv1.BrowserBridgeResponse_ApprovedFiles{ApprovedFiles: page}}
	// Bounds what is collected; the exact size is checked below.
	size, more := 0, false
	var places []position
	done := false
	err := l.source(ctx, after, func(f *browserv1.BrowserApprovedFile, at position) bool {
		if done {
			return false
		}
		page.Files, places = append(page.Files, f), append(places, at)
		size += browserv1.FieldSize(f)
		done = size > limit
		return !done
	})
	if err != nil {
		return nil, err
	}
	for browserv1.Size(answer) > limit && len(page.Files) > 0 {
		page.Files, more = page.Files[:len(page.Files)-1], true
		page.NextCursor = l.next()
	}
	n := len(page.Files)
	switch {
	case !more:
	case n == 0:
		return nil, refuse(CodeFrameTooLarge, "a file does not fit in the answer")
	default:
		l.mu.Lock()
		defer l.mu.Unlock()
		if l.cursors == nil {
			l.cursors = map[string]position{}
		}
		l.cursors[page.NextCursor] = places[n-1]
	}
	return answer, nil
}

// next is a cursor that wasn't used yet. It is no secret, as it allows nothing.
func (l *Listing) next() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return fmt.Sprintf("bc_%d_%d", l.generation, len(l.cursors)+1)
}

// files are the files of this computer that the owner let the agents of grants upload.
type files struct {
	mu   sync.Mutex
	sets map[string]*FileSet
}

// of is what is shared under a grant.
func (f *files) of(grant string) *FileSet {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.sets == nil {
		f.sets = map[string]*FileSet{}
	}
	if f.sets[grant] == nil {
		f.sets[grant] = &FileSet{}
	}
	return f.sets[grant]
}

func (f *files) register(grant, path string, folder bool, addresses []string) (string, error) {
	i, err := NewSharedItem(path, folder)
	if err == nil {
		err = i.Allow(addresses, false)
	}
	if err != nil {
		return "", err
	}
	f.of(grant).Add(i)
	return i.ID, nil
}

func (f *files) resolve(grant, id, origin string) (string, error) {
	return f.of(grant).Path(id, origin)
}

func (f *files) forget(grant string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if s := f.sets[grant]; s != nil {
		s.Set(nil)
		delete(f.sets, grant)
	}
}
