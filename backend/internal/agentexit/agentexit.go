// Package agentexit carries how an agent process ended from the helper that ran it (the terminal supervisor or the
// chat host) to the daemon. The report goes over loopback, so it needs no free disk; when no daemon answers, a note in
// the data dir keeps it for the next one.
package agentexit

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/procmem"
	"github.com/aoagents/agent-orchestrator/backend/internal/runfile"
)

const (
	// MaxOutput bounds the output kept with a report.
	MaxOutput = 8 << 10
	// Path is the daemon route a report is posted to.
	Path = "/api/v1/desktop/resource-stops/exits"

	maxNoteAge = 24 * time.Hour
	// unfinishedNote starts the name of a note still being written, which a crash can leave behind.
	unfinishedNote   = "."
	maxUnfinishedAge = time.Minute
	maxNotes         = 100
	postTimeout      = 3 * time.Second
)

// Report is how one agent process ended. Only an end AO did not ask for is reported.
type Report struct {
	SessionID string `json:"sessionId"`
	// LaunchID names the terminal launch; empty for a chat host.
	LaunchID string `json:"launchId,omitempty"`
	ExitCode int64  `json:"exitCode"`
	// Signal is the Unix signal number that ended the process, or 0.
	Signal int `json:"signal,omitempty"`
	// Output is the end of the process's error output, when the helper reads it.
	Output string `json:"output,omitempty"`
	// MemoryCritical is the helper's own memory reading just after the exit.
	MemoryCritical bool      `json:"memoryCritical,omitempty"`
	At             time.Time `json:"at"`
}

// New describes the end of a process from the error its Wait returned. ok is false for a clean end.
func New(sessionID, launchID string, waitErr error, output string) (Report, bool) {
	var exit *exec.ExitError
	if !errors.As(waitErr, &exit) {
		return Report{}, false
	}
	return Report{SessionID: sessionID, LaunchID: launchID, ExitCode: exitCode(exit), Signal: exitSignal(exit), Output: output, MemoryCritical: memoryCritical(), At: time.Now().UTC()}, true
}

// Failed describes an agent its helper had to end because the helper itself failed with err.
func Failed(sessionID string, err error) Report {
	return Report{SessionID: sessionID, ExitCode: 1, Output: err.Error(), MemoryCritical: memoryCritical(), At: time.Now().UTC()}
}

func memoryCritical() bool {
	pressure, err := procmem.ReadPressure()
	return err == nil && pressure.Critical()
}

// exitCode is 0 for a process a signal ended.
func exitCode(exit *exec.ExitError) int64 { return max(int64(exit.ExitCode()), 0) }

// Deliver posts r to the daemon named by runFile, or leaves it as a note in dataDir when no daemon takes it.
func Deliver(ctx context.Context, runFile, dataDir string, r Report) error {
	postErr := post(ctx, runFile, r)
	if postErr == nil {
		return nil
	}
	if err := writeNote(dataDir, r); err != nil {
		return errors.Join(postErr, err)
	}
	return nil
}

// post speaks HTTP by hand: the chat host stays small without net/http.
func post(ctx context.Context, runFile string, r Report) error {
	info, err := runfile.Read(runFile)
	if err != nil {
		return err
	}
	if info == nil || info.Port <= 0 {
		return errors.New("no daemon is running")
	}
	body, err := json.Marshal(r)
	if err != nil {
		return errors.WithStack(err)
	}
	ctx, cancel := context.WithTimeout(ctx, postTimeout)
	defer cancel()
	addr := net.JoinHostPort("127.0.0.1", strconv.Itoa(info.Port))
	conn, err := (&net.Dialer{}).DialContext(ctx, "tcp", addr)
	if err != nil {
		return errors.WithStack(err)
	}
	defer func() { _ = conn.Close() }()
	_ = conn.SetDeadline(time.Now().Add(postTimeout))
	if _, err := fmt.Fprintf(conn, "POST %s HTTP/1.1\r\nHost: %s\r\nContent-Type: application/json\r\nContent-Length: %d\r\nConnection: close\r\n\r\n%s", Path, addr, len(body), body); err != nil {
		return errors.WithStack(err)
	}
	head := make([]byte, 64)
	n, err := io.ReadAtLeast(conn, head, len("HTTP/1.1 204"))
	if err != nil {
		return errors.WithStack(err)
	}
	fields := strings.Fields(string(head[:n]))
	if len(fields) < 2 || !strings.HasPrefix(fields[1], "2") {
		return errors.Errorf("daemon refused the exit report: %s", bytes.TrimSpace(head[:n]))
	}
	return nil
}

func notesDir(dataDir string) string { return filepath.Join(dataDir, "agent-exits") }

func writeNote(dataDir string, r Report) error {
	if dataDir == "" {
		return errors.New("no data dir for the exit note")
	}
	dir := notesDir(dataDir)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return errors.WithStack(err)
	}
	if entries, err := os.ReadDir(dir); err == nil && len(entries) >= maxNotes {
		return errors.New("too many exit notes")
	}
	body, err := json.Marshal(r)
	if err != nil {
		return errors.WithStack(err)
	}
	file, err := os.CreateTemp(dir, fmt.Sprintf("%s%d-*.json", unfinishedNote, r.At.UnixNano()))
	if err != nil {
		return errors.WithStack(err)
	}
	_, err = file.Write(body)
	if closeErr := file.Close(); err == nil {
		err = closeErr
	}
	if err == nil {
		err = os.Rename(file.Name(), filepath.Join(dir, strings.TrimPrefix(filepath.Base(file.Name()), unfinishedNote)))
	}
	if err != nil {
		_ = os.Remove(file.Name())
		return errors.WithStack(err)
	}
	return nil
}

// Drain hands each fresh note to take and removes every finished note.
func Drain(dataDir string, now time.Time, take func(Report)) {
	dir := notesDir(dataDir)
	entries, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	for _, entry := range entries {
		path := filepath.Join(dir, entry.Name())
		var r Report
		info, err := entry.Info()
		if strings.HasPrefix(entry.Name(), unfinishedNote) {
			if err == nil && now.Sub(info.ModTime()) > maxUnfinishedAge {
				_ = os.Remove(path)
			}
			continue
		}
		readable := err == nil && info.Mode().IsRegular() && info.Size() <= 8*MaxOutput
		if readable {
			body, err := os.ReadFile(path) //nolint:gosec // AO's own notes folder.
			readable = err == nil && json.Unmarshal(body, &r) == nil && r.SessionID != ""
		}
		_ = os.Remove(path)
		if readable && now.Sub(r.At) <= maxNoteAge {
			take(r)
		}
	}
}

// undeliveredFormat is the line a supervisor leaves on the terminal when neither the daemon nor the disk took r.
const undeliveredFormat = "ao: the agent stopped by itself (launch %s, exit code %d, signal %d, %s)"

var undelivered = regexp.MustCompile(`ao: the agent stopped by itself \(launch ([^\s,]+), exit code (\d+), signal (\d+), ([^\s)]+)\)`)

// Undelivered is the line that keeps r on the terminal's screen.
func Undelivered(r Report) string {
	return fmt.Sprintf(undeliveredFormat, r.LaunchID, r.ExitCode, r.Signal, r.At.Format(time.RFC3339))
}

// ParseUndelivered finds the last such line on a terminal's screen, which may have wrapped it.
func ParseUndelivered(screen string) (Report, bool) {
	matches := undelivered.FindAllStringSubmatch(strings.ReplaceAll(screen, "\n", ""), -1)
	if len(matches) == 0 {
		return Report{}, false
	}
	m := matches[len(matches)-1]
	code, codeErr := strconv.ParseInt(m[2], 10, 64)
	signal, signalErr := strconv.Atoi(m[3])
	at, timeErr := time.Parse(time.RFC3339, m[4])
	if codeErr != nil || signalErr != nil || timeErr != nil {
		return Report{}, false
	}
	return Report{LaunchID: m[1], ExitCode: code, Signal: signal, At: at}, true
}

// Tail keeps the newest MaxOutput bytes written to it.
type Tail struct {
	mu  sync.Mutex
	buf []byte
}

// Write never fails.
func (t *Tail) Write(p []byte) (int, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.buf = append(t.buf, p...)
	if extra := len(t.buf) - MaxOutput; extra > 0 {
		t.buf = append(t.buf[:0], t.buf[extra:]...)
	}
	return len(p), nil
}

func (t *Tail) String() string {
	t.mu.Lock()
	defer t.mu.Unlock()
	return strings.ToValidUTF8(string(t.buf), "")
}
