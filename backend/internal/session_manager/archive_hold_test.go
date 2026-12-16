package sessionmanager

import (
	"context"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

type settledChat struct {
	ChatLauncher
	settled bool
}

func (c settledChat) ChatSettled(context.Context, domain.SessionID) (bool, error) {
	return c.settled, nil
}

type subagentStore struct {
	*fakeStore
	awaits bool
}

func (s subagentStore) AwaitsSubagents(context.Context, domain.SessionID) (bool, error) {
	return s.awaits, nil
}

func TestHoldsArchiveWhileTheSessionStillWorks(t *testing.T) {
	for name, tc := range map[string]struct {
		settled, awaits, program, want bool
	}{
		"nothing left":       {settled: true},
		"chat not settled":   {want: true},
		"subagent at work":   {settled: true, awaits: true, want: true},
		"program in a shell": {settled: true, program: true, want: true},
	} {
		t.Run(name, func(t *testing.T) {
			m, st, _, _ := newManager()
			st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", ProjectID: "mer", Kind: domain.KindWorker, Mode: domain.SessionModeChat, Activity: domain.Activity{State: domain.ActivityIdle}}
			m.store = subagentStore{st, tc.awaits}
			m.chat = settledChat{settled: tc.settled}
			m.SetShellTerminalCloser(&fakeShellTerminalCloser{running: tc.program})
			if got := m.HoldsArchive(context.Background(), "mer-1"); got != tc.want {
				t.Fatalf("held = %v, want %v", got, tc.want)
			}
		})
	}
}
