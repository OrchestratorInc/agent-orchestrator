package agyacp

import (
	"bytes"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	acpsdk "github.com/coder/acp-go-sdk"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	acpdriver "github.com/OrchestratorInc/agent-orchestrator/backend/pkg/chatdriver/acp"
)

func TestPromptErrorTrackerFreshDiskFullCrossPlatform(t *testing.T) {
	cases := []struct {
		name string
		line string
	}{
		{"posix no space left", "write /home/user/.gemini/state: no space left on device"},
		{"posix ENOSPC", "fsync failed: ENOSPC"},
		{"posix quota exceeded", "write failed: disk quota exceeded"},
		{"posix EDQUOT", "flush failed: EDQUOT"},
		{"windows wording", "write C:\\tmp\\state: There is not enough space on the disk."},
		{"windows ERROR_DISK_FULL", "ERROR_DISK_FULL writing transcript"},
		{"windows HRESULT", "IO error 0x80070070 while saving"},
		{"windows code 112", "win32 error 112: disk full"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			logPath := filepath.Join(t.TempDir(), rollbackLogName)
			if err := os.WriteFile(logPath, []byte("started ok\n"), 0o600); err != nil {
				t.Fatal(err)
			}
			tracker := newPromptErrorTracker(logPath)
			tracker.PromptStarted()
			f, err := os.OpenFile(logPath, os.O_APPEND|os.O_WRONLY, 0o600)
			if err != nil {
				t.Fatal(err)
			}
			if _, err := f.WriteString(tc.line + "\n"); err != nil {
				_ = f.Close()
				t.Fatal(err)
			}
			_ = f.Close()

			orig := errors.New("unexpected EOF")
			got := tracker.PromptFailed(orig, false)
			if got == nil {
				t.Fatal("PromptFailed = nil, want disk-full error")
			}
			if got.Error() != diskFullMessage {
				t.Fatalf("message = %q, want %q", got.Error(), diskFullMessage)
			}
			if strings.Contains(got.Error(), logPath) || strings.Contains(got.Error(), tc.line) {
				t.Fatalf("message leaked log path or content: %q", got.Error())
			}
			if !errors.Is(got, orig) {
				t.Fatalf("PromptFailed did not wrap original error")
			}
		})
	}
}

func TestPromptErrorTrackerIgnoresStaleDiagnostics(t *testing.T) {
	t.Run("from earlier prompt in same launch", func(t *testing.T) {
		logPath := filepath.Join(t.TempDir(), rollbackLogName)
		if err := os.WriteFile(logPath, []byte("previous turn: no space left on device\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		tracker := newPromptErrorTracker(logPath)
		tracker.PromptStarted()
		f, err := os.OpenFile(logPath, os.O_APPEND|os.O_WRONLY, 0o600)
		if err != nil {
			t.Fatal(err)
		}
		_, _ = f.WriteString("connection reset by peer\n")
		_ = f.Close()

		if got := tracker.PromptFailed(errors.New("unexpected EOF"), false); got != nil {
			t.Fatalf("PromptFailed = %v, want nil for stale diagnostic", got)
		}
	})

	t.Run("stale log marker present", func(t *testing.T) {
		logPath := filepath.Join(t.TempDir(), rollbackLogName)
		if err := os.WriteFile(logPath, []byte("no space left on device\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(logPath+staleLogSuffix, nil, 0o600); err != nil {
			t.Fatal(err)
		}
		tracker := newPromptErrorTracker(logPath)
		tracker.PromptStarted()
		if got := tracker.PromptFailed(errors.New("unexpected EOF"), false); got != nil {
			t.Fatalf("PromptFailed = %v, want nil when stale marker exists", got)
		}
	})
}

func TestPromptErrorTrackerBoundedTailAndUsageLimitPrecedence(t *testing.T) {
	logPath := filepath.Join(t.TempDir(), rollbackLogName)
	tracker := newPromptErrorTracker(logPath)
	tracker.PromptStarted()

	var buf bytes.Buffer
	buf.WriteString("no space left on device\n")
	buf.Write(bytes.Repeat([]byte("x"), maxDiskFullTailBytes+128))
	if err := os.WriteFile(logPath, buf.Bytes(), 0o600); err != nil {
		t.Fatal(err)
	}
	if got := tracker.PromptFailed(errors.New("unexpected EOF"), false); got != nil {
		t.Fatalf("PromptFailed = %v, want nil when match is outside bounded tail", got)
	}

	usageErr := &acpsdk.RequestError{Code: -32603, Message: "You have exhausted your quota on this model."}
	buf.WriteString("\nENOSPC\n")
	if err := os.WriteFile(logPath, buf.Bytes(), 0o600); err != nil {
		t.Fatal(err)
	}
	got := tracker.PromptFailed(usageErr, false)
	if got == nil || got.Error() != usageErr.Message {
		t.Fatalf("usage limit = %v, want %q", got, usageErr.Message)
	}
}

func TestResolveLaunchLogPathReattachedAndExplicitEmpty(t *testing.T) {
	dataDir := t.TempDir()
	cfg := acpdriver.LaunchConfig{DataDir: dataDir, SessionID: domain.SessionID("sess-1")}
	logPath := rollbackLogPath(cfg)
	if err := os.MkdirAll(filepath.Dir(logPath), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(logPath, []byte("started\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	var launchLogs sync.Map
	if got := resolveLaunchLogPath(&launchLogs, cfg); got != logPath {
		t.Fatalf("reattached log path = %q, want %q", got, logPath)
	}

	launchLogs.Store(cfg.SessionID, "")
	if got := resolveLaunchLogPath(&launchLogs, cfg); got != "" {
		t.Fatalf("explicit non-CLI launch log path = %q, want empty", got)
	}
}

func TestCompileDiskFullPatternRejectsUnixErrno112AndBareProse(t *testing.T) {
	linux := compileDiskFullPattern("linux")
	for _, line := range []string{
		"Host is down (os error 112)",
		"[Errno 112] Host is down",
		"user asked why the disk full alert fired",
	} {
		if linux.MatchString(line) {
			t.Fatalf("linux pattern unexpectedly matched %q", line)
		}
	}
	win := compileDiskFullPattern("windows")
	for _, line := range []string{
		"write failed (os error 112)",
		"[Errno 112] not enough space",
		"win32 error 112",
		"ERROR_DISK_FULL",
		"0x80070070",
	} {
		if !win.MatchString(line) {
			t.Fatalf("windows pattern did not match %q", line)
		}
	}
}
