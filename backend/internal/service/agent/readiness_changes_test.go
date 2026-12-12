package agent

import (
	"context"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/authprobe"
	agentregistry "github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/registry"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// fileBackedAgent is installed while its binary exists and signed in while its
// credential file exists, the way most adapters decide.
func fileBackedAgent(t *testing.T, recordFile bool) (agent *readinessTestAgent, binary, credential string) {
	t.Helper()
	dir := t.TempDir()
	binary, credential = filepath.Join(dir, "agent"), filepath.Join(dir, "auth.json")
	for path, body := range map[string]string{binary: "#!/bin/sh\n", credential: `{"token":"lab"}`} {
		if err := os.WriteFile(path, []byte(body), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	agent = &readinessTestAgent{}
	agent.resolve = func(context.Context) (string, error) {
		if _, err := os.Stat(binary); err != nil {
			return "", ports.ErrAgentBinaryNotFound
		}
		return binary, nil
	}
	agent.auth = func(ctx context.Context) (ports.AgentAuthStatus, error) {
		if !fileExists(credential) {
			return ports.AgentAuthStatusUnauthorized, nil
		}
		if recordFile {
			ports.RecordAuthEvidence(ctx, authprobe.FileSource(credential))
		}
		return ports.AgentAuthStatusConfigured, nil
	}
	return agent, binary, credential
}

func fileExists(path string) bool {
	_, err := os.Stat(path)
	return err == nil
}

func changesTestCoordinator(t *testing.T, agent ports.Agent) (*readinessCoordinator, func(time.Duration)) {
	t.Helper()
	var mu sync.Mutex
	now := time.Date(2026, 12, 7, 12, 0, 0, 0, time.UTC)
	coordinator := newReadinessCoordinator(readinessCoordinatorConfig{
		Agents:  []agentregistry.HarnessAgent{readinessHarness("codex", "Codex", agent)},
		Context: t.Context(),
		Now: func() time.Time {
			mu.Lock()
			defer mu.Unlock()
			return now
		},
	})
	return coordinator, func(d time.Duration) {
		mu.Lock()
		now = now.Add(d)
		mu.Unlock()
	}
}

func TestEnsureIfChangedRechecksOnlyAgentsWhoseFilesChanged(t *testing.T) {
	agent, binary, credential := fileBackedAgent(t, true)
	coordinator, advance := changesTestCoordinator(t, agent)
	ctx := context.Background()
	calls := func() (int32, int32) { return agent.resolveCalls.Load(), agent.authCalls.Load() }
	ifChanged := func(step string) domain.AgentReadinessSnapshot {
		t.Helper()
		got, err := coordinator.EnsureIfChanged(ctx, []string{"codex"}, domain.AgentReadinessPurposeDisplay)
		if err != nil || len(got) != 1 {
			t.Fatalf("%s: EnsureIfChanged = %v, %v", step, got, err)
		}
		return got[0]
	}

	if _, err := coordinator.Ensure(ctx, []string{"codex"}, domain.AgentReadinessPurposeDisplay); err != nil {
		t.Fatal(err)
	}
	resolves, auths := calls()

	ifChanged("nothing changed")
	advance(time.Hour) // far past the display cache: unchanged files still need no check
	if got := ifChanged("nothing changed, cache expired"); got.Authentication.State != domain.AgentAuthenticationConfigured {
		t.Fatalf("unchanged agent = %s, want configured", got.Authentication.State)
	}
	if r, a := calls(); r != resolves || a != auths {
		t.Fatalf("unchanged files ran checks: resolve %d→%d, auth %d→%d", resolves, r, auths, a)
	}

	// Signed out outside AO: the credential file is gone.
	if err := os.Remove(credential); err != nil {
		t.Fatal(err)
	}
	if got := ifChanged("signed out"); got.Authentication.State != domain.AgentAuthenticationUnauthorized {
		t.Fatalf("after sign-out = %s, want unauthorized", got.Authentication.State)
	}
	if _, a := calls(); a != auths+1 {
		t.Fatalf("sign-out: auth checks = %d, want %d", a, auths+1)
	}

	// Uninstalled outside AO: the binary is gone.
	if err := os.Remove(binary); err != nil {
		t.Fatal(err)
	}
	if got := ifChanged("uninstalled"); got.Installation.State != domain.AgentInstallationNotInstalled {
		t.Fatalf("after uninstall = %s, want not installed", got.Installation.State)
	}
}

func TestEnsureIfChangedLeavesSignInsWithoutAFileToCallersOtherRules(t *testing.T) {
	agent, _, credential := fileBackedAgent(t, false) // e.g. a keychain or command sign-in
	coordinator, _ := changesTestCoordinator(t, agent)
	ctx := context.Background()
	if _, err := coordinator.Ensure(ctx, []string{"codex"}, domain.AgentReadinessPurposeDisplay); err != nil {
		t.Fatal(err)
	}
	auths := agent.authCalls.Load()
	if err := os.Remove(credential); err != nil {
		t.Fatal(err)
	}
	if _, err := coordinator.EnsureIfChanged(ctx, []string{"codex"}, domain.AgentReadinessPurposeDisplay); err != nil {
		t.Fatal(err)
	}
	if got := agent.authCalls.Load(); got != auths {
		t.Fatalf("a sign-in with no recorded file was re-checked: auth checks %d→%d", auths, got)
	}
}

func TestEnsureIfChangedRejectsAnInvalidPurposeAndUnknownAgents(t *testing.T) {
	agent, _, _ := fileBackedAgent(t, true)
	coordinator, _ := changesTestCoordinator(t, agent)
	if _, err := coordinator.EnsureIfChanged(context.Background(), []string{"codex"}, "sometime"); err == nil {
		t.Fatal("invalid purpose accepted")
	}
	if _, err := coordinator.EnsureIfChanged(context.Background(), []string{"nope"}, domain.AgentReadinessPurposeDisplay); err == nil {
		t.Fatal("unknown agent accepted")
	}
	if got := agent.resolveCalls.Load() + agent.authCalls.Load(); got != 0 {
		t.Fatalf("rejected requests ran %d checks", got)
	}
}

func TestFileChangesShowInsideTheCacheAndAfterASignOut(t *testing.T) {
	agent, binary, credential := fileBackedAgent(t, true)
	coordinator, _ := changesTestCoordinator(t, agent)
	ctx := context.Background()
	ensure := func(step string) domain.AgentReadinessSnapshot {
		t.Helper()
		got, err := coordinator.Ensure(ctx, []string{"codex"}, domain.AgentReadinessPurposeDisplay)
		if err != nil || len(got) != 1 {
			t.Fatalf("%s: Ensure = %v, %v", step, got, err)
		}
		return got[0]
	}
	write := func(path, body string) {
		t.Helper()
		if err := os.WriteFile(path, []byte(body), 0o755); err != nil {
			t.Fatal(err)
		}
	}

	ensure("first check")
	auths := agent.authCalls.Load()
	ensure("inside the cache, nothing changed")
	if got := agent.authCalls.Load(); got != auths {
		t.Fatalf("unchanged agent re-checked inside the cache: %d→%d", auths, got)
	}

	// A sign-out inside the 5-minute cache still shows on the next ensure.
	if err := os.Remove(credential); err != nil {
		t.Fatal(err)
	}
	if got := ensure("signed out inside the cache"); got.Authentication.State != domain.AgentAuthenticationUnauthorized {
		t.Fatalf("after sign-out = %s, want unauthorized", got.Authentication.State)
	}

	// Signing in again at the same path is a change too.
	write(credential, `{"token":"again"}`)
	if got := ensure("signed in again"); got.Authentication.State != domain.AgentAuthenticationConfigured {
		t.Fatalf("after signing in again = %s, want configured", got.Authentication.State)
	}

	// So are an uninstall and a reinstall of the binary.
	if err := os.Remove(binary); err != nil {
		t.Fatal(err)
	}
	if got := ensure("uninstalled"); got.Installation.State != domain.AgentInstallationNotInstalled {
		t.Fatalf("after uninstall = %s, want not installed", got.Installation.State)
	}
	write(binary, "#!/bin/sh\n")
	if got := ensure("reinstalled"); got.Installation.State != domain.AgentInstallationInstalled {
		t.Fatalf("after reinstall = %s, want installed", got.Installation.State)
	}
}
