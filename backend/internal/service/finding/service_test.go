package finding

import (
	"context"
	"encoding/json"
	"fmt"
	"net/url"
	"os/exec"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/caller"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/sqlitetest"
	"github.com/aoagents/agent-orchestrator/backend/pkg/orchestratorfindings"
)

const project = domain.ProjectID("acme")

type fixture struct {
	*Service
	t     *testing.T
	store *sqlite.Store
	mode  domain.OrchestratorMode
	// orchestrator and worker are sessions of the project; other is another project's orchestrator.
	orchestrator, worker, other domain.SessionID
}

func newFixture(t *testing.T) *fixture {
	t.Helper()
	f := &fixture{t: t, store: sqlitetest.MustOpen(t), mode: domain.OrchestratorModeV2}
	f.Service = New(Deps{Store: f.store, Mode: func(context.Context) domain.OrchestratorMode { return f.mode }, ParseGitHub: parseGitHub})
	now := time.Now()
	session := func(project domain.ProjectID, kind domain.SessionKind) domain.SessionID {
		if err := f.store.UpsertProject(t.Context(), domain.ProjectRecord{ID: string(project), Path: "/tmp/" + string(project), RegisteredAt: now}); err != nil {
			t.Fatal(err)
		}
		rec, err := f.store.CreateSession(t.Context(), domain.SessionRecord{
			ProjectID: project, Kind: kind, Harness: domain.HarnessClaudeCode, CreatedAt: now, UpdatedAt: now,
			Activity: domain.Activity{State: domain.ActivityActive, LastActivityAt: now},
		})
		if err != nil {
			t.Fatal(err)
		}
		return rec.ID
	}
	f.orchestrator, f.worker, f.other = session(project, domain.KindOrchestrator), session(project, domain.KindWorker), session("other", domain.KindOrchestrator)
	return f
}

func parseGitHub(remote string) (ports.SCMRepo, bool) {
	name, ok := strings.CutPrefix(remote, "https://github.com/")
	return ports.SCMRepo{Repo: name}, ok
}

func (f *fixture) add(title string) orchestratorfindings.Finding {
	f.t.Helper()
	got, err := f.Add(f.t.Context(), project, orchestratorfindings.AddRequest{Kind: "a.b", Title: title, Severity: orchestratorfindings.Low})
	if err != nil {
		f.t.Fatal(err)
	}
	return got
}

func wantCode(t *testing.T, err error, kind apierr.Kind, code string) {
	t.Helper()
	var apiErr *apierr.Error
	if !errors.As(err, &apiErr) || apiErr.Code != code || apiErr.Kind != kind {
		t.Fatalf("error = %#v, want %s", err, code)
	}
}

func TestConcurrentAddsKeepOneFindingAndTheLimit(t *testing.T) {
	f := newFixture(t)
	var wg sync.WaitGroup
	errs := make(chan error, 32)
	for i := range 16 {
		for _, title := range []string{"The same", fmt.Sprintf("Its own %d", i)} {
			wg.Go(func() {
				_, err := f.Add(t.Context(), project, orchestratorfindings.AddRequest{Kind: "a.b", Title: title, Severity: orchestratorfindings.Low})
				errs <- err
			})
		}
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		if err != nil {
			t.Fatal(err)
		}
	}
	list, err := f.List(t.Context(), project, "all")
	if err != nil {
		t.Fatal(err)
	}
	seen := 0
	for _, x := range list.Findings {
		if x.Title == "The same" {
			seen += x.TimesSeen
		}
	}
	if len(list.Findings) != 17 || seen != 16 || list.Counts[orchestratorfindings.Open] != orchestratorfindings.MaxNewPerDay {
		t.Fatalf("%d findings, the same one seen %d times, counts %v", len(list.Findings), seen, list.Counts)
	}
}

func TestOnlyThePersonAndTheOrchestratorDecide(t *testing.T) {
	f := newFixture(t)
	id := f.add("A").ID
	for _, session := range []domain.SessionID{f.worker, f.other, "gone-1"} {
		ctx := caller.With(t.Context(), string(session))
		_, dismissErr := f.Dismiss(ctx, project, id, "No")
		_, doneErr := f.Done(ctx, project, id, "")
		_, acceptErr := f.Accept(ctx, project, id, orchestratorfindings.AcceptRequest{WorkerID: string(f.worker)})
		_, kindErr := f.SetKind(ctx, project, "a.b", orchestratorfindings.Observe)
		for _, err := range []error{dismissErr, doneErr, acceptErr, kindErr} {
			wantCode(t, err, apierr.KindForbidden, "FINDING_ORCHESTRATOR_REQUIRED")
		}
	}
	for _, worker := range []domain.SessionID{"", "gone-1", f.orchestrator, f.other} {
		_, err := f.Accept(t.Context(), project, id, orchestratorfindings.AcceptRequest{WorkerID: string(worker)})
		wantCode(t, err, apierr.KindNotFound, "FINDING_WORKER_NOT_FOUND")
	}
	if got, err := f.Accept(t.Context(), project, id, orchestratorfindings.AcceptRequest{WorkerID: string(f.worker)}); err != nil || got.WorkerID != string(f.worker) {
		t.Fatalf("accepted = %+v, err %v", got, err)
	}
	if got, err := f.Dismiss(caller.With(t.Context(), string(f.orchestrator)), project, id, "Keep the branch"); err != nil || got.ClosedBy != string(f.orchestrator) {
		t.Fatalf("dismissed = %+v, err %v", got, err)
	}
	_, err := f.Dismiss(t.Context(), project, id, "Again")
	wantCode(t, err, apierr.KindConflict, "FINDING_CLOSED")
	if got, err := f.Get(t.Context(), project, id); err != nil || got.Status != orchestratorfindings.Dismissed {
		t.Fatalf("get = %+v, err %v", got, err)
	}
	if kinds, err := f.Kinds(t.Context(), project); err != nil || len(kinds.Kinds) != 1 || kinds.Kinds[0].Dismissals != 1 {
		t.Fatalf("kinds = %+v, err %v", kinds, err)
	}
}

func TestAWorkerElsewhereIsNotLookedUp(t *testing.T) {
	f := newFixture(t)
	id := f.add("A").ID
	accept := func(ctx context.Context, worker, host string) (orchestratorfindings.Finding, error) {
		return f.Accept(ctx, project, id, orchestratorfindings.AcceptRequest{WorkerID: worker, WorkerHost: host})
	}
	_, err := accept(t.Context(), "0b9a", "")
	wantCode(t, err, apierr.KindNotFound, "FINDING_WORKER_NOT_FOUND")
	if !strings.Contains(err.Error(), "--worker-host <name>") {
		t.Fatalf("the refusal does not say how to name the place: %v", err)
	}
	_, err = accept(t.Context(), "0b9a", "cloud\nother")
	wantCode(t, err, apierr.KindInvalid, "INVALID_FINDING")
	_, err = accept(caller.With(t.Context(), string(f.worker)), "0b9a", "cloud")
	wantCode(t, err, apierr.KindForbidden, "FINDING_ORCHESTRATOR_REQUIRED")

	if got, err := accept(caller.With(t.Context(), string(f.orchestrator)), "0b9a", "cloud"); err != nil || got.WorkerID != "0b9a" || got.WorkerHost != "cloud" {
		t.Fatalf("accepted = %+v, err %v", got, err)
	}
	if _, err := accept(t.Context(), string(f.worker), ""); err != nil {
		t.Fatal(err)
	}
	if got, err := f.Get(t.Context(), project, id); err != nil || got.WorkerID != string(f.worker) || got.WorkerHost != "" {
		t.Fatalf("after a local worker took over = %+v, err %v", got, err)
	}
}

func TestFindingsNeedOrchestratorV2AndAProject(t *testing.T) {
	f := newFixture(t)
	_, err := f.List(t.Context(), "nope", "")
	wantCode(t, err, apierr.KindNotFound, "PROJECT_NOT_FOUND")
	f.mode = domain.OrchestratorModeV1
	_, err = f.List(t.Context(), project, "")
	wantCode(t, err, apierr.KindInvalid, "FINDINGS_V2_ONLY")
	_, err = f.Scan(t.Context(), project, "prs", false)
	wantCode(t, err, apierr.KindInvalid, "FINDINGS_V2_ONLY")
}

func TestScanProjectRepos(t *testing.T) {
	checkout := t.TempDir()
	for _, args := range [][]string{{"init", "-q", checkout}, {"-C", checkout, "remote", "add", "origin", "https://github.com/acme/late"}} {
		if out, err := exec.Command("git", args...).CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v %s", args, err, out)
		}
	}
	workspace := domain.ProjectRecord{ID: "acme", Path: "/w", Kind: domain.ProjectKindWorkspace}
	children := []domain.WorkspaceRepoRecord{
		{Name: "web", RelativePath: "web", RepoOriginURL: "https://github.com/acme/web"},
		{Name: "web-copy", RelativePath: "web-copy", RepoOriginURL: "https://github.com/Acme/Web"},
		{Name: "late", SourcePath: checkout},
		{Name: "lab", RelativePath: "lab", RepoOriginURL: "https://gitlab.com/acme/lab"},
		{Name: "empty", RelativePath: "empty", GitStatus: domain.GitStatusNeedsInit},
	}
	for name, tc := range map[string]struct {
		project  domain.ProjectRecord
		children []domain.WorkspaceRepoRecord
		want     []string
	}{
		"one repo":  {domain.ProjectRecord{ID: "web", Path: "/web", RepoOriginURL: "https://github.com/acme/web"}, nil, []string{"web acme/web"}},
		"workspace": {workspace, children, []string{"web acme/web", "late acme/late", "lab "}},
		"scratch":   {domain.ProjectRecord{ID: "s", Path: "/s", Kind: domain.ProjectKindScratch}, nil, nil},
	} {
		t.Run(name, func(t *testing.T) {
			s := New(Deps{Store: childRepos{children: tc.children}, ParseGitHub: parseGitHub})
			repos, err := s.repos(t.Context(), tc.project)
			if err != nil {
				t.Fatal(err)
			}
			var got []string
			for _, r := range repos {
				got = append(got, r.Name+" "+r.GitHub)
			}
			if !slices.Equal(got, tc.want) {
				t.Fatalf("repos = %q, want %q", got, tc.want)
			}
		})
	}
}

type childRepos struct {
	Store
	children []domain.WorkspaceRepoRecord
}

func (c childRepos) ListWorkspaceRepos(context.Context, string) ([]domain.WorkspaceRepoRecord, error) {
	return c.children, nil
}

// signedOut is a GitHub no one is signed in to.
type signedOut struct{}

func (signedOut) Get(context.Context, string, url.Values, any) (bool, error) {
	return false, orchestratorfindings.ErrSignedOut
}

func (signedOut) Query(context.Context, string, string, map[string]any, any) error {
	return orchestratorfindings.ErrSignedOut
}

func TestAFailedScanChangesNothing(t *testing.T) {
	f := newFixture(t)
	f.GitHub = signedOut{}
	for _, scan := range orchestratorfindings.Scans {
		if err := f.store.UpdateFindingInbox(t.Context(), project, func(b *orchestratorfindings.Inbox) error {
			b.Record(time.Now().Add(-time.Hour), orchestratorfindings.Look{Source: scan.Name, At: time.Now().Add(-time.Hour), Reports: []orchestratorfindings.Report{
				{Key: "acme/web#1", Kinds: []string{"a.b"}, Title: "T", Severity: orchestratorfindings.Low}}})
			return nil
		}); err != nil {
			t.Fatal(err)
		}
	}
	if err := f.store.UpsertProject(t.Context(), domain.ProjectRecord{ID: string(project), Path: "/tmp/acme", RepoOriginURL: "https://github.com/acme/web", RegisteredAt: time.Now()}); err != nil {
		t.Fatal(err)
	}
	for _, scan := range orchestratorfindings.Scans {
		_, err := f.Scan(t.Context(), project, scan.Name, true)
		wantCode(t, err, apierr.KindUnavailable, "GITHUB_SIGNED_OUT")
		if !strings.Contains(err.Error(), "gh auth login") {
			t.Fatalf("%s: %v", scan.Name, err)
		}
	}
	list, err := f.List(t.Context(), project, "")
	if err != nil || len(list.Findings) != len(orchestratorfindings.Scans) {
		got, _ := json.Marshal(list)
		t.Fatalf("after failed scans: %s, err %v", got, err)
	}
}
