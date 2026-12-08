package task

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	chatsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/chat"
)

var t0 = time.Date(2026, 12, 7, 10, 0, 0, 0, time.UTC)

func at(minutes int) time.Time { return t0.Add(time.Duration(minutes) * time.Minute) }

type fakeTurn struct {
	domain.TaskTurn
	session domain.SessionID
	reply   string
	pending bool
	endedAt time.Time
	senders []domain.TaskTurnSender
}

type fakeStore struct {
	sessions          map[domain.SessionID]domain.SessionRecord
	accounts          map[domain.SessionID]*domain.ConversationAccount
	turns             []fakeTurn
	assignments       []domain.TaskAssignment
	reports           []domain.ReportRecord
	agents            fakeAgents
	beforeWorkerTurns func()
}

type fakeAgents map[domain.AgentHarness]ports.Agent

func (a fakeAgents) Agent(h domain.AgentHarness) (ports.Agent, bool) {
	agent, ok := a[h]
	return agent, ok
}

type promptReadyAgent struct{ ports.Agent }

func (promptReadyAgent) EmptyComposerProvesWaitingInputReady() bool { return true }

func newFake() *fakeStore {
	return &fakeStore{sessions: map[domain.SessionID]domain.SessionRecord{}}
}

func (f *fakeStore) session(id domain.SessionID, kind domain.SessionKind, mode domain.SessionMode) {
	f.sessions[id] = domain.SessionRecord{ID: id, Kind: kind, Mode: mode, ProjectID: "p", ProvisionState: domain.SessionProvisionReady}
}

func (f *fakeStore) turn(session domain.SessionID, id string, state domain.TurnState, minute int, opts ...func(*fakeTurn)) {
	t := fakeTurn{TaskTurn: domain.TaskTurn{ID: id, State: state, RequestedAt: at(minute)}, session: session}
	if state != domain.TurnStateQueued && state != domain.TurnStateCancelled {
		t.StartedAt = t.RequestedAt
	}
	for _, o := range opts {
		o(&t)
	}
	f.turns = append(f.turns, t)
}

func (f *fakeStore) end(id string, state domain.TurnState, text string) {
	for i := range f.turns {
		if f.turns[i].ID == id {
			f.turns[i].State, f.turns[i].reply = state, text
		}
	}
}

func reply(text string) func(*fakeTurn) { return func(t *fakeTurn) { t.reply = text } }
func pendingRequest() func(*fakeTurn)   { return func(t *fakeTurn) { t.pending = true } }
func retryOf(id string) func(*fakeTurn) { return func(t *fakeTurn) { t.RetryOf = id } }
func promotedTo(id string) func(*fakeTurn) {
	return func(t *fakeTurn) { t.PromotedTo = id }
}
func failedWith(msg, code string) func(*fakeTurn) {
	return func(t *fakeTurn) { t.ErrorMessage, t.FailureCode = msg, code }
}
func personMessage() func(*fakeTurn) {
	return func(t *fakeTurn) {
		t.senders = append(t.senders, domain.TaskTurnSender{TurnID: t.ID, Origin: domain.MessageOriginHuman, AuthoredByUser: true})
	}
}
func sentBy(id domain.SessionID) func(*fakeTurn) {
	return func(t *fakeTurn) {
		t.senders = append(t.senders, domain.TaskTurnSender{TurnID: t.ID, Origin: domain.MessageOriginAutomation, SenderSessionID: string(id)})
	}
}
func reportBatch() func(*fakeTurn) {
	return func(t *fakeTurn) {
		t.senders = append(t.senders, domain.TaskTurnSender{TurnID: t.ID, Origin: domain.MessageOriginAutomation, ClientMessageID: domain.ReportBatchKeyPrefix + t.ID})
	}
}

func (f *fakeStore) assign(parentTurn string, worker domain.SessionID, minute int) {
	f.assignments = append(f.assignments, domain.TaskAssignment{ParentTurnID: parentTurn, Worker: worker, Parent: "orch", AssignedAt: at(minute)})
}

func (f *fakeStore) report(id string, worker domain.SessionID, minute int, state domain.ReportDeliveryState, deliveredTo string) {
	f.reports = append(f.reports, domain.ReportRecord{ID: id, SessionID: worker, ProjectID: "p", CreatedAt: at(minute), DeliveryState: state, DeliveredTurnID: deliveredTo})
}

func (f *fakeStore) GetSession(_ context.Context, id domain.SessionID) (domain.SessionRecord, bool, error) {
	rec, ok := f.sessions[id]
	return rec, ok, nil
}

func (f *fakeStore) ConversationForSession(_ context.Context, id domain.SessionID) (domain.ConversationRecord, error) {
	if acc, ok := f.accounts[id]; ok {
		return domain.ConversationRecord{ID: "conv-" + string(id), Account: acc}, nil
	}
	for _, t := range f.turns {
		if t.session == id {
			return domain.ConversationRecord{ID: "conv-" + string(id)}, nil
		}
	}
	return domain.ConversationRecord{}, domain.ErrNoConversation
}

func (f *fakeStore) conv(id string) []fakeTurn {
	var out []fakeTurn
	for _, t := range f.turns {
		if "conv-"+string(t.session) == id {
			out = append(out, t)
		}
	}
	slices.SortStableFunc(out, func(a, b fakeTurn) int { return a.RequestedAt.Compare(b.RequestedAt) })
	return out
}

func (f *fakeStore) TaskTurnStart(_ context.Context, conv, turnID string) (domain.TaskTurn, bool, error) {
	for _, t := range f.conv(conv) {
		if t.ID == turnID {
			return domain.TaskTurn{ID: t.ID, RequestedAt: t.RequestedAt, PromotedTo: t.PromotedTo}, true, nil
		}
	}
	return domain.TaskTurn{}, false, nil
}

func (f *fakeStore) TaskTurnsOpenSince(_ context.Context, conv string, since time.Time) ([]domain.TaskTurn, error) {
	if f.beforeWorkerTurns != nil {
		f.beforeWorkerTurns()
	}
	var out []domain.TaskTurn
	for _, t := range f.conv(conv) {
		if !t.RequestedAt.Before(since) || !ended(t.State) || (!t.endedAt.IsZero() && !t.endedAt.Before(since)) {
			out = append(out, t.TaskTurn)
		}
	}
	return out, nil
}

func (f *fakeStore) RecentTaskTurns(_ context.Context, conv string, limit int) ([]domain.TaskTurn, error) {
	turns := f.conv(conv)
	var out []domain.TaskTurn
	for i := len(turns) - 1; i >= 0 && len(out) < limit; i-- {
		out = append(out, domain.TaskTurn{ID: turns[i].ID, RequestedAt: turns[i].RequestedAt})
	}
	return out, nil
}

func (f *fakeStore) TaskTurnsSince(_ context.Context, conv string, since time.Time) ([]domain.TaskTurn, error) {
	var out []domain.TaskTurn
	for _, t := range f.conv(conv) {
		if !t.RequestedAt.Before(since) {
			t.CompletedAt = t.endedAt
			out = append(out, t.TaskTurn)
		}
	}
	return out, nil
}

func (f *fakeStore) TaskTurnSenders(_ context.Context, conv string, ids []string) ([]domain.TaskTurnSender, error) {
	var out []domain.TaskTurnSender
	for _, t := range f.conv(conv) {
		if slices.Contains(ids, t.ID) {
			out = append(out, t.senders...)
		}
	}
	return out, nil
}

func (f *fakeStore) PendingRequestTurns(_ context.Context, conv string) ([]string, error) {
	var out []string
	for _, t := range f.conv(conv) {
		if t.pending {
			out = append(out, t.ID)
		}
	}
	return out, nil
}

func (f *fakeStore) TurnReply(_ context.Context, turnID string) (string, error) {
	for _, t := range f.turns {
		if t.ID == turnID {
			return t.reply, nil
		}
	}
	return "", nil
}

func (f *fakeStore) TaskAssignmentsByParent(_ context.Context, parent domain.SessionID, since time.Time) ([]domain.TaskAssignment, error) {
	var out []domain.TaskAssignment
	for _, a := range f.assignments {
		if a.Parent == parent && !a.AssignedAt.Before(since) {
			out = append(out, a)
		}
	}
	return out, nil
}

func (f *fakeStore) TaskAssignmentsByWorkers(_ context.Context, workers []domain.SessionID) ([]domain.TaskAssignment, error) {
	var out []domain.TaskAssignment
	for _, a := range f.assignments {
		if slices.Contains(workers, a.Worker) {
			out = append(out, a)
		}
	}
	return out, nil
}

func (f *fakeStore) ReportsBySessionsSince(_ context.Context, sessions []domain.SessionID, since time.Time) ([]domain.ReportRecord, error) {
	var out []domain.ReportRecord
	for _, r := range f.reports {
		if slices.Contains(sessions, r.SessionID) && !r.CreatedAt.Before(since) {
			out = append(out, r)
		}
	}
	return out, nil
}

func (f *fakeStore) ReportsDeliveredToTurns(_ context.Context, _ domain.ProjectID, turns []string) ([]domain.ReportRecord, error) {
	var out []domain.ReportRecord
	for _, r := range f.reports {
		if r.DeliveredTurnID != "" && slices.Contains(turns, r.DeliveredTurnID) {
			out = append(out, r)
		}
	}
	return out, nil
}

type fakeBackground map[domain.SessionID][]ports.ChatBackgroundTask

func (f fakeBackground) BackgroundTasks(_ context.Context, id domain.SessionID) (chatsvc.BackgroundTaskSnapshot, error) {
	return chatsvc.BackgroundTaskSnapshot{SessionID: id, Tasks: f[id]}, nil
}

func orchestrator() *fakeStore {
	f := newFake()
	f.session("orch", domain.KindOrchestrator, domain.SessionModeChat)
	f.session("w1", domain.KindWorker, domain.SessionModeChat)
	f.session("w2", domain.KindWorker, domain.SessionModeChat)
	return f
}

func read(t *testing.T, f *fakeStore, bg fakeBackground, session domain.SessionID, turn string) Status {
	t.Helper()
	st, err := New(f, bg, f.agents).Status(context.Background(), session, turn)
	if err != nil {
		t.Fatalf("Status: %v", err)
	}
	return st
}

func want(t *testing.T, st Status, state, reasonPart string) {
	t.Helper()
	if st.State != state || !strings.Contains(st.Reason, reasonPart) {
		t.Fatalf("status = %s (%q), want %s containing %q", st.State, st.Reason, state, reasonPart)
	}
}

func TestSingleTurnStates(t *testing.T) {
	for _, tc := range []struct {
		name   string
		state  domain.TurnState
		opts   []func(*fakeTurn)
		want   string
		reason string
	}{
		{"queued", domain.TurnStateQueued, nil, StateQueued, "queued"},
		{"running", domain.TurnStateRunning, nil, StateRunning, "working"},
		{"approval", domain.TurnStateRunning, []func(*fakeTurn){pendingRequest()}, StateNeedsInput, "answer or approval"},
		{"failed", domain.TurnStateFailed, []func(*fakeTurn){failedWith("boom", "auth_required")}, StateFailed, "boom (auth_required)"},
		{"interrupted", domain.TurnStateInterrupted, nil, StateFailed, "interrupted"},
		{"cancelled", domain.TurnStateCancelled, nil, StateFailed, "cancelled"},
		{"done", domain.TurnStateCompleted, []func(*fakeTurn){reply("all good")}, StateDone, "finished"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := orchestrator()
			f.turn("orch", "T", tc.state, 0, append(tc.opts, personMessage())...)
			st := read(t, f, nil, "orch", "T")
			want(t, st, tc.want, tc.reason)
			if tc.want == StateDone && st.Reply != "all good" {
				t.Fatalf("reply = %q", st.Reply)
			}
		})
	}
}

func TestRetryChainIsOneTask(t *testing.T) {
	f := orchestrator()
	f.turn("orch", "T1", domain.TurnStateFailed, 0, failedWith("limit", ""))
	f.turn("orch", "T2", domain.TurnStateCompleted, 1, retryOf("T1"), reply("retried"))
	st := read(t, f, nil, "orch", "T1")
	want(t, st, StateDone, "finished")
	if st.TurnID != "T2" || st.Reply != "retried" {
		t.Fatalf("turn/reply = %s/%q", st.TurnID, st.Reply)
	}
}

func TestWorkerLifecycleThroughReportAnswer(t *testing.T) {
	f := orchestrator()
	f.turn("orch", "T", domain.TurnStateCompleted, 0, personMessage(), reply("spawned w1"))
	f.assign("T", "w1", 1)
	f.turn("w1", "W1", domain.TurnStateRunning, 2)
	want(t, read(t, f, nil, "orch", "T"), StateRunning, "still working: w1")

	f.end("W1", domain.TurnStateCompleted, "")
	f.report("r1", "w1", 3, domain.ReportPending, "")
	want(t, read(t, f, nil, "orch", "T"), StateRunning, "has not reached the orchestrator")

	f.reports[0].DeliveryState, f.reports[0].DeliveredTurnID = domain.ReportAcknowledged, "A"
	f.turn("orch", "A", domain.TurnStateRunning, 4, reportBatch())
	st := read(t, f, nil, "orch", "T")
	want(t, st, StateRunning, "answering its workers' reports")
	if !slices.Contains(st.Watch, "w1") {
		t.Fatalf("watch = %v", st.Watch)
	}

	f.end("A", domain.TurnStateCompleted, "FINAL: merged")
	st = read(t, f, nil, "orch", "T")
	want(t, st, StateDone, "1 worker(s) finished")
	if st.Reply != "FINAL: merged" {
		t.Fatalf("reply = %q", st.Reply)
	}
}

func TestOwnedReportTurnStartsMoreWorkers(t *testing.T) {
	f := orchestrator()
	f.turn("orch", "T", domain.TurnStateCompleted, 0, personMessage())
	f.assign("T", "w1", 1)
	f.turn("w1", "W1", domain.TurnStateCompleted, 2)
	f.report("r1", "w1", 3, domain.ReportAcknowledged, "A")
	f.turn("orch", "A", domain.TurnStateCompleted, 4, reportBatch())
	f.assign("A", "w2", 5)
	f.turn("w2", "W2", domain.TurnStateRunning, 6)
	st := read(t, f, nil, "orch", "T")
	want(t, st, StateRunning, "w2 (running)")
	if len(st.Workers) != 2 {
		t.Fatalf("workers = %+v", st.Workers)
	}
}

func TestSharedReportTurnMustEndButKeepsItsWorkers(t *testing.T) {
	f := orchestrator()
	f.session("x", domain.KindWorker, domain.SessionModeChat)
	f.turn("orch", "T", domain.TurnStateCompleted, 0, personMessage())
	f.assign("T", "w1", 1)
	f.turn("w1", "W1", domain.TurnStateCompleted, 2)
	f.report("r1", "w1", 3, domain.ReportAcknowledged, "A")
	f.report("rx", "x", 3, domain.ReportAcknowledged, "A")
	f.turn("orch", "A", domain.TurnStateRunning, 4, reportBatch())
	f.assign("A", "w2", 5)
	f.turn("w2", "W2", domain.TurnStateRunning, 6)
	want(t, read(t, f, nil, "orch", "T"), StateRunning, "answering")

	f.end("A", domain.TurnStateCompleted, "")
	st := read(t, f, nil, "orch", "T")
	want(t, st, StateDone, "finished")
	if len(st.Workers) != 1 {
		t.Fatalf("a shared report turn's worker joined the task: %+v", st.Workers)
	}
}

func TestPiggybackedPersonTurnMustEndButIsNotTheTasks(t *testing.T) {
	f := orchestrator()
	f.turn("orch", "T", domain.TurnStateCompleted, 0, personMessage())
	f.assign("T", "w1", 1)
	f.turn("w1", "W1", domain.TurnStateCompleted, 2)
	f.report("r1", "w1", 3, domain.ReportAcknowledged, "P")
	f.turn("orch", "P", domain.TurnStateRunning, 4, personMessage())
	f.assign("P", "w2", 5)
	want(t, read(t, f, nil, "orch", "T"), StateRunning, "answering")
	f.end("P", domain.TurnStateCompleted, "answered with the next brief")
	st := read(t, f, nil, "orch", "T")
	want(t, st, StateDone, "1 worker(s)")
	if st.Reply != "answered with the next brief" {
		t.Fatalf("reply = %q", st.Reply)
	}
}

func TestReportSteeredIntoAnotherTurn(t *testing.T) {
	f := orchestrator()
	f.turn("orch", "T", domain.TurnStateCompleted, 0, personMessage())
	f.assign("T", "w1", 1)
	f.turn("w1", "W1", domain.TurnStateCompleted, 2)
	f.turn("orch", "R", domain.TurnStateRunning, 3, personMessage())
	f.report("r1", "w1", 4, domain.ReportAcknowledged, "Q")
	f.turn("orch", "Q", domain.TurnStateCompleted, 5, reportBatch(), promotedTo("R"))
	want(t, read(t, f, nil, "orch", "T"), StateRunning, "answering")
	f.end("R", domain.TurnStateCompleted, "")
	want(t, read(t, f, nil, "orch", "T"), StateDone, "finished")
}

func TestReusedWorkerIsReleased(t *testing.T) {
	f := orchestrator()
	f.turn("orch", "T", domain.TurnStateCompleted, 0, personMessage())
	f.assign("T", "w1", 1)
	f.turn("w1", "W1", domain.TurnStateCompleted, 2)
	f.turn("orch", "U", domain.TurnStateCompleted, 3, personMessage())
	f.assign("U", "w1", 4)
	f.turn("w1", "W1b", domain.TurnStateRunning, 5)
	f.report("late", "w1", 6, domain.ReportPending, "")
	st := read(t, f, nil, "orch", "T")
	want(t, st, StateDone, "finished")
	if slices.Contains(st.Watch, "w1") {
		t.Fatalf("a released worker is still watched: %v", st.Watch)
	}
}

func TestMoreWorkFromTheTaskKeepsTheWorker(t *testing.T) {
	f := orchestrator()
	f.turn("orch", "T", domain.TurnStateCompleted, 0, personMessage())
	f.assign("T", "w1", 1)
	f.turn("w1", "W1", domain.TurnStateCompleted, 2)
	f.report("r1", "w1", 3, domain.ReportAcknowledged, "A")
	f.turn("orch", "A", domain.TurnStateCompleted, 4, reportBatch())
	f.assign("A", "w1", 5)
	f.turn("w1", "W1b", domain.TurnStateRunning, 6)
	want(t, read(t, f, nil, "orch", "T"), StateRunning, "w1 (running)")
}

func TestWorkerNeedsInput(t *testing.T) {
	f := orchestrator()
	f.turn("orch", "T", domain.TurnStateCompleted, 0, personMessage())
	f.assign("T", "w1", 1)
	f.turn("w1", "W1", domain.TurnStateRunning, 2, pendingRequest())
	st := read(t, f, nil, "orch", "T")
	want(t, st, StateNeedsInput, "worker w1 is waiting")
	if !st.Workers[0].Asks {
		t.Fatalf("worker = %+v", st.Workers[0])
	}
}

func TestWorkerFailures(t *testing.T) {
	t.Run("current attempt fails the task once the turn ends", func(t *testing.T) {
		f := orchestrator()
		f.turn("orch", "T", domain.TurnStateRunning, 0, personMessage())
		f.assign("T", "w1", 1)
		f.turn("w1", "W1", domain.TurnStateFailed, 2, failedWith("tests broke", ""))
		want(t, read(t, f, nil, "orch", "T"), StateRunning, "orchestrator is working")
		f.end("T", domain.TurnStateCompleted, "")
		want(t, read(t, f, nil, "orch", "T"), StateFailed, "worker w1 failed: tests broke")
	})
	t.Run("a superseded attempt's failure does not count", func(t *testing.T) {
		f := orchestrator()
		f.turn("orch", "T1", domain.TurnStateFailed, 0, personMessage(), failedWith("limit", ""))
		f.assign("T1", "w1", 1)
		f.turn("w1", "W1", domain.TurnStateFailed, 2)
		f.turn("orch", "T2", domain.TurnStateCompleted, 3, retryOf("T1"))
		f.assign("T2", "w2", 4)
		f.turn("w2", "W2", domain.TurnStateCompleted, 5)
		want(t, read(t, f, nil, "orch", "T1"), StateDone, "2 worker(s)")
	})
	t.Run("a deleted worker fails the task", func(t *testing.T) {
		f := orchestrator()
		f.turn("orch", "T", domain.TurnStateCompleted, 0, personMessage())
		f.assign("T", "gone", 1)
		st := read(t, f, nil, "orch", "T")
		want(t, st, StateFailed, "no longer exists")
		if st.FailedWorker != "gone" {
			t.Fatalf("failed worker = %q", st.FailedWorker)
		}
	})
	t.Run("an undelivered report fails the task", func(t *testing.T) {
		f := orchestrator()
		f.turn("orch", "T", domain.TurnStateCompleted, 0, personMessage())
		f.assign("T", "w1", 1)
		f.turn("w1", "W1", domain.TurnStateCompleted, 2)
		f.report("r1", "w1", 3, domain.ReportFailed, "")
		want(t, read(t, f, nil, "orch", "T"), StateFailed, "report r1 could not be delivered")
	})
}

func TestBackgroundTasksHoldDone(t *testing.T) {
	f := orchestrator()
	f.turn("orch", "T", domain.TurnStateCompleted, 0, personMessage())
	started, before := at(1), at(-5)
	bg := fakeBackground{"orch": {{ID: "b1", Description: "npm test", State: "running", StartedAt: &started}}}
	want(t, read(t, f, bg, "orch", "T"), StateRunning, "npm test")
	bg["orch"][0].StartedAt = &before
	want(t, read(t, f, bg, "orch", "T"), StateDone, "finished")
	bg["orch"] = nil
	f.assign("T", "w1", 1)
	f.turn("w1", "W1", domain.TurnStateCompleted, 2)
	bg["w1"] = []ports.ChatBackgroundTask{{ID: "b2", State: "running", StartedAt: &started}}
	want(t, read(t, f, bg, "orch", "T"), StateRunning, "background task b2")
	beforeAssigned := at(0).Add(30 * time.Second)
	bg["w1"][0].StartedAt = &beforeAssigned
	want(t, read(t, f, bg, "orch", "T"), StateDone, "finished")
}

func TestTerminalWorker(t *testing.T) {
	f := orchestrator()
	f.session("tui", domain.KindWorker, domain.SessionModeTUI)
	f.turn("orch", "T", domain.TurnStateCompleted, 0, personMessage())
	f.assign("T", "tui", 1)
	rec := f.sessions["tui"]
	rec.Activity = domain.Activity{State: domain.ActivityIdle, LastActivityAt: at(0)}
	f.sessions["tui"] = rec
	want(t, read(t, f, nil, "orch", "T"), StateRunning, "has not picked up")
	rec.Activity = domain.Activity{State: domain.ActivityIdle, LastActivityAt: at(3)}
	f.sessions["tui"] = rec
	want(t, read(t, f, nil, "orch", "T"), StateDone, "finished")
	f.assign("T", "tui", 4)
	want(t, read(t, f, nil, "orch", "T"), StateRunning, "has not picked up")
	rec.Activity = domain.Activity{State: domain.ActivityIdle, LastActivityAt: at(5)}
	f.sessions["tui"] = rec
	want(t, read(t, f, nil, "orch", "T"), StateDone, "finished")
}

func TestLatestSkipsReportOnlyTurns(t *testing.T) {
	f := orchestrator()
	f.turn("orch", "T", domain.TurnStateCompleted, 0, personMessage())
	f.assign("T", "w1", 1)
	f.turn("w1", "W1", domain.TurnStateCompleted, 2)
	f.report("r1", "w1", 3, domain.ReportAcknowledged, "A")
	f.turn("orch", "A", domain.TurnStateRunning, 4, reportBatch())
	if st := read(t, f, nil, "orch", TurnLatest); st.TurnID != "T" {
		t.Fatalf("latest = %s, want T", st.TurnID)
	}

	f.turn("orch", "R1", domain.TurnStateFailed, 5, personMessage())
	f.turn("orch", "R2", domain.TurnStateRunning, 6, retryOf("R1"))
	if st := read(t, f, nil, "orch", TurnLatest); st.TurnID != "R2" || st.State != StateRunning {
		t.Fatalf("latest after a retry = %s/%s, want the chain's live attempt R2", st.TurnID, st.State)
	}

	f.turn("orch", "N", domain.TurnStateQueued, 7, personMessage())
	if st := read(t, f, nil, "orch", TurnLatest); st.TurnID != "N" || st.State != StateQueued {
		t.Fatalf("latest with a running turn ahead = %s/%s, want the newly sent N", st.TurnID, st.State)
	}
}

func TestNotStartedAndRefusals(t *testing.T) {
	f := orchestrator()
	f.session("tui", domain.KindWorker, domain.SessionModeTUI)
	if _, err := New(f, nil, nil).Status(context.Background(), "tui", TurnLatest); !errors.Is(err, ErrNotChat) {
		t.Fatalf("terminal err = %v", err)
	}
	if _, err := New(f, nil, nil).Status(context.Background(), "nope", TurnLatest); !errors.Is(err, ErrSessionNotFound) {
		t.Fatalf("missing err = %v", err)
	}
	want(t, read(t, f, nil, "orch", TurnLatest), StateStarting, "pick up the task")
	f.turn("orch", "T", domain.TurnStateCompleted, 0)
	st := read(t, f, nil, "orch", "missing")
	want(t, st, StateFailed, "not in session")
	if st.Phase != PhaseTurnMissing {
		t.Fatalf("phase = %q", st.Phase)
	}
	rec := f.sessions["orch"]
	rec.IsTerminated = true
	f.sessions["orch"] = rec
	f.end("T", domain.TurnStateRunning, "")
	want(t, read(t, f, nil, "orch", "T"), StateFailed, "archived before the task finished")
}

func TestWorkerReturningToTheTaskKeepsSeparateSpans(t *testing.T) {
	f := orchestrator()
	f.turn("orch", "T", domain.TurnStateCompleted, 0, personMessage())
	f.assign("T", "w1", 1)
	f.turn("w1", "W1", domain.TurnStateCompleted, 1)
	f.report("r1", "w1", 2, domain.ReportAcknowledged, "A")
	f.turn("orch", "U", domain.TurnStateCompleted, 3, personMessage())
	f.assign("U", "w1", 4)
	f.turn("w1", "W2", domain.TurnStateCompleted, 4)
	f.report("r2", "w1", 5, domain.ReportPending, "")
	f.turn("orch", "A", domain.TurnStateCompleted, 5, reportBatch(), reply("FINAL"))
	f.assign("A", "w1", 6)
	f.turn("w1", "W3", domain.TurnStateCompleted, 6)
	st := read(t, f, nil, "orch", "T")
	want(t, st, StateDone, "1 worker(s) finished")
	if st.Reply != "FINAL" {
		t.Fatalf("reply = %q", st.Reply)
	}
}

func TestPromotedTaskWaitsForTheAbsorbingTurn(t *testing.T) {
	f := orchestrator()
	f.turn("orch", "R", domain.TurnStateRunning, 0, personMessage())
	f.turn("orch", "Q", domain.TurnStateCompleted, 1, personMessage(), promotedTo("R"))
	st := read(t, f, nil, "orch", "Q")
	want(t, st, StateRunning, "working")
	if st.TurnID != "R" {
		t.Fatalf("turn = %s, want R", st.TurnID)
	}
	f.end("R", domain.TurnStateCompleted, "both done")
	if st := read(t, f, nil, "orch", "Q"); st.State != StateDone || st.Reply != "both done" {
		t.Fatalf("status = %s, reply %q", st.State, st.Reply)
	}
}

func TestReplyComesFromTheTurnThatTookThePromotedReport(t *testing.T) {
	f := orchestrator()
	f.turn("orch", "T", domain.TurnStateCompleted, 0, personMessage())
	f.assign("T", "w1", 1)
	f.turn("w1", "W1", domain.TurnStateCompleted, 1)
	f.report("r1", "w1", 2, domain.ReportAcknowledged, "Q")
	f.turn("orch", "R", domain.TurnStateRunning, 3, personMessage())
	f.turn("orch", "Q", domain.TurnStateCompleted, 4, reportBatch(), promotedTo("R"))
	want(t, read(t, f, nil, "orch", "T"), StateRunning, "answering")
	f.end("R", domain.TurnStateCompleted, "R reply")
	if st := read(t, f, nil, "orch", "T"); st.State != StateDone || st.Reply != "R reply" {
		t.Fatalf("status = %s, reply %q", st.State, st.Reply)
	}
}

func TestLatestLooksPastManyReportTurns(t *testing.T) {
	f := orchestrator()
	f.turn("orch", "T", domain.TurnStateCompleted, 0, personMessage())
	f.assign("T", "w1", 1)
	for i := range latestCandidates + 1 {
		id := fmt.Sprintf("A%d", i)
		f.report("r"+id, "w1", 2+i, domain.ReportAcknowledged, id)
		f.turn("orch", id, domain.TurnStateCompleted, 2+i, reportBatch())
	}
	if st := read(t, f, nil, "orch", TurnLatest); st.TurnID != "T" {
		t.Fatalf("latest = %s, want T", st.TurnID)
	}
}

func TestAcknowledgedReportWithAnUnseenAnswerKeepsRunning(t *testing.T) {
	f := orchestrator()
	f.turn("orch", "T", domain.TurnStateCompleted, 0, personMessage())
	f.assign("T", "w1", 1)
	f.turn("w1", "W1", domain.TurnStateCompleted, 1)
	f.report("r1", "w1", 2, domain.ReportAcknowledged, "A")
	f.turn("orch", "A", domain.TurnStateRunning, -1, reportBatch())
	want(t, read(t, f, nil, "orch", "T"), StateRunning, "has not reached")
}

func TestSteerIntoARunningWorkerTurn(t *testing.T) {
	f := orchestrator()
	f.turn("w1", "W1", domain.TurnStateRunning, 0)
	f.turn("orch", "T", domain.TurnStateCompleted, 1, personMessage())
	f.assign("T", "w1", 2)
	f.turn("w1", "Q", domain.TurnStateCompleted, 2, promotedTo("W1"))
	want(t, read(t, f, nil, "orch", "T"), StateRunning, "still working: w1")
	f.end("W1", domain.TurnStateCompleted, "")
	f.turns[0].endedAt = at(3)
	want(t, read(t, f, nil, "orch", "T"), StateDone, "1 worker(s) finished")
}

func TestOrchestratorAndWorkerBothAsk(t *testing.T) {
	f := orchestrator()
	f.turn("orch", "T", domain.TurnStateRunning, 0, personMessage(), pendingRequest())
	f.assign("T", "w1", 1)
	f.turn("w1", "W1", domain.TurnStateRunning, 1, pendingRequest())
	st := read(t, f, nil, "orch", "T")
	if st.State != StateNeedsInput || !st.Asks || len(st.Workers) != 1 || !st.Workers[0].Asks {
		t.Fatalf("status = %+v", st)
	}
}

func TestForeignAssignmentAtTheSameTimeReleasesTheWorker(t *testing.T) {
	f := orchestrator()
	f.turn("orch", "T", domain.TurnStateCompleted, 0, personMessage())
	f.turn("orch", "U", domain.TurnStateRunning, 0, personMessage())
	f.assign("U", "w1", 1)
	f.assign("T", "w1", 1)
	f.turn("w1", "W1", domain.TurnStateRunning, 1)
	f.report("r1", "w1", 2, domain.ReportPending, "")
	st := read(t, f, nil, "orch", "T")
	want(t, st, StateDone, "1 worker(s) finished")
	if slices.Contains(st.Watch, "w1") {
		t.Fatalf("watch = %v", st.Watch)
	}
}

func TestRolledBackAnswerDoesNotHoldTheWorker(t *testing.T) {
	f := orchestrator()
	f.turn("orch", "T", domain.TurnStateCompleted, 0, personMessage())
	f.assign("T", "w1", 1)
	f.turn("w1", "W1", domain.TurnStateCompleted, 1)
	f.report("r1", "w1", 2, domain.ReportAcknowledged, "rolled-back")
	want(t, read(t, f, nil, "orch", "T"), StateDone, "1 worker(s) finished")
}

func TestWorkerBackgroundFromAForeignSpanDoesNotHoldTheTask(t *testing.T) {
	f := orchestrator()
	f.turn("orch", "T", domain.TurnStateCompleted, 0, personMessage())
	f.turn("orch", "U", domain.TurnStateCompleted, 0, personMessage())
	f.assign("T", "w1", 1)
	f.assign("U", "w1", 2)
	f.assign("T", "w1", 4)
	f.turn("w1", "W1", domain.TurnStateCompleted, 4)
	foreign, owned := at(3), at(5)
	bg := fakeBackground{"w1": {{ID: "b1", State: "running", StartedAt: &foreign}}}
	want(t, read(t, f, bg, "orch", "T"), StateDone, "1 worker(s) finished")
	bg["w1"][0].StartedAt = &owned
	want(t, read(t, f, bg, "orch", "T"), StateRunning, "background task b1")
}

func TestLatestSkipsAReportTurnBeforeItsAcknowledgement(t *testing.T) {
	f := orchestrator()
	f.turn("orch", "T", domain.TurnStateCompleted, 0, personMessage())
	f.assign("T", "w1", 1)
	f.turn("w1", "W1", domain.TurnStateCompleted, 1)
	f.report("r1", "w1", 2, domain.ReportClaimed, "")
	f.turn("orch", "A", domain.TurnStateCompleted, 3, reportBatch(), reply("answer"))
	st := read(t, f, nil, "orch", TurnLatest)
	if st.TurnID != "T" {
		t.Fatalf("latest = %s, want T", st.TurnID)
	}
	want(t, st, StateRunning, "has not reached")
}

func TestLatestCountsAPersonMessageMergedIntoAReportTurn(t *testing.T) {
	f := orchestrator()
	f.turn("orch", "T", domain.TurnStateCompleted, 0, personMessage())
	f.turn("orch", "R", domain.TurnStateRunning, 2, reportBatch())
	f.turn("orch", "Q", domain.TurnStateCompleted, 3, personMessage(), promotedTo("R"))
	st := read(t, f, nil, "orch", TurnLatest)
	if st.TurnID != "R" || st.State != StateRunning {
		t.Fatalf("latest = %s/%s, want R running", st.TurnID, st.State)
	}
}

func TestWorkerFinishingDuringTheReadKeepsRunning(t *testing.T) {
	f := orchestrator()
	f.turn("orch", "T", domain.TurnStateCompleted, 0, personMessage())
	f.assign("T", "w1", 1)
	f.turn("w1", "W1", domain.TurnStateRunning, 1)
	f.beforeWorkerTurns = func() {
		f.report("r1", "w1", 2, domain.ReportPending, "")
		f.end("W1", domain.TurnStateCompleted, "")
		f.beforeWorkerTurns = nil
	}
	want(t, read(t, f, nil, "orch", "T"), StateRunning, "report has not reached")
}

func TestParentBackgroundFromALaterTaskDoesNotHoldThisOne(t *testing.T) {
	f := orchestrator()
	f.turn("orch", "T", domain.TurnStateCompleted, 0, personMessage(), func(t *fakeTurn) { t.endedAt = at(1) })
	f.turn("orch", "B", domain.TurnStateRunning, 5, personMessage())
	later, during := at(6), at(0).Add(30*time.Second)
	bg := fakeBackground{"orch": {{ID: "b1", Description: "npm test", State: "running", StartedAt: &later}}}
	want(t, read(t, f, bg, "orch", "T"), StateDone, "finished")
	bg["orch"][0].StartedAt = &during
	want(t, read(t, f, bg, "orch", "T"), StateRunning, "npm test")
}

func TestCancelledWorkFailsTheTask(t *testing.T) {
	t.Run("a cancelled report answer", func(t *testing.T) {
		f := orchestrator()
		f.turn("orch", "T", domain.TurnStateCompleted, 0, personMessage())
		f.assign("T", "w1", 1)
		f.turn("w1", "W1", domain.TurnStateCompleted, 1)
		f.report("r1", "w1", 2, domain.ReportAcknowledged, "A")
		f.turn("orch", "A", domain.TurnStateCancelled, 3, reportBatch())
		want(t, read(t, f, nil, "orch", "T"), StateFailed, "cancelled")
	})
	t.Run("a withdrawn prompt queued behind a turn that then finished", func(t *testing.T) {
		f := orchestrator()
		f.turn("orch", "T", domain.TurnStateCompleted, 0, personMessage())
		f.turn("w1", "W0", domain.TurnStateCompleted, -1, func(t *fakeTurn) { t.endedAt = at(3) })
		f.assign("T", "w1", 1)
		f.turn("w1", "W1", domain.TurnStateCancelled, 1, sentBy("orch"))
		want(t, read(t, f, nil, "orch", "T"), StateFailed, "cancelled before it started")
	})
	t.Run("a cancelled follow-up after a finished first prompt", func(t *testing.T) {
		f := orchestrator()
		f.turn("orch", "T", domain.TurnStateCompleted, 0, personMessage())
		f.assign("T", "w1", 1)
		f.turn("w1", "W1", domain.TurnStateCompleted, 1)
		f.assign("T", "w1", 2)
		f.turn("w1", "W2", domain.TurnStateCancelled, 2, sentBy("orch"))
		want(t, read(t, f, nil, "orch", "T"), StateFailed, "cancelled before it started")
	})
	t.Run("a withdrawn worker prompt", func(t *testing.T) {
		f := orchestrator()
		f.turn("orch", "T", domain.TurnStateCompleted, 0, personMessage())
		f.assign("T", "w1", 1)
		f.turn("w1", "W1", domain.TurnStateCancelled, 1, sentBy("orch"))
		want(t, read(t, f, nil, "orch", "T"), StateFailed, "cancelled before it started")
	})
	t.Run("a person's withdrawn prompt beside a steered turn", func(t *testing.T) {
		f := orchestrator()
		f.turn("orch", "T", domain.TurnStateCompleted, 0, personMessage())
		f.turn("w1", "W0", domain.TurnStateCompleted, -1, func(t *fakeTurn) { t.endedAt = at(3) })
		f.assign("T", "w1", 1)
		f.turn("w1", "P", domain.TurnStateCancelled, 2, personMessage())
		want(t, read(t, f, nil, "orch", "T"), StateDone, "finished")
	})
}

func TestTerminalPromptWhileItsReportWaits(t *testing.T) {
	f := orchestrator()
	f.session("tui", domain.KindWorker, domain.SessionModeTUI)
	f.turn("orch", "T", domain.TurnStateCompleted, 0, personMessage())
	f.assign("T", "tui", 1)
	rec := f.sessions["tui"]
	rec.Activity = domain.Activity{State: domain.ActivityWaitingInput, LastActivityAt: at(3)}
	f.sessions["tui"] = rec
	f.report("r1", "tui", 2, domain.ReportPending, "")
	want(t, read(t, f, nil, "orch", "T"), StateNeedsInput, "back at its prompt")
}

func TestWorkerAskingWhileItsReportWaits(t *testing.T) {
	f := orchestrator()
	f.turn("orch", "T", domain.TurnStateCompleted, 0, personMessage())
	f.assign("T", "w1", 1)
	f.turn("w1", "W1", domain.TurnStateRunning, 1, pendingRequest())
	f.report("r1", "w1", 2, domain.ReportPending, "")
	want(t, read(t, f, nil, "orch", "T"), StateNeedsInput, "worker w1 is waiting")
}

func TestSignInRequiredBeforeTheFirstTurn(t *testing.T) {
	f := orchestrator()
	acc := &domain.ConversationAccount{}
	acc.RequireLogin("unauthorized", "f1", at(0))
	f.accounts = map[domain.SessionID]*domain.ConversationAccount{"orch": acc}
	st := read(t, f, nil, "orch", TurnLatest)
	want(t, st, StateFailed, "sign in")
	if st.FailureCode != "auth_required" {
		t.Fatalf("failure code = %q", st.FailureCode)
	}
}

func TestTerminalWorkerBackAtItsPrompt(t *testing.T) {
	f := orchestrator()
	f.session("tui", domain.KindWorker, domain.SessionModeTUI)
	f.turn("orch", "T", domain.TurnStateCompleted, 0, personMessage())
	f.assign("T", "tui", 1)
	rec := f.sessions["tui"]
	rec.Activity = domain.Activity{State: domain.ActivityWaitingInput, LastActivityAt: at(3)}
	f.sessions["tui"] = rec
	st := read(t, f, nil, "orch", "T")
	want(t, st, StateNeedsInput, "back at its prompt")
	if st.Asks || st.Workers[0].Asks {
		t.Fatalf("an ambiguous prompt is not an approval: %+v", st)
	}
	rec.Activity.State = domain.ActivityIdle
	f.sessions["tui"] = rec
	want(t, read(t, f, nil, "orch", "T"), StateDone, "finished")
	rec.Activity.State, rec.Harness = domain.ActivityWaitingInput, "aider"
	f.sessions["tui"] = rec
	f.agents = fakeAgents{"aider": promptReadyAgent{}}
	want(t, read(t, f, nil, "orch", "T"), StateDone, "finished")
	rec.Activity.State = domain.ActivityBlocked
	f.sessions["tui"] = rec
	want(t, read(t, f, nil, "orch", "T"), StateNeedsInput, "worker tui is waiting")
}

func TestWorkerSignInRequiredBeforeItsFirstTurn(t *testing.T) {
	f := orchestrator()
	f.turn("orch", "T", domain.TurnStateCompleted, 0, personMessage())
	f.assign("T", "w1", 1)
	acc := &domain.ConversationAccount{}
	acc.RequireLogin("unauthorized", "f1", at(1))
	f.accounts = map[domain.SessionID]*domain.ConversationAccount{"w1": acc}
	st := read(t, f, nil, "orch", "T")
	want(t, st, StateFailed, "worker w1 failed: it needs to sign in again")
	if w := st.Workers[0]; w.FailureCode != "auth_required" {
		t.Fatalf("worker = %+v", w)
	}
}
