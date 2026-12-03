// Package canvas stores a session's design canvas: frames an agent draws as
// self-contained HTML pages, each placed on an infinite board. A canvas lives
// under the daemon's data directory, one folder per session:
//
//	<dataDir>/canvas/<sessionID>/canvas.json   the frames, their places and sizes
//	<dataDir>/canvas/<sessionID>/frames/<id>.html
//
// The store tells subscribers when a session's canvas changes, so an open view
// rereads it while the agent draws.
package canvas

import (
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// Limits on what an agent can put on one canvas.
const (
	MaxFrames        = 200
	MaxFrameHTMLSize = 2 << 20
	MaxTitleRunes    = 120
	MinFrameSize     = 32
	MaxFrameWidth    = 4096
	MaxFrameHeight   = 16384
	// MaxCoordinate bounds where a frame can sit on the board.
	MaxCoordinate = 1_000_000
	// FrameGap is the space auto-placement leaves between frames.
	FrameGap = 80
)

// ErrInvalid reports input the agent must fix; the wrapped message says what.
var ErrInvalid = errors.New("invalid canvas input")

// ErrFrameNotFound reports a frame id the canvas does not hold.
var ErrFrameNotFound = errors.New("canvas frame not found")

// ErrCommentNotFound reports a comment id the canvas does not hold.
var ErrCommentNotFound = errors.New("canvas comment not found")

var frameIDPattern = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,63}$`)

// Frame is one artboard on the canvas. Revision counts the frame's writes, so
// a view reloads a frame's page only when it changed.
type Frame struct {
	ID        string    `json:"id"`
	Title     string    `json:"title"`
	X         int       `json:"x"`
	Y         int       `json:"y"`
	Width     int       `json:"width"`
	Height    int       `json:"height"`
	Revision  int       `json:"revision"`
	UpdatedAt time.Time `json:"updatedAt"`
}

// Doc is a session's canvas. Revision counts every change to it.
type Doc struct {
	Revision int       `json:"revision"`
	Frames   []Frame   `json:"frames"`
	Comments []Comment `json:"comments"`
}

// ElementRef names the element inside a frame's page a comment is about, as
// the page reported it when the user picked it. Selector is the element's path
// from <body> in the artifact comments' form (body>main:1>h1:1); comments made
// before that hold a CSS selector there.
type ElementRef struct {
	Selector string `json:"selector"`
	Tag      string `json:"tag"`
	Text     string `json:"text,omitempty"`
}

// Comment is a note the user pinned on a frame: at a point of its page (CSS
// pixels from the frame's top-left), and on an element there when they
// picked one. Comments stay until resolved.
type Comment struct {
	ID        string      `json:"id"`
	FrameID   string      `json:"frameId"`
	X         int         `json:"x"`
	Y         int         `json:"y"`
	Width     int         `json:"width,omitempty"`
	Height    int         `json:"height,omitempty"`
	Element   *ElementRef `json:"element,omitempty"`
	Text      string      `json:"text"`
	CreatedAt time.Time   `json:"createdAt"`
	// Sent is set once the comment went to the agent in a chat message; until
	// then the chat composer offers it as an attachment.
	Sent bool `json:"sent,omitempty"`
}

// CommentInput creates a comment.
type CommentInput struct {
	FrameID string
	// X and Y are the spot; a positive Width and Height make it an area.
	X, Y, Width, Height int
	Element             *ElementRef
	Text                string
}

// Limits on comments.
const (
	MaxComments         = 500
	MaxCommentRunes     = 4000
	maxElementFieldRune = 300
)

// FrameInput creates or updates a frame. A nil field keeps the frame's value;
// a new frame needs Title, Width, Height and HTML, and without X and Y it is
// placed to the right of the frames already on the canvas.
type FrameInput struct {
	ID     string
	Title  *string
	X      *int
	Y      *int
	Width  *int
	Height *int
	HTML   *string
}

// Store reads and writes canvases under a data directory.
type Store struct {
	dataDir string
	now     func() time.Time

	mu   sync.Mutex
	subs map[domain.SessionID]map[chan struct{}]struct{}
}

// NewStore returns a store rooted at dataDir.
func NewStore(dataDir string) *Store {
	return &Store{dataDir: strings.TrimSpace(dataDir), now: time.Now, subs: map[domain.SessionID]map[chan struct{}]struct{}{}}
}

// Dir is the folder that holds a session's canvas.
func (s *Store) Dir(id domain.SessionID) (string, error) {
	if s == nil || s.dataDir == "" {
		return "", errors.New("canvas storage is not configured")
	}
	raw := string(id)
	if raw == "" || raw == "." || raw == ".." || strings.ContainsAny(raw, `/\`) || strings.ContainsRune(raw, 0) {
		return "", fmt.Errorf("%w: bad session id", ErrInvalid)
	}
	return filepath.Join(s.dataDir, "canvas", raw), nil
}

// Read returns the session's canvas; a session that never drew has an empty one.
func (s *Store) Read(id domain.SessionID) (Doc, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.read(id)
}

func (s *Store) read(id domain.SessionID) (Doc, error) {
	dir, err := s.Dir(id)
	if err != nil {
		return Doc{}, err
	}
	data, err := os.ReadFile(filepath.Join(dir, "canvas.json"))
	if errors.Is(err, fs.ErrNotExist) {
		return Doc{Frames: []Frame{}, Comments: []Comment{}}, nil
	}
	if err != nil {
		return Doc{}, fmt.Errorf("read canvas: %w", err)
	}
	var doc Doc
	if err := json.Unmarshal(data, &doc); err != nil {
		return Doc{}, fmt.Errorf("read canvas: %w", err)
	}
	if doc.Frames == nil {
		doc.Frames = []Frame{}
	}
	if doc.Comments == nil {
		doc.Comments = []Comment{}
	}
	return doc, nil
}

// HasFrame reports whether the canvas lists the frame. Only listed frames have
// a readable page, so a page a failed delete left on disk is never served.
func (s *Store) HasFrame(id domain.SessionID, frameID string) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.hasFrame(id, frameID)
}

func (s *Store) hasFrame(id domain.SessionID, frameID string) (bool, error) {
	if !frameIDPattern.MatchString(frameID) {
		return false, nil
	}
	doc, err := s.read(id)
	if err != nil {
		return false, err
	}
	return slices.ContainsFunc(doc.Frames, func(f Frame) bool { return f.ID == frameID }), nil
}

// FrameHTML returns a frame's page as the agent wrote it.
func (s *Store) FrameHTML(id domain.SessionID, frameID string) ([]byte, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	listed, err := s.hasFrame(id, frameID)
	if err != nil {
		return nil, err
	}
	if !listed {
		return nil, ErrFrameNotFound
	}
	dir, err := s.Dir(id)
	if err != nil {
		return nil, err
	}
	data, err := os.ReadFile(filepath.Join(dir, "frames", frameID+".html"))
	if errors.Is(err, fs.ErrNotExist) {
		return nil, ErrFrameNotFound
	}
	return data, err
}

// FramePath is a frame's page relative to Dir, for serving it.
func FramePath(frameID string) (string, bool) {
	if !frameIDPattern.MatchString(frameID) {
		return "", false
	}
	return "frames/" + frameID + ".html", true
}

// Put creates or updates frames in one change and returns the canvas and the
// ids it wrote, in input order. Nothing is written unless every input is valid.
func (s *Store) Put(id domain.SessionID, inputs []FrameInput) (Doc, []string, error) {
	if len(inputs) == 0 {
		return Doc{}, nil, fmt.Errorf("%w: frames must list at least one frame", ErrInvalid)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	dir, err := s.Dir(id)
	if err != nil {
		return Doc{}, nil, err
	}
	doc, err := s.read(id)
	if err != nil {
		return Doc{}, nil, err
	}
	now := s.now().UTC()
	pages := map[string]string{}
	ids := make([]string, 0, len(inputs))
	for i, in := range inputs {
		frame, html, err := apply(&doc, in, now)
		if err != nil {
			return Doc{}, nil, fmt.Errorf("frames[%d]: %w", i, err)
		}
		if html != nil {
			pages[frame.ID] = *html
		}
		ids = append(ids, frame.ID)
	}
	if len(doc.Frames) > MaxFrames {
		return Doc{}, nil, fmt.Errorf("%w: a canvas holds at most %d frames; delete some first", ErrInvalid, MaxFrames)
	}
	if err := os.MkdirAll(filepath.Join(dir, "frames"), 0o700); err != nil {
		return Doc{}, nil, fmt.Errorf("create canvas: %w", err)
	}
	// Pages and the manifest change together: if any write fails, the pages
	// already replaced go back to what they were, so the canvas still matches
	// its manifest.
	var written []pageBackup
	rollback := func() {
		for _, page := range slices.Backward(written) {
			if page.existed {
				_ = writeFile(page.path, page.data)
			} else {
				_ = os.Remove(page.path)
			}
		}
	}
	for frameID, html := range pages {
		path := filepath.Join(dir, "frames", frameID+".html")
		old, readErr := os.ReadFile(path)
		if readErr != nil && !errors.Is(readErr, fs.ErrNotExist) {
			rollback()
			return Doc{}, nil, fmt.Errorf("write frame %s: %w", frameID, readErr)
		}
		if err := writeFile(path, []byte(html)); err != nil {
			rollback()
			return Doc{}, nil, fmt.Errorf("write frame %s: %w", frameID, err)
		}
		written = append(written, pageBackup{path: path, data: old, existed: readErr == nil})
	}
	doc.Revision++
	if err := s.write(dir, doc); err != nil {
		rollback()
		return Doc{}, nil, err
	}
	s.notify(id)
	return doc, ids, nil
}

// pageBackup is a frame page as it was before Put replaced it.
type pageBackup struct {
	path    string
	data    []byte
	existed bool
}

// apply validates one input and folds it into doc. It returns the frame as it
// now stands and the page to write, if the input carries one.
func apply(doc *Doc, in FrameInput, now time.Time) (Frame, *string, error) {
	in.ID = strings.TrimSpace(in.ID)
	index := -1
	if in.ID != "" {
		if !frameIDPattern.MatchString(in.ID) {
			return Frame{}, nil, fmt.Errorf("%w: id %q must be 1-64 lowercase letters, digits or hyphens, starting with a letter or digit", ErrInvalid, in.ID)
		}
		index = slices.IndexFunc(doc.Frames, func(f Frame) bool { return f.ID == in.ID })
	}
	var frame Frame
	if index >= 0 {
		frame = doc.Frames[index]
	} else {
		switch {
		case in.Title == nil:
			return Frame{}, nil, fmt.Errorf("%w: a new frame needs a title", ErrInvalid)
		case in.Width == nil || in.Height == nil:
			return Frame{}, nil, fmt.Errorf("%w: a new frame needs a width and a height", ErrInvalid)
		case in.HTML == nil:
			return Frame{}, nil, fmt.Errorf("%w: a new frame needs html", ErrInvalid)
		}
		frame.ID = in.ID
	}
	if in.Title != nil {
		title := strings.TrimSpace(*in.Title)
		if title == "" || utf8.RuneCountInString(title) > MaxTitleRunes {
			return Frame{}, nil, fmt.Errorf("%w: title must be 1-%d characters", ErrInvalid, MaxTitleRunes)
		}
		frame.Title = title
	}
	if in.Width != nil {
		if *in.Width < MinFrameSize || *in.Width > MaxFrameWidth {
			return Frame{}, nil, fmt.Errorf("%w: width must be %d-%d", ErrInvalid, MinFrameSize, MaxFrameWidth)
		}
		frame.Width = *in.Width
	}
	if in.Height != nil {
		if *in.Height < MinFrameSize || *in.Height > MaxFrameHeight {
			return Frame{}, nil, fmt.Errorf("%w: height must be %d-%d", ErrInvalid, MinFrameSize, MaxFrameHeight)
		}
		frame.Height = *in.Height
	}
	for _, v := range []*int{in.X, in.Y} {
		if v != nil && (*v < -MaxCoordinate || *v > MaxCoordinate) {
			return Frame{}, nil, fmt.Errorf("%w: x and y must be within ±%d", ErrInvalid, MaxCoordinate)
		}
	}
	if in.HTML != nil {
		if strings.TrimSpace(*in.HTML) == "" {
			return Frame{}, nil, fmt.Errorf("%w: html is empty", ErrInvalid)
		}
		if len(*in.HTML) > MaxFrameHTMLSize {
			return Frame{}, nil, fmt.Errorf("%w: html is %d bytes; the limit is %d", ErrInvalid, len(*in.HTML), MaxFrameHTMLSize)
		}
	}
	if index < 0 {
		if frame.ID == "" {
			frame.ID = uniqueID(doc.Frames, slug(frame.Title))
		}
		frame.X, frame.Y = nextPlace(doc.Frames)
	}
	if in.X != nil {
		frame.X = *in.X
	}
	if in.Y != nil {
		frame.Y = *in.Y
	}
	// Auto-placement can land past the edge of a crowded board.
	if frame.X < -MaxCoordinate || frame.X > MaxCoordinate || frame.Y < -MaxCoordinate || frame.Y > MaxCoordinate {
		return Frame{}, nil, fmt.Errorf("%w: the board is full to the right; give the frame x and y within ±%d", ErrInvalid, MaxCoordinate)
	}
	frame.Revision++
	frame.UpdatedAt = now
	if index >= 0 {
		doc.Frames[index] = frame
	} else {
		doc.Frames = append(doc.Frames, frame)
	}
	return frame, in.HTML, nil
}

// nextPlace is where a new frame without coordinates goes: on the top row of
// the canvas, to the right of everything already there.
func nextPlace(frames []Frame) (int, int) {
	if len(frames) == 0 {
		return 0, 0
	}
	right, top := frames[0].X+frames[0].Width, frames[0].Y
	for _, f := range frames[1:] {
		right = max(right, f.X+f.Width)
		top = min(top, f.Y)
	}
	return right + FrameGap, top
}

var nonSlug = regexp.MustCompile(`[^a-z0-9]+`)

func slug(title string) string {
	s := strings.Trim(nonSlug.ReplaceAllString(strings.ToLower(title), "-"), "-")
	if len(s) > 48 {
		s = strings.TrimRight(s[:48], "-")
	}
	if s == "" {
		return "frame"
	}
	return s
}

func uniqueID(frames []Frame, base string) string {
	taken := func(id string) bool {
		return slices.ContainsFunc(frames, func(f Frame) bool { return f.ID == id })
	}
	if !taken(base) {
		return base
	}
	for n := 2; ; n++ {
		if id := fmt.Sprintf("%s-%d", base, n); !taken(id) {
			return id
		}
	}
}

// Delete removes frames by id. An id the canvas does not hold fails the call
// and nothing is removed.
func (s *Store) Delete(id domain.SessionID, frameIDs []string) (Doc, error) {
	if len(frameIDs) == 0 {
		return Doc{}, fmt.Errorf("%w: ids must list at least one frame", ErrInvalid)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	dir, err := s.Dir(id)
	if err != nil {
		return Doc{}, err
	}
	doc, err := s.read(id)
	if err != nil {
		return Doc{}, err
	}
	for _, frameID := range frameIDs {
		if !slices.ContainsFunc(doc.Frames, func(f Frame) bool { return f.ID == frameID }) {
			return Doc{}, fmt.Errorf("%w: %q", ErrFrameNotFound, frameID)
		}
	}
	doc.Frames = slices.DeleteFunc(doc.Frames, func(f Frame) bool { return slices.Contains(frameIDs, f.ID) })
	// A deleted frame takes its comments with it.
	doc.Comments = slices.DeleteFunc(doc.Comments, func(c Comment) bool { return slices.Contains(frameIDs, c.FrameID) })
	doc.Revision++
	if err := s.write(dir, doc); err != nil {
		return Doc{}, err
	}
	// The manifest no longer lists these frames, so their pages are unreadable
	// even if a removal fails; a later write with the same id replaces it.
	for _, frameID := range frameIDs {
		_ = os.Remove(filepath.Join(dir, "frames", frameID+".html"))
	}
	s.notify(id)
	return doc, nil
}

// AddComment pins a comment on a frame and returns the canvas and the comment.
func (s *Store) AddComment(id domain.SessionID, in CommentInput) (Doc, Comment, error) {
	text := strings.TrimSpace(in.Text)
	if text == "" || utf8.RuneCountInString(text) > MaxCommentRunes {
		return Doc{}, Comment{}, fmt.Errorf("%w: a comment needs 1-%d characters of text", ErrInvalid, MaxCommentRunes)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	dir, err := s.Dir(id)
	if err != nil {
		return Doc{}, Comment{}, err
	}
	doc, err := s.read(id)
	if err != nil {
		return Doc{}, Comment{}, err
	}
	index := slices.IndexFunc(doc.Frames, func(f Frame) bool { return f.ID == in.FrameID })
	if index < 0 {
		return Doc{}, Comment{}, fmt.Errorf("%w: %q", ErrFrameNotFound, in.FrameID)
	}
	if len(doc.Comments) >= MaxComments {
		return Doc{}, Comment{}, fmt.Errorf("%w: a canvas holds at most %d comments; resolve some first", ErrInvalid, MaxComments)
	}
	frame := doc.Frames[index]
	comment := Comment{
		// The revision only grows, so an id is never handed out twice.
		ID:        fmt.Sprintf("c%d", doc.Revision+1),
		FrameID:   frame.ID,
		X:         min(max(in.X, 0), frame.Width),
		Y:         min(max(in.Y, 0), frame.Height),
		Text:      text,
		CreatedAt: s.now().UTC(),
	}
	if in.Width > 0 && in.Height > 0 {
		comment.Width = min(in.Width, frame.Width-comment.X)
		comment.Height = min(in.Height, frame.Height-comment.Y)
	}
	if in.Element != nil && strings.TrimSpace(in.Element.Selector) != "" {
		comment.Element = &ElementRef{
			Selector: clip(in.Element.Selector, maxElementFieldRune),
			Tag:      clip(strings.ToLower(in.Element.Tag), 40),
			Text:     clip(in.Element.Text, maxElementFieldRune),
		}
	}
	doc.Comments = append(doc.Comments, comment)
	doc.Revision++
	if err := s.write(dir, doc); err != nil {
		return Doc{}, Comment{}, err
	}
	s.notify(id)
	return doc, comment, nil
}

// ResolveComments removes comments by id. An id the canvas does not hold
// fails the call and nothing is removed.
func (s *Store) ResolveComments(id domain.SessionID, commentIDs []string) (Doc, error) {
	if len(commentIDs) == 0 {
		return Doc{}, fmt.Errorf("%w: ids must list at least one comment", ErrInvalid)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	dir, err := s.Dir(id)
	if err != nil {
		return Doc{}, err
	}
	doc, err := s.read(id)
	if err != nil {
		return Doc{}, err
	}
	for _, commentID := range commentIDs {
		if !slices.ContainsFunc(doc.Comments, func(c Comment) bool { return c.ID == commentID }) {
			return Doc{}, fmt.Errorf("%w: comment %q", ErrCommentNotFound, commentID)
		}
	}
	doc.Comments = slices.DeleteFunc(doc.Comments, func(c Comment) bool { return slices.Contains(commentIDs, c.ID) })
	doc.Revision++
	if err := s.write(dir, doc); err != nil {
		return Doc{}, err
	}
	s.notify(id)
	return doc, nil
}

// MarkCommentsSent records that comments went to the agent. Ids the canvas no
// longer holds (resolved meanwhile) are skipped: there is nothing left to mark.
func (s *Store) MarkCommentsSent(id domain.SessionID, commentIDs []string) (Doc, error) {
	if len(commentIDs) == 0 {
		return Doc{}, fmt.Errorf("%w: ids must list at least one comment", ErrInvalid)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	dir, err := s.Dir(id)
	if err != nil {
		return Doc{}, err
	}
	doc, err := s.read(id)
	if err != nil {
		return Doc{}, err
	}
	changed := false
	for i := range doc.Comments {
		if !doc.Comments[i].Sent && slices.Contains(commentIDs, doc.Comments[i].ID) {
			doc.Comments[i].Sent = true
			changed = true
		}
	}
	if !changed {
		return doc, nil
	}
	doc.Revision++
	if err := s.write(dir, doc); err != nil {
		return Doc{}, err
	}
	s.notify(id)
	return doc, nil
}

func clip(value string, runes int) string {
	value = strings.TrimSpace(value)
	if utf8.RuneCountInString(value) <= runes {
		return value
	}
	return string([]rune(value)[:runes]) + "…"
}

func (s *Store) write(dir string, doc Doc) error {
	data, err := json.MarshalIndent(doc, "", "  ")
	if err != nil {
		return err
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return fmt.Errorf("create canvas: %w", err)
	}
	if err := writeFile(filepath.Join(dir, "canvas.json"), data); err != nil {
		return fmt.Errorf("write canvas: %w", err)
	}
	return nil
}

// writeFile replaces path atomically, so a reader never sees half a file.
func writeFile(path string, data []byte) error {
	tmp, err := os.CreateTemp(filepath.Dir(path), ".tmp-*")
	if err != nil {
		return err
	}
	_, err = tmp.Write(data)
	if closeErr := tmp.Close(); err == nil {
		err = closeErr
	}
	if err == nil {
		err = os.Rename(tmp.Name(), path)
	}
	if err != nil {
		_ = os.Remove(tmp.Name())
	}
	return err
}

// Subscribe returns a channel that receives a value after each change to the
// session's canvas; changes that arrive while one is pending coalesce. Call
// the returned func to stop.
func (s *Store) Subscribe(id domain.SessionID) (<-chan struct{}, func()) {
	ch := make(chan struct{}, 1)
	s.mu.Lock()
	if s.subs[id] == nil {
		s.subs[id] = map[chan struct{}]struct{}{}
	}
	s.subs[id][ch] = struct{}{}
	s.mu.Unlock()
	return ch, func() {
		s.mu.Lock()
		delete(s.subs[id], ch)
		if len(s.subs[id]) == 0 {
			delete(s.subs, id)
		}
		s.mu.Unlock()
	}
}

// notify runs under s.mu.
func (s *Store) notify(id domain.SessionID) {
	for ch := range s.subs[id] {
		select {
		case ch <- struct{}{}:
		default:
		}
	}
}
