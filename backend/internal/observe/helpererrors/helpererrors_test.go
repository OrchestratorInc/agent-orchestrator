package helpererrors

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

func failingHelperStep() error { return errors.New("secret /Users/someone/project path") }

func TestWriteErrorRoundTripsTypeAndFramesWithoutMessage(t *testing.T) {
	dir := t.TempDir()
	err := errors.Errorf("chat host: %w", failingHelperStep())
	WriteError(dir, ProcessChatHost, err)

	raw, readErr := os.ReadDir(filepath.Join(dir, "telemetry", "helper-errors"))
	if readErr != nil || len(raw) != 1 {
		t.Fatalf("pending records = %v, %v; want 1", raw, readErr)
	}
	body, _ := os.ReadFile(filepath.Join(dir, "telemetry", "helper-errors", raw[0].Name()))
	if strings.Contains(string(body), "secret") || strings.Contains(string(body), "someone") {
		t.Fatalf("record holds the error message: %s", body)
	}

	var got []Record
	Drain(dir, time.Now(), func(rec Record) { got = append(got, rec) })
	if len(got) != 1 {
		t.Fatalf("drained %d records, want 1", len(got))
	}
	rec := got[0]
	if rec.Process != ProcessChatHost || rec.Kind != KindExit || rec.ErrorType == "" {
		t.Fatalf("record = %+v", rec)
	}
	if len(rec.Frames) == 0 || !strings.HasSuffix(rec.Frames[0].Function, "helpererrors.failingHelperStep") {
		t.Fatalf("innermost frame = %+v, want failingHelperStep (the origin)", rec.Frames)
	}
	if left, _ := os.ReadDir(filepath.Join(dir, "telemetry", "helper-errors")); len(left) != 0 {
		t.Fatalf("drain left %d records behind", len(left))
	}
}

func panickingHelperStep() { panic("boom with /secret/path") }

func TestWritePanicRecordsThePanickingFrame(t *testing.T) {
	dir := t.TempDir()
	func() {
		defer func() {
			if r := recover(); r != nil {
				WritePanic(dir, ProcessMCP, r)
			}
		}()
		panickingHelperStep()
	}()
	var got []Record
	Drain(dir, time.Now(), func(rec Record) { got = append(got, rec) })
	if len(got) != 1 || got[0].Kind != KindPanic || got[0].Process != ProcessMCP {
		t.Fatalf("records = %+v", got)
	}
	if !strings.HasSuffix(got[0].Frames[0].Function, "helpererrors.panickingHelperStep") {
		t.Fatalf("innermost frame = %+v, want panickingHelperStep", got[0].Frames[0])
	}
	if got[0].ErrorType != "unknown" {
		t.Fatalf("error type = %q", got[0].ErrorType)
	}
}

func TestWriteErrorSkipsCanceledAndNil(t *testing.T) {
	dir := t.TempDir()
	WriteError(dir, ProcessChatHost, nil)
	WriteError(dir, ProcessChatHost, context.Canceled)
	WriteError(dir, ProcessChatHost, errors.Errorf("stop: %w", context.Canceled))
	WriteError("", ProcessChatHost, failingHelperStep())
	WriteError(dir, "unknown", failingHelperStep())
	if left, _ := os.ReadDir(filepath.Join(dir, "telemetry", "helper-errors")); len(left) != 0 {
		t.Fatalf("wrote %d records, want 0", len(left))
	}
}

func TestDrainDropsStaleAndInvalidRecords(t *testing.T) {
	dir := t.TempDir()
	WriteError(dir, ProcessMCP, failingHelperStep())
	pending := filepath.Join(dir, "telemetry", "helper-errors")
	if err := os.WriteFile(filepath.Join(pending, "bad.json"), []byte(`{"v":1,"process":"evil","kind":"exit"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	var got []Record
	Drain(dir, time.Now().Add(8*24*time.Hour), func(rec Record) { got = append(got, rec) })
	if len(got) != 0 {
		t.Fatalf("drained %+v, want stale and invalid records dropped", got)
	}
	if left, _ := os.ReadDir(pending); len(left) != 0 {
		t.Fatalf("drain left %d files", len(left))
	}
}

func TestWriteKeepsAtMostMaxPending(t *testing.T) {
	dir := t.TempDir()
	for range maxPending + 5 {
		WriteError(dir, ProcessMCP, failingHelperStep())
	}
	if left, _ := os.ReadDir(filepath.Join(dir, "telemetry", "helper-errors")); len(left) != maxPending {
		t.Fatalf("pending = %d, want %d", len(left), maxPending)
	}
}

func TestWriteErrorNamesTheErrorTypeLikeTheDaemon(t *testing.T) {
	dir := t.TempDir()
	_, openErr := os.Open(filepath.Join(dir, "missing"))
	WriteError(dir, ProcessChatHost, errors.Errorf("open state: %w", openErr))
	var got []Record
	Drain(dir, time.Now(), func(rec Record) { got = append(got, rec) })
	if len(got) != 1 || got[0].ErrorType != "filesystem" {
		t.Fatalf("records = %+v, want one filesystem record", got)
	}
}

// TestExitingChildHelper is a child process for the exit-code test: it exits
// at once with AO_HELPERERRORS_EXIT_CODE.
func TestExitingChildHelper(t *testing.T) {
	if code := os.Getenv("AO_HELPERERRORS_EXIT_CODE"); code != "" {
		n, _ := strconv.Atoi(code)
		os.Exit(n)
	}
}

// A helper that stopped because the process it runs exited said only
// "exec_exit". The record now keeps the exit code, a number and never text.
func TestWriteErrorKeepsTheChildExitCode(t *testing.T) {
	child := exec.Command(os.Args[0], "-test.run=^TestExitingChildHelper$")
	child.Env = append(os.Environ(), "AO_HELPERERRORS_EXIT_CODE=7")
	runErr := child.Run()
	dir := t.TempDir()
	WriteError(dir, ProcessChatHost, errors.WithStack(runErr))
	var got []Record
	Drain(dir, time.Now(), func(rec Record) { got = append(got, rec) })
	if len(got) != 1 || got[0].ErrorType != "exec_exit" || got[0].ExitCode == nil || *got[0].ExitCode != 7 {
		t.Fatalf("records = %+v, want one exec_exit with exit code 7", got)
	}
}
