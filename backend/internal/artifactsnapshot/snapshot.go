// Package artifactsnapshot prepares a session's artifact for publishing as a
// share link and uploads its bytes, so a client that is not on this machine
// (the phone) publishes without moving or hashing the file itself.
//
// Only a person publishes, and the daemon never can: it holds no Cloud
// credential and calls no Cloud route. The client that holds the person's
// sign-in starts the upload, presigns its parts and finalizes the link. All
// this package does is copy one file (and, for an HTML page, the files it
// uses) into a private snapshot, hash it, and PUT its parts to the presigned
// storage URLs the client hands over. Each such URL writes one part of one
// pending upload whose SHA-256 the URL signs, and cannot make a link go live.
//
// The rules a desktop publish follows hold here too: only regular files inside
// the session's artifact directory, never through "..", an absolute path or a
// symlink that leaves it, and never its version history; and what is uploaded
// is exactly the snapshot, which a write during the copy refuses.
package artifactsnapshot

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"io/fs"
	"maps"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	previewutil "github.com/OrchestratorInc/agent-orchestrator/backend/internal/preview"
	"github.com/OrchestratorInc/agent-orchestrator/backend/pkg/sharepage"
)

const (
	// MaxSnapshots bounds how many prepared snapshots exist at once.
	MaxSnapshots = 8
	// MaxSnapshotBytes bounds one snapshot, its page's files included.
	MaxSnapshotBytes = 2 << 30
	// IdleTTL is how long an unused snapshot is kept.
	IdleTTL = time.Hour
	// maxParts is the most parts a file is split into (storage's limit).
	maxParts = 10000
	// sweepEvery is how often idle snapshots are looked for while any are kept,
	// so one whose id never reached the phone is still removed.
	sweepEvery = IdleTTL / 4
	// uploadConcurrency is how many parts of one snapshot go at once.
	uploadConcurrency = 2
	// partTimeout bounds one part's PUT.
	partTimeout = 5 * time.Minute
	// versionsDir is the artifact directory's version history, never published.
	versionsDir = ".versions"
)

var (
	// ErrNotFound means no such snapshot, file in a snapshot, or artifact file.
	ErrNotFound = errors.New("not found")
	// ErrInvalid means not a file in the session's artifacts that can be published.
	ErrInvalid = errors.New("not a publishable artifact file")
	// ErrTooLarge means the snapshot would be larger than MaxSnapshotBytes.
	ErrTooLarge = errors.New("too large to prepare for publishing")
	// ErrChanged means the file changed while it was copied.
	ErrChanged = errors.New("the file changed while it was being prepared")
	// ErrBusy means too many snapshots, or a part is already being sent.
	ErrBusy = errors.New("busy")
	// ErrBadRequest means a part request that does not fit the snapshot.
	ErrBadRequest = errors.New("bad part request")
)

// Part states.
const (
	PartPending = "pending"
	PartSending = "sending"
	PartDone    = "done"
	PartFailed  = "failed"
)

// FileView is one file of a page included beside it.
type FileView struct {
	// Path is where the link serves it, relative to its root.
	Path string
	// ArtifactPath is its path in the session's artifacts.
	ArtifactPath string
	Size         int64
	SHA256       string
}

// PartView is one part's upload state.
type PartView struct {
	PartNumber int
	State      string
	ETag       string
	Error      string
}

// UploadView is one file's parts, once its part hashes were taken.
type UploadView struct {
	// File is "" for the published file itself, else a page file's Path.
	File     string
	PartSize int64
	Parts    []PartView
}

// View is a snapshot as a client sees it.
type View struct {
	ID          string
	SessionID   string
	Path        string
	Name        string
	Size        int64
	SHA256      string
	Fingerprint string
	Files       []FileView
	Skipped     []sharepage.Skip
	// PageVersions maps each file the page uses to its version, "" for one missing.
	PageVersions map[string]string
	SentBytes    int64
	TotalBytes   int64
	Uploads      []UploadView
}

// PartHash is one part's SHA-256, for presigning it.
type PartHash struct {
	PartNumber int
	SHA256     string
}

// PresignedPart is where to send one part, as the client's presign returned it.
type PresignedPart struct {
	PartNumber int
	Method     string
	URL        string
	Headers    map[string]string
	Size       int64
}

type part struct {
	state string
	etag  string
	err   string
	// sent counts the bytes storage has read of the part being sent, so
	// progress moves during a part rather than only when it finishes.
	sent atomic.Int64
}

type file struct {
	served       string
	artifactPath string
	local        string
	size         int64
	sha256       string
	partSize     int64
	parts        []*part
	hashes       []string
}

type snapshot struct {
	id          string
	sessionID   string
	dir         string
	name        string
	path        string
	fingerprint string
	main        *file
	pageFiles   []*file
	skipped     []sharepage.Skip
	versions    map[string]string
	lastUsed    time.Time
	sending     int
	ctx         context.Context
	cancel      context.CancelFunc
	slots       chan struct{}
}

// Store keeps the prepared snapshots of this daemon, under dir.
type Store struct {
	dir string
	// Client sends parts; it follows no redirect. Tests swap it.
	Client *http.Client
	now    func() time.Time

	mu    sync.Mutex
	snaps map[string]*snapshot
	// sweep runs expiry while snapshots are kept; nil when none are.
	sweep      *time.Timer
	sweepEvery time.Duration
}

// New returns a store under dir. Snapshots left by an earlier run are removed.
func New(dir string) *Store {
	_ = os.RemoveAll(dir)
	return &Store{
		dir: dir,
		Client: &http.Client{
			Timeout:       partTimeout,
			CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		},
		now:        time.Now,
		snaps:      map[string]*snapshot{},
		sweepEvery: sweepEvery,
	}
}

// Prepare snapshots the artifact at relPath in artifactDir for sessionID: the
// file itself and, for an HTML page, the files it uses.
func (s *Store) Prepare(ctx context.Context, sessionID, artifactDir, relPath string) (View, error) {
	s.mu.Lock()
	s.expireLocked()
	if len(s.snaps) >= MaxSnapshots {
		s.mu.Unlock()
		return View{}, ErrBusy
	}
	s.mu.Unlock()

	id, err := newID()
	if err != nil {
		return View{}, err
	}
	dir := filepath.Join(s.dir, id)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return View{}, errors.Errorf("create snapshot dir: %w", err)
	}
	snap := &snapshot{id: id, sessionID: sessionID, dir: dir, slots: make(chan struct{}, uploadConcurrency)}
	if err := s.fill(ctx, snap, artifactDir, relPath); err != nil {
		_ = os.RemoveAll(dir)
		return View{}, err
	}
	snap.ctx, snap.cancel = context.WithCancel(context.Background())
	snap.lastUsed = s.now()

	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.snaps) >= MaxSnapshots {
		snap.cancel()
		_ = os.RemoveAll(dir)
		return View{}, ErrBusy
	}
	s.snaps[id] = snap
	if s.sweep == nil {
		s.sweep = time.AfterFunc(s.sweepEvery, s.sweepIdle)
	}
	return snap.viewLocked(), nil
}

func (s *Store) fill(ctx context.Context, snap *snapshot, artifactDir, relPath string) error {
	realRoot, err := filepath.EvalSymlinks(artifactDir)
	if err != nil {
		return ErrNotFound
	}
	relative, source, info, err := resolve(realRoot, relPath)
	if err != nil {
		return err
	}
	if info.Size() > MaxSnapshotBytes {
		_ = source.Close()
		return ErrTooLarge
	}
	main, err := copyInto(ctx, source, info, filepath.Join(snap.dir, "0"))
	if err != nil {
		return err
	}
	main.artifactPath = relative
	snap.main = main
	snap.path = relative
	snap.name = path.Base(relative)
	snap.fingerprint = fmt.Sprintf("%d:%d", info.Size(), info.ModTime().UnixMilli())
	if !sharepage.IsPage(snap.name) || main.size > sharepage.MaxScannedPage {
		return nil
	}
	page, err := os.ReadFile(main.local)
	if err != nil {
		return errors.Errorf("read page snapshot: %w", err)
	}
	return s.fillPageFiles(ctx, snap, realRoot, string(page))
}

func (s *Store) fillPageFiles(ctx context.Context, snap *snapshot, realRoot, page string) error {
	lookups, skipped, scriptPaths := sharepage.Scan(snap.path, page)
	snap.versions = map[string]string{}
	total := snap.main.size
	report := sharepage.NewGuessReport(scriptPaths)
	leave := func(lookup sharepage.File, reason string) {
		switch {
		case !lookup.Guessed:
			report.Found(lookup)
			skipped = append(skipped, sharepage.Skip{Reference: lookup.Reference, Reason: reason})
		case reason != sharepage.SkipMissing:
			report.Left(lookup, reason)
		}
	}
	for index, lookup := range lookups {
		if err := ctx.Err(); err != nil {
			return err
		}
		full := len(snap.pageFiles) >= sharepage.MaxFiles
		// Guesses have their own limits, and are looked up even when full, to say which were left out.
		if !lookup.Guessed && (index >= sharepage.MaxLookups || full) {
			leave(lookup, sharepage.SkipLimit)
			continue
		}
		relative, source, info, err := resolve(realRoot, lookup.Relative)
		switch {
		case lookup.Guessed && errors.Is(err, ErrChanged):
			continue
		case errors.Is(err, ErrNotFound):
			leave(lookup, sharepage.SkipMissing)
			if !lookup.Guessed {
				snap.versions[lookup.Relative] = ""
			}
			continue
		case errors.Is(err, ErrInvalid):
			leave(lookup, sharepage.SkipOutside)
			continue
		case err != nil:
			return err
		}
		// A symlink in the page's folder may lead out of it: only what is in it goes.
		if !sharepage.InFolder(snap.path, relative) || (lookup.Guessed && !sharepage.GuessedType(relative)) {
			_ = source.Close()
			leave(lookup, sharepage.SkipOutside)
			continue
		}
		report.Found(lookup)
		if lookup.Video {
			_ = source.Close()
			skipped = append(skipped, sharepage.Skip{Reference: lookup.Reference, Reason: sharepage.SkipVideo})
			continue
		}
		if full || total+info.Size() > MaxSnapshotBytes {
			_ = source.Close()
			skipped = append(skipped, sharepage.Skip{Reference: lookup.Reference, Reason: sharepage.SkipLimit})
			continue
		}
		target := filepath.Join(snap.dir, fmt.Sprint(len(snap.pageFiles)+1))
		copied, err := copyInto(ctx, source, info, target)
		if lookup.Guessed && errors.Is(err, ErrChanged) {
			_ = os.Remove(target)
			continue
		}
		if err != nil {
			return err
		}
		copied.served = lookup.Served
		copied.artifactPath = relative
		snap.versions[lookup.Relative] = fmt.Sprintf("%s\n%d:%d", relative, info.Size(), info.ModTime().UnixMilli())
		total += copied.size
		snap.pageFiles = append(snap.pageFiles, copied)
	}
	skipped = append(skipped, report.Skipped()...)
	snap.skipped = skipped
	return nil
}

// resolve opens the regular file relPath names inside realRoot and returns
// its slash-separated path there once its symlinks are followed. Anything
// that resolves outside realRoot, into its version history, or to something
// other than a regular file is ErrInvalid; a missing file is ErrNotFound.
func resolve(realRoot, relPath string) (string, *os.File, fs.FileInfo, error) {
	clean, ok := previewutil.CleanWorkspacePath(relPath)
	if !ok {
		return "", nil, nil, ErrInvalid
	}
	resolved, err := filepath.EvalSymlinks(filepath.Join(realRoot, filepath.FromSlash(clean)))
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return "", nil, nil, ErrNotFound
		}
		return "", nil, nil, ErrInvalid
	}
	relative, err := filepath.Rel(realRoot, resolved)
	if err != nil || relative == "." || relative == ".." || strings.HasPrefix(relative, ".."+string(filepath.Separator)) || filepath.IsAbs(relative) {
		return "", nil, nil, ErrInvalid
	}
	relative = filepath.ToSlash(relative)
	if relative == versionsDir || strings.HasPrefix(relative, versionsDir+"/") {
		return "", nil, nil, ErrInvalid
	}
	if info, err := os.Stat(resolved); err == nil && !info.Mode().IsRegular() {
		return "", nil, nil, ErrInvalid
	}
	// Opened through os.Root, which refuses anything that leaves realRoot.
	source, info, _, err := previewutil.OpenWorkspaceFile(realRoot, relative)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return "", nil, nil, ErrNotFound
		}
		return "", nil, nil, ErrInvalid
	}
	// The path may have been swapped since it was resolved: what is open must
	// be the file it resolved to.
	if now, err := os.Stat(resolved); err != nil || !os.SameFile(now, info) {
		_ = source.Close()
		return "", nil, nil, ErrChanged
	}
	return relative, source, info, nil
}

// copyInto copies source to target while hashing it, and closes source. A
// write during the copy is refused as ErrChanged: the snapshot would not be
// the version info names. A file that grows is refused as soon as it passes
// info's size, so it can't spend more of the snapshot budget than was checked.
func copyInto(ctx context.Context, source *os.File, info fs.FileInfo, target string) (*file, error) {
	defer func() { _ = source.Close() }()
	out, err := os.OpenFile(target, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return nil, errors.Errorf("create snapshot file: %w", err)
	}
	hash := sha256.New()
	size, err := io.Copy(io.MultiWriter(out, hash), contextReader{ctx: ctx, r: io.LimitReader(source, info.Size()+1)})
	if closeErr := out.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return nil, errors.Errorf("copy artifact: %w", err)
	}
	after, err := source.Stat()
	if err != nil || size != info.Size() || after.Size() != info.Size() || !after.ModTime().Equal(info.ModTime()) {
		return nil, ErrChanged
	}
	return &file{local: target, size: size, sha256: hex.EncodeToString(hash.Sum(nil))}, nil
}

type contextReader struct {
	ctx context.Context
	r   io.Reader
}

func (c contextReader) Read(p []byte) (int, error) {
	if err := c.ctx.Err(); err != nil {
		return 0, err
	}
	return c.r.Read(p)
}

// countingReader adds what it reads to n.
type countingReader struct {
	r io.Reader
	n *atomic.Int64
}

func (c countingReader) Read(p []byte) (int, error) {
	n, err := c.r.Read(p)
	c.n.Add(int64(n))
	return n, err
}

// Get returns a snapshot of sessionID.
func (s *Store) Get(sessionID, id string) (View, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	snap, err := s.lookupLocked(sessionID, id)
	if err != nil {
		return View{}, err
	}
	return snap.viewLocked(), nil
}

// PartHashes splits one file of a snapshot into parts of partSize bytes, as
// the client's upload names them, and returns each part's SHA-256. fileKey is
// "" for the published file, else a page file's served path.
func (s *Store) PartHashes(ctx context.Context, sessionID, id, fileKey string, partSize int64) ([]PartHash, error) {
	s.mu.Lock()
	snap, err := s.lookupLocked(sessionID, id)
	if err != nil {
		s.mu.Unlock()
		return nil, err
	}
	f := snap.fileLocked(fileKey)
	if f == nil {
		s.mu.Unlock()
		return nil, ErrNotFound
	}
	if partSize <= 0 || partCount(f.size, partSize) > maxParts {
		s.mu.Unlock()
		return nil, ErrBadRequest
	}
	if f.partSize == partSize && f.hashes != nil {
		out := hashesOf(f.hashes)
		s.mu.Unlock()
		return out, nil
	}
	if snap.sending > 0 {
		s.mu.Unlock()
		return nil, ErrBusy
	}
	s.mu.Unlock()

	hashes, err := hashParts(ctx, f.local, f.size, partSize)
	if err != nil {
		return nil, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	// Another request may have split the file meanwhile, and uploads begun on
	// its parts: keep those parts rather than replace them under the uploads.
	if s.snaps[id] != snap {
		return nil, ErrNotFound
	}
	if f.partSize == partSize && f.hashes != nil {
		return hashesOf(f.hashes), nil
	}
	if snap.sending > 0 {
		return nil, ErrBusy
	}
	f.partSize, f.hashes = partSize, hashes
	f.parts = make([]*part, len(hashes))
	for i := range f.parts {
		f.parts[i] = &part{state: PartPending}
	}
	return hashesOf(hashes), nil
}

func hashesOf(hashes []string) []PartHash {
	out := make([]PartHash, len(hashes))
	for i, sum := range hashes {
		out[i] = PartHash{PartNumber: i + 1, SHA256: sum}
	}
	return out
}

func partCount(size, partSize int64) int64 {
	if size == 0 {
		return 1
	}
	// Not (size+partSize-1)/partSize: a huge partSize would overflow it.
	return 1 + (size-1)/partSize
}

func partLength(size, partSize int64, number int) int64 {
	offset := int64(number-1) * partSize
	return max(0, min(partSize, size-offset))
}

func hashParts(ctx context.Context, local string, size, partSize int64) ([]string, error) {
	in, err := os.Open(local)
	if err != nil {
		return nil, errors.Errorf("open snapshot: %w", err)
	}
	defer func() { _ = in.Close() }()
	count := int(partCount(size, partSize))
	hashes := make([]string, count)
	for number := 1; number <= count; number++ {
		hash := sha256.New()
		length := partLength(size, partSize, number)
		section := io.NewSectionReader(in, int64(number-1)*partSize, length)
		if _, err := io.Copy(hash, contextReader{ctx: ctx, r: section}); err != nil {
			return nil, errors.Errorf("hash part: %w", err)
		}
		hashes[number-1] = hex.EncodeToString(hash.Sum(nil))
	}
	return hashes, nil
}

// Upload starts sending the given parts of one file of a snapshot to their
// presigned URLs, and returns at once; Get reports each part's state. Only
// https URLs are accepted, with method PUT, and nothing but the presign's
// own headers is sent: no credential of any kind.
func (s *Store) Upload(sessionID, id, fileKey string, parts []PresignedPart) (View, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	snap, err := s.lookupLocked(sessionID, id)
	if err != nil {
		return View{}, err
	}
	f := snap.fileLocked(fileKey)
	if f == nil {
		return View{}, ErrNotFound
	}
	if f.hashes == nil || len(parts) == 0 {
		return View{}, ErrBadRequest
	}
	requests := make([]*http.Request, len(parts))
	seen := make(map[int]bool, len(parts))
	for i, presigned := range parts {
		if presigned.PartNumber < 1 || presigned.PartNumber > len(f.parts) || presigned.Size != partLength(f.size, f.partSize, presigned.PartNumber) || seen[presigned.PartNumber] {
			return View{}, ErrBadRequest
		}
		seen[presigned.PartNumber] = true
		if f.parts[presigned.PartNumber-1].state == PartSending {
			return View{}, ErrBusy
		}
		request, err := partRequest(snap.ctx, presigned)
		if err != nil {
			return View{}, err
		}
		requests[i] = request
	}
	for i, presigned := range parts {
		p := f.parts[presigned.PartNumber-1]
		p.state, p.etag, p.err = PartSending, "", ""
		p.sent.Store(0)
		snap.sending++
		go s.send(snap, f, p, presigned, requests[i])
	}
	snap.lastUsed = s.now()
	return snap.viewLocked(), nil
}

// partRequest builds a part's PUT without its body.
func partRequest(ctx context.Context, presigned PresignedPart) (*http.Request, error) {
	target, err := url.Parse(presigned.URL)
	if err != nil || target.Scheme != "https" || target.Host == "" || target.User != nil {
		return nil, ErrBadRequest
	}
	if !strings.EqualFold(presigned.Method, http.MethodPut) {
		return nil, ErrBadRequest
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodPut, target.String(), http.NoBody)
	if err != nil {
		return nil, ErrBadRequest
	}
	for name, value := range presigned.Headers {
		switch strings.ToLower(name) {
		case "host", "content-length", "authorization", "cookie", "proxy-authorization":
			continue
		}
		request.Header.Set(name, value)
	}
	return request, nil
}

func (s *Store) send(snap *snapshot, f *file, p *part, presigned PresignedPart, request *http.Request) {
	etag, sendErr := func() (string, error) {
		select {
		case snap.slots <- struct{}{}:
		case <-snap.ctx.Done():
			return "", snap.ctx.Err()
		}
		defer func() { <-snap.slots }()
		in, err := os.Open(f.local)
		if err != nil {
			return "", err
		}
		defer func() { _ = in.Close() }()
		request.Body = io.NopCloser(countingReader{r: io.NewSectionReader(in, int64(presigned.PartNumber-1)*f.partSize, presigned.Size), n: &p.sent})
		request.ContentLength = presigned.Size
		response, err := s.Client.Do(request)
		if err != nil {
			return "", err
		}
		defer func() { _ = response.Body.Close() }()
		_, _ = io.Copy(io.Discard, io.LimitReader(response.Body, 64<<10))
		etag := response.Header.Get("ETag")
		if response.StatusCode < 200 || response.StatusCode > 299 || etag == "" {
			return "", errors.Errorf("storage refused the part (%d)", response.StatusCode)
		}
		return etag, nil
	}()
	s.mu.Lock()
	defer s.mu.Unlock()
	snap.sending--
	snap.lastUsed = s.now()
	if sendErr != nil {
		p.state, p.err = PartFailed, partError(sendErr)
		return
	}
	p.state, p.etag = PartDone, etag
}

// partError says why a part failed without echoing its URL, which signs it.
func partError(err error) string {
	var urlErr *url.Error
	if errors.As(err, &urlErr) {
		err = urlErr.Err
	}
	if errors.Is(err, context.Canceled) {
		return "cancelled"
	}
	return err.Error()
}

// Discard drops a snapshot and stops its uploads.
func (s *Store) Discard(sessionID, id string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	snap, err := s.lookupLocked(sessionID, id)
	if err != nil {
		return err
	}
	s.dropLocked(snap)
	return nil
}

func (s *Store) lookupLocked(sessionID, id string) (*snapshot, error) {
	s.expireLocked()
	snap, ok := s.snaps[id]
	if !ok || snap.sessionID != sessionID {
		return nil, ErrNotFound
	}
	snap.lastUsed = s.now()
	return snap, nil
}

func (s *Store) expireLocked() {
	for _, snap := range s.snaps {
		if snap.sending == 0 && s.now().Sub(snap.lastUsed) > IdleTTL {
			s.dropLocked(snap)
		}
	}
}

// sweepIdle drops idle snapshots without waiting for a request, and runs
// again while any are kept.
func (s *Store) sweepIdle() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.expireLocked()
	if len(s.snaps) == 0 {
		s.sweep = nil
		return
	}
	s.sweep.Reset(s.sweepEvery)
}

func (s *Store) dropLocked(snap *snapshot) {
	snap.cancel()
	delete(s.snaps, snap.id)
	_ = os.RemoveAll(snap.dir)
}

func (snap *snapshot) fileLocked(key string) *file {
	if key == "" {
		return snap.main
	}
	for _, f := range snap.pageFiles {
		if f.served == key {
			return f
		}
	}
	return nil
}

func (snap *snapshot) viewLocked() View {
	view := View{
		ID:           snap.id,
		SessionID:    snap.sessionID,
		Path:         snap.path,
		Name:         snap.name,
		Size:         snap.main.size,
		SHA256:       snap.main.sha256,
		Fingerprint:  snap.fingerprint,
		Skipped:      append([]sharepage.Skip(nil), snap.skipped...),
		PageVersions: maps.Clone(snap.versions),
	}
	for _, f := range append([]*file{snap.main}, snap.pageFiles...) {
		view.TotalBytes += f.size
		if f != snap.main {
			view.Files = append(view.Files, FileView{Path: f.served, ArtifactPath: f.artifactPath, Size: f.size, SHA256: f.sha256})
		}
		if f.hashes == nil {
			continue
		}
		upload := UploadView{File: f.served, PartSize: f.partSize}
		for i, p := range f.parts {
			switch p.state {
			case PartDone:
				view.SentBytes += partLength(f.size, f.partSize, i+1)
			case PartSending:
				view.SentBytes += min(p.sent.Load(), partLength(f.size, f.partSize, i+1))
			}
			upload.Parts = append(upload.Parts, PartView{PartNumber: i + 1, State: p.state, ETag: p.etag, Error: p.err})
		}
		view.Uploads = append(view.Uploads, upload)
	}
	return view
}

func newID() (string, error) {
	raw := make([]byte, 16)
	if _, err := rand.Read(raw); err != nil {
		return "", errors.Errorf("snapshot id: %w", err)
	}
	return hex.EncodeToString(raw), nil
}
