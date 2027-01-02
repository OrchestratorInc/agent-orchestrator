package agyacp

import (
	"io"
	"os"
	"regexp"
	"runtime"
	"strings"
	"sync"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
	acpdriver "github.com/OrchestratorInc/agent-orchestrator/backend/pkg/chatdriver/acp"
)

const (
	maxDiskFullTailBytes = 64 * 1024
	diskFullMessage      = "Antigravity stopped because the disk is full. Free some disk space and try again."
)

var diskFullPattern = compileDiskFullPattern(runtime.GOOS)

func compileDiskFullPattern(goos string) *regexp.Regexp {
	parts := []string{
		`no space left on device`,
		`\benospc\b`,
		`disk quota exceeded`,
		`\bedquot\b`,
		`not enough space on the disk`,
		`\berror_disk_full\b`,
		`out of disk space`,
		`\bwin32 error 112\b`,
		`0x80070070`,
	}
	if goos == "windows" {
		parts = append(parts, `\bos error 112\b`, `\berrno\s*[:=]?\s*112\b`)
	}
	return regexp.MustCompile(`(?i)(` + strings.Join(parts, "|") + `)`)
}

type promptErrorTracker struct {
	logPath   string
	mu        sync.Mutex
	offset    int64
	hasOffset bool
}

func newPromptErrorTracker(logPath string) acpdriver.PromptErrorTracker {
	return &promptErrorTracker{logPath: logPath}
}

func resolveLaunchLogPath(launchLogs *sync.Map, cfg acpdriver.LaunchConfig) string {
	if recorded, ok := launchLogs.Load(cfg.SessionID); ok {
		path, _ := recorded.(string)
		return path
	}
	path := rollbackLogPath(cfg)
	if path == "" || rollbackLogStale(path) {
		return ""
	}
	if _, err := os.Stat(path); err != nil {
		return ""
	}
	return path
}

func (t *promptErrorTracker) PromptStarted() {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.offset = 0
	t.hasOffset = false
	if t.logPath == "" || rollbackLogStale(t.logPath) {
		return
	}
	info, err := os.Stat(t.logPath)
	if err != nil {
		if os.IsNotExist(err) {
			t.hasOffset = true
		}
		return
	}
	t.offset = info.Size()
	t.hasOffset = true
}

func (t *promptErrorTracker) PromptFailed(err error, answered bool) error {
	if failure := promptErrorFailure(err, answered); failure != nil {
		return failure
	}
	if !t.hasFreshDiskFullDiagnostic() {
		return nil
	}
	return ports.NewChatProviderFailure(diskFullMessage, "", err)
}

func (t *promptErrorTracker) hasFreshDiskFullDiagnostic() bool {
	t.mu.Lock()
	logPath := t.logPath
	offset := t.offset
	hasOffset := t.hasOffset
	t.mu.Unlock()

	if !hasOffset || logPath == "" || rollbackLogStale(logPath) {
		return false
	}
	tail, ok := readFreshLogTail(logPath, offset, maxDiskFullTailBytes)
	if !ok {
		return false
	}
	return diskFullPattern.Match(tail)
}

func readFreshLogTail(path string, offset, maxBytes int64) ([]byte, bool) {
	file, err := os.Open(path) //nolint:gosec // path is AO's own session launch log
	if err != nil {
		return nil, false
	}
	defer func() { _ = file.Close() }()

	info, err := file.Stat()
	if err != nil {
		return nil, false
	}
	size := info.Size()
	start := offset
	if size < offset {
		start = 0
	}
	if size <= start {
		return nil, false
	}
	if size-start > maxBytes {
		start = size - maxBytes
	}
	if _, err := file.Seek(start, io.SeekStart); err != nil {
		return nil, false
	}
	buf := make([]byte, size-start)
	n, err := io.ReadFull(file, buf)
	if err != nil && !errors.Is(err, io.ErrUnexpectedEOF) {
		return nil, false
	}
	return buf[:n], n > 0
}
