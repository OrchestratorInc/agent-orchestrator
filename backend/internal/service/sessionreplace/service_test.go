package sessionreplace

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

type fakeSessions map[domain.SessionID]domain.SessionRecord

func (f fakeSessions) GetSession(_ context.Context, id domain.SessionID) (domain.SessionRecord, bool, error) {
	rec, ok := f[id]
	return rec, ok, nil
}

type fakeSpawner struct {
	cfgs []ports.SpawnConfig
	err  error
}

func (f *fakeSpawner) Spawn(_ context.Context, cfg ports.SpawnConfig) (domain.SessionRecord, int, int, error) {
	f.cfgs = append(f.cfgs, cfg)
	if f.err != nil {
		return domain.SessionRecord{}, 0, 0, f.err
	}
	return domain.SessionRecord{ID: "p-2", ProjectID: cfg.ProjectID, DisplayName: cfg.DisplayName}, 0, 0, nil
}

type fakeLinks struct{ rows []domain.SessionReplacement }

func (f *fakeLinks) RecordSessionReplacement(_ context.Context, r domain.SessionReplacement) error {
	f.rows = append(f.rows, r)
	return nil
}

func (f *fakeLinks) GetSessionReplacing(_ context.Context, id domain.SessionID) (domain.SessionReplacement, bool, error) {
	for _, r := range f.rows {
		if r.NewSessionID == id {
			return r, true, nil
		}
	}
	return domain.SessionReplacement{}, false, nil
}

func (f *fakeLinks) ListSessionReplacedBy(_ context.Context, id domain.SessionID) ([]domain.SessionReplacement, error) {
	var out []domain.SessionReplacement
	for _, r := range f.rows {
		if r.OldSessionID == id {
			out = append(out, r)
		}
	}
	return out, nil
}

type fakePRs []domain.PRFacts

func (f fakePRs) ListPRFactsForSession(context.Context, domain.SessionID) ([]domain.PRFacts, error) {
	return f, nil
}

func chatRecord(t *testing.T) domain.SessionRecord {
	t.Helper()
	return domain.SessionRecord{
		ID: "p-1", ProjectID: "proj", Kind: domain.KindWorker, Harness: domain.HarnessClaudeCode,
		Mode: domain.SessionModeChat, DisplayName: "Fix webhook",
		Metadata: domain.SessionMetadata{WorkspacePath: t.TempDir(), Branch: "feature/webhook", Prompt: "Fix the webhook retry"},
	}
}

func newService(t *testing.T, rec domain.SessionRecord, needsResume bool) (*Service, *fakeSpawner, *fakeLinks) {
	t.Helper()
	spawner, links := &fakeSpawner{}, &fakeLinks{}
	svc := New(Deps{
		Sessions:    fakeSessions{rec.ID: rec},
		Spawner:     spawner,
		Links:       links,
		NeedsResume: func(context.Context, domain.SessionID) (bool, error) { return needsResume, nil },
		Turns: func(context.Context, domain.SessionID) ([]domain.HandoffTurn, error) {
			return []domain.HandoffTurn{{UserRequest: "first"}, {UserRequest: "second"}}, nil
		},
		ChangedFiles: func(context.Context, domain.SessionRecord) []string { return []string{"a.go"} },
		PRs: fakePRs{
			{URL: "https://example.test/pr/7", Number: 7, SourceBranch: "feature/webhook", TargetBranch: "main"},
			{URL: "https://example.test/pr/3", Number: 3, Merged: true},
		},
		Claims: func(context.Context, domain.SessionRecord) ([]Claim, error) {
			return []Claim{{ID: "T-37", Title: "Handoff", State: "running"}}, nil
		},
	})
	return svc, spawner, links
}

func TestPreviewBuildsNoteFromSavedData(t *testing.T) {
	rec := chatRecord(t)
	svc, _, _ := newService(t, rec, true)
	got, err := svc.Preview(context.Background(), rec.ID)
	if err != nil || !got.Allowed {
		t.Fatalf("allowed=%v err=%v refusal=%v", got.Allowed, err, got.Refusal)
	}
	for _, want := range []string{"feature/webhook", rec.Metadata.WorkspacePath, "Fix the webhook retry", "second", "a.go", "#7", "T-37", "Ask the user first"} {
		if !strings.Contains(got.Note, want) {
			t.Errorf("note lacks %q:\n%s", want, got.Note)
		}
	}
	if strings.Contains(got.Note, "#3") {
		t.Errorf("note lists a merged pull request:\n%s", got.Note)
	}
	if len(got.Claims) != 1 || got.ClaimsUnknown {
		t.Errorf("claims=%+v unknown=%v", got.Claims, got.ClaimsUnknown)
	}
}

func TestPreviewRefusals(t *testing.T) {
	cases := map[string]struct {
		edit        func(*domain.SessionRecord)
		needsResume bool
		code        string
	}{
		"orchestrator": {func(r *domain.SessionRecord) { r.Kind = domain.KindOrchestrator }, true, CodeOrchestrator},
		"terminal":     {func(r *domain.SessionRecord) { r.Mode = domain.SessionModeTUI }, true, CodeNotChat},
		"stopped":      {func(r *domain.SessionRecord) { r.IsTerminated = true }, true, CodeTerminated},
		"no branch":    {func(r *domain.SessionRecord) { r.Metadata.Branch = "" }, true, CodeNoWorkspace},
		"missing tree": {func(r *domain.SessionRecord) { r.Metadata.WorkspacePath += "/gone" }, true, CodeNoWorkspace},
		"multi repo":   {func(r *domain.SessionRecord) { r.Metadata.WorkspaceRepoPath = "x" }, true, CodeWorkspaceProject},
		"can resume":   {func(*domain.SessionRecord) {}, false, CodeCanResume},
	}
	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			rec := chatRecord(t)
			tc.edit(&rec)
			svc, spawner, _ := newService(t, rec, tc.needsResume)
			got, err := svc.Preview(context.Background(), rec.ID)
			if err != nil || got.Allowed || got.Refusal == nil || got.Refusal.Code != tc.code {
				t.Fatalf("allowed=%v refusal=%v err=%v, want %s", got.Allowed, got.Refusal, err, tc.code)
			}
			_, err = svc.Start(context.Background(), rec.ID, "req-1", "note")
			var refusal *Refusal
			if !errors.As(err, &refusal) || refusal.Code != tc.code {
				t.Fatalf("start err=%v, want refusal %s", err, tc.code)
			}
			if len(spawner.cfgs) != 0 {
				t.Fatal("a refused start spawned a session")
			}
		})
	}
}

func TestStartSpawnsInTheSameWorktreeAndLinksSessions(t *testing.T) {
	rec := chatRecord(t)
	rec.Metadata.Model = "opus"
	svc, spawner, links := newService(t, rec, true)
	created, err := svc.Start(context.Background(), rec.ID, "req-1", "my edited note")
	if err != nil {
		t.Fatal(err)
	}
	if len(spawner.cfgs) != 1 {
		t.Fatalf("spawns=%d", len(spawner.cfgs))
	}
	cfg := spawner.cfgs[0]
	if cfg.AdoptWorkspace == nil || cfg.AdoptWorkspace.SourceSessionID != rec.ID {
		t.Fatalf("adopt=%+v", cfg.AdoptWorkspace)
	}
	if cfg.Prompt != "my edited note" || cfg.ProjectID != rec.ProjectID || cfg.Harness != rec.Harness ||
		cfg.AgentConfig.Model != "opus" || cfg.RequestedMode != domain.SessionModeChat || cfg.ClientRequestID != "req-1" {
		t.Fatalf("cfg=%+v", cfg)
	}
	if cfg.Fork != nil || cfg.RequireNewBranch || cfg.Branch != "" {
		t.Fatalf("a replacement must not ask for a new branch or a fork: %+v", cfg)
	}
	if len(links.rows) != 1 || links.rows[0].NewSessionID != created.ID || links.rows[0].OldSessionID != rec.ID {
		t.Fatalf("links=%+v", links.rows)
	}
	// Task claims move only when the user confirms: the service has no way to.
	preview, err := svc.Preview(context.Background(), rec.ID)
	if err != nil || len(preview.ReplacedBy) != 1 || preview.ReplacedBy[0].SessionID != created.ID {
		t.Fatalf("preview=%+v err=%v", preview, err)
	}
}

func TestStartNeedsANote(t *testing.T) {
	rec := chatRecord(t)
	svc, spawner, _ := newService(t, rec, true)
	if _, err := svc.Start(context.Background(), rec.ID, "req-1", "  \n"); !errors.Is(err, ErrNoteRequired) {
		t.Fatalf("err=%v", err)
	}
	if len(spawner.cfgs) != 0 {
		t.Fatal("an empty note spawned a session")
	}
}

func TestStartKeepsNoLinkWhenSpawnFails(t *testing.T) {
	rec := chatRecord(t)
	svc, spawner, links := newService(t, rec, true)
	spawner.err = errors.New("boom")
	if _, err := svc.Start(context.Background(), rec.ID, "req-1", "note"); err == nil {
		t.Fatal("expected an error")
	}
	if len(links.rows) != 0 {
		t.Fatalf("links=%+v", links.rows)
	}
}

func TestPreviewWhenQueueCannotBeRead(t *testing.T) {
	rec := chatRecord(t)
	svc, _, _ := newService(t, rec, true)
	svc.deps.Claims = func(context.Context, domain.SessionRecord) ([]Claim, error) { return nil, errors.New("offline") }
	got, err := svc.Preview(context.Background(), rec.ID)
	if err != nil || !got.Allowed || !got.ClaimsUnknown || !strings.Contains(got.Note, "could not be read") {
		t.Fatalf("got=%+v err=%v", got, err)
	}
}

func TestPreviewMissingSession(t *testing.T) {
	svc, _, _ := newService(t, chatRecord(t), true)
	if _, err := svc.Preview(context.Background(), "nope"); !errors.Is(err, ErrSessionNotFound) {
		t.Fatalf("err=%v", err)
	}
}

func TestBuildNoteLimitsMessagesAndFences(t *testing.T) {
	turns := make([]domain.HandoffTurn, 0, 8)
	for i := 0; i < 8; i++ {
		turns = append(turns, domain.HandoffTurn{UserRequest: strings.Repeat("x", 2000) + string(rune('a'+i)), At: time.Now()})
	}
	note := BuildNote(NoteInput{SessionID: "p-1", WorkspacePath: "/w", Branch: "b", OriginalTask: "```code```", Turns: turns})
	if strings.Count(note, "[cut]") < 5 {
		t.Errorf("long messages are not cut:\n%s", note)
	}
	if !strings.Contains(note, "\n5. ") || strings.Contains(note, "\n6. ") {
		t.Errorf("only the last five messages belong in the note:\n%s", note)
	}
	if !strings.Contains(note, "````\n```code```\n````") {
		t.Errorf("the task text can close its own fence:\n%s", note)
	}
}
