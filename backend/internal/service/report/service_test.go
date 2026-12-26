package report

import (
	"context"
	"errors"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

type fakeStore struct {
	session domain.SessionRecord
	ok      bool
	created domain.ReportRecord
	reports []domain.ReportRecord
	others  map[domain.SessionID]domain.SessionRecord
}

func (f *fakeStore) GetSession(_ context.Context, id domain.SessionID) (domain.SessionRecord, bool, error) {
	if other, found := f.others[id]; found || (f.others != nil && id != f.session.ID) {
		return other, found, nil
	}
	return f.session, f.ok, nil
}
func (f *fakeStore) CreateReport(_ context.Context, r domain.ReportRecord) (domain.ReportRecord, error) {
	f.created = r
	return r, nil
}
func (f *fakeStore) GetReport(_ context.Context, id string) (domain.ReportRecord, bool, error) {
	return f.created, f.created.ID == id, nil
}
func (f *fakeStore) ListReportsByProject(context.Context, domain.ProjectID) ([]domain.ReportRecord, error) {
	return append([]domain.ReportRecord(nil), f.reports...), nil
}

func (f *fakeStore) ListReportsBySession(_ context.Context, id domain.SessionID) ([]domain.ReportRecord, error) {
	return slices.DeleteFunc(slices.Clone(f.reports), func(r domain.ReportRecord) bool { return r.SessionID != id }), nil
}

func TestListProjectOfNamedSessions(t *testing.T) {
	at := time.Date(2026, 9, 15, 1, 2, 3, 0, time.UTC)
	st := &fakeStore{reports: []domain.ReportRecord{
		{ID: "late", SessionID: "w1", ProjectID: "ao", CreatedAt: at.Add(time.Second)},
		{ID: "early", SessionID: "w2", ProjectID: "ao", CreatedAt: at},
		{ID: "other-worker", SessionID: "w3", ProjectID: "ao", CreatedAt: at},
		{ID: "other-project", SessionID: "w4", ProjectID: "else", CreatedAt: at},
	}}
	got, err := New(Deps{Store: st}).ListProject(context.Background(), "ao", "w1", "w4", "w2", "w1")
	if err != nil || len(got) != 2 || got[0].ID != "early" || got[1].ID != "late" {
		t.Fatalf("reports = %+v, err = %v", got, err)
	}
}

func TestListProjectIsReadOnlyAndOrdered(t *testing.T) {
	at := time.Date(2026, 9, 15, 1, 2, 3, 0, time.UTC)
	outputs := []domain.ReportOutput{
		{Kind: domain.ReportOutputArtifact, Reference: "first"},
		{Kind: domain.ReportOutputArtifact, Reference: "second"},
	}
	st := &fakeStore{reports: []domain.ReportRecord{
		{ID: "c", CreatedAt: at.Add(time.Second)},
		{ID: "b", CreatedAt: at, Outputs: outputs},
		{ID: "a", CreatedAt: at},
	}}
	got, err := New(Deps{Store: st}).ListProject(context.Background(), "ao")
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 3 || got[0].ID != "a" || got[1].ID != "b" || got[2].ID != "c" {
		t.Fatalf("report order = %+v", got)
	}
	if len(got[1].Outputs) != 2 || got[1].Outputs[0].Reference != "first" || got[1].Outputs[1].Reference != "second" {
		t.Fatalf("output position order = %+v", got[1].Outputs)
	}
}

func TestCreateDerivesOwnershipAndFixedDeliveryDeadlines(t *testing.T) {
	now := time.Date(2026, 9, 7, 1, 2, 3, 0, time.UTC)
	tests := []struct {
		name      string
		input     CreateInput
		available time.Time
		settles   time.Time
	}{
		{name: "free form batches for one hour", input: CreateInput{Message: "status"}, available: now.Add(time.Hour)},
		{name: "output only batches for one hour", input: CreateInput{Outputs: []domain.ReportOutput{{Kind: domain.ReportOutputArtifact, Reference: "result"}}}, available: now.Add(time.Hour)},
		{name: "checkpoint batches for one hour", input: CreateInput{State: domain.ReportCheckpoint, Note: "checkpoint"}, available: now.Add(time.Hour)},
		{name: "needs input is immediate", input: CreateInput{State: domain.ReportNeedsInput, Note: "A or B?"}, available: now},
		{name: "stuck is immediate", input: CreateInput{State: domain.ReportStuck, Note: "blocked"}, available: now},
		{name: "done settles for five minutes", input: CreateInput{State: domain.ReportDone, Note: "finished"}, available: now.Add(5 * time.Minute), settles: now.Add(5 * time.Minute)},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			st := &fakeStore{ok: true, session: domain.SessionRecord{ID: "ao-7", ProjectID: "ao", Kind: domain.KindWorker}}
			s := New(Deps{Store: st, Now: func() time.Time { return now }, NewID: func() string { return "rpt_1" }})
			tc.input.SessionID = "ao-7"
			r, err := s.Create(context.Background(), tc.input)
			if err != nil {
				t.Fatal(err)
			}
			if r.ID != "rpt_1" || r.ProjectID != "ao" || r.DeliveryState != domain.ReportPending || r.RepeatCount != 1 || !r.AvailableAt.Equal(tc.available) || !r.SettlementDeadline.Equal(tc.settles) {
				t.Fatalf("report=%+v", r)
			}
		})
	}
}

func TestCreateDefendsValidationAndOwnership(t *testing.T) {
	worker := &fakeStore{ok: true, session: domain.SessionRecord{ID: "ao-2", ProjectID: "ao", Kind: domain.KindWorker}}
	routineWorker := &fakeStore{ok: true, session: domain.SessionRecord{ID: "ao-3", ProjectID: "ao", Kind: domain.KindWorker, RequestedOutput: domain.RequestedOutputRoutine}}
	for _, tc := range []struct {
		name  string
		store *fakeStore
		input CreateInput
	}{
		{"missing session", worker, CreateInput{Message: "message"}},
		{"unknown session", &fakeStore{}, CreateInput{SessionID: "ao-2", State: domain.ReportDone, Note: "done"}},
		{"orchestrator", &fakeStore{ok: true, session: domain.SessionRecord{ID: "ao-1", ProjectID: "ao", Kind: domain.KindOrchestrator}}, CreateInput{SessionID: "ao-1", State: domain.ReportDone, Note: "done"}},
		{"bad state", worker, CreateInput{SessionID: "ao-2", State: "bad", Note: "note"}},
		{"bad PR", worker, CreateInput{SessionID: "ao-2", Outputs: []domain.ReportOutput{{Kind: domain.ReportOutputPRCreated, Reference: "https://example.com/x"}}}},
		{"long note", worker, CreateInput{SessionID: "ao-2", State: domain.ReportDone, Note: strings.Repeat("x", domain.MaxReportTextCharacters+1)}},
		{"routine note over its limit", routineWorker, CreateInput{SessionID: "ao-3", State: domain.ReportDone, Note: strings.Repeat("x", domain.MaxReportNoteCharacters+1)}},
		{"routine checkpoint over the usual limit", routineWorker, CreateInput{SessionID: "ao-3", State: domain.ReportCheckpoint, Note: strings.Repeat("x", domain.MaxReportTextCharacters+1)}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			_, err := New(Deps{Store: tc.store}).Create(context.Background(), tc.input)
			if err == nil {
				t.Fatal("expected error")
			}
		})
	}
}

type artifactCalls []string

func (a *artifactCalls) RecordReportedArtifact(_ context.Context, id domain.SessionID, reference string) {
	*a = append(*a, string(id)+" "+reference)
}

func TestCreateShowsEachReportedArtifactAfterTheReportIsStored(t *testing.T) {
	st := &fakeStore{ok: true, session: domain.SessionRecord{ID: "ao-7", ProjectID: "ao", Kind: domain.KindWorker}}
	var calls artifactCalls
	r, err := New(Deps{Store: st, Artifacts: &calls}).Create(context.Background(), CreateInput{
		SessionID: "ao-7", State: domain.ReportDone, Note: "done",
		Outputs: []domain.ReportOutput{
			{Kind: domain.ReportOutputArtifact, Reference: "report.html"},
			{Kind: domain.ReportOutputPRCreated, Reference: "https://github.com/o/r/pull/1"},
			{Kind: domain.ReportOutputArtifact, Reference: "/abs/notes.md"},
		},
	})
	if err != nil || r.ID == "" || st.created.ID != r.ID {
		t.Fatalf("report = %+v, %v", r, err)
	}
	if len(calls) != 2 || calls[0] != "ao-7 report.html" || calls[1] != "ao-7 /abs/notes.md" {
		t.Fatalf("recorded = %q, want the two artifacts in order", calls)
	}

	// A refused report shows nothing.
	calls = nil
	if _, err := New(Deps{Store: &fakeStore{}, Artifacts: &calls}).Create(context.Background(), CreateInput{
		SessionID: "ao-7", Outputs: []domain.ReportOutput{{Kind: domain.ReportOutputArtifact, Reference: "report.html"}},
	}); err == nil || len(calls) != 0 {
		t.Fatalf("unknown session: err = %v, recorded %q", err, calls)
	}
}

func TestCreateTargetsTheSessionThatStartedTheWorkerUnlessItIsAnOrchestrator(t *testing.T) {
	tests := []struct {
		name   string
		parent domain.SessionID
		others map[domain.SessionID]domain.SessionRecord
		want   domain.SessionID
	}{
		{name: "worker parent", parent: "lead", others: map[domain.SessionID]domain.SessionRecord{"lead": {ID: "lead", ProjectID: "p", Kind: domain.KindWorker}}, want: "lead"},
		{name: "orchestrator parent", parent: "orch", others: map[domain.SessionID]domain.SessionRecord{"orch": {ID: "orch", ProjectID: "p", Kind: domain.KindOrchestrator}}},
		{name: "parent on another machine", parent: "remote-7", others: map[domain.SessionID]domain.SessionRecord{}},
		{name: "no parent"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			st := &fakeStore{session: domain.SessionRecord{ID: "kid", ProjectID: "p", Kind: domain.KindWorker, ParentSessionID: tt.parent}, ok: true, others: tt.others}
			if _, err := New(Deps{Store: st}).Create(context.Background(), CreateInput{SessionID: "kid", State: domain.ReportDone, Note: "done"}); err != nil {
				t.Fatal(err)
			}
			if st.created.TargetSessionID != tt.want {
				t.Fatalf("target = %q, want %q", st.created.TargetSessionID, tt.want)
			}
		})
	}
}

// askingStore is a project whose orchestrator may be live, and whose sessions'
// newest questions can be escalated.
type askingStore struct {
	fakeStore
	sessions  []domain.SessionRecord
	escalated []domain.SessionID
}

func (a *askingStore) ListSessions(context.Context, domain.ProjectID) ([]domain.SessionRecord, error) {
	return a.sessions, nil
}

func (a *askingStore) EscalateQuestion(_ context.Context, id domain.SessionID, _ time.Time) (bool, error) {
	if id != "ao-7" {
		return false, nil
	}
	a.escalated = append(a.escalated, id)
	return true, nil
}

// A needs-input report asks something. Status notes filed as needs-input
// ("#11218 complete", "Restoration check complete") held sessions with a "?"
// nobody could answer.
func TestCreateRefusesANeedsInputReportThatAsksNothing(t *testing.T) {
	st := &fakeStore{ok: true, session: domain.SessionRecord{ID: "ao-7", ProjectID: "ao", Kind: domain.KindWorker}}
	_, err := New(Deps{Store: st}).Create(context.Background(), CreateInput{SessionID: "ao-7", State: domain.ReportNeedsInput, Note: "#11218 complete at 71b4ff1, MERGEABLE"})
	if err == nil || !strings.Contains(err.Error(), "--checkpoint") || !strings.Contains(err.Error(), "--done") {
		t.Fatalf("err = %v, want a refusal pointing at --checkpoint and --done", err)
	}
	if st.created.ID != "" {
		t.Fatalf("stored %+v, want nothing stored", st.created)
	}
}

// A question goes to the project's live orchestrator unless it names the user
// or asks for them; with no orchestrator, it asks the user.
func TestCreateAsksTheProjectsOrchestratorUnlessTheQuestionIsTheUsers(t *testing.T) {
	orchestrator := domain.SessionRecord{ID: "ao-orch", ProjectID: "ao", Kind: domain.KindOrchestrator, Activity: domain.Activity{State: domain.ActivityIdle}}
	gone := orchestrator
	gone.IsTerminated = true
	for _, tc := range []struct {
		name     string
		sessions []domain.SessionRecord
		input    CreateInput
		want     domain.ReportAudience
		asked    domain.SessionID
	}{
		{"a question asks the orchestrator", []domain.SessionRecord{orchestrator}, CreateInput{State: domain.ReportNeedsInput, Note: "Should #11901 wait for master's fix?"}, domain.ReportForOrchestrator, "ao-orch"},
		{"so does a stuck report", []domain.SessionRecord{orchestrator}, CreateInput{State: domain.ReportStuck, Note: "GitHub logs unreachable"}, domain.ReportForOrchestrator, "ao-orch"},
		{"one that names the user asks the user", []domain.SessionRecord{orchestrator}, CreateInput{State: domain.ReportNeedsInput, Note: "Darren, use A, B, or C for this folder?"}, domain.ReportForUser, ""},
		{"--for user asks the user", []domain.SessionRecord{orchestrator}, CreateInput{State: domain.ReportNeedsInput, Note: "Push to QA Manager?", For: domain.ReportForUser}, domain.ReportForUser, ""},
		{"--for orchestrator wins over the name", []domain.SessionRecord{orchestrator}, CreateInput{State: domain.ReportNeedsInput, Note: "Has Darren approved this?", For: domain.ReportForOrchestrator}, domain.ReportForOrchestrator, "ao-orch"},
		{"with no live orchestrator the user", []domain.SessionRecord{gone}, CreateInput{State: domain.ReportNeedsInput, Note: "A or B?", For: domain.ReportForOrchestrator}, domain.ReportForUser, ""},
		{"a checkpoint asks no one", []domain.SessionRecord{orchestrator}, CreateInput{State: domain.ReportCheckpoint, Note: "half way"}, "", ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			st := &askingStore{fakeStore: fakeStore{ok: true, session: domain.SessionRecord{ID: "ao-7", ProjectID: "ao", Kind: domain.KindWorker}}, sessions: tc.sessions}
			tc.input.SessionID = "ao-7"
			r, err := New(Deps{Store: st, UserName: func() string { return "Darren" }}).Create(context.Background(), tc.input)
			if err != nil {
				t.Fatal(err)
			}
			if r.Audience != tc.want || r.AudienceSessionID != tc.asked {
				t.Fatalf("audience = %q %q, want %q %q", r.Audience, r.AudienceSessionID, tc.want, tc.asked)
			}
		})
	}
	st := &askingStore{fakeStore: fakeStore{ok: true, session: domain.SessionRecord{ID: "ao-7", ProjectID: "ao", Kind: domain.KindWorker}}}
	if _, err := New(Deps{Store: st}).Create(context.Background(), CreateInput{SessionID: "ao-7", State: domain.ReportCheckpoint, Note: "half way", For: domain.ReportForUser}); err == nil {
		t.Fatal("--for on a checkpoint was accepted")
	}
}

// A task the user started brings its questions to them (#12030): its reports
// do not wake the orchestrator, so asking it would leave the question waiting
// half an hour. --for orchestrator still asks the orchestrator.
func TestCreateAsksTheUserForATaskTheyStarted(t *testing.T) {
	orchestrator := domain.SessionRecord{ID: "ao-orch", ProjectID: "ao", Kind: domain.KindOrchestrator, Activity: domain.Activity{State: domain.ActivityIdle}}
	for _, tc := range []struct {
		input CreateInput
		want  domain.ReportAudience
		asked domain.SessionID
	}{
		{CreateInput{State: domain.ReportNeedsInput, Note: "A or B?"}, domain.ReportForUser, ""},
		{CreateInput{State: domain.ReportNeedsInput, Note: "A or B?", For: domain.ReportForOrchestrator}, domain.ReportForOrchestrator, "ao-orch"},
	} {
		st := &askingStore{fakeStore: fakeStore{ok: true, session: domain.SessionRecord{ID: "ao-7", ProjectID: "ao", Kind: domain.KindWorker, StartedByUser: true}}, sessions: []domain.SessionRecord{orchestrator}}
		tc.input.SessionID = "ao-7"
		r, err := New(Deps{Store: st}).Create(context.Background(), tc.input)
		if err != nil {
			t.Fatal(err)
		}
		if r.Audience != tc.want || r.AudienceSessionID != tc.asked {
			t.Fatalf("for %q: audience = %q %q, want %q %q", tc.input.For, r.Audience, r.AudienceSessionID, tc.want, tc.asked)
		}
	}
}

// An orchestrator hands a question it cannot answer to the user.
func TestEscalateHandsTheQuestionToTheUser(t *testing.T) {
	st := &askingStore{}
	s := New(Deps{Store: st})
	if err := s.Escalate(context.Background(), "ao-7"); err != nil || len(st.escalated) != 1 {
		t.Fatalf("err = %v, escalated = %v", err, st.escalated)
	}
	if err := s.Escalate(context.Background(), "ao-9"); err == nil || !strings.Contains(err.Error(), "no question") {
		t.Fatalf("err = %v, want no question to escalate", err)
	}
}

// A worker another worker started reports to it (#10636), so its question
// asks that session, not the project's orchestrator; --for user still asks
// the user.
func TestCreateAsksTheSessionThatStartedTheWorker(t *testing.T) {
	orchestrator := domain.SessionRecord{ID: "ao-orch", ProjectID: "ao", Kind: domain.KindOrchestrator, Activity: domain.Activity{State: domain.ActivityIdle}}
	for _, tc := range []struct {
		input CreateInput
		want  domain.ReportAudience
		asked domain.SessionID
	}{
		{CreateInput{State: domain.ReportNeedsInput, Note: "Which fixture should I extend?"}, domain.ReportForOrchestrator, "lead"},
		{CreateInput{State: domain.ReportNeedsInput, Note: "Push to QA?", For: domain.ReportForUser}, domain.ReportForUser, ""},
	} {
		st := &askingStore{fakeStore: fakeStore{ok: true,
			session: domain.SessionRecord{ID: "ao-7", ProjectID: "ao", Kind: domain.KindWorker, ParentSessionID: "lead"},
			others:  map[domain.SessionID]domain.SessionRecord{"lead": {ID: "lead", ProjectID: "ao", Kind: domain.KindWorker}},
		}, sessions: []domain.SessionRecord{orchestrator}}
		tc.input.SessionID = "ao-7"
		r, err := New(Deps{Store: st}).Create(context.Background(), tc.input)
		if err != nil {
			t.Fatal(err)
		}
		if r.TargetSessionID != "lead" || r.Audience != tc.want || r.AudienceSessionID != tc.asked {
			t.Fatalf("report = target %q audience %q asked %q, want target lead audience %q asked %q", r.TargetSessionID, r.Audience, r.AudienceSessionID, tc.want, tc.asked)
		}
	}
}

// A first name that is also a word does not address the user: with git name
// "Will Smith", "Will the cache survive restarts?" asks the orchestrator. The
// user is addressed by a leading "Will," or a closing ", Will?", by @Will, or
// by their full name.
func TestCreateAsksTheUserOnlyWhenTheNoteAddressesThem(t *testing.T) {
	orchestrator := domain.SessionRecord{ID: "ao-orch", ProjectID: "ao", Kind: domain.KindOrchestrator, Activity: domain.Activity{State: domain.ActivityIdle}}
	for note, want := range map[string]domain.ReportAudience{
		"Will the cache survive restarts?":       domain.ReportForOrchestrator,
		"Which branch will this land on?":        domain.ReportForOrchestrator,
		"Will, use A or B for this folder?":      domain.ReportForUser,
		"Tests pass. Will: ship it or wait?":     domain.ReportForUser,
		"Should I merge it now, Will?":           domain.ReportForUser,
		"@Will which account should I use?":      domain.ReportForUser,
		"Has Will Smith approved the migration?": domain.ReportForUser,
	} {
		st := &askingStore{fakeStore: fakeStore{ok: true, session: domain.SessionRecord{ID: "ao-7", ProjectID: "ao", Kind: domain.KindWorker}}, sessions: []domain.SessionRecord{orchestrator}}
		r, err := New(Deps{Store: st, UserName: func() string { return "Will Smith" }}).Create(context.Background(), CreateInput{SessionID: "ao-7", State: domain.ReportNeedsInput, Note: note})
		if err != nil {
			t.Fatal(err)
		}
		if r.Audience != want {
			t.Errorf("%q asks %q, want %q", note, r.Audience, want)
		}
	}
}

type insideStore struct {
	fakeStore
	inside   *bool
	outsides int
}

func (s *insideStore) CreateReport(ctx context.Context, r domain.ReportRecord) (domain.ReportRecord, error) {
	if !*s.inside {
		s.outsides++
	}
	return s.fakeStore.CreateReport(ctx, r)
}

func TestCreateInsertsAndClassifiesInsideOneSerializedStep(t *testing.T) {
	inside := false
	st := &insideStore{fakeStore: fakeStore{session: domain.SessionRecord{ID: "w", ProjectID: "p", Kind: domain.KindWorker}, ok: true}, inside: &inside}
	classified, classifiedOutside, serialized := 0, 0, 0
	svc := New(Deps{
		Store: st,
		OnCreated: func(context.Context, domain.ReportRecord) {
			classified++
			if !inside {
				classifiedOutside++
			}
		},
		Serialize: func(_ context.Context, fn func()) error {
			serialized++
			inside = true
			fn()
			inside = false
			return nil
		},
	})
	if _, err := svc.Create(context.Background(), CreateInput{SessionID: "w", State: domain.ReportStuck, Note: "blocked"}); err != nil {
		t.Fatal(err)
	}
	if err := svc.FileForSubagent(context.Background(), domain.SessionRecord{ID: "w", ProjectID: "p", Kind: domain.KindSubagent}, SubagentReport{ID: "rpt_sub", State: domain.ReportDone, Note: "done"}); err != nil {
		t.Fatal(err)
	}
	if serialized != 2 || classified != 2 || st.outsides != 0 || classifiedOutside != 0 {
		t.Fatalf("serialized %d, classified %d; outside: inserts %d, classifications %d", serialized, classified, st.outsides, classifiedOutside)
	}
}

type watchStore struct {
	insideStore
	reads, outsideReads int
}

func (s *watchStore) GetOrchestratorFollowUp(_ context.Context, id string) (domain.OrchestratorFollowUp, bool, error) {
	s.reads++
	if !*s.inside {
		s.outsideReads++
	}
	return domain.OrchestratorFollowUp{ID: id, ProjectID: "p", TargetSessionID: "w", Kind: domain.FollowUpEventWatch,
		MatchState: "checkpoint", Instruction: "it runs", Status: domain.FollowUpOpen}, true, nil
}

func TestWatchConfirmationIsCheckedInsideTheSerializedStep(t *testing.T) {
	inside := false
	st := &watchStore{insideStore: insideStore{fakeStore: fakeStore{session: domain.SessionRecord{ID: "w", ProjectID: "p", Kind: domain.KindWorker}, ok: true}, inside: &inside}}
	svc := New(Deps{Store: st, Serialize: func(_ context.Context, fn func()) error { inside = true; fn(); inside = false; return nil }})
	if _, err := svc.Create(context.Background(), CreateInput{SessionID: "w", State: domain.ReportCheckpoint, Note: "it runs", FollowUpID: "fu_1"}); err != nil {
		t.Fatal(err)
	}
	if st.reads == 0 || st.outsideReads != 0 {
		t.Fatalf("watch read %d times, %d outside the serialized step", st.reads, st.outsideReads)
	}
}

func TestCreateStoresNothingWhenTheSerializedStepCannotStart(t *testing.T) {
	st := &fakeStore{session: domain.SessionRecord{ID: "w", ProjectID: "p", Kind: domain.KindWorker}, ok: true}
	svc := New(Deps{Store: st, Serialize: func(context.Context, func()) error { return context.Canceled }})
	if _, err := svc.Create(context.Background(), CreateInput{SessionID: "w", State: domain.ReportStuck, Note: "blocked"}); !errors.Is(err, context.Canceled) {
		t.Fatalf("Create = %v, want context.Canceled", err)
	}
	if st.created.ID != "" {
		t.Fatalf("stored %+v", st.created)
	}
}

func TestCreateTakesARoutinesWholeResultInItsDoneNote(t *testing.T) {
	store := &fakeStore{ok: true, session: domain.SessionRecord{ID: "ao-3", ProjectID: "ao", Kind: domain.KindWorker, RequestedOutput: domain.RequestedOutputRoutine}}
	note := strings.Repeat("x", domain.MaxReportNoteCharacters)
	rec, err := New(Deps{Store: store}).Create(context.Background(), CreateInput{SessionID: "ao-3", State: domain.ReportDone, Note: note})
	if err != nil || rec.Note != note {
		t.Fatalf("routine done note of %d characters: %v", len(note), err)
	}
}

func TestCreateNamesTheNoteLimitForALongNoteFromAnOrdinaryWorker(t *testing.T) {
	store := &fakeStore{ok: true, session: domain.SessionRecord{ID: "ao-2", ProjectID: "ao", Kind: domain.KindWorker}}
	_, err := New(Deps{Store: store}).Create(context.Background(), CreateInput{SessionID: "ao-2", State: domain.ReportDone, Note: strings.Repeat("x", domain.MaxReportTextCharacters+1)})
	if err == nil || !strings.Contains(err.Error(), "at most 1000 characters") {
		t.Fatalf("long note from an ordinary worker = %v, want the limit named", err)
	}
}
