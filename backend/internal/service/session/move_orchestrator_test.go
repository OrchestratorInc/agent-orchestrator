package session

import (
	"bytes"
	"compress/gzip"
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// orchestratorMoves is a moveStore that also keeps which orchestrators took
// their routines and follow-ups along, and the project's orchestrator agent.
type orchestratorMoves struct {
	moveStore
	along *[]domain.SessionID
}

func newOrchestratorMoves(st *fakeStore) orchestratorMoves {
	return orchestratorMoves{moveStore: moveStore{fakeStore: st}, along: &[]domain.SessionID{}}
}

func (m orchestratorMoves) MarkOrchestratorMoved(ctx context.Context, id domain.SessionID, move domain.SessionMove, at time.Time) (bool, error) {
	ok, err := m.MarkSessionMoved(ctx, id, move, at)
	if ok {
		*m.along = append(*m.along, id)
	}
	return ok, err
}

func (m orchestratorMoves) SetProjectOrchestratorAgent(ctx context.Context, id string, harness domain.AgentHarness) (bool, error) {
	return (&settingsSavingStore{fakeStore: m.fakeStore}).SetProjectOrchestratorAgent(ctx, id, harness)
}

// elsewhere knows where the orchestrator that moved is now, and keeps the
// sessions that were recorded as its workers in other places.
type elsewhere struct {
	linkedMoves
	now     *domain.SessionRef
	err     error
	started []domain.SessionRef
	failAt  int
}

func (e *elsewhere) OrchestratorNow(context.Context, domain.ProjectID, domain.SessionMove) (*domain.SessionRef, error) {
	return e.now, e.err
}

func (e *elsewhere) StartedElsewhere(_ context.Context, _ domain.ProjectID, session domain.SessionRef) error {
	if e.failAt > 0 && len(e.started) == e.failAt {
		return errors.New("disk full")
	}
	e.started = append(e.started, session)
	return nil
}

func movingOrchestrator() domain.SessionRecord {
	return domain.SessionRecord{
		ID: "mer-1", ProjectID: "mer", Kind: domain.KindOrchestrator, Harness: domain.HarnessClaudeCode, Mode: domain.SessionModeChat,
		Activity: domain.Activity{State: domain.ActivityExited}, Metadata: domain.SessionMetadata{WorkspacePath: "/ws/mer-1", Branch: "ao/mer-1"},
	}
}

func TestAnOrchestratorMovesAsItsConversation(t *testing.T) {
	ctx := context.Background()
	for _, project := range []domain.ProjectRecord{
		{ID: "mer", Kind: domain.ProjectKindSingleRepo, Path: "/no/repo", RepoOriginURL: "https://github.com/acme/app"},
		{ID: "mer", Kind: domain.ProjectKindSingleRepo, Path: "/no/repo"},
		{ID: "mer", Kind: domain.ProjectKindWorkspace, Path: "/no/repo"},
		{ID: "mer", Kind: domain.ProjectKindScratch},
	} {
		t.Run(string(project.Kind)+" "+project.RepoOriginURL, func(t *testing.T) {
			st := newFakeStore()
			st.projects["mer"] = project
			running := movingOrchestrator()
			running.Activity.State = domain.ActivityActive
			st.sessions["mer-1"] = running
			svc := NewWithDeps(Deps{Manager: &fakeCommander{}, Store: newOrchestratorMoves(st)})
			preview, err := svc.PreviewConversationMove(ctx, "mer-1")
			if err != nil || !preview.ConversationOnly || preview.Branch != "" || len(preview.Changes) != 0 {
				t.Fatalf("preview = %+v, %v", preview, err)
			}
			if _, err := svc.ExportMove(ctx, "mer-1", MoveExportInput{MoveID: "m1", ConversationOnly: true}); moveRefusal(t, err).Code != "MOVE_AGENT_RUNNING" {
				t.Fatalf("export while it runs: %v", err)
			}
			st.sessions["mer-1"] = movingOrchestrator()
			for range 2 {
				out, err := svc.ExportMove(ctx, "mer-1", MoveExportInput{MoveID: "m1", SourceLabel: "Studio", ConversationOnly: true})
				if err != nil {
					t.Fatal(err)
				}
				m := out.Manifest
				if !out.ConversationOnly || m.Branch != "" || m.Tip != "" || m.WIP || len(m.Repositories) != 0 || m.SourceLabel != "Studio" || m.Mode != domain.SessionModeChat {
					t.Errorf("export = %+v", out)
				}
				if want := domain.RepositoryKey(project.RepoOriginURL); m.RepoKey != want {
					t.Errorf("repoKey %q, want %q", m.RepoKey, want)
				}
			}
			if got := st.sessions["mer-1"].MoveStarted; got != "m1" {
				t.Errorf("move in progress %q", got)
			}
		})
	}
}

func TestWhatMovesAsAConversationOnly(t *testing.T) {
	ctx := context.Background()
	for _, tc := range []struct {
		name             string
		change           func(*domain.SessionRecord)
		conversationOnly bool
		want             string
	}{
		{"an orchestrator with its files", func(*domain.SessionRecord) {}, false, "MOVE_UNSUPPORTED_SESSION"},
		{"a worker", func(r *domain.SessionRecord) { r.Kind = domain.KindWorker }, true, "MOVE_UNSUPPORTED_SESSION"},
		{"one that ended", func(r *domain.SessionRecord) { r.IsTerminated = true }, true, "SESSION_TERMINATED"},
		{"one that moved", func(r *domain.SessionRecord) { r.MovedTo = &domain.SessionMove{MoveID: "m0"} }, true, "SESSION_MOVED"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			st := newFakeStore()
			st.projects["mer"] = domain.ProjectRecord{ID: "mer", Path: "/no/repo", RepoOriginURL: "https://github.com/acme/app"}
			rec := movingOrchestrator()
			tc.change(&rec)
			st.sessions["mer-1"] = rec
			svc := NewWithDeps(Deps{Manager: &fakeCommander{}, Store: newOrchestratorMoves(st)})
			_, err := svc.ExportMove(ctx, "mer-1", MoveExportInput{MoveID: "m1", ConversationOnly: tc.conversationOnly})
			if code := moveRefusal(t, err).Code; code != tc.want {
				t.Errorf("refused with %s, want %s", code, tc.want)
			}
			if st.sessions["mer-1"].MoveStarted != "" {
				t.Error("a refused move is in progress")
			}
		})
	}
}

func TestAnOrchestratorThatMovedLeavesOnce(t *testing.T) {
	ctx := context.Background()
	st := newFakeStore()
	rec := movingOrchestrator()
	rec.MoveStarted = "m1"
	st.sessions["mer-1"] = rec
	store := newOrchestratorMoves(st)
	fc := &fakeCommander{killFunc: func(id domain.SessionID) {
		rec := st.sessions[id]
		rec.IsTerminated = true
		st.sessions[id] = rec
	}}
	svc := NewWithDeps(Deps{Manager: fc, Store: store})
	in := MoveCompleteInput{Destination: domain.SessionMove{MoveID: "m1", OrgID: "org", SessionID: "c-1"}}
	for range 2 {
		if _, err := svc.CompleteMove(ctx, "mer-1", in); err != nil {
			t.Fatal(err)
		}
	}
	moved := st.sessions["mer-1"]
	if len(*store.along) != 1 || len(fc.killed) != 1 || len(fc.sent) != 0 || moved.MovedTo == nil || moved.MovedTo.SessionID != "c-1" {
		t.Errorf("took along %v, ended %v, told %v, moved to %+v", *store.along, fc.killed, fc.sent, moved.MovedTo)
	}
	if ended, err := svc.AbandonMove(ctx, "mer-1", "m1"); ended || moveRefusal(t, err).Code != "SESSION_MOVED" {
		t.Errorf("abandoned after it moved: %v, %v", ended, err)
	}
}

func TestAnOrchestratorWhoseMoveEndedKeepsItsState(t *testing.T) {
	ctx := context.Background()
	st := newFakeStore()
	rec := movingOrchestrator()
	rec.MoveStarted = "m1"
	st.sessions["mer-1"] = rec
	store := newOrchestratorMoves(st)
	fc := &fakeCommander{}
	svc := NewWithDeps(Deps{Manager: fc, Store: store})
	if ended, err := svc.AbandonMove(ctx, "mer-1", "m1"); err != nil || !ended {
		t.Fatal(ended, err)
	}
	_, err := svc.CompleteMove(ctx, "mer-1", MoveCompleteInput{Destination: domain.SessionMove{MoveID: "m1", OrgID: "org", SessionID: "c-1"}})
	if code := moveRefusal(t, err).Code; code != "MOVE_NOT_IN_PROGRESS" || len(*store.along) != 0 || len(fc.killed) != 0 {
		t.Errorf("a late completion: %s, took along %v, ended %v", code, *store.along, fc.killed)
	}
}

func TestAnOrchestratorThatRunsElsewhereIsNotStartedHere(t *testing.T) {
	ctx := context.Background()
	inCloud := &domain.SessionRef{Place: domain.PlaceCloud, SessionID: "c-1"}
	for _, tc := range []struct {
		name       string
		now        *domain.SessionRef
		err        error
		newer      bool
		want       EnsureChatState
		wantPlace  string
		wantAt     string
		wantFailed bool
	}{
		{name: "in Cloud", now: inCloud, want: EnsureChatElsewhere, wantPlace: "cloud", wantAt: "c-1"},
		{name: "moved on to another computer", now: &domain.SessionRef{Place: "h_studio", SessionID: "app-4"}, want: EnsureChatElsewhere, wantPlace: "h_studio", wantAt: "app-4"},
		{name: "it ended there", want: EnsureChatReady},
		{name: "a newer one ended here", now: inCloud, newer: true, want: EnsureChatReady},
		{name: "unknown", err: errors.New("database is locked"), wantFailed: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			st := newFakeStore()
			st.projects["mer"] = domain.ProjectRecord{ID: "mer"}
			at := time.Date(2026, 12, 25, 10, 0, 0, 0, time.UTC)
			rec := movingOrchestrator()
			rec.IsTerminated, rec.CreatedAt = true, at
			rec.MovedTo = &domain.SessionMove{MoveID: "m1", OrgID: "org", SessionID: "c-1", At: at}
			st.sessions["mer-1"] = rec
			if tc.newer {
				st.sessions["mer-2"] = domain.SessionRecord{ID: "mer-2", ProjectID: "mer", Kind: domain.KindOrchestrator, Harness: domain.HarnessCodex, IsTerminated: true, CreatedAt: at.Add(time.Hour)}
			}
			fc := &ensureChatCommander{fakeCommander: &fakeCommander{restoreErr: errors.New("gone")}, chatAgents: map[domain.AgentHarness]bool{domain.HarnessClaudeCode: true}, store: st}
			fc.spawnFunc = func(cfg ports.SpawnConfig) domain.SessionRecord {
				return domain.SessionRecord{ID: "mer-9", ProjectID: cfg.ProjectID, Kind: cfg.Kind, Harness: domain.HarnessClaudeCode, Mode: cfg.RequestedMode}
			}
			svc := &Service{manager: fc, store: &settingsSavingStore{fakeStore: st}, moveParents: &elsewhere{now: tc.now, err: tc.err}}

			got, err := svc.EnsureChatOrchestrator(ctx, "mer")
			if (err != nil) != tc.wantFailed {
				t.Fatalf("err = %v", err)
			}
			if got.State != tc.want {
				t.Fatalf("result = %+v, want %s", got, tc.want)
			}
			if tc.want == EnsureChatElsewhere && (got.Elsewhere.Place != tc.wantPlace || got.Elsewhere.SessionID != tc.wantAt || got.Session.ID != "mer-1") {
				t.Errorf("elsewhere = %+v", got.Elsewhere)
			}
			if fc.spawned != (tc.want == EnsureChatReady) {
				t.Errorf("started one here: %v", fc.spawned)
			}
			if tc.want != EnsureChatElsewhere {
				return
			}
			_, err = svc.SpawnOrchestrator(ctx, "mer", false, "", "")
			if refusal := moveRefusal(t, err); refusal.Code != "ORCHESTRATOR_ELSEWHERE" || refusal.Details["place"] != tc.wantPlace || fc.spawned {
				t.Errorf("start without clean: %v, started %v", refusal, fc.spawned)
			}
			if _, err := svc.SpawnOrchestrator(ctx, "mer", true, "", ""); err != nil || !fc.spawned {
				t.Errorf("start in its place: %v, started %v", err, fc.spawned)
			}
		})
	}
}

func orchestratorImport() MoveImportInput {
	return MoveImportInput{
		ProjectID: "mer", MoveID: "m-2", Kind: domain.KindOrchestrator, HandoffNote: "NOTE", Workers: []string{"c-7", "c-8"},
		Manifest: MoveManifest{SourceSessionID: "c-1", SourceLabel: "AO Cloud", Harness: domain.HarnessCodex, Model: "m", Mode: domain.SessionModeChat, DisplayName: "Weber"},
	}
}

func TestAnOrchestratorArrivesOnce(t *testing.T) {
	ctx := context.Background()
	st := newFakeStore()
	st.projects["mer"] = domain.ProjectRecord{ID: "mer", Path: "/no/repo", Config: domain.ProjectConfig{Orchestrator: domain.RoleOverride{Harness: domain.HarnessClaudeCode}}}
	links := &elsewhere{}
	workersAtStart := 0
	fc := &fakeCommander{spawnFunc: func(cfg ports.SpawnConfig) domain.SessionRecord {
		workersAtStart = len(links.started)
		rec := domain.SessionRecord{ID: "mer-9", ProjectID: cfg.ProjectID, Kind: cfg.Kind, Harness: cfg.Harness, Mode: cfg.RequestedMode,
			ClientRequestID: cfg.ClientRequestID, ClientRequestHash: cfg.ClientRequestHash, ClientRequestCommitted: true}
		st.sessions[rec.ID] = rec
		return rec
	}}
	store := newOrchestratorMoves(st)
	svc := NewWithDeps(Deps{Manager: fc, Store: store})
	svc.SetMoveParents(links)
	for range 2 {
		out, err := svc.ImportMove(ctx, orchestratorImport())
		if err != nil || out.Session.ID != "mer-9" {
			t.Fatalf("import = %+v, %v", out, err)
		}
	}
	cfg := fc.spawnedCfg
	if fc.spawnCalls != 1 || cfg.Kind != domain.KindOrchestrator || cfg.Branch != "" || cfg.Harness != domain.HarnessCodex || cfg.Prompt != "NOTE" ||
		cfg.RequestedMode != domain.SessionModeChat || cfg.DisplayName != "Weber" || cfg.AgentConfig.Model != "m" {
		t.Errorf("%d starts, the last with %+v", fc.spawnCalls, cfg)
	}
	if workersAtStart != 2 || links.started[0] != (domain.SessionRef{Place: domain.PlaceCloud, SessionID: "c-7"}) {
		t.Errorf("%d workers were recorded before the start: %v", workersAtStart, links.started)
	}
	if got := st.projects["mer"].Config.Orchestrator.Harness; got != domain.HarnessCodex {
		t.Errorf("the project's orchestrator agent is %s", got)
	}
}

// An orchestrator arrives with its conversation or not at all: a copy that
// stays in Cloud for the rest of it would be a second one.
func TestAnOrchestratorNeedsItsConversation(t *testing.T) {
	var gz bytes.Buffer
	zw := gzip.NewWriter(&gz)
	_, _ = zw.Write([]byte(`{"type":"user","cwd":"/workspace/repository","message":{"role":"user","content":"hi"}}` + "\n"))
	_ = zw.Close()
	const id = "0b5a6c1e-3f2d-4c8a-9e7b-1d2c3b4a5f60"
	for _, tc := range []struct {
		name          string
		gzip, sidecar []byte
		spawnErr      error
	}{
		{name: "unreadable", gzip: []byte("plain")},
		{name: "a part of it unreadable", gzip: gz.Bytes(), sidecar: []byte("plain")},
		{name: "not placed", gzip: gz.Bytes(), spawnErr: errors.Join(ports.ErrTransferConversation, errors.New("no folder"))},
	} {
		t.Run(tc.name, func(t *testing.T) {
			st := newFakeStore()
			st.projects["mer"] = domain.ProjectRecord{ID: "mer"}
			fc := &fakeCommander{spawnErr: tc.spawnErr}
			in := orchestratorImport()
			in.Manifest.Harness = domain.HarnessClaudeCode
			in.Transcript = &MoveImportTranscript{AgentSessionID: id, ProjectDir: "/home/agent/.claude/projects/-workspace-repository", Gzip: tc.gzip, SidecarGzip: tc.sidecar}
			_, err := NewWithDeps(Deps{Manager: fc, Store: newOrchestratorMoves(st)}).ImportMove(context.Background(), in)
			if code := moveRefusal(t, err).Code; code != "MOVE_CONVERSATION_NOT_PLACED" || fc.spawned {
				t.Fatalf("refused with %s, started: %v", code, fc.spawned)
			}
			if tc.spawnErr == nil {
				return
			}
			fc.spawnErr = nil
			if _, err := NewWithDeps(Deps{Manager: fc, Store: newOrchestratorMoves(st)}).ImportMove(context.Background(), in); err != nil || !fc.spawnedCfg.Transfer.ConversationRequired {
				t.Errorf("tried again: %v, with %+v", err, fc.spawnedCfg.Transfer)
			}
		})
	}
}

func TestWhenAnOrchestratorCannotArrive(t *testing.T) {
	ctx := context.Background()
	for _, tc := range []struct {
		name   string
		change func(*fakeStore, *elsewhere, *MoveImportInput)
		code   string
	}{
		{"another one runs here", func(st *fakeStore, _ *elsewhere, _ *MoveImportInput) {
			st.sessions["mer-3"] = domain.SessionRecord{ID: "mer-3", ProjectID: "mer", Kind: domain.KindOrchestrator}
		}, "ORCHESTRATOR_RUNNING"},
		{"a worker of it cannot be recorded", func(_ *fakeStore, links *elsewhere, _ *MoveImportInput) { links.failAt = 1 }, ""},
		{"no agent", func(_ *fakeStore, _ *elsewhere, in *MoveImportInput) { in.Manifest.Harness = "" }, "MOVE_MANIFEST_INVALID"},
		{"no move id", func(_ *fakeStore, _ *elsewhere, in *MoveImportInput) { in.MoveID = "" }, "MOVE_MANIFEST_INVALID"},
		{"no such project", func(_ *fakeStore, _ *elsewhere, in *MoveImportInput) { in.ProjectID = "gone" }, "PROJECT_NOT_FOUND"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			st := newFakeStore()
			st.projects["mer"] = domain.ProjectRecord{ID: "mer"}
			links, in, fc := &elsewhere{}, orchestratorImport(), &fakeCommander{}
			tc.change(st, links, &in)
			svc := NewWithDeps(Deps{Manager: fc, Store: newOrchestratorMoves(st)})
			svc.SetMoveParents(links)
			_, err := svc.ImportMove(ctx, in)
			if err == nil || fc.spawnCalls != 0 {
				t.Fatalf("err = %v, %d starts", err, fc.spawnCalls)
			}
			if tc.code != "" {
				if code := moveRefusal(t, err).Code; code != tc.code {
					t.Errorf("refused with %s, want %s", code, tc.code)
				}
			} else if !strings.Contains(err.Error(), "disk full") {
				t.Errorf("err = %v", err)
			}
		})
	}
}

// An orchestrator that moved away can come back to the computer it left.
func TestAnOrchestratorComesBackWhereItLeft(t *testing.T) {
	st := newFakeStore()
	st.projects["mer"] = domain.ProjectRecord{ID: "mer"}
	left := movingOrchestrator()
	left.MovedTo = &domain.SessionMove{MoveID: "m1", OrgID: "org", SessionID: "c-1"}
	st.sessions["mer-1"] = left
	fc := &fakeCommander{}
	svc := NewWithDeps(Deps{Manager: fc, Store: newOrchestratorMoves(st)})
	svc.SetMoveParents(&elsewhere{now: &domain.SessionRef{Place: domain.PlaceCloud, SessionID: "c-1"}})
	if out, err := svc.ImportMove(context.Background(), orchestratorImport()); err != nil || out.Session.ID != "mer-9" {
		t.Fatalf("import = %+v, %v", out, err)
	}
}
