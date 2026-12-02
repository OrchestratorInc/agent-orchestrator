//go:build !windows

package persistenthost

import (
	"context"
	"os/exec"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/pkg/errid"
)

// An agent that ends before AO connects is a failed start, named by how it
// ended.
func TestRunRecordsHowTheAgentEndedBeforeAOConnected(t *testing.T) {
	for name, tc := range map[string]struct {
		script string
		want   errid.ID
	}{
		"failure status": {"exit 3", errid.ChatdriverPersistenthostProviderStartupExitExitedNonZero},
		"killed":         {"kill -KILL $$", errid.ChatdriverPersistenthostProviderStartupExitKilled},
		"success status": {"exit 0", errid.ChatdriverPersistenthostProviderStartupExitAgentExited},
	} {
		t.Run(name, func(t *testing.T) {
			cfg := Config{SessionID: "s1", DataDir: t.TempDir(), Workdir: t.TempDir(), Argv: []string{"sh", "-c", tc.script}}
			_ = Run(context.Background(), cfg)
			if id, ok := takeStartFailure(cfg.DataDir, cfg.SessionID); !ok || id != tc.want {
				t.Fatalf("recorded = %q %v, want %s", id, ok, tc.want)
			}
		})
	}
}

// How a launched host ended, from real exit statuses.
func TestHostEndCauseReadsRealExitStatuses(t *testing.T) {
	run := func(script string) error { return exec.Command("sh", "-c", script).Run() }
	for name, tc := range map[string]struct {
		exited bool
		err    error
		want   errid.Cause
	}{
		"still running":  {false, nil, errid.ChatdriverPersistenthostCauseHostStillStarting},
		"success status": {true, nil, errid.ChatdriverPersistenthostCauseHostExited},
		"failure status": {true, run("exit 1"), errid.CauseExitedNonZero},
		"killed":         {true, run("kill -KILL $$"), errid.CauseKilled},
	} {
		if got := hostEndCause(tc.exited, tc.err); got != tc.want {
			t.Errorf("%s: hostEndCause = %d, want %d", name, got, tc.want)
		}
	}
}
