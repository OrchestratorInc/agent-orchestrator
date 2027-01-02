package session

import (
	"context"
	"errors"
	"log/slog"
	"strings"
	"sync"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/hostcall"
)

func liveProject() []domain.Session {
	session := func(id, name string, kind domain.SessionKind) domain.Session {
		return domain.Session{SessionRecord: domain.SessionRecord{ID: domain.SessionID(id), DisplayName: name, Kind: kind}}
	}
	return []domain.Session{session("web-1", "Heron", domain.KindWorker), session("web-orchestrator", "Orchestrator", domain.KindOrchestrator), session("web-2", "Kestrel", domain.KindWorker)}
}

func (f *moveFixture) moveProject() ProjectMoveStatus {
	run := &projectMoveRun{status: ProjectMoveStatus{State: "moving"}}
	in := ProjectMoveRequest{Destination: hostcall.Host{HostID: "host-b", Label: "MacBook B", URL: f.server.URL, Token: "tok"}, ProjectID: "web-b"}
	runProjectMove(context.Background(), f, f, slog.New(slog.DiscardHandler), &sync.Map{}, "web", in, run)
	return run.get()
}

func TestProjectMoveTakesTheOrchestratorFirstAndStopsAtTheFirstSessionThatStays(t *testing.T) {
	f := newMoveFixture(t)
	f.live, f.failOn, f.intake = liveProject(), "web-1", domain.TrackerIntakeConfig{Enabled: true}
	st := f.moveProject()

	if want := "here enabled=false|move web-orchestrator|move web-1|cancel|resume|here enabled=true"; strings.Join(f.calls, "|") != want {
		t.Fatalf("calls = %q, want %q", f.calls, want)
	}
	if st.State != "failed" || st.Moved != 1 || !strings.HasPrefix(st.Error, `Moved 1 of 3, then stopped: "Heron" did not move: Claude Code isn't signed in on MacBook B.`) {
		t.Fatalf("status = %+v", st)
	}
}

func TestProjectMoveSkipsWorkersAlreadyInCloud(t *testing.T) {
	f := newMoveFixture(t)
	f.live = liveProject()
	f.live[0].MovedTo = &domain.SessionMove{MoveID: "cloud-move"}
	st := f.moveProject()
	if st.State != "done" || st.Total != 2 || st.Moved != 2 || len(f.live) != 1 || f.live[0].ID != "web-1" {
		t.Fatalf("status = %+v, calls = %v", st, f.calls)
	}
}

func TestProjectMoveTakesAWorkerThatStartedMeanwhileThenHandsIntakeOver(t *testing.T) {
	f := newMoveFixture(t)
	f.live, f.intake = liveProject(), domain.TrackerIntakeConfig{Enabled: true}
	f.joins = &domain.Session{SessionRecord: domain.SessionRecord{ID: "web-3", DisplayName: "Plover", Kind: domain.KindWorker}}
	st := f.moveProject()

	if want := "here enabled=false|move web-orchestrator|move web-1|move web-2|move web-3|here enabled=false"; strings.Join(f.calls, "|") != want {
		t.Fatalf("calls = %q, want %q", f.calls, want)
	}
	if st.State != "done" || st.Moved != 4 || st.Intake != "moved" || !strings.Contains(f.there, `"enabled":true`) {
		t.Fatalf("status = %+v, intake there %s", st, f.there)
	}
}

func TestProjectMoveMovesNothingWhenIntakeCannotBeTurnedOffHere(t *testing.T) {
	f := newMoveFixture(t)
	f.live, f.intake, f.intakeErr = liveProject(), domain.TrackerIntakeConfig{Enabled: true}, errors.New("database is locked")
	st := f.moveProject()

	if st.State != "failed" || st.Code != "INTAKE_NOT_PAUSED" || strings.Join(f.calls, "|") != "here enabled=false" {
		t.Fatalf("status = %+v, calls = %q", st, f.calls)
	}
}

func TestProjectMoveRunsIntakeHereAgainOnlyWhenItIsKnownToBeOffThere(t *testing.T) {
	for _, put := range []string{"refused", "lost"} {
		t.Run(put, func(t *testing.T) {
			f := newMoveFixture(t)
			f.live, f.intake, f.putThere = liveProject(), domain.TrackerIntakeConfig{Enabled: true}, put
			st := f.moveProject()

			// A lost answer to a write that landed leaves intake on there only.
			if st.State != "done" || (st.Intake == "moved") != (put == "lost") || f.intake.Enabled != (put == "refused") || f.intake.MoveHostID != "" {
				t.Fatalf("status = %+v, intake here enabled=%v", st, f.intake.Enabled)
			}
		})
	}
}

func TestProjectMoveRecoversIntakeAfterRestart(t *testing.T) {
	f := newMoveFixture(t)
	f.intake = domain.TrackerIntakeConfig{MoveHostID: "host-b", MoveProjectID: "other", Label: "ready"}
	if st := f.moveProject(); st.Code != "INTAKE_MOVE_PENDING" || len(f.calls) != 0 || f.there != "" {
		t.Fatalf("different target: %+v, calls %v, intake %s", st, f.calls, f.there)
	}
	f.intake.MoveProjectID = "web-b"
	st := f.moveProject()
	if st.Intake != "moved" || f.intake.Enabled || f.intake.MoveHostID != "" || !strings.Contains(f.there, `"label":"ready"`) || strings.Contains(f.there, "moveHostId") {
		t.Fatalf("status = %+v, source %+v, destination %s", st, f.intake, f.there)
	}
}
