package persistenthost

import (
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/lifecyclelog"
)

const (
	adapterLogName = "adapter.log"
	// adapterLogMaxBytes bounds one log file. A rotation keeps the previous file
	// beside it, so a host keeps at most twice this on disk.
	adapterLogMaxBytes int64 = 1 << 20

	// The tail that goes into an error is small on purpose. It names the cause
	// of a failed start. It is not a copy of the log.
	adapterTailReadBytes = 16 << 10
	adapterTailMaxLines  = 8
	adapterTailLineBytes = 200
	adapterTailMaxBytes  = 1024
	// The host copies the provider's stderr in a goroutine. This is the
	// longest wait for the last bytes of a provider that has just exited.
	adapterTailSettle = 250 * time.Millisecond
)

// adapterLog keeps the provider adapter's stderr in the host's directory. The
// adapter owns turn settlement, so when a turn goes silent its stderr is the
// only record of why. The file is owner-only and rotates once, so a host that
// lives for days cannot fill the disk.
//
// Logging is best effort: Write never fails, because an error from the provider's
// stderr writer would otherwise surface from the process wait and look like a
// provider failure.
type adapterLog struct {
	mu       sync.Mutex
	path     string
	maxBytes int64
	file     *os.File
	size     int64
}

func openAdapterLog(dir string, maxBytes int64) *adapterLog {
	l := &adapterLog{path: filepath.Join(dir, adapterLogName), maxBytes: maxBytes}
	l.open(false)
	return l
}

// open attaches the log file, appending to what an earlier host left unless
// truncate is set. A failure leaves the log disabled.
func (l *adapterLog) open(truncate bool) {
	flags := os.O_CREATE | os.O_WRONLY | os.O_APPEND
	if truncate {
		flags |= os.O_TRUNC
	}
	file, err := os.OpenFile(l.path, flags, 0o600)
	if err != nil {
		l.file = nil
		return
	}
	_ = file.Chmod(0o600)
	l.file = file
	l.size = 0
	if info, statErr := file.Stat(); statErr == nil {
		l.size = info.Size()
	}
}

func (l *adapterLog) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.file == nil {
		return len(p), nil
	}
	// One write larger than a whole file keeps only its newest bytes, so a file
	// never exceeds the limit. The caller still sees the full length written.
	chunk := p
	if int64(len(chunk)) > l.maxBytes {
		chunk = chunk[int64(len(chunk))-l.maxBytes:]
	}
	if l.size+int64(len(chunk)) > l.maxBytes && l.size > 0 {
		l.rotate()
		if l.file == nil {
			return len(p), nil
		}
	}
	n, err := l.file.Write(chunk)
	l.size += int64(n)
	if err != nil {
		_ = l.file.Close()
		l.file = nil
	}
	return len(p), nil
}

func (l *adapterLog) rotate() {
	_ = l.file.Close()
	previous := l.path + ".1"
	// Windows refuses to rename over an existing file.
	_ = os.Remove(previous)
	if err := os.Rename(l.path, previous); err != nil {
		// Truncating now would destroy the only copy. Stop logging and keep it.
		l.file = nil
		return
	}
	l.open(true)
}

func (l *adapterLog) Close() error {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.file == nil {
		return nil
	}
	err := l.file.Close()
	l.file = nil
	return err
}

// AdapterLogTail returns the newest lines of the provider's stderr for one
// session, ready to put in an error. It is empty when the log has no text.
//
// The result has at most adapterTailMaxLines lines and adapterTailMaxBytes
// bytes. Every line passes through lifecyclelog.Scrub, which removes URLs,
// credentials, secret assignments, long opaque strings and the home folder.
// The file stays on disk, so a person can read the full log.
func AdapterLogTail(dataDir, sessionID string) string {
	dir, err := hostDir(dataDir, sessionID)
	if err != nil {
		return ""
	}
	path := filepath.Join(dir, adapterLogName)
	tail := readAdapterTail(path)
	if tail == "" {
		// A provider that just exited may still have bytes in the copy goroutine.
		time.Sleep(adapterTailSettle)
		tail = readAdapterTail(path)
	}
	return tail
}

func readAdapterTail(path string) string {
	file, err := os.Open(path) //nolint:gosec // path is built from the host directory.
	if err != nil {
		return ""
	}
	defer func() { _ = file.Close() }()
	info, err := file.Stat()
	if err != nil {
		return ""
	}
	start := int64(0)
	if info.Size() > adapterTailReadBytes {
		start = info.Size() - adapterTailReadBytes
	}
	if _, err := file.Seek(start, io.SeekStart); err != nil {
		return ""
	}
	raw, err := io.ReadAll(io.LimitReader(file, adapterTailReadBytes))
	if err != nil {
		return ""
	}
	home, _ := os.UserHomeDir()
	var lines []string
	for _, line := range strings.Split(strings.ReplaceAll(string(raw), "\r", ""), "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		lines = append(lines, lifecyclelog.Scrub(line, home, adapterTailLineBytes))
	}
	if start > 0 && len(lines) > 0 {
		// The first line may be cut by the read window. Do not report half a line.
		lines = lines[1:]
	}
	if len(lines) > adapterTailMaxLines {
		lines = lines[len(lines)-adapterTailMaxLines:]
	}
	out := strings.Join(lines, " | ")
	if len(out) > adapterTailMaxBytes {
		out = "…" + strings.ToValidUTF8(out[len(out)-adapterTailMaxBytes:], "")
	}
	return out
}
