// Package helpererrors lets AO helper processes (ao-chat-host, ao-mcp) hand a
// failure to the daemon for Sentry. A helper has no Sentry client and no
// consent state of its own, so it writes a small record under the AO data dir
// and the daemon uploads it through its usual consent check.
//
// A record holds only fixed AO values: the process, the kind of failure, the
// error type (as telemetrymeta names it), the exit code of a child process
// that ended it, and the code frames of the origin stack. It never
// holds an error message or a panic value, which can contain user paths,
// prompts or command output.
package helpererrors

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strings"
	"sync/atomic"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
)

// Processes that may write a record.
const (
	ProcessChatHost = "chat_host"
	ProcessMCP      = "mcp"
)

// Kinds of failure a record describes.
const (
	KindExit  = "exit"
	KindPanic = "panic"
)

const (
	version     = 1
	maxPending  = 50
	maxFileSize = 64 << 10
	maxFrames   = 64
	maxAge      = 7 * 24 * time.Hour
	// Windows exit codes are 32-bit NTSTATUS values such as 0xC0000005.
	maxExitCode = 1<<32 - 1
)

// DBG_TERMINATE_PROCESS: Windows ended the child at log off, shut down or console close.
const windowsTerminatedExitCode = 0x40010004

// Frame is one code location of the origin stack.
type Frame struct {
	Function string `json:"function"`
	File     string `json:"file,omitempty"`
	Line     int    `json:"line,omitempty"`
}

// Record is one helper failure waiting for the daemon. Frames run from the
// innermost call (the failure origin) outward.
type Record struct {
	V         int    `json:"v"`
	Process   string `json:"process"`
	Kind      string `json:"kind"`
	ErrorType string `json:"error_type"`
	// ExitCode is the helper's child exit code, -1 for a signal.
	ExitCode *int      `json:"exit_code,omitempty"`
	Frames   []Frame   `json:"frames"`
	At       time.Time `json:"at"`
}

var (
	safeErrorType = regexp.MustCompile(`^[a-z0-9_]{1,48}$`)
	safeFunction  = regexp.MustCompile(`^[A-Za-z0-9_./*()\[\]{},-]{1,256}$`)
	sequence      atomic.Uint64
)

// Dir is where pending records live under the AO data dir.
func Dir(dataDir string) string { return filepath.Join(dataDir, "telemetry", "helper-errors") }

// WriteError records a helper's terminal error. Canceled work is not a
// failure and is skipped. Writing is best effort: a helper is already exiting.
func WriteError(dataDir, process string, err error) {
	if err == nil || errors.Is(err, context.Canceled) {
		return
	}
	code := exitCode(err)
	if code != nil && *code == windowsTerminatedExitCode {
		return
	}
	write(dataDir, Record{
		Process:   process,
		Kind:      KindExit,
		ErrorType: errorType(err),
		ExitCode:  code,
		Frames:    framesOf(originStack(err)),
	})
}

// WritePanic records a recovered panic from inside the deferred recover. The
// panic value is not stored.
func WritePanic(dataDir, process string, recovered any) {
	if recovered == nil {
		return
	}
	pcs := make([]uintptr, maxFrames+16)
	n := runtime.Callers(1, pcs)
	frames := framesOf(pcs[:n])
	for i, frame := range frames {
		if frame.Function != "runtime.gopanic" {
			continue
		}
		rest := frames[i+1:]
		for len(rest) > 0 && strings.HasPrefix(rest[0].Function, "runtime.") {
			rest = rest[1:]
		}
		frames = rest
		break
	}
	write(dataDir, Record{Process: process, Kind: KindPanic, ErrorType: "unknown", Frames: frames})
}

// errorType mirrors telemetrymeta.ErrorType for the failures a helper can
// have. It is kept here so helpers do not link the daemon's SQLite driver.
func errorType(err error) string {
	var exitErr *exec.ExitError
	var pathErr *os.PathError
	var netErr *net.OpError
	switch {
	case errors.Is(err, context.DeadlineExceeded):
		return "context_deadline"
	case errors.As(err, &exitErr):
		return "exec_exit"
	case errors.As(err, &pathErr):
		return "filesystem"
	case errors.As(err, &netErr):
		return "network"
	}
	return "unknown"
}

func exitCode(err error) *int {
	var exitErr *exec.ExitError
	if !errors.As(err, &exitErr) {
		return nil
	}
	code := exitErr.ExitCode()
	return &code
}

// originStack returns the innermost recorded stack in err's chain, the one
// closest to where the failure began.
func originStack(err error) []uintptr {
	var pcs []uintptr
	for current := err; current != nil; current = errors.Unwrap(current) {
		if stacked, ok := current.(interface{ StackTrace() []uintptr }); ok {
			if trace := stacked.StackTrace(); len(trace) > 0 {
				pcs = trace
			}
		}
	}
	return pcs
}

func framesOf(pcs []uintptr) []Frame {
	if len(pcs) == 0 {
		return nil
	}
	iter := runtime.CallersFrames(pcs)
	var out []Frame
	for len(out) < maxFrames {
		frame, more := iter.Next()
		if frame.Function != "" {
			out = append(out, Frame{Function: frame.Function, File: frame.File, Line: frame.Line})
		}
		if !more {
			break
		}
	}
	return out
}

func write(dataDir string, rec Record) {
	if dataDir == "" || !filepath.IsAbs(dataDir) {
		return
	}
	rec.V = version
	rec.At = time.Now().UTC()
	if !valid(rec) {
		return
	}
	body, err := json.Marshal(rec)
	if err != nil || len(body) > maxFileSize {
		return
	}
	dir := Dir(dataDir)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return
	}
	name := fmt.Sprintf("%020d-%d-%d.json", rec.At.UnixNano(), os.Getpid(), sequence.Add(1))
	tmp, err := os.CreateTemp(dir, ".pending-*")
	if err != nil {
		return
	}
	_, writeErr := tmp.Write(body)
	closeErr := tmp.Close()
	if writeErr != nil || closeErr != nil || os.Rename(tmp.Name(), filepath.Join(dir, name)) != nil {
		_ = os.Remove(tmp.Name())
		return
	}
	prune(dir)
}

// prune keeps the newest maxPending records so a crash loop cannot fill disk.
func prune(dir string) {
	names := pendingNames(dir)
	for len(names) > maxPending {
		_ = os.Remove(filepath.Join(dir, names[0]))
		names = names[1:]
	}
}

func pendingNames(dir string) []string {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil
	}
	var names []string
	for _, entry := range entries {
		if entry.Type().IsRegular() && strings.HasSuffix(entry.Name(), ".json") {
			names = append(names, entry.Name())
		}
	}
	sort.Strings(names)
	return names
}

// Drain hands every valid, fresh record to report and deletes every record,
// reported or not. The daemon decides about consent inside report; a record is
// never kept for later, so turning reporting on does not upload old failures.
func Drain(dataDir string, now time.Time, report func(Record)) {
	if dataDir == "" {
		return
	}
	dir := Dir(dataDir)
	for _, name := range pendingNames(dir) {
		path := filepath.Join(dir, name)
		rec, ok := read(path)
		_ = os.Remove(path)
		if ok && now.Sub(rec.At) <= maxAge && report != nil {
			report(rec)
		}
	}
}

func read(path string) (Record, bool) {
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() || info.Size() > maxFileSize {
		return Record{}, false
	}
	body, err := os.ReadFile(path)
	if err != nil {
		return Record{}, false
	}
	var rec Record
	if json.Unmarshal(body, &rec) != nil || !valid(rec) {
		return Record{}, false
	}
	return rec, true
}

// valid accepts only fixed AO values, so a record edited on disk cannot carry
// free text into Sentry.
func valid(rec Record) bool {
	if rec.V != version || (rec.Process != ProcessChatHost && rec.Process != ProcessMCP) {
		return false
	}
	if rec.Kind != KindExit && rec.Kind != KindPanic {
		return false
	}
	if !safeErrorType.MatchString(rec.ErrorType) || len(rec.Frames) > maxFrames {
		return false
	}
	if rec.ExitCode != nil && (*rec.ExitCode < -1 || *rec.ExitCode > maxExitCode) {
		return false
	}
	for _, frame := range rec.Frames {
		if !safeFunction.MatchString(frame.Function) || frame.Line < 0 || len(frame.File) > 512 {
			return false
		}
	}
	return true
}
