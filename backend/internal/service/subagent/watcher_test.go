package subagent

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/cdc"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	chatsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/chat"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/report"
)

type fake struct {
	now         time.Time
	sessions    map[domain.SessionID]domain.SessionRecord
	outcomes    map[domain.SessionID][]domain.SubagentOutcome
	pending     []domain.PendingInteraction
	awaits      map[domain.SessionID]bool
	unsettled   map[domain.SessionID]bool
	running     map[domain.SessionID]bool
	filed       map[string]report.SubagentReport
	ended       []domain.SessionID
	interrupted []domain.SessionID
	abandoned   []domain.SessionID
	// interruptErr is what stopping a session that is not running answers.
	interruptErr error
}

func newFake() *fake {
	return &fake{
		now: time.Date(2026, 12, 11, 9, 0, 0, 0, time.UTC), sessions: map[domain.SessionID]domain.SessionRecord{},
		outcomes: map[domain.SessionID][]domain.SubagentOutcome{}, awaits: map[domain.SessionID]bool{},
		interruptErr: chatsvc.ErrNoActiveTurn,
		unsettled:    map[domain.SessionID]bool{}, running: map[domain.SessionID]bool{}, filed: map[string]report.SubagentReport{},
	}
}

func (f *fake) GetSession(_ context.Context, id domain.SessionID) (domain.SessionRecord, bool, error) {
	rec, ok := f.sessions[id]
	return rec, ok, nil
}

func (f *fake) ListAllSessions(context.Context) ([]domain.SessionRecord, error) {
	var out []domain.SessionRecord
	for _, rec := range f.sessions {
		out = append(out, rec)
	}
	return out, nil
}

func (f *fake) SubagentOutcomes(_ context.Context, id domain.SessionID) ([]domain.SubagentOutcome, error) {
	return f.outcomes[id], nil
}

func (f *fake) PendingInteractions(context.Context, domain.SessionID) ([]domain.PendingInteraction, error) {
	return f.pending, nil
}

func (f *fake) AwaitsSubagents(_ context.Context, id domain.SessionID) (bool, error) {
	return f.awaits[id], nil
}

func (f *fake) AbandonSubagentReports(_ context.Context, id domain.SessionID) error {
	f.abandoned = append(f.abandoned, id)
	return nil
}

func (f *fake) AbandonReportsFrom(context.Context, domain.SessionID, domain.ReportState) error {
	return nil
}

func (f *fake) GetReport(_ context.Context, id string) (domain.ReportRecord, bool, error) {
	r, ok := f.filed[id]
	state := domain.ReportPending
	if r.Silent {
		state = domain.ReportAbandoned
	}
	return domain.ReportRecord{DeliveryState: state}, ok, nil
}

func (f *fake) ChatSettled(_ context.Context, id domain.SessionID) (bool, error) {
	return !f.unsettled[id], nil
}

func (f *fake) Interrupt(_ context.Context, id domain.SessionID) error {
	if !f.running[id] {
		return f.interruptErr
	}
	f.interrupted = append(f.interrupted, id)
	return nil
}

func (f *fake) EndSubagent(_ context.Context, id domain.SessionID) error {
	f.ended = append(f.ended, id)
	return nil
}

func (f *fake) EndSubagents(_ context.Context, id domain.SessionID) error {
	f.ended = append(f.ended, id)
	return nil
}

func (f *fake) FileForSubagent(_ context.Context, _ domain.SessionRecord, r report.SubagentReport) error {
	if _, ok := f.filed[r.ID]; !ok {
		f.filed[r.ID] = r
	}
	return nil
}

func (f *fake) watcher() *Watcher {
	return New(Deps{Store: f, Chat: f, Sessions: f, Reports: f, Now: func() time.Time { return f.now }})
}

func (f *fake) add(id, parent domain.SessionID, kind domain.SessionKind, state domain.ActivityState) {
	f.sessions[id] = domain.SessionRecord{
		ID: id, Kind: kind, ParentSessionID: parent, Activity: domain.Activity{State: state, LastActivityAt: f.now},
	}
}

func (f *fake) event(w *Watcher, id domain.SessionID) {
	payload, _ := json.Marshal(map[string]any{"id": id, "isTerminated": f.sessions[id].IsTerminated})
	w.Observe(cdc.Event{Type: cdc.EventSessionUpdated, SessionID: string(id), Payload: payload})
}

func (f *fake) pass(w *Watcher, d time.Duration) {
	w.RunDue(context.Background())
	for end := f.now.Add(d); f.now.Before(end); {
		f.now = f.now.Add(time.Second)
		w.RunDue(context.Background())
	}
}

func TestWatcherFilesTheFinalMessageOncePerTurn(t *testing.T) {
	f := newFake()
	f.add("parent", "", domain.KindWorker, domain.ActivityIdle)
	f.add("sub", "parent", domain.KindSubagent, domain.ActivityActive)
	w := f.watcher()
	f.event(w, "sub")
	f.pass(w, 10*time.Second)
	if len(f.filed) != 0 {
		t.Fatalf("filed = %v while it works", f.filed)
	}
	f.add("sub", "parent", domain.KindSubagent, domain.ActivityIdle)
	f.outcomes["sub"] = []domain.SubagentOutcome{{TurnID: "t1", State: domain.TurnStateCompleted, FinalMessage: "the answer"}}
	for range 3 {
		f.event(w, "sub")
		f.pass(w, 10*time.Second)
	}
	if got := f.filed["subagent:t1"]; len(f.filed) != 1 || got.State != domain.ReportDone || got.Note != "the answer" || got.Silent {
		t.Fatalf("filed = %+v", f.filed)
	}
	f.outcomes["sub"] = []domain.SubagentOutcome{{TurnID: "t2", State: domain.TurnStateFailed, ErrorMessage: "usage limit"}}
	f.event(w, "sub")
	f.pass(w, 10*time.Second)
	if got := f.filed["subagent:t2"]; got.State != domain.ReportStuck || !strings.Contains(got.Note, "usage limit") {
		t.Fatalf("filed = %+v", f.filed)
	}
}

func TestWatcherKeepsAPersonsOwnQuestionsFromTheParent(t *testing.T) {
	f := newFake()
	f.add("parent", "", domain.KindWorker, domain.ActivityIdle)
	f.add("sub", "parent", domain.KindSubagent, domain.ActivityIdle)
	// The hello was queued while the task ran, so it ended the newest turn.
	f.outcomes["sub"] = []domain.SubagentOutcome{
		{TurnID: "task", State: domain.TurnStateCompleted, FinalMessage: strings.Repeat("two bugs ", 1000)},
		{TurnID: "hello", State: domain.TurnStateCompleted, FinalMessage: "Hi!", FromUser: true},
		{TurnID: "follow-up", State: domain.TurnStateFailed},
		{TurnID: "retry", State: domain.TurnStateCompleted, FinalMessage: "three bugs", FromUser: true},
	}
	w := f.watcher()
	f.event(w, "sub")
	f.pass(w, 10*time.Second)
	for id, silent := range map[string]bool{"subagent:task": false, "subagent:hello": true, "subagent:retry": false} {
		if got, ok := f.filed[id]; !ok || got.Silent != silent {
			t.Errorf("%s = %+v, %t, want silent %t", id, got, ok, silent)
		}
	}
	if len(f.filed) != 3 {
		t.Errorf("filed = %+v", f.filed)
	}
	if note := f.filed["subagent:task"].Note; !strings.Contains(note, "offset 3 and limit 1") {
		t.Errorf("the cut result does not say which turn to read: %s", note[len(note)-100:])
	}
}

func TestWatcherKeepsWhatAScriptStartedFromTheSession(t *testing.T) {
	f := newFake()
	f.add("parent", "", domain.KindWorker, domain.ActivityIdle)
	f.add("sub", "parent", domain.KindSubagent, domain.ActivityWaitingInput)
	f.outcomes["sub"] = []domain.SubagentOutcome{{TurnID: "t1", State: domain.TurnStateRunning, FromUser: true}}
	f.pending = []domain.PendingInteraction{{ID: "q1", Kind: domain.ActivityKindUserInput, Summary: "Which?"}}
	w := f.watcher()
	f.event(w, "sub")
	f.pass(w, 5*time.Second)
	if len(f.filed) != 0 {
		t.Fatalf("filed = %+v, want its question left to the script", f.filed)
	}
	f.add("sub", "parent", domain.KindSubagent, domain.ActivityIdle)
	f.outcomes["sub"][0].State, f.outcomes["sub"][0].FinalMessage = domain.TurnStateCompleted, "two bugs"
	f.event(w, "sub")
	f.pass(w, 10*time.Second)
	if got, ok := f.filed["subagent:t1"]; !ok || !got.Silent {
		t.Fatalf("filed = %+v, want the result kept quiet", f.filed)
	}
}

func TestWatcherWaitsUntilNothingRunsUnderASubagent(t *testing.T) {
	f := newFake()
	f.add("parent", "", domain.KindWorker, domain.ActivityIdle)
	f.add("sub", "parent", domain.KindSubagent, domain.ActivityIdle)
	f.add("nested", "sub", domain.KindSubagent, domain.ActivityActive)
	f.outcomes["sub"] = []domain.SubagentOutcome{{TurnID: "t1", State: domain.TurnStateCompleted, FinalMessage: "waiting for mine"}}
	f.awaits["sub"], f.unsettled["sub"] = true, true
	w := f.watcher()
	f.event(w, "sub")
	f.pass(w, time.Minute)
	f.awaits["sub"] = false
	f.pass(w, time.Minute)
	if len(f.filed) != 0 {
		t.Fatalf("filed = %v while its background work runs", f.filed)
	}
	f.pass(w, backgroundWait)
	if _, ok := f.filed["subagent:t1"]; !ok {
		t.Fatal("background work that never ends held the result back for good")
	}
}

func TestWatcherReportsQuestionsAndFailedStarts(t *testing.T) {
	f := newFake()
	f.add("sub", "parent", domain.KindSubagent, domain.ActivityWaitingInput)
	f.pending = []domain.PendingInteraction{
		{ID: "q1", Kind: domain.ActivityKindUserInput, Summary: "Which API?"},
		{ID: "a1", Kind: domain.ActivityKindApproval, Summary: "Run rm"},
		{ID: "s1", Kind: domain.ActivityKindUserInput, Summary: "Shop token", Detail: json.RawMessage(`{"schema":{"secretRequest":{}}}`)},
	}
	f.sessions["parent"] = domain.SessionRecord{ID: "parent", Mode: domain.SessionModeChat}
	f.add("dead", "parent", domain.KindSubagent, domain.ActivityIdle)
	dead := f.sessions["dead"]
	dead.ProvisionState, dead.ProvisionError = domain.SessionProvisionFailed, "not signed in"
	f.sessions["dead"] = dead
	w := f.watcher()
	f.event(w, "sub")
	f.event(w, "dead")
	f.pass(w, time.Second)
	if got := f.filed["subagent:ask:q1"]; got.State != domain.ReportNeedsInput || !strings.Contains(got.Note, "Which API?") {
		t.Fatalf("filed = %+v", f.filed)
	}
	if _, ok := f.filed["subagent:ask:a1"]; ok {
		t.Fatal("woke a chat for an approval only its user can give")
	}
	if _, ok := f.filed["subagent:ask:s1"]; ok {
		t.Fatal("asked a chat's agent for a secret only its user can give")
	}
	f.sessions["parent"] = domain.SessionRecord{ID: "parent", Mode: domain.SessionModeTUI}
	f.event(w, "sub")
	f.pass(w, time.Second)
	if got := f.filed["subagent:ask:a1"]; !strings.Contains(got.Note, "switch this session to Chat") {
		t.Fatalf("filed = %+v, want a terminal told about the approval", f.filed)
	}
	if got := f.filed["subagent:ask:s1"]; !strings.Contains(got.Note, "Never ask for the value") || strings.Contains(got.Note, "ao session answer") {
		t.Fatalf("filed = %+v, want the user sent to the secret card", f.filed)
	}
	if got := f.filed["subagent:start:dead"]; got.State != domain.ReportStuck || !strings.Contains(got.Note, "not signed in") {
		t.Fatalf("filed = %+v", f.filed)
	}
}

// The user does not see a V2 orchestrator's subagents, so their approvals go to the parent.
func TestWatcherTellsTheParentOfAnApprovalTheUserCannotSee(t *testing.T) {
	f := newFake()
	f.add("sub", "parent", domain.KindSubagent, domain.ActivityWaitingInput)
	f.pending = []domain.PendingInteraction{
		{ID: "a1", Kind: domain.ActivityKindApproval, Summary: "Run gh issue create"},
		{ID: "s1", Kind: domain.ActivityKindUserInput, Summary: "Shop token", Detail: json.RawMessage(`{"schema":{"secretRequest":{}}}`)},
	}
	f.sessions["parent"] = domain.SessionRecord{ID: "parent", Kind: domain.KindOrchestrator, Mode: domain.SessionModeChat}
	w := New(Deps{Store: f, Chat: f, Sessions: f, Reports: f, Now: func() time.Time { return f.now },
		Hidden: func(_ context.Context, rec domain.SessionRecord) (bool, error) { return rec.ID == "sub", nil }})
	f.event(w, "sub")
	f.pass(w, time.Second)
	got := f.filed["subagent:ask:a1"]
	if got.State != domain.ReportNeedsInput || !strings.Contains(got.Note, "Run gh issue create") || !strings.Contains(got.Note, "pending_respond") {
		t.Fatalf("filed = %+v, want the parent told how to answer the approval", f.filed)
	}
	if got := f.filed["subagent:ask:s1"]; !strings.Contains(got.Note, "call request_secret yourself") {
		t.Fatalf("filed = %+v, want the parent to open its own card", f.filed)
	}
}

func TestStopTreeStopsEverythingBelowAndKeepsQuiet(t *testing.T) {
	f := newFake()
	f.add("parent", "", domain.KindWorker, domain.ActivityIdle)
	f.add("sub", "parent", domain.KindSubagent, domain.ActivityActive)
	f.add("nested", "sub", domain.KindSubagent, domain.ActivityActive)
	f.add("idle", "parent", domain.KindSubagent, domain.ActivityIdle)
	f.add("unrelated", "other", domain.KindSubagent, domain.ActivityActive)
	f.running = map[domain.SessionID]bool{"sub": true, "nested": true, "unrelated": true}
	w := f.watcher()
	if _, err := w.StopTree(context.Background(), "parent"); err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(f.interrupted, []domain.SessionID{"nested", "sub"}) {
		t.Fatalf("interrupted = %v, want the deepest first and nothing else", f.interrupted)
	}
	if !slices.Contains(f.abandoned, "parent") {
		t.Fatalf("abandoned = %v, want results still on their way to the stopped chat dropped", f.abandoned)
	}
	for _, id := range []domain.SessionID{"sub", "idle"} {
		f.add(id, "parent", domain.KindSubagent, domain.ActivityIdle)
	}
	f.outcomes["sub"] = []domain.SubagentOutcome{
		{TurnID: "t0", State: domain.TurnStateCompleted, FinalMessage: "half"}, {TurnID: "t1", State: domain.TurnStateInterrupted},
	}
	f.outcomes["idle"] = []domain.SubagentOutcome{{TurnID: "t2", State: domain.TurnStateCompleted, FinalMessage: "done"}}
	f.event(w, "sub")
	f.event(w, "idle")
	f.pass(w, 10*time.Second)
	if !f.filed["subagent:t0"].Silent || !f.filed["subagent:t1"].Silent || f.filed["subagent:t2"].Silent {
		t.Fatalf("filed = %+v, want only the stopped subagent kept quiet", f.filed)
	}
}

func TestChatOpenedInATabNeitherReportsNorStopsWithItsParent(t *testing.T) {
	f := newFake()
	f.add("parent", "", domain.KindWorker, domain.ActivityIdle)
	f.add("tab", "parent", domain.KindSubagent, domain.ActivityIdle)
	tab := f.sessions["tab"]
	tab.StartedByUser = true
	f.sessions["tab"] = tab
	f.outcomes["tab"] = []domain.SubagentOutcome{{TurnID: "t1", State: domain.TurnStateCompleted, FinalMessage: "done"}}
	w := f.watcher()
	f.event(w, "tab")
	f.pass(w, 10*time.Second)
	if len(f.filed) != 0 {
		t.Fatalf("filed = %+v, want the parent told nothing", f.filed)
	}
	if _, err := w.Result(context.Background(), "tab", "parent"); !errors.Is(err, ErrNotSubagent) || len(f.filed) != 0 {
		t.Fatalf("Result = %v, filed = %+v, want the user's chat refused", err, f.filed)
	}
	f.running = map[domain.SessionID]bool{"tab": true}
	if _, err := w.StopTree(context.Background(), "parent"); err != nil {
		t.Fatal(err)
	}
	if len(f.interrupted) != 0 {
		t.Fatalf("interrupted = %v, want the user's chat left running", f.interrupted)
	}
}

func TestStopTreeEndsAStartingSubagentAndNamesOneItCouldNotStop(t *testing.T) {
	f := newFake()
	f.add("parent", "", domain.KindWorker, domain.ActivityIdle)
	f.add("stuck", "parent", domain.KindSubagent, domain.ActivityActive)
	f.add("starting", "parent", domain.KindSubagent, domain.ActivityIdle)
	starting := f.sessions["starting"]
	starting.ProvisionState = domain.SessionProvisionProvisioning
	f.sessions["starting"] = starting
	f.interruptErr = errors.New("the agent did not answer")
	running, err := f.watcher().StopTree(context.Background(), "parent")
	if !running || !slices.Equal(f.ended, []domain.SessionID{"starting"}) {
		t.Fatalf("running = %v ended = %v, want the starting subagent ended", running, f.ended)
	}
	if !errors.Is(err, f.interruptErr) {
		t.Fatalf("err = %v, want the failed stop", err)
	}
}

func TestResultReadByTheParentIsNotDeliveredAgain(t *testing.T) {
	f := newFake()
	f.add("parent", "", domain.KindWorker, domain.ActivityActive)
	f.add("sub", "parent", domain.KindSubagent, domain.ActivityIdle)
	f.outcomes["sub"] = []domain.SubagentOutcome{{TurnID: "t1", State: domain.TurnStateCompleted, FinalMessage: "two bugs"}}
	w := f.watcher()
	read := func(caller domain.SessionID, want Result) {
		t.Helper()
		if got, err := w.Result(context.Background(), "sub", caller); err != nil || got != want {
			t.Fatalf("result = %+v, %v, want %+v", got, err, want)
		}
	}
	f.unsettled["sub"] = true
	read("parent", Result{State: "working"})
	f.unsettled["sub"] = false
	read("someone", Result{State: "done", Text: "two bugs"})
	if len(f.filed) != 0 {
		t.Fatalf("filed = %+v after someone else read it", f.filed)
	}
	read("parent", Result{State: "done", Text: "two bugs"})
	f.event(w, "sub")
	f.pass(w, 10*time.Second)
	if got := f.filed["subagent:t1"]; !got.Silent {
		t.Fatalf("filed = %+v, want it kept quiet", f.filed)
	}
	read("parent", Result{State: "done", Text: "two bugs", Delivered: true})
	if _, err := w.Result(context.Background(), "parent", ""); !errors.Is(err, ErrNotSubagent) {
		t.Fatalf("err = %v, want ErrNotSubagent", err)
	}
}

func TestWatcherEndsSubagentsOfAnEndedSession(t *testing.T) {
	f := newFake()
	f.add("parent", "", domain.KindWorker, domain.ActivityIdle)
	w := f.watcher()
	f.event(w, "parent")
	f.pass(w, time.Second)
	rec := f.sessions["parent"]
	rec.IsTerminated = true
	f.sessions["parent"] = rec
	f.event(w, "parent")
	f.pass(w, time.Second)
	if !slices.Contains(f.ended, "parent") || !slices.Contains(f.abandoned, "parent") {
		t.Fatalf("ended = %v abandoned = %v", f.ended, f.abandoned)
	}
}
