package computeruse

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"

	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
)

// timelineFile is the per-session log of computer-use calls, kept beside the
// session's screenshots so the inspector can show each step with its image.
const timelineFile = "timeline.jsonl"

// keepTimelineEntries matches keepImages: older steps have lost their
// screenshot anyway.
const keepTimelineEntries = keepImages

// compactTimelineBytes is the size past which the log is rewritten to its
// newest keepTimelineEntries entries.
const compactTimelineBytes = 256 << 10

// maxTimelineError bounds the error text one entry stores.
const maxTimelineError = 500

var screenshotNamePattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]*\.(png|jpg|gif|webp)$`)

// TimelineEntry is one computer-use call an AO session made.
type TimelineEntry struct {
	ID        string         `json:"id"`
	At        time.Time      `json:"at"`
	Tool      string         `json:"tool"`
	Arguments map[string]any `json:"arguments,omitempty" description:"The arguments the agent passed, without the ones AO sets itself."`
	OK        bool           `json:"ok"`
	Error     string         `json:"error,omitempty"`
	// RanOn names the other computer the call ran on; empty is this computer.
	RanOn string `json:"ranOn,omitempty" description:"The other computer the call ran on; absent when it ran on this computer."`
	// Screenshots are file names in the session's screenshot folder, oldest
	// first; ones already pruned are left out on read.
	Screenshots []string `json:"screenshots" description:"Screenshot file names, served by GET /api/v1/computer-use/sessions/{sessionId}/screenshots/{name}."`
}

// timelineLog serializes each session's log on its own lock, so a slow read
// in one session never holds up another session's calls, and keeps recent
// reads so a poll of an unchanged log costs two stats.
type timelineLog struct {
	mu    sync.Mutex // guards locks and reads
	locks map[string]*sync.Mutex
	reads map[string]timelineRead
}

// maxTimelineReads bounds the kept reads: the least recently used session's
// is dropped first.
const maxTimelineReads = 32

// timelineRead is one session's last Timeline result and the state of its
// folder and log when it was read.
type timelineRead struct {
	dirModTime  time.Time
	fileModTime time.Time
	fileSize    int64
	entries     []TimelineEntry
	usedAt      time.Time
}

// lock returns the lock of the session whose folder is dir.
func (l *timelineLog) lock(dir string) *sync.Mutex {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.locks == nil {
		l.locks = map[string]*sync.Mutex{}
	}
	lock := l.locks[dir]
	if lock == nil {
		lock = &sync.Mutex{}
		l.locks[dir] = lock
	}
	return lock
}

// cached returns dir's last read when its folder and log are unchanged.
func (l *timelineLog) cached(dir string, dirInfo, fileInfo os.FileInfo) ([]TimelineEntry, bool) {
	l.mu.Lock()
	defer l.mu.Unlock()
	last, ok := l.reads[dir]
	if !ok || !last.dirModTime.Equal(dirInfo.ModTime()) || !last.fileModTime.Equal(fileInfo.ModTime()) || last.fileSize != fileInfo.Size() {
		return nil, false
	}
	last.usedAt = time.Now()
	l.reads[dir] = last
	return slices.Clone(last.entries), true
}

// keep stores dir's read, dropping the least recently used beyond the bound.
func (l *timelineLog) keep(dir string, dirInfo, fileInfo os.FileInfo, entries []TimelineEntry) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.reads == nil {
		l.reads = map[string]timelineRead{}
	}
	l.reads[dir] = timelineRead{
		dirModTime: dirInfo.ModTime(), fileModTime: fileInfo.ModTime(), fileSize: fileInfo.Size(),
		entries: slices.Clone(entries), usedAt: time.Now(),
	}
	for len(l.reads) > maxTimelineReads {
		oldest := ""
		for key, read := range l.reads {
			if oldest == "" || read.usedAt.Before(l.reads[oldest].usedAt) {
				oldest = key
			}
		}
		delete(l.reads, oldest)
	}
}

// recordCall appends one call to its session's timeline. Best effort: a
// failure to log never fails the call.
func (s *Service) recordCall(scope, tool string, arguments map[string]any, images []Image, callErr error) {
	s.recordCallOn(scope, "", tool, arguments, images, callErr)
}

// recordCallOn is recordCall for a call that ran on another computer, named
// ranOn. The entry is dated when the call finished: a long batch that started
// before the user opened the session still counts as news there.
func (s *Service) recordCallOn(scope, ranOn, tool string, arguments map[string]any, images []Image, callErr error) {
	finished := time.Now()
	entry := TimelineEntry{
		ID:          timelineID(finished),
		At:          finished.UTC(),
		Tool:        tool,
		Arguments:   timelineArguments(arguments),
		OK:          callErr == nil,
		RanOn:       ranOn,
		Screenshots: []string{},
	}
	if callErr != nil {
		entry.Error = timelineError(callErr)
	}
	for _, image := range images {
		if name := filepath.Base(image.Path); screenshotNamePattern.MatchString(name) {
			entry.Screenshots = append(entry.Screenshots, name)
		}
	}
	line, err := json.Marshal(entry)
	if err != nil {
		return
	}
	lock := s.timeline.lock(scope)
	lock.Lock()
	defer lock.Unlock()
	path := filepath.Join(scope, timelineFile)
	file, err := os.OpenFile(path, os.O_CREATE|os.O_APPEND|os.O_RDWR, 0o600)
	if err != nil {
		return
	}
	// A write cut short by a crash leaves a line without its newline. Start
	// on a new line, so only the torn entry is lost, not this one too.
	if info, err := file.Stat(); err == nil && info.Size() > 0 {
		last := make([]byte, 1)
		if _, err := file.ReadAt(last, info.Size()-1); err == nil && last[0] != '\n' {
			line = append([]byte{'\n'}, line...)
		}
	}
	_, writeErr := file.Write(append(line, '\n'))
	info, statErr := file.Stat()
	_ = file.Close()
	if writeErr == nil && statErr == nil && info.Size() > compactTimelineBytes {
		compactTimeline(path)
	}
}

// compactTimeline rewrites the log to its newest lines: at most
// keepTimelineEntries, and no more than half of compactTimelineBytes so a log
// of long entries is not rewritten on every call.
func compactTimeline(path string) {
	data, err := os.ReadFile(path)
	if err != nil {
		return
	}
	lines := bytes.Split(bytes.TrimRight(data, "\n"), []byte("\n"))
	start, size := len(lines), 0
	for start > 0 && len(lines)-start < keepTimelineEntries {
		size += len(lines[start-1]) + 1
		if size > compactTimelineBytes/2 && start < len(lines) {
			break
		}
		start--
	}
	lines = lines[start:]
	temp := path + ".tmp"
	if err := os.WriteFile(temp, append(bytes.Join(lines, []byte("\n")), '\n'), 0o600); err != nil {
		return
	}
	if err := os.Rename(temp, path); err != nil {
		_ = os.Remove(temp)
	}
}

// maxTimelineLine bounds one log line. A longer line is skipped, and the
// entries after it are still read.
const maxTimelineLine = 4 << 20

// Timeline returns sessionID's computer-use calls, oldest first. A session
// that never made one has an empty timeline.
func (s *Service) Timeline(ctx context.Context, sessionID string) ([]TimelineEntry, error) {
	dir, err := s.images.readableScope(ctx, sessionID)
	if err != nil {
		return nil, err
	}
	entries := []TimelineEntry{}
	if dir == "" {
		return entries, nil
	}
	lock := s.timeline.lock(dir)
	lock.Lock()
	defer lock.Unlock()
	path := filepath.Join(dir, timelineFile)
	dirInfo, dirErr := os.Stat(dir)
	fileInfo, err := os.Stat(path)
	if errors.Is(err, os.ErrNotExist) {
		return entries, nil
	}
	if err != nil {
		return nil, timelineUnreadable(err)
	}
	// Screenshots and the log change the folder or the log; neither changed
	// means the last read still holds.
	if dirErr == nil {
		if cached, ok := s.timeline.cached(dir, dirInfo, fileInfo); ok {
			return cached, nil
		}
	}
	file, err := os.Open(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return entries, nil
		}
		return nil, timelineUnreadable(err)
	}
	defer func() { _ = file.Close() }()
	reader := bufio.NewReaderSize(file, 64<<10)
	for {
		line, err := readTimelineLine(reader)
		var entry TimelineEntry
		if len(line) > 0 && json.Unmarshal(line, &entry) == nil && entry.ID != "" {
			entries = append(entries, entry)
		}
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			// A read that stopped early would hide every newer entry: report
			// it, and keep nothing.
			return nil, timelineUnreadable(err)
		}
	}
	if len(entries) > keepTimelineEntries {
		entries = entries[len(entries)-keepTimelineEntries:]
	}
	present := screenshotNames(dir)
	for index := range entries {
		kept := []string{}
		for _, name := range entries[index].Screenshots {
			if present[name] {
				kept = append(kept, name)
			}
		}
		entries[index].Screenshots = kept
	}
	if dirErr == nil {
		s.timeline.keep(dir, dirInfo, fileInfo, entries)
	}
	return entries, nil
}

// readTimelineLine reads the log's next line without its newline. A line
// longer than maxTimelineLine is read past and returned empty.
func readTimelineLine(reader *bufio.Reader) ([]byte, error) {
	var line []byte
	tooLong := false
	for {
		chunk, err := reader.ReadSlice('\n')
		if !tooLong {
			if len(line)+len(chunk) > maxTimelineLine {
				tooLong, line = true, nil
			} else {
				line = append(line, chunk...)
			}
		}
		if errors.Is(err, bufio.ErrBufferFull) {
			continue
		}
		return bytes.TrimRight(line, "\r\n"), err
	}
}

func timelineUnreadable(err error) error {
	return apierr.InternalCause("COMPUTER_USE_TIMELINE_UNREADABLE", "The computer-use timeline could not be read.", err)
}

// ScreenshotPath returns the file of one of sessionID's screenshots.
func (s *Service) ScreenshotPath(ctx context.Context, sessionID, name string) (string, error) {
	if !screenshotNamePattern.MatchString(name) || strings.Contains(name, "..") {
		return "", screenshotNotFound()
	}
	dir, err := s.images.readableScope(ctx, sessionID)
	if err != nil {
		return "", err
	}
	if dir == "" {
		return "", screenshotNotFound()
	}
	path := filepath.Join(dir, name)
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() {
		return "", screenshotNotFound()
	}
	return path, nil
}

func screenshotNotFound() error {
	return apierr.NotFound("COMPUTER_USE_SCREENSHOT_NOT_FOUND", "The screenshot is no longer available.")
}

type sessionOnlyKey struct{}

// WithSessionOnly marks a read made for one session's inspector, such as a
// paired phone's: Timeline and ScreenshotPath then never read the shared
// folder, which holds calls made outside any session.
func WithSessionOnly(ctx context.Context) context.Context {
	return context.WithValue(ctx, sessionOnlyKey{}, true)
}

func sessionOnly(ctx context.Context) bool {
	only, _ := ctx.Value(sessionOnlyKey{}).(bool)
	return only
}

// readableScope is existingScope, except that a session-only read of the
// shared folder finds nothing. The folders are compared after the file system
// resolves the name, so another spelling of it ("SHARED", or "shared." on
// Windows) is refused too.
func (s imageStore) readableScope(ctx context.Context, sessionID string) (string, error) {
	dir, err := s.existingScope(sessionID)
	if err != nil || dir == "" || !sessionOnly(ctx) || !s.mayBeShared(dir) {
		return dir, err
	}
	return "", nil
}

// mayBeShared reports whether dir is the shared folder. A folder it cannot
// compare counts as shared, so a session-only read fails closed.
func (s imageStore) mayBeShared(dir string) bool {
	info, err := os.Stat(dir)
	if err != nil {
		return true
	}
	shared, err := os.Stat(filepath.Join(s.root, sharedScope))
	if errors.Is(err, os.ErrNotExist) {
		return false
	}
	return err != nil || os.SameFile(info, shared)
}

// existingScope returns sessionID's screenshot folder without creating it,
// or "" when the session has none.
func (s imageStore) existingScope(sessionID string) (string, error) {
	name := strings.TrimSpace(sessionID)
	if !scopePattern.MatchString(name) {
		return "", apierr.Invalid("COMPUTER_USE_INVALID_SESSION", "sessionId may contain only letters, digits, '.', '_' and '-'.", nil)
	}
	dir := filepath.Join(s.root, name)
	info, err := os.Stat(dir)
	if errors.Is(err, os.ErrNotExist) {
		return "", nil
	}
	if err != nil {
		return "", apierr.InternalCause("COMPUTER_USE_TIMELINE_UNREADABLE", "The computer-use timeline could not be read.", err)
	}
	if !info.IsDir() {
		return "", nil
	}
	return dir, nil
}

func screenshotNames(dir string) map[string]bool {
	names := map[string]bool{}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return names
	}
	for _, entry := range entries {
		if entry.Type().IsRegular() && screenshotNamePattern.MatchString(entry.Name()) {
			names[entry.Name()] = true
		}
	}
	return names
}

// timelineArgumentKeys are the arguments a timeline entry keeps: the ones
// that say what the agent acted on, never free text. The log outlives the
// chat, and text the agent typed or set may be a password; listing what to
// keep instead of what to drop holds for every tool and step alias the
// driver accepts.
var timelineArgumentKeys = map[string]bool{
	"app": true, "bundle_id": true, "pid": true, "window_id": true, "name": true, "element_index": true,
	"x": true, "y": true, "button": true, "count": true, "key": true, "keys": true, "modifier": true,
	"modifiers": true, "direction": true, "amount": true,
}

// timelineArguments copies the agent's arguments a timeline entry keeps,
// including inside a run_steps batch's steps.
func timelineArguments(arguments map[string]any) map[string]any {
	kept := keptArguments(arguments)
	if steps, ok := arguments["steps"].([]any); ok {
		if kept == nil {
			kept = map[string]any{}
		}
		kept["steps"] = timelineSteps(steps)
	}
	return kept
}

func keptArguments(arguments map[string]any) map[string]any {
	var kept map[string]any
	for key, value := range arguments {
		if timelineArgumentKeys[key] {
			if kept == nil {
				kept = map[string]any{}
			}
			kept[key] = value
		}
	}
	return kept
}

// timelineSteps copies run_steps steps, `{tool, args}` or `{<tool>: args}`,
// keeping each step's tool name and the arguments a timeline keeps.
func timelineSteps(steps []any) []any {
	copied := make([]any, 0, len(steps))
	for _, raw := range steps {
		step, ok := raw.(map[string]any)
		if !ok {
			continue
		}
		kept := keptArguments(step)
		if kept == nil {
			kept = map[string]any{}
		}
		for key, value := range step {
			switch typed := value.(type) {
			case string:
				if key == "tool" {
					kept[key] = typed
				}
			case map[string]any:
				args := keptArguments(typed)
				if args == nil {
					args = map[string]any{}
				}
				kept[key] = args
			}
		}
		copied = append(copied, kept)
	}
	return copied
}

func timelineError(err error) string {
	message := err.Error()
	var apiErr *apierr.Error
	if errors.As(err, &apiErr) {
		message = apiErr.Message
	}
	message = strings.TrimSpace(message)
	if len(message) > maxTimelineError {
		cut := maxTimelineError
		for cut > 0 && !utf8.RuneStart(message[cut]) {
			cut--
		}
		message = strings.TrimSpace(message[:cut]) + "…"
	}
	return message
}

func timelineID(at time.Time) string {
	nonce := make([]byte, 4)
	_, _ = rand.Read(nonce)
	return at.UTC().Format("20060102T150405.000Z") + "-" + hex.EncodeToString(nonce)
}
