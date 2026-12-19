package sessionmanager

import (
	"context"
	"fmt"
	"sync"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/chatdriver/persistenthost"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

// relaunchLauncher fails the startup reconnect with err and accepts the full
// start that follows it.
type relaunchLauncher struct {
	recordingLauncher
	mu     sync.Mutex
	err    error
	checks []ChatStart
}

func (l *relaunchLauncher) StartChat(_ context.Context, cfg ChatStart) (ChatStarted, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.checks = append(l.checks, cfg)
	if cfg.ReconnectOnly {
		return ChatStarted{}, l.err
	}
	return ChatStarted{ProviderConversationID: "thread-1"}, nil
}

func (l *relaunchLauncher) fullStarts() int {
	l.mu.Lock()
	defer l.mu.Unlock()
	n := 0
	for _, check := range l.checks {
		if !check.ReconnectOnly {
			n++
		}
	}
	return n
}

// An orchestrator whose provider was launched for a configuration AO no longer
// gives it starts again at startup instead of waiting for the user to resume
// it. A worker in the same state stays stopped and resumable.
func TestStartupRelaunchesOrchestratorsWhoseLaunchChanged(t *testing.T) {
	for _, tc := range []struct {
		name     string
		kind     domain.SessionKind
		err      error
		relaunch bool
	}{
		{"incompatible host", domain.KindOrchestrator,
			fmt.Errorf("%w: persistent ACP host: %w", ports.ErrChatRecoveryInconclusive, persistenthost.ErrIncompatible), true},
		{"permissions fixed", domain.KindOrchestrator,
			fmt.Errorf("%w: %w", ports.ErrChatHostNotRunning, ports.ErrChatLaunchChanged), true},
		{"host gone", domain.KindOrchestrator, ports.ErrChatHostNotRunning, false},
		{"worker launch changed", domain.KindWorker,
			fmt.Errorf("%w: %w", ports.ErrChatHostNotRunning, ports.ErrChatLaunchChanged), false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			m, st, _, _ := newLifecycleManager()
			m.dataDir = t.TempDir()
			m.backgroundContext = context.Background()
			m.startupChatRetryDelays = nil
			launcher := &relaunchLauncher{err: tc.err}
			m.chat = launcher
			st.sessions["mer-orch"] = domain.SessionRecord{
				ID: "mer-orch", ProjectID: "mer", Kind: tc.kind, Harness: domain.HarnessClaudeCode, Mode: domain.SessionModeChat,
				Metadata: domain.SessionMetadata{WorkspacePath: "/ws/orch", Branch: "ao/orch/root", ProviderConversationID: "thread-1"},
				Activity: domain.Activity{State: domain.ActivityIdle},
			}
			if err := m.Reconcile(context.Background()); err != nil {
				t.Fatal(err)
			}
			deadline := time.Now().Add(5 * time.Second)
			for tc.relaunch && launcher.fullStarts() == 0 && time.Now().Before(deadline) {
				time.Sleep(20 * time.Millisecond)
			}
			if !tc.relaunch {
				time.Sleep(200 * time.Millisecond)
			}
			if got := launcher.fullStarts() > 0; got != tc.relaunch {
				t.Fatalf("relaunched = %v, want %v (starts %+v)", got, tc.relaunch, launcher.checks)
			}
		})
	}
}
