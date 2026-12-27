package persistenthost

import (
	"bytes"
	"context"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/agentexit"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/observe/helpererrors"
)

func TestRunCommandLeavesAHelperRecordForTheDaemon(t *testing.T) {
	dataDir := t.TempDir()
	if err := RunCommand(context.Background(), []string{"ses_1", dataDir, "relative/workdir", "--", "agent"}); err == nil {
		t.Fatal("RunCommand succeeded with a relative workdir")
	}
	var got []helpererrors.Record
	helpererrors.Drain(dataDir, time.Now(), func(rec helpererrors.Record) { got = append(got, rec) })
	if len(got) != 1 || got[0].Process != helpererrors.ProcessChatHost || got[0].Kind != helpererrors.KindExit {
		t.Fatalf("records = %+v, want one chat host exit", got)
	}
}

func TestRunCommandDoesNotRecordUsageErrors(t *testing.T) {
	dataDir := t.TempDir()
	if err := RunCommand(context.Background(), []string{"ses_1", dataDir}); err == nil {
		t.Fatal("RunCommand accepted incomplete args")
	}
	helpererrors.Drain(dataDir, time.Now(), func(rec helpererrors.Record) { t.Fatalf("unexpected record %+v", rec) })
}

func TestRunCommandReportsOnlyAProviderThatEndedByItself(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("uses sh")
	}
	t.Setenv("AO_RUN_FILE", filepath.Join(t.TempDir(), "no-daemon.json"))
	run := func(script string, whileRunning func(dataDir string)) []agentexit.Report {
		t.Helper()
		dataDir, workdir := t.TempDir(), t.TempDir()
		done := make(chan struct{})
		go func() {
			defer close(done)
			_ = RunCommand(context.Background(), []string{"ses_1", dataDir, workdir, "--", "/bin/sh", "-c", script})
		}()
		whileRunning(dataDir)
		<-done
		var got []agentexit.Report
		agentexit.Drain(dataDir, time.Now(), func(r agentexit.Report) { got = append(got, r) })
		return got
	}

	crashed := run("echo 'ENOSPC: no space left on device' >&2; exit 7", func(string) {})
	if len(crashed) != 1 || crashed[0].SessionID != "ses_1" || crashed[0].ExitCode != 7 || !strings.Contains(crashed[0].Output, "ENOSPC") {
		t.Fatalf("reports = %+v, want the crash and what it said", crashed)
	}
	if held := run("echo ENOSPC >&2; sleep 4 >&- & exit 7", func(string) {}); len(held) != 1 || held[0].ExitCode != 7 {
		t.Fatalf("reports = %+v, want the crash though a child of it holds its error output", held)
	}
	if clean := run("exit 0", func(string) {}); len(clean) != 0 {
		t.Fatalf("reports = %+v after a clean end", clean)
	}
	if killed := run("exec >&-; echo ENOSPC >&2; exec sleep 60", func(string) {}); len(killed) != 0 {
		t.Fatalf("reports = %+v for a provider the host had to kill", killed)
	}
	stopped := run("cat >/dev/null; echo ENOSPC >&2; exit 7", func(dataDir string) {
		deadline := time.Now().Add(5 * time.Second)
		for {
			if _, err := readDescriptor(dataDir, "ses_1"); err == nil || time.Now().After(deadline) {
				break
			}
			time.Sleep(5 * time.Millisecond)
		}
		if err := Shutdown(context.Background(), dataDir, "ses_1"); err != nil {
			t.Error(err)
		}
	})
	if len(stopped) != 0 {
		t.Fatalf("reports = %+v for a provider the daemon stopped", stopped)
	}
}

func TestHostReportsAnAgentItCouldNotJournal(t *testing.T) {
	limit := maxACPJournalBytes
	maxACPJournalBytes = 0
	t.Cleanup(func() { maxACPJournalBytes = limit })

	t.Run("own host", func(t *testing.T) {
		reports := make(chan agentexit.Report, 4)
		cfg := Config{
			SessionID: "ses_1", DataDir: t.TempDir(), Workdir: t.TempDir(), Protocol: ProtocolACP,
			Env:            append(os.Environ(), "AO_CHAT_HOST_PROVIDER_HELPER=1", "AO_CHAT_HOST_ACP_HELPER=1"),
			Argv:           []string{os.Args[0], "-test.run=TestProviderHelper"},
			providerExited: func(r agentexit.Report) { reports <- r },
		}
		done := make(chan error, 1)
		go func() { done <- Run(context.Background(), cfg) }()
		client, err := attach(context.Background(), awaitDescriptor(t, cfg.DataDir, cfg.SessionID), false)
		if err != nil {
			t.Fatal(err)
		}
		sendFrame(t, client, `{"jsonrpc":"2.0","id":1,"method":"session/prompt","params":{"sessionId":"acp-session-live","prompt":[]}}`)
		if err := <-done; !errors.Is(err, errACPJournalFull) {
			t.Fatalf("Run = %v", err)
		}
		if got := <-reports; got.SessionID != "ses_1" || !strings.Contains(got.Output, "journal is full") || len(reports) != 0 {
			t.Fatalf("report = %+v and %d more", got, len(reports))
		}
	})
	t.Run("shared host", func(t *testing.T) {
		pool := newShutdownTestPool(t.Context(), t, protocolClaudePool, &bufferCloser{})
		reports := make(chan agentexit.Report, 4)
		pool.failed = func(r agentexit.Report) { reports <- r }
		s := pool.sessions[awaitDescriptor(t, pool.dir, "blocked").Token]
		s.host.mu.Lock()
		s.host.acp.state.ActivePrompt = true
		s.host.mu.Unlock()
		pool.dispatch([]byte(fmt.Sprintf(`{"channel":%d,"frame":{"jsonrpc":"2.0","method":"session/update","params":{}}}`, s.channel)))
		if got := <-reports; got.SessionID != "blocked" || !strings.Contains(got.Output, "journal is full") {
			t.Fatalf("report = %+v", got)
		}
	})
}

type bufferCloser struct{ bytes.Buffer }

func (*bufferCloser) Close() error { return nil }
