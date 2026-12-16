package agent

import (
	"context"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/binaryutil"
	agentregistry "github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/registry"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// A routine re-check reuses a version probe kept for an unchanged binary, but
// "Check again" (Force) and an install (installation invalidation) run it
// again: the user asked for a fresh answer.
func TestExplicitReadinessChecksRunRememberedVersionProbesAgain(t *testing.T) {
	binary := filepath.Join(t.TempDir(), "agent")
	if err := os.WriteFile(binary, []byte("#!/bin/sh\necho 1.0.0\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	var probes atomic.Int32
	var discoveryTimesOut atomic.Bool
	var adapterUnavailable atomic.Bool
	agent := &readinessTestAgent{
		resolve: func(ctx context.Context) (string, error) {
			if discoveryTimesOut.Load() {
				return "", context.DeadlineExceeded
			}
			return binaryutil.RememberProbe(ctx, "readiness test --version", binary, func() (string, error) {
				probes.Add(1)
				return binary, nil
			})
		},
		auth: func(context.Context) (ports.AgentAuthStatus, error) { return ports.AgentAuthStatusAuthorized, nil },
	}
	var clockMu sync.Mutex
	now := time.Date(2026, 12, 6, 12, 0, 0, 0, time.UTC)
	advance := func() {
		clockMu.Lock()
		now = now.Add(time.Minute) // past the 30 s launch cache
		clockMu.Unlock()
	}
	agents := []agentregistry.HarnessAgent{readinessHarness("codex", "Codex", agent)}
	coordinator := newReadinessCoordinator(readinessCoordinatorConfig{
		Agents: agents,
		Factory: func() []agentregistry.HarnessAgent {
			if adapterUnavailable.Load() {
				return nil
			}
			return agents
		},
		Context: t.Context(),
		Now: func() time.Time {
			clockMu.Lock()
			defer clockMu.Unlock()
			return now
		},
	})
	ensure := func(step string, want int32) {
		t.Helper()
		if _, err := coordinator.Ensure(context.Background(), []string{"codex"}, domain.AgentReadinessPurposeLaunch); err != nil {
			t.Fatal(err)
		}
		if got := probes.Load(); got != want {
			t.Fatalf("%s: version probe ran %d times, want %d", step, got, want)
		}
	}

	ensure("first check", 1)
	advance()
	ensure("routine re-check of an unchanged binary", 1)

	if _, err := coordinator.Force(context.Background(), []string{"codex"}, domain.AgentReadinessPurposeLaunch); err != nil {
		t.Fatal(err)
	}
	if got := probes.Load(); got != 2 {
		t.Fatalf("Check again: version probe ran %d times, want 2", got)
	}

	advance()
	ensure("routine re-check after Check again", 2)

	coordinator.Invalidate("codex", readinessInvalidateInstallation)
	ensure("check after an install", 3)
	advance()
	ensure("routine re-check after the install", 3)

	coordinator.Invalidate("codex", readinessInvalidateInstallation)
	adapterUnavailable.Store(true)
	ensure("adapter unavailable before probing", 3)
	adapterUnavailable.Store(false)
	advance()
	discoveryTimesOut.Store(true)
	ensure("discovery times out before probing", 3)
	discoveryTimesOut.Store(false)
	advance()
	ensure("retry still probes after pre-probe failures", 4)
	advance()
	ensure("routine re-check after recovery reuses the fresh probe", 4)
}
