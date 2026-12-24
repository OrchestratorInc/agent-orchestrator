package sessionmanager

import (
	"context"
	"os"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

func (f *fakeStore) ProjectLinks(context.Context) ([]domain.ProjectLink, error) {
	return f.links, nil
}

// linkedIdleWorker is an idle worker of a project linked to Cloud, whose agent
// was running when this computer went off.
func linkedIdleWorker(t *testing.T) (*Manager, *fakeStore) {
	t.Helper()
	m, st, _ := crashedResumeManager(t, func(rec *domain.SessionRecord) {
		rec.Kind, rec.Activity = domain.KindWorker, domain.Activity{State: domain.ActivityIdle}
	})
	st.links = []domain.ProjectLink{{ProjectID: st.sessions["mer-1"].ProjectID}}
	return m, st
}

func TestAMessageStartsAnAgentThatStoppedWithTheComputer(t *testing.T) {
	for name, stop := range map[string]func(*Manager, *fakeStore) error{
		"crash": func(m *Manager, st *fakeStore) error {
			err := m.NoteInterruptedWork(ctx)
			agentsFoundGone(st)
			return err
		},
		"two restarts": func(m *Manager, st *fakeStore) error {
			err := m.NoteInterruptedWork(ctx)
			agentsFoundGone(st)
			return errors.Join(err, m.StopAgentsForQuit(ctx), m.NoteInterruptedWork(ctx))
		},
		"quit": func(m *Manager, _ *fakeStore) error { return m.StopAgentsForQuit(ctx) },
	} {
		t.Run(name, func(t *testing.T) {
			m, st := linkedIdleWorker(t)
			if err := stop(m, st); err != nil {
				t.Fatal(err)
			}
			if err := m.ResumeAfterQuit(ctx); err != nil {
				t.Fatal(err)
			}
			if state := st.sessions["mer-1"].Activity.State; state != domain.ActivityExited {
				t.Fatalf("an idle worker is %q without a message", state)
			}
			if err := m.StartForMessage(ctx, "mer-1"); err != nil {
				t.Fatal(err)
			}
			if state := st.sessions["mer-1"].Activity.State; state != domain.ActivityIdle {
				t.Fatalf("the agent is %q after the message", state)
			}
			agentsFoundGone(st)
			if err := m.StartForMessage(ctx, "mer-1"); !errors.Is(err, ErrAgentExited) {
				t.Fatalf("an agent that exited after it ran again was started: %v", err)
			}
		})
	}
}

func TestAMessageLeavesTheseAgentsStopped(t *testing.T) {
	for name, stop := range map[string]func(*Manager, *fakeStore) error{
		"a person stopped it": func(m *Manager, st *fakeStore) error {
			_, err := m.ExitAgent(ctx, "mer-1")
			return errors.Join(err, m.StopAgentsForQuit(ctx), m.NoteInterruptedWork(ctx))
		},
		"a person stopped it after a crash": func(m *Manager, st *fakeStore) error {
			err := m.NoteInterruptedWork(ctx)
			_, exitErr := m.ExitAgent(ctx, "mer-1")
			return errors.Join(err, exitErr)
		},
		"the project is not linked": func(m *Manager, st *fakeStore) error {
			st.links = []domain.ProjectLink{{ProjectID: "another"}}
			err := m.NoteInterruptedWork(ctx)
			agentsFoundGone(st)
			return err
		},
	} {
		t.Run(name, func(t *testing.T) {
			m, st := linkedIdleWorker(t)
			if err := stop(m, st); err != nil {
				t.Fatal(err)
			}
			if err := m.StartForMessage(ctx, "mer-1"); !errors.Is(err, ErrAgentExited) {
				t.Fatalf("StartForMessage: %v, want ErrAgentExited", err)
			}
			if _, err := os.Stat(m.startForMessagePath("mer-1")); !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("marker kept: %v", err)
			}
		})
	}
}

func TestAMessageDoesNotEndAPendingMove(t *testing.T) {
	m, st := linkedIdleWorker(t)
	if err := m.NoteInterruptedWork(ctx); err != nil {
		t.Fatal(err)
	}
	agentsFoundGone(st)
	rec := st.sessions["mer-1"]
	rec.MoveStarted = "m-1"
	st.sessions["mer-1"] = rec
	if err := m.StartForMessage(ctx, "mer-1"); !errors.Is(err, ErrOperationInProgress) || st.sessions["mer-1"].MoveStarted != "m-1" {
		t.Fatalf("StartForMessage: %v, move %q", err, st.sessions["mer-1"].MoveStarted)
	}
}

func TestAMessageDoesNotStartAFreshConversation(t *testing.T) {
	m, st, rt, _ := interactiveManager(t, false, &interactiveTestAgent{preflight: ports.ErrNativeHistoryUnavailable})
	m.dataDir = t.TempDir()
	rec := st.sessions["mer-1"]
	rec.Metadata.AgentSessionID, rec.Metadata.AgentSessionIDLaunchID = "", ""
	st.sessions[rec.ID] = rec
	rec.Activity.State = domain.ActivityIdle
	if err := m.noteStartForMessage(rec); err != nil {
		t.Fatal(err)
	}
	if err := m.StartForMessage(ctx, "mer-1"); !errors.Is(err, ErrAgentExited) || rt.created != 0 {
		t.Fatalf("StartForMessage: %v, %d started", err, rt.created)
	}
}
