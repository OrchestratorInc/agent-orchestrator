package session

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/go-chi/chi/v5/middleware"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/envelope"
	"github.com/aoagents/agent-orchestrator/backend/internal/observe/ownership"
	"github.com/aoagents/agent-orchestrator/backend/internal/observe/sentryobs"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	chatsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/chat"
	sessionmanager "github.com/aoagents/agent-orchestrator/backend/internal/session_manager"
	"github.com/aoagents/agent-orchestrator/backend/internal/sessionartifacts"
)

type fakeTelemetrySink struct{ events []ports.TelemetryEvent }

func (f *fakeTelemetrySink) Emit(_ context.Context, ev ports.TelemetryEvent) {
	f.events = append(f.events, ev)
}
func (f *fakeTelemetrySink) Close(context.Context) error { return nil }

type fakeAgentReadiness struct {
	snapshot                domain.AgentReadinessSnapshot
	err                     error
	calls                   int
	agentID                 string
	purpose                 domain.AgentReadinessPurpose
	installationInvalidated []string
	authInvalidated         []string
	rechecks                []string
}

func (f *fakeAgentReadiness) EnsureAgentReadiness(_ context.Context, agentID string, purpose domain.AgentReadinessPurpose) (domain.AgentReadinessSnapshot, error) {
	f.calls++
	f.agentID = agentID
	f.purpose = purpose
	return f.snapshot, f.err
}

func (f *fakeAgentReadiness) InvalidateAgentInstallation(agentID string) {
	f.installationInvalidated = append(f.installationInvalidated, agentID)
}

func (f *fakeAgentReadiness) InvalidateAgentAuthentication(agentID string) {
	f.authInvalidated = append(f.authInvalidated, agentID)
}

func (f *fakeAgentReadiness) RecheckAgent(agentID string) {
	f.rechecks = append(f.rechecks, agentID)
}

type fakeStore struct {
	artifacts           map[domain.SessionID][]string
	cleanupFacts        map[domain.SessionID]domain.SessionCleanupRecord
	sessions            map[domain.SessionID]domain.SessionRecord
	getSessionErr       error
	pr                  map[domain.SessionID]domain.PRFacts
	prFacts             map[domain.SessionID][]domain.PRFacts
	prs                 map[domain.SessionID][]domain.PullRequest
	reportedPRURLs      map[domain.SessionID][]string
	repositoryRenames   []domain.RepositoryRename
	cancelledMoves      map[string]bool
	projects            map[string]domain.ProjectRecord
	worktrees           map[domain.SessionID][]domain.SessionWorktreeRecord
	checks              map[string][]domain.PullRequestCheck
	reviews             map[string][]domain.PullRequestReview
	reviewsErr          error
	threads             map[string][]domain.PullRequestReviewThread
	comments            map[string][]domain.PullRequestComment
	commentsErr         error
	reviewRuns          map[domain.SessionID][]domain.CurrentHeadReviewRun
	interrupted         map[domain.SessionID]bool
	claims              map[domain.SessionID]domain.ReportClaims
	listPRFactsCalls    int
	listReviewRunsCalls int
	num                 int
	conversations       map[domain.SessionID]domain.ConversationRecord
	activities          []domain.ConversationActivity
	runningTurns        map[string][]string

	// getCleanupFactsCalls counts single-session reads; listCleanupFactsCalls
	// counts batched ones, and cleanupFactsRequested records the ids they asked for.
	getCleanupFactsCalls  int
	listCleanupFactsCalls int
	cleanupFactsRequested []domain.SessionID
}

func newFakeStore() *fakeStore {
	return &fakeStore{
		sessions:       map[domain.SessionID]domain.SessionRecord{},
		pr:             map[domain.SessionID]domain.PRFacts{},
		prFacts:        map[domain.SessionID][]domain.PRFacts{},
		prs:            map[domain.SessionID][]domain.PullRequest{},
		reportedPRURLs: map[domain.SessionID][]string{},
		projects:       map[string]domain.ProjectRecord{},
		worktrees:      map[domain.SessionID][]domain.SessionWorktreeRecord{},
		checks:         map[string][]domain.PullRequestCheck{},
		reviews:        map[string][]domain.PullRequestReview{},
		threads:        map[string][]domain.PullRequestReviewThread{},
		comments:       map[string][]domain.PullRequestComment{},
		reviewRuns:     map[domain.SessionID][]domain.CurrentHeadReviewRun{},
	}
}

func (f *fakeStore) ListWorkspaceRepos(context.Context, string) ([]domain.WorkspaceRepoRecord, error) {
	return nil, nil
}

func (f *fakeStore) ConversationForSession(_ context.Context, id domain.SessionID) (domain.ConversationRecord, error) {
	conversation, ok := f.conversations[id]
	if !ok {
		return domain.ConversationRecord{}, domain.ErrNoConversation
	}
	return conversation, nil
}

func (f *fakeStore) SessionForActivityProviderItem(_ context.Context, providerItemID string) (domain.SessionID, bool, error) {
	for _, activity := range f.activities {
		if activity.ProviderItemID != providerItemID {
			continue
		}
		for sessionID, conversation := range f.conversations {
			if conversation.ID == activity.ConversationID {
				return sessionID, true, nil
			}
		}
	}
	return "", false, nil
}

func (f *fakeStore) ActivityStatusByProviderItem(_ context.Context, conversationID, providerItemID string) (domain.ActivityStatus, bool, error) {
	for _, existing := range f.activities {
		if existing.ConversationID == conversationID && existing.ProviderItemID == providerItemID {
			return existing.Status, true, nil
		}
	}
	return "", false, nil
}

func (f *fakeStore) ListVisibleRunningTurnProviderIDs(_ context.Context, conversationID string) ([]string, error) {
	return f.runningTurns[conversationID], nil
}

func (f *fakeStore) UpsertActivity(_ context.Context, conversationID, providerTurnID string, activity domain.ConversationActivity, now time.Time) error {
	if activity.ProviderItemID != "" {
		for i, existing := range f.activities {
			if existing.ConversationID == conversationID && existing.ProviderItemID == activity.ProviderItemID {
				if activity.Kind == domain.ActivityKindAOAction &&
					activity.Status == domain.ActivityStatusRunning &&
					(existing.Status == domain.ActivityStatusCompleted ||
						existing.Status == domain.ActivityStatusFailed ||
						existing.Status == domain.ActivityStatusCancelled ||
						existing.Status == domain.ActivityStatusResolved) {
					return nil
				}
				activity.ID = existing.ID
				activity.ConversationID = conversationID
				activity.Sequence = existing.Sequence
				activity.Revision = existing.Revision + 1
				activity.UpdatedAt = now
				f.activities[i] = activity
				return nil
			}
		}
	}
	activity.ConversationID = conversationID
	activity.TurnID = providerTurnID
	activity.Sequence = int64(len(f.activities) + 1)
	activity.Revision = 1
	activity.CreatedAt = now
	activity.UpdatedAt = now
	f.activities = append(f.activities, activity)
	return nil
}

func TestListBatchesKanbanReads(t *testing.T) {
	st := newFakeStore()
	st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", ProjectID: "mer"}
	st.sessions["mer-2"] = domain.SessionRecord{ID: "mer-2", ProjectID: "mer"}
	st.pr["mer-1"] = domain.PRFacts{URL: "pr-1", HeadSHA: "head-1"}
	st.pr["mer-2"] = domain.PRFacts{URL: "pr-2", HeadSHA: "head-2"}
	st.reviewRuns["mer-1"] = []domain.CurrentHeadReviewRun{{SessionID: "mer-1", PRURL: "pr-1", Status: domain.ReviewRunRunning, ID: "run-1", CreatedAt: time.Now().UTC()}}
	st.reviewRuns["mer-2"] = []domain.CurrentHeadReviewRun{{SessionID: "mer-2", PRURL: "pr-2", Status: domain.ReviewRunRunning, ID: "run-2", CreatedAt: time.Now().UTC()}}

	list, err := (&Service{store: st}).List(context.Background(), ListFilter{ProjectID: "mer"})
	if err != nil {
		t.Fatal(err)
	}
	if len(list) != 2 {
		t.Fatalf("len(list) = %d, want 2", len(list))
	}
	if st.listPRFactsCalls != 1 {
		t.Fatalf("ListPRFacts calls = %d, want 1 batched call", st.listPRFactsCalls)
	}
	if st.listReviewRunsCalls != 1 {
		t.Fatalf("ListCurrentHeadReviewRuns calls = %d, want 1 batched call", st.listReviewRunsCalls)
	}
}

func TestInterruptedChatSessionShowsInterruptedOnTheBoard(t *testing.T) {
	st := newFakeStore()
	st.sessions["mer-1"] = domain.SessionRecord{
		ID: "mer-1", ProjectID: "mer", Mode: domain.SessionModeChat,
		Activity: domain.Activity{State: domain.ActivityIdle},
	}
	st.sessions["mer-2"] = domain.SessionRecord{
		ID: "mer-2", ProjectID: "mer", Mode: domain.SessionModeChat,
		Activity: domain.Activity{State: domain.ActivityIdle},
	}
	st.interrupted = map[domain.SessionID]bool{"mer-1": true}
	svc := &Service{store: st}

	list, err := svc.List(context.Background(), ListFilter{ProjectID: "mer"})
	if err != nil {
		t.Fatal(err)
	}
	want := map[domain.SessionID]domain.DisplayStatus{"mer-1": "Interrupted", "mer-2": "Idle"}
	for _, sess := range list {
		if sess.KanbanColumn != "needs_attention" || sess.DisplayStatus != want[sess.ID] {
			t.Fatalf("list %s = %q/%q, want needs_attention/%q", sess.ID, sess.KanbanColumn, sess.DisplayStatus, want[sess.ID])
		}
	}
	sess, err := svc.Get(context.Background(), "mer-1")
	if err != nil || sess.DisplayStatus != "Interrupted" {
		t.Fatalf("get displayStatus = %q, %v; want Interrupted", sess.DisplayStatus, err)
	}
}

type awaitingUserStore struct {
	*fakeStore
	awaiting map[domain.SessionID]bool
}

func (f awaitingUserStore) ListSessionsAwaitingUser(context.Context, []domain.SessionID) (map[domain.SessionID]bool, error) {
	return f.awaiting, nil
}

func TestAnOpenQuestionReadsAsNeedsInputWhileTheAgentWorks(t *testing.T) {
	st := newFakeStore()
	want := map[domain.SessionID]domain.SessionStatus{}
	for id, tc := range map[domain.SessionID]struct {
		mode  domain.SessionMode
		state domain.ActivityState
		want  domain.SessionStatus
	}{
		"mer-1": {domain.SessionModeChat, domain.ActivityActive, domain.StatusNeedsInput},
		"mer-2": {domain.SessionModeChat, domain.ActivityIdle, domain.StatusNeedsInput},
		"mer-3": {domain.SessionModeChat, domain.ActivityExited, domain.StatusExited},
		"mer-4": {domain.SessionModeTUI, domain.ActivityActive, domain.StatusWorking},
	} {
		st.sessions[id] = domain.SessionRecord{ID: id, ProjectID: "mer", Mode: tc.mode, Activity: domain.Activity{State: tc.state}}
		want[id] = tc.want
	}
	svc := &Service{store: awaitingUserStore{fakeStore: st, awaiting: map[domain.SessionID]bool{"mer-1": true, "mer-2": true, "mer-3": true, "mer-4": true}}}
	list, err := svc.List(context.Background(), ListFilter{ProjectID: "mer"})
	if err != nil || len(list) != len(want) {
		t.Fatalf("list = %d sessions, %v", len(list), err)
	}
	for _, sess := range list {
		if sess.Status != want[sess.ID] {
			t.Errorf("list %s = %s, want %s", sess.ID, sess.Status, want[sess.ID])
		}
	}
	sess, err := svc.Get(context.Background(), "mer-1")
	if err != nil || sess.Status != domain.StatusNeedsInput || sess.DisplayStatus != "Needs input" {
		t.Fatalf("get = %s/%s, %v, want needs input", sess.Status, sess.DisplayStatus, err)
	}
}

// failedTurnStore adds the optional failed-latest-turn read to the fake store.
type failedTurnStore struct {
	*fakeStore
	failed map[domain.SessionID]string
}

func (f failedTurnStore) ListFailedLatestTurns(_ context.Context, ids []domain.SessionID) (map[domain.SessionID]string, error) {
	out := map[domain.SessionID]string{}
	for _, id := range ids {
		if message, ok := f.failed[id]; ok {
			out[id] = message
		}
	}
	return out, nil
}

// A session whose latest Chat turn failed still reads idle; LastTurnError
// carries the reason on both list and get.
func TestSessionReadsCarryTheLatestTurnError(t *testing.T) {
	st := newFakeStore()
	for _, id := range []domain.SessionID{"mer-1", "mer-2", "mer-3", "mer-4"} {
		st.sessions[id] = domain.SessionRecord{
			ID: id, ProjectID: "mer", Mode: domain.SessionModeChat,
			Activity: domain.Activity{State: domain.ActivityIdle},
		}
	}
	st.sessions["mer-4"] = domain.SessionRecord{ID: "mer-4", ProjectID: "mer", Mode: domain.SessionModeTUI, Activity: domain.Activity{State: domain.ActivityIdle}}
	svc := &Service{store: failedTurnStore{fakeStore: st, failed: map[domain.SessionID]string{
		"mer-1": "model_not_found: 'model-x' is not supported",
		"mer-3": "",
		"mer-4": "a Chat turn from before the switch to Terminal",
	}}}

	list, err := svc.List(context.Background(), ListFilter{ProjectID: "mer"})
	if err != nil {
		t.Fatal(err)
	}
	want := map[domain.SessionID]string{
		"mer-1": "model_not_found: 'model-x' is not supported",
		"mer-2": "",
		"mer-3": "the agent's turn failed without an error message",
		"mer-4": "",
	}
	for _, sess := range list {
		if sess.LastTurnError != want[sess.ID] {
			t.Fatalf("list %s lastTurnError = %q, want %q", sess.ID, sess.LastTurnError, want[sess.ID])
		}
	}
	for _, id := range []domain.SessionID{"mer-1", "mer-4"} {
		sess, err := svc.Get(context.Background(), id)
		if err != nil || sess.LastTurnError != want[id] {
			t.Fatalf("get %s lastTurnError = %q, %v", id, sess.LastTurnError, err)
		}
	}
}

func TestTaskPreparationsStayOutOfSessionReads(t *testing.T) {
	st := newFakeStore()
	st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", ProjectID: "mer", IsTaskPreparation: true}
	svc := &Service{store: st}

	list, err := svc.List(context.Background(), ListFilter{ProjectID: "mer"})
	if err != nil {
		t.Fatal(err)
	}
	if len(list) != 0 {
		t.Fatalf("list = %+v, want no preparations", list)
	}
	_, err = svc.Get(context.Background(), "mer-1")
	var apiError *apierr.Error
	if !errors.As(err, &apiError) || apiError.Code != "SESSION_NOT_FOUND" {
		t.Fatalf("get preparation error = %v", err)
	}
	if first, err := svc.isFirstSession(context.Background()); err != nil || !first {
		t.Fatalf("isFirstSession = %v, %v", first, err)
	}
}

func TestGetRecordReadsOnlyTheStoredRow(t *testing.T) {
	st := newFakeStore()
	st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", ProjectID: "mer", Metadata: domain.SessionMetadata{PreviewURL: "http://localhost:5173/"}}
	st.sessions["mer-2"] = domain.SessionRecord{ID: "mer-2", ProjectID: "mer", IsTaskPreparation: true}
	svc := &Service{store: st}

	rec, err := svc.GetRecord(context.Background(), "mer-1")
	if err != nil || rec.Metadata.PreviewURL != "http://localhost:5173/" {
		t.Fatalf("GetRecord = %+v, %v", rec, err)
	}
	if st.listPRFactsCalls != 0 || st.listReviewRunsCalls != 0 {
		t.Fatalf("GetRecord read PR facts %d times and review runs %d times, want none", st.listPRFactsCalls, st.listReviewRunsCalls)
	}
	for _, id := range []domain.SessionID{"mer-2", "missing"} {
		_, err = svc.GetRecord(context.Background(), id)
		var apiError *apierr.Error
		if !errors.As(err, &apiError) || apiError.Code != "SESSION_NOT_FOUND" {
			t.Fatalf("GetRecord(%s) error = %v, want SESSION_NOT_FOUND", id, err)
		}
	}
}

func TestArtifactRecordResolvesTheDirectoryFromTheStoredRowAlone(t *testing.T) {
	st := newFakeStore()
	st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", ProjectID: "mer", Metadata: domain.SessionMetadata{ArtifactDir: "/stored"}}
	st.sessions["mer-2"] = domain.SessionRecord{ID: "mer-2", ProjectID: "mer"}
	st.sessions["mer-3"] = domain.SessionRecord{ID: "mer-3", ProjectID: "mer", IsTaskPreparation: true}
	svc := &Service{store: st, dataDir: "/data"}

	for id, want := range map[domain.SessionID]string{"mer-1": "/stored", "mer-2": sessionartifacts.Dir("/data", "mer-2")} {
		rec, kept, err := svc.ArtifactRecord(context.Background(), id)
		if err != nil || kept || rec.Metadata.ArtifactDir != want {
			t.Fatalf("ArtifactRecord(%s) = %q, %v, %v; want %q", id, rec.Metadata.ArtifactDir, kept, err, want)
		}
	}
	if st.listPRFactsCalls != 0 || st.listReviewRunsCalls != 0 {
		t.Fatalf("ArtifactRecord read PR facts %d times and review runs %d times, want none", st.listPRFactsCalls, st.listReviewRunsCalls)
	}
	for _, id := range []domain.SessionID{"mer-3", "missing"} {
		if _, _, err := svc.ArtifactRecord(context.Background(), id); !isNotFound(err) {
			t.Fatalf("ArtifactRecord(%s) error = %v, want not found", id, err)
		}
	}
}

func newWorkspaceRepo(t testing.TB) string {
	t.Helper()
	dir := t.TempDir()
	runGit(t, dir, "init")
	runGit(t, dir, "config", "user.email", "ao@example.com")
	runGit(t, dir, "config", "user.name", "AO Tests")
	writeWorkspaceFile(t, dir, ".gitignore", "node_modules/\n")
	writeWorkspaceFile(t, dir, "README.md", "hello\n")
	writeWorkspaceFile(t, dir, "src/app.go", "package main\n")
	runGit(t, dir, "add", ".")
	runGit(t, dir, "commit", "-m", "initial")
	return dir
}

func runGit(t testing.TB, dir string, args ...string) string {
	t.Helper()
	cmd := exec.Command("git", append([]string{"-C", dir}, args...)...)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git -C %s %s: %v\n%s", dir, strings.Join(args, " "), err, out)
	}
	return string(out)
}

func writeWorkspaceFile(t testing.TB, root, rel, content string) {
	t.Helper()
	path := filepath.Join(root, filepath.FromSlash(rel))
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatalf("mkdir %s: %v", filepath.Dir(path), err)
	}
	if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
		t.Fatalf("write %s: %v", path, err)
	}
}

// fixtureCommit is one commit for importCommits: its message and the files it
// writes.
type fixtureCommit struct {
	message string
	files   map[string]string
}

// importCommits appends commits to branch on top of parent in one git
// fast-import, far faster than a git commit per commit for the hundreds a
// capped commit list needs, and returns their SHAs oldest first.
func importCommits(t *testing.T, repo, branch, parent string, commits []fixtureCommit) []string {
	t.Helper()
	var stream strings.Builder
	for i, commit := range commits {
		fmt.Fprintf(&stream, "commit refs/heads/%s\ncommitter AO Tests <ao@example.com> %d +0000\ndata %d\n%s\n", branch, 1700000000+i, len(commit.message), commit.message)
		if i == 0 {
			fmt.Fprintf(&stream, "from %s\n", parent)
		}
		for path, content := range commit.files {
			fmt.Fprintf(&stream, "M 100644 inline %s\ndata %d\n%s\n", path, len(content), content)
		}
	}
	cmd := exec.Command("git", "-C", repo, "fast-import", "--quiet")
	cmd.Stdin = strings.NewReader(stream.String())
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("git fast-import: %v\n%s", err, out)
	}
	shas := strings.Fields(runGit(t, repo, "rev-list", "--reverse", parent+".."+branch))
	if len(shas) != len(commits) {
		t.Fatalf("imported %d commits, want %d", len(shas), len(commits))
	}
	return shas
}

func linkWorkspaceDir(t *testing.T, target, link string) {
	t.Helper()
	if err := os.Symlink(target, link); err == nil {
		return
	} else if runtime.GOOS != "windows" {
		t.Skipf("creating symlink: %v", err)
	} else {
		cmd := exec.Command("cmd", "/c", "mklink", "/J", link, target)
		if out, junctionErr := cmd.CombinedOutput(); junctionErr != nil {
			t.Skipf("creating symlink or junction: symlink: %v; junction: %v\n%s", err, junctionErr, out)
		}
	}
}

func (f *fakeStore) CreateSession(_ context.Context, rec domain.SessionRecord) (domain.SessionRecord, error) {
	f.num++
	rec.ID = domain.SessionID(fmt.Sprintf("%s-%d", rec.ProjectID, f.num))
	f.sessions[rec.ID] = rec
	return rec, nil
}

func (f *fakeStore) GetSession(_ context.Context, id domain.SessionID) (domain.SessionRecord, bool, error) {
	if f.getSessionErr != nil {
		return domain.SessionRecord{}, false, f.getSessionErr
	}
	r, ok := f.sessions[id]
	return r, ok, nil
}

func (f *fakeStore) AddSessionArtifacts(_ context.Context, id domain.SessionID, registrations []domain.SessionArtifactRegistration, _ time.Time) ([]string, bool, error) {
	if _, ok := f.sessions[id]; !ok {
		return nil, false, nil
	}
	if f.artifacts == nil {
		f.artifacts = map[domain.SessionID][]string{}
	}
	for _, registration := range registrations {
		path := registration.Path
		if !slices.Contains(f.artifacts[id], path) {
			f.artifacts[id] = append(f.artifacts[id], path)
		}
	}
	return f.artifacts[id], true, nil
}

func (f *fakeStore) ListSessionArtifactsForSessions(_ context.Context, ids []domain.SessionID) (map[domain.SessionID][]domain.SessionArtifactRecord, error) {
	out := make(map[domain.SessionID][]domain.SessionArtifactRecord, len(ids))
	registeredAt := time.Unix(0, 0)
	for _, id := range ids {
		paths, ok := f.artifacts[id]
		if !ok {
			continue
		}
		for _, path := range paths {
			out[id] = append(out[id], domain.SessionArtifactRecord{ID: "artifact:" + path, SessionID: id, Path: path, RegisteredAt: &registeredAt})
		}
	}
	return out, nil
}

func (f *fakeStore) MarkSessionArtifactSaved(context.Context, domain.SessionID, domain.SessionArtifactRegistration, time.Time) error {
	return nil
}

func (f *fakeStore) RemoveSessionArtifact(_ context.Context, id domain.SessionID, path string) error {
	f.artifacts[id] = slices.DeleteFunc(f.artifacts[id], func(p string) bool { return p == path })
	return nil
}

func (f *fakeStore) GetSessionByClientRequestID(_ context.Context, id string) (domain.SessionRecord, bool, error) {
	for _, rec := range f.sessions {
		if id != "" && rec.ClientRequestID == id {
			return rec, true, nil
		}
	}
	return domain.SessionRecord{}, false, nil
}

func (f *fakeStore) ListSessions(_ context.Context, p domain.ProjectID) ([]domain.SessionRecord, error) {
	var out []domain.SessionRecord
	for _, r := range f.sessions {
		if r.ProjectID == p {
			out = append(out, r)
		}
	}
	return out, nil
}

func (f *fakeStore) ListAllSessions(_ context.Context) ([]domain.SessionRecord, error) {
	out := make([]domain.SessionRecord, 0, len(f.sessions))
	for _, r := range f.sessions {
		out = append(out, r)
	}
	return out, nil
}

func (f *fakeStore) ListLiveSessions(ctx context.Context) ([]domain.SessionRecord, error) {
	records, err := f.ListAllSessions(ctx)
	return slices.DeleteFunc(records, func(rec domain.SessionRecord) bool { return rec.IsTerminated }), err
}

func (f *fakeStore) RenameSession(_ context.Context, id domain.SessionID, displayName string, updatedAt time.Time) (bool, error) {
	r, ok := f.sessions[id]
	if !ok {
		return false, nil
	}
	r.DisplayName = displayName
	r.UpdatedAt = updatedAt
	f.sessions[id] = r
	return true, nil
}

func (f *fakeStore) RenameSessionIfDisplayName(_ context.Context, id domain.SessionID, currentDisplayName, displayName string, updatedAt time.Time) (bool, error) {
	r, ok := f.sessions[id]
	if !ok || r.DisplayName != currentDisplayName {
		return false, nil
	}
	r.DisplayName = displayName
	r.UpdatedAt = updatedAt
	f.sessions[id] = r
	return true, nil
}

func (f *fakeStore) SetSessionPinned(_ context.Context, id domain.SessionID, isPinned bool, pinnedAt *time.Time, updatedAt time.Time) (bool, error) {
	r, ok := f.sessions[id]
	if !ok {
		return false, nil
	}
	r.IsPinned = isPinned
	r.PinnedAt = pinnedAt
	r.UpdatedAt = updatedAt
	f.sessions[id] = r
	return true, nil
}

func (f *fakeStore) SetSessionPreviewURL(_ context.Context, id domain.SessionID, previewURL string, updatedAt time.Time) (bool, error) {
	r, ok := f.sessions[id]
	if !ok {
		return false, nil
	}
	r.Metadata.PreviewURL = previewURL
	r.UpdatedAt = updatedAt
	f.sessions[id] = r
	return true, nil
}

func (f *fakeStore) SetSessionTerminateOnPRMerge(_ context.Context, id domain.SessionID, terminate bool, updatedAt time.Time) (bool, error) {
	r, ok := f.sessions[id]
	if !ok {
		return false, nil
	}
	r.TerminateOnPRMerge = terminate
	r.UpdatedAt = updatedAt
	f.sessions[id] = r
	return true, nil
}

func (f *fakeStore) SetSessionOwner(_ context.Context, id domain.SessionID, ownerID, ownerName string, updatedAt time.Time) (bool, error) {
	r, ok := f.sessions[id]
	if !ok {
		return false, nil
	}
	r.OwnerID, r.OwnerName, r.UpdatedAt = ownerID, ownerName, updatedAt
	f.sessions[id] = r
	return true, nil
}

func (f *fakeStore) SetSessionAutoInjectReview(_ context.Context, id domain.SessionID, autoInject bool, updatedAt time.Time) (bool, error) {
	r, ok := f.sessions[id]
	if !ok {
		return false, nil
	}
	r.AutoInjectReview = autoInject
	r.UpdatedAt = updatedAt
	f.sessions[id] = r
	return true, nil
}

func (f *fakeStore) SetSessionAutoInjectCI(_ context.Context, id domain.SessionID, autoInject bool, updatedAt time.Time) (bool, error) {
	r, ok := f.sessions[id]
	if !ok {
		return false, nil
	}
	r.AutoInjectCI = autoInject
	r.AutoInjectConflicts = autoInject
	r.UpdatedAt = updatedAt
	f.sessions[id] = r
	return true, nil
}

func (f *fakeStore) SetSessionAutoFix(_ context.Context, id domain.SessionID, switches domain.AutoFixSwitches, updatedAt time.Time) (bool, error) {
	r, ok := f.sessions[id]
	if !ok {
		return false, nil
	}
	if switches.CI != nil {
		r.AutoInjectCI = *switches.CI
	}
	if switches.Review != nil {
		r.AutoInjectReview = *switches.Review
	}
	if switches.Conflicts != nil {
		r.AutoInjectConflicts = *switches.Conflicts
	}
	r.UpdatedAt = updatedAt
	f.sessions[id] = r
	return true, nil
}

func (f *fakeStore) SetSessionParent(_ context.Context, id domain.SessionID, parent *domain.SessionID, updatedAt time.Time) (bool, error) {
	r, ok := f.sessions[id]
	if !ok {
		return false, nil
	}
	r.ParentSessionID = ""
	if parent != nil {
		r.ParentSessionID = *parent
	}
	r.UpdatedAt = updatedAt
	f.sessions[id] = r
	return true, nil
}

func (f *fakeStore) SetSessionReviewerConfig(_ context.Context, id domain.SessionID, harness domain.ReviewerHarness, config domain.AgentConfig, updatedAt time.Time) (bool, error) {
	r, ok := f.sessions[id]
	if !ok {
		return false, nil
	}
	r.ReviewerHarness = harness
	r.ReviewerConfig = config
	r.UpdatedAt = updatedAt
	f.sessions[id] = r
	return true, nil
}

func (f *fakeStore) SetSessionAutoReview(_ context.Context, id domain.SessionID, enabled bool, updatedAt time.Time) (bool, error) {
	r, ok := f.sessions[id]
	if !ok {
		return false, nil
	}
	r.AutoReviewEnabled = enabled
	r.UpdatedAt = updatedAt
	f.sessions[id] = r
	return true, nil
}

func (f *fakeStore) GetDisplayPRFactsForSession(_ context.Context, id domain.SessionID) (domain.PRFacts, bool, error) {
	pr, ok := f.pr[id]
	return pr, ok, nil
}

func (f *fakeStore) ListPRsBySession(_ context.Context, id domain.SessionID) ([]domain.PullRequest, error) {
	if prs, ok := f.prs[id]; ok {
		return append([]domain.PullRequest(nil), prs...), nil
	}
	pr, ok := f.pr[id]
	if !ok {
		return nil, nil
	}
	return []domain.PullRequest{{URL: pr.URL, SessionID: id, Number: pr.Number, Draft: pr.Draft, Merged: pr.Merged, Closed: pr.Closed, CI: pr.CI, Review: pr.Review, Mergeability: pr.Mergeability, UpdatedAt: pr.UpdatedAt, TargetBranch: pr.TargetBranch}}, nil
}

func (f *fakeStore) ListReportedPRURLs(_ context.Context, id domain.SessionID) ([]string, error) {
	return append([]string(nil), f.reportedPRURLs[id]...), nil
}

func (f *fakeStore) ListRepositoryRenames(context.Context) ([]domain.RepositoryRename, error) {
	return append([]domain.RepositoryRename(nil), f.repositoryRenames...), nil
}

func (f *fakeStore) ListPRFactsForSession(_ context.Context, id domain.SessionID) ([]domain.PRFacts, error) {
	f.listPRFactsCalls++
	if prs, ok := f.prFacts[id]; ok {
		return append([]domain.PRFacts(nil), prs...), nil
	}
	pr, ok := f.pr[id]
	if !ok {
		return nil, nil
	}
	return []domain.PRFacts{pr}, nil
}

// ListPRStateTimes answers from the same PR facts the fake serves to
// ListPRFactsForSessions, so a test seeds one place.
func (f *fakeStore) ListPRStateTimes(_ context.Context, state domain.PRState) (map[domain.SessionID]time.Time, error) {
	out := map[domain.SessionID]time.Time{}
	add := func(id domain.SessionID, pr domain.PRFacts) {
		if fakePRFactsState(pr) != state {
			return
		}
		at := pr.StateChangedAt
		if at.IsZero() {
			at = pr.UpdatedAt
		}
		if prev, seen := out[id]; !seen || at.After(prev) {
			out[id] = at
		}
	}
	for id, prs := range f.prFacts {
		for _, pr := range prs {
			add(id, pr)
		}
	}
	for id, pr := range f.pr {
		if _, listed := f.prFacts[id]; !listed {
			add(id, pr)
		}
	}
	return out, nil
}

func fakePRFactsState(pr domain.PRFacts) domain.PRState {
	switch {
	case pr.Merged:
		return domain.PRStateMerged
	case pr.Closed:
		return domain.PRStateClosed
	case pr.Draft:
		return domain.PRStateDraft
	default:
		return domain.PRStateOpen
	}
}

func (f *fakeStore) ListPRFactsForSessions(_ context.Context, ids []domain.SessionID) (map[domain.SessionID][]domain.PRFacts, error) {
	f.listPRFactsCalls++
	out := make(map[domain.SessionID][]domain.PRFacts, len(ids))
	for _, id := range ids {
		if prs, ok := f.prFacts[id]; ok {
			out[id] = append([]domain.PRFacts(nil), prs...)
			continue
		}
		pr, ok := f.pr[id]
		if ok {
			out[id] = []domain.PRFacts{pr}
			continue
		}
		out[id] = []domain.PRFacts{}
	}
	return out, nil
}

func (f *fakeStore) ListCurrentHeadReviewRunsForSession(_ context.Context, id domain.SessionID) ([]domain.CurrentHeadReviewRun, error) {
	f.listReviewRunsCalls++
	return f.reviewRuns[id], nil
}

func (f *fakeStore) ListCurrentHeadReviewRunsForSessions(_ context.Context, ids []domain.SessionID) (map[domain.SessionID][]domain.CurrentHeadReviewRun, error) {
	f.listReviewRunsCalls++
	out := make(map[domain.SessionID][]domain.CurrentHeadReviewRun, len(ids))
	for _, id := range ids {
		out[id] = append([]domain.CurrentHeadReviewRun(nil), f.reviewRuns[id]...)
	}
	return out, nil
}

func (f *fakeStore) ListInterruptedSessions(_ context.Context, ids []domain.SessionID) (map[domain.SessionID]bool, error) {
	out := make(map[domain.SessionID]bool, len(ids))
	for _, id := range ids {
		if f.interrupted[id] {
			out[id] = true
		}
	}
	return out, nil
}

func (f *fakeStore) ListReportClaims(_ context.Context, ids []domain.SessionID) (map[domain.SessionID]domain.ReportClaims, error) {
	out := make(map[domain.SessionID]domain.ReportClaims, len(ids))
	for _, id := range ids {
		if claim, ok := f.claims[id]; ok {
			out[id] = claim
		}
	}
	return out, nil
}

func (f *fakeStore) ListChecks(_ context.Context, prURL string) ([]domain.PullRequestCheck, error) {
	return append([]domain.PullRequestCheck(nil), f.checks[prURL]...), nil
}

func (f *fakeStore) ListPRReviews(_ context.Context, prURL string) ([]domain.PullRequestReview, error) {
	if f.reviewsErr != nil {
		return nil, f.reviewsErr
	}
	return append([]domain.PullRequestReview(nil), f.reviews[prURL]...), nil
}

func (f *fakeStore) ListPRReviewThreads(_ context.Context, prURL string) ([]domain.PullRequestReviewThread, error) {
	return append([]domain.PullRequestReviewThread(nil), f.threads[prURL]...), nil
}

func (f *fakeStore) ListPRComments(_ context.Context, prURL string) ([]domain.PullRequestComment, error) {
	if f.commentsErr != nil {
		return nil, f.commentsErr
	}
	return append([]domain.PullRequestComment(nil), f.comments[prURL]...), nil
}

func (f *fakeStore) GetProject(_ context.Context, id string) (domain.ProjectRecord, bool, error) {
	p, ok := f.projects[id]
	return p, ok, nil
}

func (f *fakeStore) ListSessionWorktrees(_ context.Context, id domain.SessionID) ([]domain.SessionWorktreeRecord, error) {
	return append([]domain.SessionWorktreeRecord(nil), f.worktrees[id]...), nil
}

func TestSessionListAppliesActivityBeforePRFacts(t *testing.T) {
	for _, tt := range []struct {
		name     string
		activity domain.ActivityState
		want     domain.SessionStatus
	}{
		{"active", domain.ActivityActive, domain.StatusWorking},
		{"idle", domain.ActivityIdle, domain.StatusCIFailed},
	} {
		t.Run(tt.name, func(t *testing.T) {
			st := newFakeStore()
			st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", ProjectID: "mer", Activity: domain.Activity{State: tt.activity}}
			st.pr["mer-1"] = domain.PRFacts{URL: "pr1", CI: domain.CIFailing}

			list, err := (&Service{store: st}).List(context.Background(), ListFilter{ProjectID: "mer"})
			if err != nil {
				t.Fatal(err)
			}
			if len(list) != 1 || list[0].Status != tt.want {
				t.Fatalf("got %+v, want status %q", list, tt.want)
			}
		})
	}
}

func TestSessionRenameUpdatesDisplayName(t *testing.T) {
	st := newFakeStore()
	st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", ProjectID: "mer"}

	err := (&Service{store: st}).Rename(context.Background(), "mer-1", "  Fix issue #90  ")
	if err != nil {
		t.Fatal(err)
	}
	if got := st.sessions["mer-1"].DisplayName; got != "Fix issue #90" {
		t.Fatalf("display name = %q, want trimmed rename", got)
	}
}

func TestSessionRenameRejectsOrchestrator(t *testing.T) {
	for _, terminated := range []bool{false, true} {
		st := newFakeStore()
		st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", ProjectID: "mer", Kind: domain.KindOrchestrator, IsTerminated: terminated}

		err := (&Service{store: st}).Rename(context.Background(), "mer-1", "My orchestrator")
		var e *apierr.Error
		if !errors.As(err, &e) || e.Kind != apierr.KindInvalid || e.Code != "ORCHESTRATOR_RENAME_UNSUPPORTED" {
			t.Fatalf("terminated=%v: err = %v, want apierr Invalid ORCHESTRATOR_RENAME_UNSUPPORTED", terminated, err)
		}
		if got := st.sessions["mer-1"].DisplayName; got != "" {
			t.Fatalf("terminated=%v: display name = %q, want unchanged", terminated, got)
		}
	}
}

func TestSessionRenameRejectsOverlongDisplayName(t *testing.T) {
	st := newFakeStore()
	st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", ProjectID: "mer"}

	overlong := strings.Repeat("x", 101)
	err := (&Service{store: st}).Rename(context.Background(), "mer-1", overlong)
	if err == nil {
		t.Fatal("expected error for overlong display name, got nil")
	}
	var e *apierr.Error
	if !errors.As(err, &e) || e.Code != "DISPLAY_NAME_TOO_LONG" {
		t.Fatalf("err = %v, want DISPLAY_NAME_TOO_LONG", err)
	}
}

func TestSessionPinAndUnpin(t *testing.T) {
	st := newFakeStore()
	st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", ProjectID: "mer"}

	sess, err := (&Service{store: st, clock: time.Now}).Pin(context.Background(), "mer-1")
	if err != nil {
		t.Fatal(err)
	}
	if !sess.IsPinned || sess.PinnedAt == nil {
		t.Fatalf("pin was not persisted: session=%+v", sess)
	}
	if !st.sessions["mer-1"].IsPinned || st.sessions["mer-1"].PinnedAt == nil {
		t.Fatalf("pin was not stored: session=%+v", st.sessions["mer-1"])
	}

	sess, err = (&Service{store: st, clock: time.Now}).Unpin(context.Background(), "mer-1")
	if err != nil {
		t.Fatal(err)
	}
	if sess.IsPinned || sess.PinnedAt != nil {
		t.Fatalf("unpin was not persisted: session=%+v", sess)
	}
	if st.sessions["mer-1"].IsPinned || st.sessions["mer-1"].PinnedAt != nil {
		t.Fatalf("unpin was not stored: session=%+v", st.sessions["mer-1"])
	}
}

func TestSessionPinUnknownSession(t *testing.T) {
	if _, err := (&Service{store: newFakeStore()}).Pin(context.Background(), "ghost-1"); err == nil {
		t.Fatal("expected missing session error")
	}
}

func TestSessionUnpinUnknownSession(t *testing.T) {
	if _, err := (&Service{store: newFakeStore()}).Unpin(context.Background(), "ghost-1"); err == nil {
		t.Fatal("expected missing session error")
	}
}

func TestSessionSetPreviewPersistsURL(t *testing.T) {
	st := newFakeStore()
	st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", ProjectID: "mer"}

	sess, err := (&Service{store: st, clock: time.Now}).SetPreview(context.Background(), "mer-1", "file:///tmp/index.html")
	if err != nil {
		t.Fatal(err)
	}
	if sess.Metadata.PreviewURL != "file:///tmp/index.html" {
		t.Fatalf("returned preview url = %q, want set value", sess.Metadata.PreviewURL)
	}
	if got := st.sessions["mer-1"].Metadata.PreviewURL; got != "file:///tmp/index.html" {
		t.Fatalf("persisted preview url = %q, want set value", got)
	}
}

func TestSessionSetPreviewUnknownSession(t *testing.T) {
	st := newFakeStore()
	if _, err := (&Service{store: st}).SetPreview(context.Background(), "ghost-1", "http://x"); err == nil {
		t.Fatal("want error for unknown session")
	}
}

func TestSessionSetTerminateOnPRMergePersistsPolicy(t *testing.T) {
	st := newFakeStore()
	st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", ProjectID: "mer", Kind: domain.KindWorker}

	svc := &Service{store: st}
	sess, err := svc.SetTerminateOnPRMerge(context.Background(), "mer-1", true)
	if err != nil {
		t.Fatal(err)
	}
	if !sess.TerminateOnPRMerge || !st.sessions["mer-1"].TerminateOnPRMerge {
		t.Fatalf("terminate-on-merge policy was not persisted: session=%+v stored=%+v", sess, st.sessions["mer-1"])
	}

	sess, err = svc.SetTerminateOnPRMerge(context.Background(), "mer-1", false)
	if err != nil {
		t.Fatal(err)
	}
	if sess.TerminateOnPRMerge || st.sessions["mer-1"].TerminateOnPRMerge {
		t.Fatalf("terminate-on-merge policy was not toggled off: session=%+v stored=%+v", sess, st.sessions["mer-1"])
	}
}

func TestSessionSetTerminateOnPRMergeUnknownSession(t *testing.T) {
	if _, err := (&Service{store: newFakeStore()}).SetTerminateOnPRMerge(context.Background(), "ghost-1", true); err == nil {
		t.Fatal("expected missing session error")
	}
}

func TestSessionSetAutoInjectReviewPersistsPolicy(t *testing.T) {
	st := newFakeStore()
	st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", ProjectID: "mer", Kind: domain.KindWorker, AutoInjectReview: true}

	sess, err := (&Service{store: st}).SetAutoInjectReview(context.Background(), "mer-1", false)
	if err != nil {
		t.Fatal(err)
	}
	if sess.AutoInjectReview || st.sessions["mer-1"].AutoInjectReview {
		t.Fatalf("auto-inject policy was not disabled: session=%+v stored=%+v", sess, st.sessions["mer-1"])
	}
}

func TestSessionSetAutoInjectReviewUnknownSession(t *testing.T) {
	if _, err := (&Service{store: newFakeStore()}).SetAutoInjectReview(context.Background(), "ghost-1", false); err == nil {
		t.Fatal("expected missing session error")
	}
}

func TestSessionSetAutoInjectCIPersistsDefault(t *testing.T) {
	st := newFakeStore()
	st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", ProjectID: "mer", Kind: domain.KindWorker, AutoInjectCI: true}

	sess, err := (&Service{store: st}).SetAutoInjectCI(context.Background(), "mer-1", false)
	if err != nil {
		t.Fatal(err)
	}
	if sess.AutoInjectCI || st.sessions["mer-1"].AutoInjectCI {
		t.Fatalf("auto-inject CI default was not disabled: returned=%+v stored=%+v", sess, st.sessions["mer-1"])
	}
}

func TestSessionSetAutoInjectCIUnknownSession(t *testing.T) {
	if _, err := (&Service{store: newFakeStore()}).SetAutoInjectCI(context.Background(), "ghost-1", false); err == nil {
		t.Fatal("expected missing session error")
	}
}

func TestSessionSetParent(t *testing.T) {
	ctx := context.Background()
	st := newFakeStore()
	for _, rec := range []domain.SessionRecord{
		{ID: "mer-0", ProjectID: "mer", Kind: domain.KindOrchestrator},
		{ID: "mer-1", ProjectID: "mer", Kind: domain.KindWorker},
		{ID: "mer-2", ProjectID: "mer", Kind: domain.KindWorker, ParentSessionID: "mer-1"},
		{ID: "mer-5", ProjectID: "mer", Kind: domain.KindWorker},
	} {
		st.sessions[rec.ID] = rec
	}
	svc := &Service{store: st}
	code := func(err error) string {
		var api *apierr.Error
		if errors.As(err, &api) {
			return api.Code
		}
		return fmt.Sprint(err)
	}

	if _, err := svc.SetParent(ctx, "mer-1", "mer-5"); err != nil || st.sessions["mer-1"].ParentSessionID != "mer-5" {
		t.Fatalf("set parent: err=%v parent=%q", err, st.sessions["mer-1"].ParentSessionID)
	}
	for _, tc := range []struct {
		name, id, parent, want string
	}{
		{"itself", "mer-1", "mer-1", "PARENT_SESSION_CYCLE"},
		{"an orchestrator", "mer-0", "mer-2", "ORCHESTRATOR_HAS_NO_PARENT"},
		{"under an orchestrator", "mer-2", "mer-0", "PARENT_IS_ORCHESTRATOR"},
		{"a session it started", "mer-1", "mer-2", "PARENT_SESSION_CYCLE"},
		{"unknown parent", "mer-1", "ghost-1", "PARENT_SESSION_NOT_FOUND"},
		{"unknown session", "ghost-1", "mer-5", "SESSION_NOT_FOUND"},
	} {
		if _, err := svc.SetParent(ctx, domain.SessionID(tc.id), domain.SessionID(tc.parent)); code(err) != tc.want {
			t.Errorf("%s: err=%v, want %s", tc.name, err, tc.want)
		}
	}
	if st.sessions["mer-1"].ParentSessionID != "mer-5" {
		t.Fatalf("a refused change moved the parent to %q", st.sessions["mer-1"].ParentSessionID)
	}
	if _, err := svc.SetParent(ctx, "mer-1", ""); err != nil || st.sessions["mer-1"].ParentSessionID != "" {
		t.Fatalf("clear parent: err=%v parent=%q", err, st.sessions["mer-1"].ParentSessionID)
	}
}

func TestSessionSetReviewerHarnessPersistsPerSession(t *testing.T) {
	st := newFakeStore()
	st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", ProjectID: "mer", Kind: domain.KindWorker}
	st.sessions["mer-2"] = domain.SessionRecord{ID: "mer-2", ProjectID: "mer", Kind: domain.KindWorker}

	sess, err := (&Service{store: st}).SetReviewerHarness(context.Background(), "mer-1", domain.ReviewerOpenCode, domain.AgentConfig{})
	if err != nil {
		t.Fatal(err)
	}
	if sess.ReviewerHarness != domain.ReviewerOpenCode || st.sessions["mer-1"].ReviewerHarness != domain.ReviewerOpenCode {
		t.Fatalf("reviewer harness was not persisted: session=%+v stored=%+v", sess, st.sessions["mer-1"])
	}
	if got := st.sessions["mer-2"].ReviewerHarness; got != "" {
		t.Fatalf("other session reviewer harness = %q, want empty", got)
	}
}

func TestSessionSetReviewerHarnessRejectsUnknownHarness(t *testing.T) {
	st := newFakeStore()
	st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1"}
	if _, err := (&Service{store: st}).SetReviewerHarness(context.Background(), "mer-1", "unknown", domain.AgentConfig{}); err == nil {
		t.Fatal("expected invalid harness error")
	}
}

func TestSessionSetReviewerHarnessAllowsConfigWithoutHarness(t *testing.T) {
	st := newFakeStore()
	st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1"}

	sess, err := (&Service{store: st}).SetReviewerHarness(context.Background(), "mer-1", "", domain.AgentConfig{Model: "gpt-5"})
	if err != nil {
		t.Fatal(err)
	}
	if sess.ReviewerHarness != "" || sess.ReviewerConfig.Model != "gpt-5" {
		t.Fatalf("session reviewer override = (%q, %+v), want default harness with model override", sess.ReviewerHarness, sess.ReviewerConfig)
	}
	if stored := st.sessions["mer-1"]; stored.ReviewerHarness != "" || stored.ReviewerConfig.Model != "gpt-5" {
		t.Fatalf("stored reviewer override = (%q, %+v), want default harness with model override", stored.ReviewerHarness, stored.ReviewerConfig)
	}
}

func TestSessionSetAutoReviewPersistsToggle(t *testing.T) {
	st := newFakeStore()
	st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", ProjectID: "mer", Kind: domain.KindWorker}
	svc := &Service{store: st}

	for _, enabled := range []bool{true, false} {
		sess, err := svc.SetAutoReview(context.Background(), "mer-1", enabled)
		if err != nil {
			t.Fatal(err)
		}
		if sess.AutoReviewEnabled != enabled || st.sessions["mer-1"].AutoReviewEnabled != enabled {
			t.Fatalf("auto review=%v, want %v", sess.AutoReviewEnabled, enabled)
		}
	}
}

func TestListWorkspaceFilesReturnsTrackedAndUntrackedStatus(t *testing.T) {
	repo := newWorkspaceRepo(t)
	writeWorkspaceFile(t, repo, "README.md", "goodbye\nupdated\n")
	if err := os.Remove(filepath.Join(repo, "src", "app.go")); err != nil {
		t.Fatal(err)
	}
	writeWorkspaceFile(t, repo, "notes.txt", "agent note\n")
	writeWorkspaceFile(t, repo, "node_modules/cache.txt", "ignored\n")
	st := newFakeStore()
	st.sessions["ao-1"] = domain.SessionRecord{
		ID:       "ao-1",
		Metadata: domain.SessionMetadata{WorkspacePath: repo},
		Activity: domain.Activity{State: domain.ActivityActive},
	}

	got, err := (&Service{store: st}).ListWorkspaceFiles(context.Background(), "ao-1")
	if err != nil {
		t.Fatal(err)
	}
	byPath := map[string]WorkspaceFileSummary{}
	for _, file := range got.Files {
		byPath[file.Path] = file
	}
	if got.SessionID != "ao-1" {
		t.Fatalf("session id = %q, want ao-1", got.SessionID)
	}
	if byPath["README.md"].Status != WorkspaceFileModified {
		t.Fatalf("README status = %q, want modified", byPath["README.md"].Status)
	}
	if byPath["src/app.go"].Status != WorkspaceFileDeleted {
		t.Fatalf("src/app.go status = %q, want deleted", byPath["src/app.go"].Status)
	}
	if byPath["notes.txt"].Status != WorkspaceFileAdded {
		t.Fatalf("notes.txt status = %q, want added", byPath["notes.txt"].Status)
	}
	if _, ok := byPath["node_modules/cache.txt"]; ok {
		t.Fatal("ignored file was listed")
	}
	if byPath["README.md"].Additions == 0 || byPath["README.md"].Deletions == 0 {
		t.Fatalf("README counts = +%d -%d, want non-zero diff counts", byPath["README.md"].Additions, byPath["README.md"].Deletions)
	}
}

func TestListWorkspaceFilesRepoUnavailableWrapsSentinel(t *testing.T) {
	repo := newWorkspaceRepo(t)
	// Simulate a project whose source repository has been deleted from disk:
	// the worktree directory still exists, but its git metadata (and so the
	// owning repo's plumbing) is gone. Every git read against it must fail as
	// repository-unavailable rather than a raw 500.
	if err := os.RemoveAll(filepath.Join(repo, ".git")); err != nil {
		t.Fatal(err)
	}
	st := newFakeStore()
	st.sessions["ao-1"] = domain.SessionRecord{
		ID:       "ao-1",
		Metadata: domain.SessionMetadata{WorkspacePath: repo},
		Activity: domain.Activity{State: domain.ActivityActive},
	}

	_, err := (&Service{store: st}).ListWorkspaceFiles(context.Background(), "ao-1")
	if err == nil {
		t.Fatal("ListWorkspaceFiles succeeded with a missing repository")
	}
	if !errors.Is(err, ports.ErrWorkspaceRepoUnavailable) {
		t.Fatalf("error = %v, want errors.Is(ErrWorkspaceRepoUnavailable)", err)
	}
}

func TestLinkedWorkspaceMissingCommonRepository(t *testing.T) {
	parent := t.TempDir()
	root := filepath.Join(parent, "worktree with spaces")
	gitdir := filepath.Join(parent, "metadata with spaces", "worktrees", "session")
	common := filepath.Join(parent, "owning repo", ".git")
	for _, dir := range []string{root, gitdir, common} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	backpointer, err := filepath.Rel(root, gitdir)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, ".git"), []byte("gitdir: "+backpointer+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	commonPointer, err := filepath.Rel(gitdir, common)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(gitdir, "commondir"), []byte(commonPointer+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if workspaceRepoUnavailable(root) {
		t.Fatal("existing common repository classified as missing")
	}
	if err := os.RemoveAll(common); err != nil {
		t.Fatal(err)
	}
	if !workspaceRepoUnavailable(root) {
		t.Fatal("missing common repository was not detected")
	}
	_, err = gitWorkspaceOutput(context.Background(), root, "status", "--porcelain=v1")
	if !errors.Is(err, ports.ErrWorkspaceRepoUnavailable) {
		t.Fatalf("Git error = %v, want missing repository", err)
	}
	st := newFakeStore()
	st.sessions["ao-1"] = domain.SessionRecord{
		ID:       "ao-1",
		Metadata: domain.SessionMetadata{WorkspacePath: root},
	}
	svc := NewWithDeps(Deps{Store: st})
	_, err = svc.ReconcileWorkspaceManifest(context.Background(), "ao-1")
	if !errors.Is(err, ports.ErrWorkspaceRepoUnavailable) {
		t.Fatalf("stream startup reconciliation = %v, want missing repository", err)
	}
}

func TestWorkspaceGitErrorClassificationPreservesUnknownFailure(t *testing.T) {
	busy := classifyWorkspaceGitError(context.Background(), "/repo", "status", errors.New("git exit"), "fatal: Unable to create C:\\repo\\.git\\index.lock")
	var apiErr *apierr.Error
	if !errors.As(busy, &apiErr) || apiErr.Code != "WORKSPACE_GIT_BUSY" {
		t.Fatalf("lock error = %v, want retryable WORKSPACE_GIT_BUSY", busy)
	}
	unknown := classifyWorkspaceGitError(context.Background(), "/repo-unknown", "status", errors.New("git exit"), "fatal: bad object")
	if !errors.As(unknown, &apiErr) || apiErr.Code != "WORKSPACE_GIT_READ_FAILED" {
		t.Fatalf("unknown Git error = %v, want WORKSPACE_GIT_READ_FAILED", unknown)
	}
}

func TestListWorkspaceFilesClassifiesGitReadFailure(t *testing.T) {
	repo := newWorkspaceRepo(t)
	if err := os.WriteFile(filepath.Join(repo, ".git", "index"), []byte("not a git index"), 0o600); err != nil {
		t.Fatal(err)
	}
	st := newFakeStore()
	st.sessions["ao-1"] = domain.SessionRecord{
		ID:       "ao-1",
		Metadata: domain.SessionMetadata{WorkspacePath: repo},
		Activity: domain.Activity{State: domain.ActivityActive},
	}

	_, err := (&Service{store: st}).ListWorkspaceFiles(context.Background(), "ao-1")
	if err == nil {
		t.Fatal("ListWorkspaceFiles succeeded with a corrupt Git index")
	}
	var apiErr *apierr.Error
	if !errors.As(err, &apiErr) {
		t.Fatalf("error = %v, want typed API error", err)
	}
	if apiErr.Code != "WORKSPACE_GIT_READ_FAILED" {
		t.Fatalf("error code = %q, want WORKSPACE_GIT_READ_FAILED", apiErr.Code)
	}
}

func TestListWorkspaceFilesTreatsStandaloneWorkerAsNonGitWorkspace(t *testing.T) {
	workspace := t.TempDir()
	writeWorkspaceFile(t, workspace, "notes.txt", "standalone note\n")
	st := newFakeStore()
	st.sessions["standalone-1"] = domain.SessionRecord{
		ID:       "standalone-1",
		Kind:     domain.KindWorker,
		Metadata: domain.SessionMetadata{WorkspacePath: workspace},
	}

	got, err := (&Service{store: st}).ListWorkspaceFiles(context.Background(), "standalone-1")
	if err != nil {
		t.Fatal(err)
	}
	if len(got.Files) != 1 || got.Files[0].Path != "notes.txt" || got.Files[0].Status != WorkspaceFileAdded {
		t.Fatalf("standalone files = %#v, want added notes.txt", got.Files)
	}
}

func TestListWorkspaceFilesHidesAOManagedStandaloneFiles(t *testing.T) {
	workspace := t.TempDir()
	writeWorkspaceFile(t, workspace, ".kimi/.gitignore", aoManagedGitignoreSentinel+"\n/.gitignore\n/AGENTS.md\n")
	writeWorkspaceFile(t, workspace, ".kimi/AGENTS.md", "AO instructions\n")
	writeWorkspaceFile(t, workspace, ".kimi/draft.md", "agent-created work\n")
	writeWorkspaceFile(t, workspace, "notes.txt", "user work\n")
	st := newFakeStore()
	st.sessions["standalone-1"] = domain.SessionRecord{
		ID:       "standalone-1",
		Kind:     domain.KindWorker,
		Metadata: domain.SessionMetadata{WorkspacePath: workspace},
	}

	got, err := (&Service{store: st}).ListWorkspaceFiles(context.Background(), "standalone-1")
	if err != nil {
		t.Fatal(err)
	}
	want := []string{".kimi/draft.md", "notes.txt"}
	if len(got.Files) != len(want) {
		t.Fatalf("standalone files = %#v, want user-created files %v", got.Files, want)
	}
	for i, path := range want {
		if got.Files[i].Path != path {
			t.Fatalf("standalone file[%d] = %q, want %q", i, got.Files[i].Path, path)
		}
	}
}

func TestListWorkspaceFilesHidesAOManagedStandaloneDirectoryContents(t *testing.T) {
	workspace := t.TempDir()
	writeWorkspaceFile(t, workspace, ".ao/.gitignore", aoManagedGitignoreSentinel+"\n/.gitignore\n/hooks\n")
	writeWorkspaceFile(t, workspace, ".ao/hooks/run.sh", "#!/bin/sh\n")
	writeWorkspaceFile(t, workspace, "notes.txt", "user work\n")
	st := newFakeStore()
	st.sessions["standalone-1"] = domain.SessionRecord{
		ID:       "standalone-1",
		Kind:     domain.KindWorker,
		Metadata: domain.SessionMetadata{WorkspacePath: workspace},
	}

	got, err := (&Service{store: st}).ListWorkspaceFiles(context.Background(), "standalone-1")
	if err != nil {
		t.Fatal(err)
	}
	if len(got.Files) != 1 || got.Files[0].Path != "notes.txt" {
		t.Fatalf("standalone files = %#v, want only user-created notes.txt", got.Files)
	}
}

func TestListWorkspaceFilesHidesAOManagedCopilotProfile(t *testing.T) {
	workspace := t.TempDir()
	writeWorkspaceFile(t, workspace, ".github/agents/ao-standalone-4.agent.md", "---\nname: ao-standalone-4\ntarget: github-copilot\n---\n\n"+aoManagedCopilotProfileSentinel+"\n\nAO instructions\n")
	writeWorkspaceFile(t, workspace, "result.md", "agent-created work\n")
	st := newFakeStore()
	st.sessions["standalone-4"] = domain.SessionRecord{
		ID:       "standalone-4",
		Kind:     domain.KindWorker,
		Metadata: domain.SessionMetadata{WorkspacePath: workspace},
	}

	got, err := (&Service{store: st}).ListWorkspaceFiles(context.Background(), "standalone-4")
	if err != nil {
		t.Fatal(err)
	}
	if len(got.Files) != 1 || got.Files[0].Path != "result.md" {
		t.Fatalf("standalone files = %#v, want only agent-created result.md", got.Files)
	}
}

func TestListWorkspaceFilesTreatsMigratedScratchWorkerAsNonGitWorkspace(t *testing.T) {
	workspace := t.TempDir()
	writeWorkspaceFile(t, workspace, "notes.txt", "migrated scratch note\n")
	st := newFakeStore()
	st.sessions["scratch-1"] = domain.SessionRecord{
		ID:       "scratch-1",
		Kind:     domain.KindWorker,
		Metadata: domain.SessionMetadata{WorkspacePath: workspace},
	}

	got, err := (&Service{store: st}).ListWorkspaceFiles(context.Background(), "scratch-1")
	if err != nil {
		t.Fatal(err)
	}
	if len(got.Files) != 1 || got.Files[0].Path != "notes.txt" || got.Files[0].Status != WorkspaceFileAdded {
		t.Fatalf("migrated scratch files = %#v, want added notes.txt", got.Files)
	}
}

func TestGetWorkspaceFileReturnsContentAndDiff(t *testing.T) {
	repo := newWorkspaceRepo(t)
	writeWorkspaceFile(t, repo, "README.md", "goodbye\nupdated\n")
	st := newFakeStore()
	st.sessions["ao-1"] = domain.SessionRecord{ID: "ao-1", Metadata: domain.SessionMetadata{WorkspacePath: repo}}

	got, err := (&Service{store: st}).GetWorkspaceFile(context.Background(), "ao-1", "README.md", "")
	if err != nil {
		t.Fatal(err)
	}
	if got.Path != "README.md" {
		t.Fatalf("path = %q, want README.md", got.Path)
	}
	if got.Content != "goodbye\nupdated\n" {
		t.Fatalf("content = %q", got.Content)
	}
	if !strings.Contains(got.Diff, "-hello") || !strings.Contains(got.Diff, "+updated") {
		t.Fatalf("diff did not include expected old/new lines:\n%s", got.Diff)
	}
}

// pngBytes is a byte sequence that reads as binary (it carries a NUL) and
// carries a PNG signature, standing in for a real image in workspace tests.
func pngBytes(tail string) string {
	return "\x89PNG\r\n\x1a\n\x00" + tail
}

func TestGetWorkspaceFileReportsImageMediaType(t *testing.T) {
	repo := newWorkspaceRepo(t)
	writeWorkspaceFile(t, repo, "docs/logo.png", pngBytes("before"))
	runGit(t, repo, "add", ".")
	runGit(t, repo, "commit", "-m", "add logo")
	writeWorkspaceFile(t, repo, "docs/logo.png", pngBytes("after"))
	st := newFakeStore()
	st.sessions["ao-1"] = domain.SessionRecord{ID: "ao-1", Metadata: domain.SessionMetadata{WorkspacePath: repo}}

	got, err := (&Service{store: st}).GetWorkspaceFile(context.Background(), "ao-1", "docs/logo.png", "")
	if err != nil {
		t.Fatal(err)
	}
	if !got.Binary || got.ImageMediaType != "image/png" {
		t.Fatalf("binary = %v, imageMediaType = %q, want true and image/png", got.Binary, got.ImageMediaType)
	}
	if got.Content != "" {
		t.Fatalf("content = %q, want empty for a binary file", got.Content)
	}
}

func TestGetWorkspaceFileLeavesTextFilesWithoutImageMediaType(t *testing.T) {
	repo := newWorkspaceRepo(t)
	// An SVG is text, so it keeps its line diff instead of an image preview.
	writeWorkspaceFile(t, repo, "docs/icon.svg", "<svg></svg>\n")
	st := newFakeStore()
	st.sessions["ao-1"] = domain.SessionRecord{ID: "ao-1", Metadata: domain.SessionMetadata{WorkspacePath: repo}}

	got, err := (&Service{store: st}).GetWorkspaceFile(context.Background(), "ao-1", "docs/icon.svg", "")
	if err != nil {
		t.Fatal(err)
	}
	if got.ImageMediaType != "" {
		t.Fatalf("imageMediaType = %q, want empty for a text file", got.ImageMediaType)
	}
}

func TestGetWorkspaceFileBlobReturnsBothSides(t *testing.T) {
	repo := newWorkspaceRepo(t)
	writeWorkspaceFile(t, repo, "docs/logo.png", pngBytes("before"))
	runGit(t, repo, "add", ".")
	runGit(t, repo, "commit", "-m", "add logo")
	writeWorkspaceFile(t, repo, "docs/logo.png", pngBytes("after"))
	st := newFakeStore()
	st.sessions["ao-1"] = domain.SessionRecord{ID: "ao-1", Metadata: domain.SessionMetadata{WorkspacePath: repo}}
	svc := &Service{store: st}

	before, err := svc.GetWorkspaceFileBlob(context.Background(), "ao-1", "docs/logo.png", WorkspaceBlobBefore)
	if err != nil {
		t.Fatal(err)
	}
	if string(before.Data) != pngBytes("before") || before.MediaType != "image/png" {
		t.Fatalf("before blob = %q (%s)", before.Data, before.MediaType)
	}
	after, err := svc.GetWorkspaceFileBlob(context.Background(), "ao-1", "docs/logo.png", WorkspaceBlobAfter)
	if err != nil {
		t.Fatal(err)
	}
	if string(after.Data) != pngBytes("after") || after.Path != "docs/logo.png" {
		t.Fatalf("after blob = %q (%s)", after.Data, after.Path)
	}
}

// gitWorkspaceBlob asks git for the object size before it asks for the bytes,
// so a blob past the limit is refused instead of buffered into memory.
func TestGitWorkspaceBlobRefusesOversizedObjectBeforeReadingIt(t *testing.T) {
	repo := newWorkspaceRepo(t)
	writeWorkspaceFile(t, repo, "docs/logo.png", pngBytes(strings.Repeat("x", 4096)))
	runGit(t, repo, "add", ".")
	runGit(t, repo, "commit", "-m", "add logo")

	if _, err := gitWorkspaceBlob(context.Background(), repo, "HEAD", "docs/logo.png", 64); err == nil {
		t.Fatal("oversized blob: want error, got nil")
	} else {
		var e *apierr.Error
		if !errors.As(err, &e) || e.Kind != apierr.KindInvalid || e.Code != "WORKSPACE_BLOB_TOO_LARGE" {
			t.Fatalf("err = %v, want apierr.Invalid WORKSPACE_BLOB_TOO_LARGE", err)
		}
	}
	if _, err := gitWorkspaceBlob(context.Background(), repo, "HEAD", "docs/logo.png", 1<<20); err != nil {
		t.Fatalf("blob within the limit: %v", err)
	}
}

func TestGetWorkspaceFileBlobHasNoBeforeSideForAddedFile(t *testing.T) {
	repo := newWorkspaceRepo(t)
	writeWorkspaceFile(t, repo, "docs/logo.png", pngBytes("new"))
	st := newFakeStore()
	st.sessions["ao-1"] = domain.SessionRecord{ID: "ao-1", Metadata: domain.SessionMetadata{WorkspacePath: repo}}
	svc := &Service{store: st}

	if _, err := svc.GetWorkspaceFileBlob(context.Background(), "ao-1", "docs/logo.png", WorkspaceBlobBefore); err == nil {
		t.Fatal("before blob for an added file: want error, got nil")
	} else {
		var e *apierr.Error
		if !errors.As(err, &e) || e.Kind != apierr.KindNotFound || e.Code != "WORKSPACE_BLOB_NOT_FOUND" {
			t.Fatalf("err = %v, want apierr.NotFound WORKSPACE_BLOB_NOT_FOUND", err)
		}
	}
	after, err := svc.GetWorkspaceFileBlob(context.Background(), "ao-1", "docs/logo.png", WorkspaceBlobAfter)
	if err != nil {
		t.Fatal(err)
	}
	if string(after.Data) != pngBytes("new") {
		t.Fatalf("after blob = %q", after.Data)
	}
}

func TestGetWorkspaceFileBlobHasNoAfterSideForDeletedFile(t *testing.T) {
	repo := newWorkspaceRepo(t)
	writeWorkspaceFile(t, repo, "docs/logo.png", pngBytes("before"))
	runGit(t, repo, "add", ".")
	runGit(t, repo, "commit", "-m", "add logo")
	if err := os.Remove(filepath.Join(repo, "docs", "logo.png")); err != nil {
		t.Fatal(err)
	}
	st := newFakeStore()
	st.sessions["ao-1"] = domain.SessionRecord{ID: "ao-1", Metadata: domain.SessionMetadata{WorkspacePath: repo}}
	svc := &Service{store: st}

	before, err := svc.GetWorkspaceFileBlob(context.Background(), "ao-1", "docs/logo.png", WorkspaceBlobBefore)
	if err != nil {
		t.Fatal(err)
	}
	if string(before.Data) != pngBytes("before") {
		t.Fatalf("before blob = %q", before.Data)
	}
	if _, err := svc.GetWorkspaceFileBlob(context.Background(), "ao-1", "docs/logo.png", WorkspaceBlobAfter); err == nil {
		t.Fatal("after blob for a deleted file: want error, got nil")
	}
	detail, err := svc.GetWorkspaceFile(context.Background(), "ao-1", "docs/logo.png", "")
	if err != nil {
		t.Fatal(err)
	}
	if !detail.Deleted || detail.ImageMediaType != "image/png" {
		t.Fatalf("deleted = %v, imageMediaType = %q", detail.Deleted, detail.ImageMediaType)
	}
}

func TestGetWorkspaceFileBlobReadsRenamedFileFromPreviousPath(t *testing.T) {
	repo := newWorkspaceRepo(t)
	writeWorkspaceFile(t, repo, "docs/logo.png", pngBytes("before"))
	runGit(t, repo, "add", ".")
	runGit(t, repo, "commit", "-m", "add logo")
	runGit(t, repo, "mv", "docs/logo.png", "docs/brand.png")
	st := newFakeStore()
	st.sessions["ao-1"] = domain.SessionRecord{ID: "ao-1", Metadata: domain.SessionMetadata{WorkspacePath: repo}}

	before, err := (&Service{store: st}).GetWorkspaceFileBlob(context.Background(), "ao-1", "docs/brand.png", WorkspaceBlobBefore)
	if err != nil {
		t.Fatal(err)
	}
	if string(before.Data) != pngBytes("before") {
		t.Fatalf("before blob = %q", before.Data)
	}
}

func TestGetWorkspaceFileBlobTypesRenamedBeforeSideByItsOwnPath(t *testing.T) {
	repo := newWorkspaceRepo(t)
	writeWorkspaceFile(t, repo, "docs/logo.png", pngBytes("before"))
	runGit(t, repo, "add", ".")
	runGit(t, repo, "commit", "-m", "add logo")
	runGit(t, repo, "mv", "docs/logo.png", "docs/logo.gif")
	st := newFakeStore()
	st.sessions["ao-1"] = domain.SessionRecord{ID: "ao-1", Metadata: domain.SessionMetadata{WorkspacePath: repo}}
	svc := &Service{store: st}

	// A rename that changes the extension must not type the historical bytes by
	// the new path: the controller sends nosniff, so a PNG labelled image/gif
	// never renders.
	before, err := svc.GetWorkspaceFileBlob(context.Background(), "ao-1", "docs/logo.gif", WorkspaceBlobBefore)
	if err != nil {
		t.Fatal(err)
	}
	if before.MediaType != "image/png" {
		t.Fatalf("before mediaType = %q, want image/png", before.MediaType)
	}
	after, err := svc.GetWorkspaceFileBlob(context.Background(), "ao-1", "docs/logo.gif", WorkspaceBlobAfter)
	if err != nil {
		t.Fatal(err)
	}
	if after.MediaType != "image/gif" {
		t.Fatalf("after mediaType = %q, want image/gif", after.MediaType)
	}
}

func TestGetWorkspaceFileBlobRejectsRenameFromANonImagePath(t *testing.T) {
	repo := newWorkspaceRepo(t)
	writeWorkspaceFile(t, repo, "docs/logo.bin", pngBytes("before"))
	runGit(t, repo, "add", ".")
	runGit(t, repo, "commit", "-m", "add blob")
	runGit(t, repo, "mv", "docs/logo.bin", "docs/logo.png")
	st := newFakeStore()
	st.sessions["ao-1"] = domain.SessionRecord{ID: "ao-1", Metadata: domain.SessionMetadata{WorkspacePath: repo}}

	_, err := (&Service{store: st}).GetWorkspaceFileBlob(context.Background(), "ao-1", "docs/logo.png", WorkspaceBlobBefore)
	var e *apierr.Error
	if !errors.As(err, &e) || e.Kind != apierr.KindInvalid || e.Code != "UNSUPPORTED_WORKSPACE_BLOB" {
		t.Fatalf("err = %v, want apierr.Invalid UNSUPPORTED_WORKSPACE_BLOB", err)
	}
}

func TestGetWorkspaceFileBlobRejectsNonImagePaths(t *testing.T) {
	repo := newWorkspaceRepo(t)
	st := newFakeStore()
	st.sessions["ao-1"] = domain.SessionRecord{ID: "ao-1", Metadata: domain.SessionMetadata{WorkspacePath: repo}}

	_, err := (&Service{store: st}).GetWorkspaceFileBlob(context.Background(), "ao-1", "README.md", WorkspaceBlobAfter)
	var e *apierr.Error
	if !errors.As(err, &e) || e.Kind != apierr.KindInvalid || e.Code != "UNSUPPORTED_WORKSPACE_BLOB" {
		t.Fatalf("err = %v, want apierr.Invalid UNSUPPORTED_WORKSPACE_BLOB", err)
	}
}

func TestGetWorkspaceFileBlobRejectsUnknownSide(t *testing.T) {
	repo := newWorkspaceRepo(t)
	st := newFakeStore()
	st.sessions["ao-1"] = domain.SessionRecord{ID: "ao-1", Metadata: domain.SessionMetadata{WorkspacePath: repo}}

	_, err := (&Service{store: st}).GetWorkspaceFileBlob(context.Background(), "ao-1", "docs/logo.png", "sideways")
	var e *apierr.Error
	if !errors.As(err, &e) || e.Kind != apierr.KindInvalid || e.Code != "INVALID_WORKSPACE_BLOB_SIDE" {
		t.Fatalf("err = %v, want apierr.Invalid INVALID_WORKSPACE_BLOB_SIDE", err)
	}
}

func TestWorkspaceFilesIncludeCommittedBranchDiffAgainstRecordedBase(t *testing.T) {
	repo := newWorkspaceRepo(t)
	base := strings.TrimSpace(runGit(t, repo, "rev-parse", "HEAD"))
	runGit(t, repo, "switch", "-c", "ao/work")
	writeWorkspaceFile(t, repo, "README.md", "hello\ncommitted change\n")
	runGit(t, repo, "add", "README.md")
	runGit(t, repo, "commit", "-m", "agent change")

	st := newFakeStore()
	st.sessions["ao-1"] = domain.SessionRecord{
		ID: "ao-1",
		Metadata: domain.SessionMetadata{
			Branch:        "ao/work",
			WorkspacePath: repo,
			DiffBaseSHA:   base,
			DiffBaseRef:   "main",
		},
	}

	files, err := (&Service{store: st}).ListWorkspaceFiles(context.Background(), "ao-1")
	if err != nil {
		t.Fatal(err)
	}
	byPath := map[string]WorkspaceFileSummary{}
	for _, file := range files.Files {
		byPath[file.Path] = file
	}
	readme := byPath["README.md"]
	if readme.Status != WorkspaceFileModified {
		t.Fatalf("README status = %q, want modified for committed branch diff", readme.Status)
	}
	if readme.Additions == 0 {
		t.Fatalf("README additions = %d, want committed branch additions", readme.Additions)
	}
	if files.CompareMode != WorkspaceCompareBase || files.CompareBaseSHA != base || files.CompareBaseRef != "main" {
		t.Fatalf("compare metadata = mode:%q sha:%q ref:%q, want base %s main", files.CompareMode, files.CompareBaseSHA, files.CompareBaseRef, base)
	}

	detail, err := (&Service{store: st}).GetWorkspaceFile(context.Background(), "ao-1", "README.md", "")
	if err != nil {
		t.Fatal(err)
	}
	if detail.Status != WorkspaceFileModified {
		t.Fatalf("detail status = %q, want modified", detail.Status)
	}
	if !strings.Contains(detail.Diff, "+committed change") {
		t.Fatalf("diff did not include committed branch change:\n%s", detail.Diff)
	}
	if detail.CompareMode != WorkspaceCompareBase || detail.CompareBaseSHA != base || detail.CompareBaseRef != "main" {
		t.Fatalf("detail compare metadata = mode:%q sha:%q ref:%q, want base %s main", detail.CompareMode, detail.CompareBaseSHA, detail.CompareBaseRef, base)
	}
}

func TestWorkspaceFilesRecomputesRecordedRefAfterBaseMoves(t *testing.T) {
	repo := newWorkspaceRepo(t)
	runGit(t, repo, "branch", "-M", "main")
	oldBase := strings.TrimSpace(runGit(t, repo, "rev-parse", "HEAD"))
	runGit(t, repo, "switch", "-c", "ao/work")
	writeWorkspaceFile(t, repo, "agent.go", "package main\n")
	runGit(t, repo, "add", "agent.go")
	runGit(t, repo, "commit", "-m", "agent change")
	runGit(t, repo, "switch", "main")
	writeWorkspaceFile(t, repo, "mainonly.go", "package main\n")
	runGit(t, repo, "add", "mainonly.go")
	runGit(t, repo, "commit", "-m", "main moved")
	newBase := strings.TrimSpace(runGit(t, repo, "rev-parse", "HEAD"))
	runGit(t, repo, "switch", "ao/work")
	runGit(t, repo, "rebase", "main")

	st := newFakeStore()
	st.sessions["ao-1"] = domain.SessionRecord{
		ID: "ao-1",
		Metadata: domain.SessionMetadata{
			WorkspacePath: repo,
			DiffBaseSHA:   oldBase,
			DiffBaseRef:   "main",
		},
	}

	files, err := (&Service{store: st}).ListWorkspaceFiles(context.Background(), "ao-1")
	if err != nil {
		t.Fatal(err)
	}
	if files.CompareBaseSHA != newBase {
		t.Fatalf("compare base = %q, want recomputed merge base %q", files.CompareBaseSHA, newBase)
	}
	byPath := map[string]WorkspaceFileSummary{}
	for _, file := range files.Files {
		byPath[file.Path] = file
	}
	if byPath["agent.go"].Status != WorkspaceFileAdded {
		t.Fatalf("agent.go status = %q, want added", byPath["agent.go"].Status)
	}
	if got := byPath["mainonly.go"]; got.Status != WorkspaceFileUnmodified || got.Additions != 0 || got.Deletions != 0 {
		t.Fatalf("mainonly.go = %#v, want unmodified after recomputing base", got)
	}
}

// TestWorkspaceFilesExcludeMainChangesMergedInAfterStaleOriginRef reproduces a
// file-count inflation bug: AO never runs `git fetch` against a session
// worktree, so its refs/remotes/origin/main tracking ref can go stale relative
// to the real upstream. When the branch later merges a newer main in (e.g. to
// resolve a merge conflict), recomputing the compare base from that stale ref
// still "succeeds" but lands on an earlier commit than the branch's true
// merge point, so unrelated commits that landed on main afterward leak into
// the diff as if they were part of the PR.
func TestWorkspaceFilesExcludeMainChangesMergedInAfterStaleOriginRef(t *testing.T) {
	repo := newWorkspaceRepo(t)
	runGit(t, repo, "branch", "-M", "main")

	// M1: a commit lands on main before the session spawns. AO records this
	// as the session's origin/main tracking ref at spawn time.
	writeWorkspaceFile(t, repo, "unrelated-1.go", "package main\n")
	runGit(t, repo, "add", "unrelated-1.go")
	runGit(t, repo, "commit", "-m", "unrelated change 1")
	m1 := strings.TrimSpace(runGit(t, repo, "rev-parse", "HEAD"))
	runGit(t, repo, "update-ref", "refs/remotes/origin/main", m1)

	// The session's feature branch forks from here and makes its own change.
	runGit(t, repo, "switch", "-c", "ao/work")
	writeWorkspaceFile(t, repo, "pr-file.go", "package main\n")
	runGit(t, repo, "add", "pr-file.go")
	runGit(t, repo, "commit", "-m", "pr change")

	// M2: an unrelated PR merges into main after the session spawned. Nothing
	// in AO refreshes refs/remotes/origin/main, so it still points at M1.
	runGit(t, repo, "switch", "main")
	writeWorkspaceFile(t, repo, "unrelated-2.go", "package main\n")
	runGit(t, repo, "add", "unrelated-2.go")
	runGit(t, repo, "commit", "-m", "unrelated change 2")
	m2 := strings.TrimSpace(runGit(t, repo, "rev-parse", "HEAD"))

	// The developer resolves a conflict by merging current main into their
	// branch. HEAD gains M2 as an ancestor, but the stale tracking ref doesn't move.
	runGit(t, repo, "switch", "ao/work")
	runGit(t, repo, "merge", "main", "-m", "merge main to resolve conflict")

	st := newFakeStore()
	st.projects["proj"] = domain.ProjectRecord{ID: "proj", Config: domain.ProjectConfig{DefaultBranch: "main"}}
	st.sessions["ao-1"] = domain.SessionRecord{
		ID:        "ao-1",
		ProjectID: "proj",
		Metadata: domain.SessionMetadata{
			WorkspacePath: repo,
			DiffBaseRef:   "origin/main",
		},
	}
	// AO's own PR sync has observed GitHub's current base tip (M2) even though
	// the local origin/main tracking ref hasn't moved.
	st.prs["ao-1"] = []domain.PullRequest{
		{URL: "pr", SessionID: "ao-1", Number: 1, TargetBranch: "main", BaseSHA: m2},
	}

	files, err := (&Service{store: st}).ListWorkspaceFiles(context.Background(), "ao-1")
	if err != nil {
		t.Fatal(err)
	}
	byPath := map[string]WorkspaceFileSummary{}
	for _, file := range files.Files {
		byPath[file.Path] = file
	}
	if byPath["pr-file.go"].Status != WorkspaceFileAdded {
		t.Fatalf("pr-file.go status = %q, want added", byPath["pr-file.go"].Status)
	}
	if got, ok := byPath["unrelated-2.go"]; ok && got.Status != WorkspaceFileUnmodified {
		t.Fatalf("unrelated-2.go leaked into the diff via a stale origin/main tracking ref: %#v (compare base %q)", got, files.CompareBaseSHA)
	}
}

// newDivergentForcePushRepo builds a repo shaped like a target-branch
// force-push: the session's stale tracking ref (B) and the PR's
// provider-observed replacement base (X) descend from a common ancestor but
// neither is an ancestor of the other, while the session branch HEAD has
// incorporated both — B through its own fork point, X through a later merge.
func newDivergentForcePushRepo(t *testing.T) (repo, head, staleRef, replacementBase string) {
	t.Helper()
	repo = newWorkspaceRepo(t)
	runGit(t, repo, "branch", "-M", "main")

	// B: main's tip before the force-push. The session's tracking ref is
	// fetched here and never refreshed.
	writeWorkspaceFile(t, repo, "old-main.go", "package main\n")
	runGit(t, repo, "add", "old-main.go")
	runGit(t, repo, "commit", "-m", "old main line")
	b := strings.TrimSpace(runGit(t, repo, "rev-parse", "HEAD"))
	runGit(t, repo, "update-ref", "refs/remotes/origin/main", b)

	// The session forks from B and makes its own change.
	runGit(t, repo, "switch", "-c", "ao/work")
	writeWorkspaceFile(t, repo, "pr-file.go", "package main\n")
	runGit(t, repo, "add", "pr-file.go")
	runGit(t, repo, "commit", "-m", "pr change")

	// X: main is force-pushed to a replacement line rooted at the same
	// initial commit as B, not descended from B.
	runGit(t, repo, "switch", "main")
	initial := strings.TrimSpace(runGit(t, repo, "rev-list", "--max-parents=0", "HEAD"))
	runGit(t, repo, "reset", "--hard", initial)
	writeWorkspaceFile(t, repo, "new-main.go", "package main\n")
	runGit(t, repo, "add", "new-main.go")
	runGit(t, repo, "commit", "-m", "replacement main line (force-pushed)")
	x := strings.TrimSpace(runGit(t, repo, "rev-parse", "HEAD"))

	// The session merges the force-pushed main in, so HEAD now retains B
	// (through its own fork point) and X (through this merge) without B and
	// X being ancestors of each other.
	runGit(t, repo, "switch", "ao/work")
	runGit(t, repo, "merge", "main", "-m", "merge force-pushed main")
	h := strings.TrimSpace(runGit(t, repo, "rev-parse", "HEAD"))

	return repo, h, b, x
}

func TestWorkspaceFilesCompareForcePushDivergentHistoryPrefersPRWhenHeadMatches(t *testing.T) {
	repo, head, _, replacementBase := newDivergentForcePushRepo(t)

	st := newFakeStore()
	st.projects["proj"] = domain.ProjectRecord{ID: "proj", Config: domain.ProjectConfig{DefaultBranch: "main"}}
	st.sessions["ao-1"] = domain.SessionRecord{
		ID:        "ao-1",
		ProjectID: "proj",
		Metadata:  domain.SessionMetadata{WorkspacePath: repo, DiffBaseRef: "origin/main"},
	}
	// The PR sync has observed the exact commit the Files tab is displaying.
	st.prs["ao-1"] = []domain.PullRequest{
		{URL: "pr", SessionID: "ao-1", Number: 1, TargetBranch: "main", BaseSHA: replacementBase, HeadSHA: head},
	}

	files, err := (&Service{store: st}).ListWorkspaceFiles(context.Background(), "ao-1")
	if err != nil {
		t.Fatal(err)
	}
	if files.CompareBaseSHA != replacementBase {
		t.Fatalf("compare base = %q, want the PR's replacement base %q when pr.HeadSHA matches local HEAD", files.CompareBaseSHA, replacementBase)
	}
	byPath := map[string]WorkspaceFileSummary{}
	for _, file := range files.Files {
		byPath[file.Path] = file
	}
	if byPath["pr-file.go"].Status != WorkspaceFileAdded {
		t.Fatalf("pr-file.go status = %q, want added", byPath["pr-file.go"].Status)
	}
	if got, ok := byPath["new-main.go"]; ok && got.Status != WorkspaceFileUnmodified {
		t.Fatalf("new-main.go leaked into the diff: %#v", got)
	}
}

func TestWorkspaceFilesCompareForcePushDivergentHistoryKeepsLocalWhenPRHeadStale(t *testing.T) {
	repo, _, staleRef, replacementBase := newDivergentForcePushRepo(t)

	st := newFakeStore()
	st.projects["proj"] = domain.ProjectRecord{ID: "proj", Config: domain.ProjectConfig{DefaultBranch: "main"}}
	st.sessions["ao-1"] = domain.SessionRecord{
		ID:        "ao-1",
		ProjectID: "proj",
		Metadata:  domain.SessionMetadata{WorkspacePath: repo, DiffBaseRef: "origin/main"},
	}
	// The persisted PR snapshot is stale: it still names an earlier local
	// commit, not the branch's current HEAD (which has since merged the
	// force-pushed main).
	st.prs["ao-1"] = []domain.PullRequest{
		{URL: "pr", SessionID: "ao-1", Number: 1, TargetBranch: "main", BaseSHA: replacementBase, HeadSHA: "0000000000000000000000000000000000dead"},
	}

	files, err := (&Service{store: st}).ListWorkspaceFiles(context.Background(), "ao-1")
	if err != nil {
		t.Fatal(err)
	}
	if files.CompareBaseSHA != staleRef {
		t.Fatalf("compare base = %q, want the local ref candidate %q when the PR snapshot's head doesn't match local HEAD", files.CompareBaseSHA, staleRef)
	}
	byPath := map[string]WorkspaceFileSummary{}
	for _, file := range files.Files {
		byPath[file.Path] = file
	}
	if byPath["pr-file.go"].Status != WorkspaceFileAdded {
		t.Fatalf("pr-file.go status = %q, want added", byPath["pr-file.go"].Status)
	}
	// old-main.go predates the stale local candidate itself, so it must not
	// show up as changed against it.
	if got, ok := byPath["old-main.go"]; ok && got.Status != WorkspaceFileUnmodified {
		t.Fatalf("old-main.go = %#v, want unmodified against the stale local candidate", got)
	}
	// new-main.go legitimately postdates the stale local candidate, so
	// falling back to it (rather than trusting the unmatched PR snapshot)
	// correctly reports it as added — this is the expected cost of rejecting
	// a PR snapshot that doesn't describe local HEAD, not a leak.
	if byPath["new-main.go"].Status != WorkspaceFileAdded {
		t.Fatalf("new-main.go = %#v, want added against the stale local candidate", byPath["new-main.go"])
	}
}

func TestWorkspaceFilesCompareKeepsNewerRefCandidateOverOlderPR(t *testing.T) {
	repo := newWorkspaceRepo(t)
	runGit(t, repo, "branch", "-M", "main")
	older := strings.TrimSpace(runGit(t, repo, "rev-parse", "HEAD"))

	writeWorkspaceFile(t, repo, "newer-main.go", "package main\n")
	runGit(t, repo, "add", "newer-main.go")
	runGit(t, repo, "commit", "-m", "main advanced further than the PR snapshot knows")
	newer := strings.TrimSpace(runGit(t, repo, "rev-parse", "HEAD"))
	runGit(t, repo, "update-ref", "refs/remotes/origin/main", newer)

	runGit(t, repo, "switch", "-c", "ao/work")
	writeWorkspaceFile(t, repo, "pr-file.go", "package main\n")
	runGit(t, repo, "add", "pr-file.go")
	runGit(t, repo, "commit", "-m", "pr change")

	st := newFakeStore()
	st.projects["proj"] = domain.ProjectRecord{ID: "proj", Config: domain.ProjectConfig{DefaultBranch: "main"}}
	st.sessions["ao-1"] = domain.SessionRecord{
		ID:        "ao-1",
		ProjectID: "proj",
		Metadata:  domain.SessionMetadata{WorkspacePath: repo, DiffBaseRef: "origin/main"},
	}
	// The PR sync hasn't caught up to main's latest commit yet.
	st.prs["ao-1"] = []domain.PullRequest{
		{URL: "pr", SessionID: "ao-1", Number: 1, TargetBranch: "main", BaseSHA: older},
	}

	files, err := (&Service{store: st}).ListWorkspaceFiles(context.Background(), "ao-1")
	if err != nil {
		t.Fatal(err)
	}
	if files.CompareBaseSHA != newer {
		t.Fatalf("compare base = %q, want the newer ref-based candidate %q regardless of candidate order", files.CompareBaseSHA, newer)
	}
	byPath := map[string]WorkspaceFileSummary{}
	for _, file := range files.Files {
		byPath[file.Path] = file
	}
	if got, ok := byPath["newer-main.go"]; ok && got.Status != WorkspaceFileUnmodified {
		t.Fatalf("newer-main.go leaked into the diff via a stale PR base: %#v", got)
	}
}

func TestWorkspaceFilesCompareMissingRefKeepsRecordedSHAOverOlderPR(t *testing.T) {
	repo := newWorkspaceRepo(t)
	runGit(t, repo, "branch", "-M", "main")

	writeWorkspaceFile(t, repo, "older.go", "package main\n")
	runGit(t, repo, "add", "older.go")
	runGit(t, repo, "commit", "-m", "older main point")
	older := strings.TrimSpace(runGit(t, repo, "rev-parse", "HEAD"))

	writeWorkspaceFile(t, repo, "newer.go", "package main\n")
	runGit(t, repo, "add", "newer.go")
	runGit(t, repo, "commit", "-m", "newer recorded point")
	recorded := strings.TrimSpace(runGit(t, repo, "rev-parse", "HEAD"))

	runGit(t, repo, "switch", "-c", "ao/work")
	writeWorkspaceFile(t, repo, "pr-file.go", "package main\n")
	runGit(t, repo, "add", "pr-file.go")
	runGit(t, repo, "commit", "-m", "pr change")

	st := newFakeStore()
	st.projects["proj"] = domain.ProjectRecord{ID: "proj", Config: domain.ProjectConfig{DefaultBranch: "main"}}
	// No DiffBaseRef recorded — only the spawn-time recorded SHA.
	st.sessions["ao-1"] = domain.SessionRecord{
		ID:        "ao-1",
		ProjectID: "proj",
		Metadata:  domain.SessionMetadata{WorkspacePath: repo, DiffBaseSHA: recorded},
	}
	// A stale PR snapshot whose base predates the session's recorded base.
	st.prs["ao-1"] = []domain.PullRequest{
		{URL: "pr", SessionID: "ao-1", Number: 1, TargetBranch: "main", BaseSHA: older},
	}

	files, err := (&Service{store: st}).ListWorkspaceFiles(context.Background(), "ao-1")
	if err != nil {
		t.Fatal(err)
	}
	if files.CompareBaseSHA != recorded {
		t.Fatalf("compare base = %q, want recordedSHA %q (newer than the stale PR base) even with no recorded ref", files.CompareBaseSHA, recorded)
	}
	byPath := map[string]WorkspaceFileSummary{}
	for _, file := range files.Files {
		byPath[file.Path] = file
	}
	if got, ok := byPath["newer.go"]; ok && got.Status != WorkspaceFileUnmodified {
		t.Fatalf("newer.go leaked into the diff via a stale PR base: %#v", got)
	}
}

func TestWorkspaceFilesCompareRejectsPRBaseWithNoCommonAncestor(t *testing.T) {
	repo := newWorkspaceRepo(t)
	runGit(t, repo, "branch", "-M", "main")
	base := strings.TrimSpace(runGit(t, repo, "rev-parse", "HEAD"))

	// An orphan commit sharing no history with main: it exists locally (as if
	// fetched for some unrelated reason) but has no common ancestor with HEAD.
	runGit(t, repo, "checkout", "--orphan", "unrelated-history")
	runGit(t, repo, "rm", "-rf", ".")
	writeWorkspaceFile(t, repo, "unrelated-root.go", "package main\n")
	runGit(t, repo, "add", "unrelated-root.go")
	runGit(t, repo, "commit", "-m", "unrelated root commit")
	unrelated := strings.TrimSpace(runGit(t, repo, "rev-parse", "HEAD"))

	runGit(t, repo, "checkout", "main")
	runGit(t, repo, "switch", "-c", "ao/work")
	writeWorkspaceFile(t, repo, "pr-file.go", "package main\n")
	runGit(t, repo, "add", "pr-file.go")
	runGit(t, repo, "commit", "-m", "pr change")

	st := newFakeStore()
	st.projects["proj"] = domain.ProjectRecord{ID: "proj", Config: domain.ProjectConfig{DefaultBranch: "main"}}
	st.sessions["ao-1"] = domain.SessionRecord{
		ID:        "ao-1",
		ProjectID: "proj",
		Metadata:  domain.SessionMetadata{WorkspacePath: repo, DiffBaseSHA: base, DiffBaseRef: "main"},
	}
	st.prs["ao-1"] = []domain.PullRequest{
		{URL: "pr", SessionID: "ao-1", Number: 1, TargetBranch: "main", BaseSHA: unrelated},
	}

	files, err := (&Service{store: st}).ListWorkspaceFiles(context.Background(), "ao-1")
	if err != nil {
		t.Fatal(err)
	}
	if files.CompareBaseSHA == unrelated {
		t.Fatalf("compare base resolved to the unrelated PR SHA %q, which shares no history with HEAD", unrelated)
	}
	byPath := map[string]WorkspaceFileSummary{}
	for _, file := range files.Files {
		byPath[file.Path] = file
	}
	if byPath["pr-file.go"].Status != WorkspaceFileAdded {
		t.Fatalf("pr-file.go status = %q, want added", byPath["pr-file.go"].Status)
	}
	// A raw two-tree diff against the unrelated commit would make the
	// orphan's file appear "added" in the session's diff.
	if got, ok := byPath["unrelated-root.go"]; ok && got.Status != WorkspaceFileUnmodified {
		t.Fatalf("unrelated-root.go leaked into the diff via the rejected PR base: %#v", got)
	}
}

// TestWorkspaceFilesCompareRejectsPRBaseWithNoCommonAncestorAndNoLocalCandidate
// is the sharpest form of the no-common-ancestor problem: with no recorded
// ref or recorded SHA to fall back on, a PR base whose merge-base derivation
// fails must not be returned as a raw, unrelated SHA.
func TestWorkspaceFilesCompareRejectsPRBaseWithNoCommonAncestorAndNoLocalCandidate(t *testing.T) {
	repo := newWorkspaceRepo(t)
	runGit(t, repo, "branch", "-M", "main")

	runGit(t, repo, "checkout", "--orphan", "unrelated-history")
	runGit(t, repo, "rm", "-rf", ".")
	writeWorkspaceFile(t, repo, "unrelated-root.go", "package main\n")
	runGit(t, repo, "add", "unrelated-root.go")
	runGit(t, repo, "commit", "-m", "unrelated root commit")
	unrelated := strings.TrimSpace(runGit(t, repo, "rev-parse", "HEAD"))

	runGit(t, repo, "checkout", "main")
	writeWorkspaceFile(t, repo, "pr-file.go", "package main\n")
	runGit(t, repo, "add", "pr-file.go")
	runGit(t, repo, "commit", "-m", "pr change")

	st := newFakeStore()
	st.projects["proj"] = domain.ProjectRecord{ID: "proj", Config: domain.ProjectConfig{DefaultBranch: "does-not-exist"}}
	// No recorded ref, no recorded SHA: the PR base is the only candidate.
	st.sessions["ao-1"] = domain.SessionRecord{
		ID:        "ao-1",
		ProjectID: "proj",
		Metadata:  domain.SessionMetadata{WorkspacePath: repo},
	}
	st.prs["ao-1"] = []domain.PullRequest{
		{URL: "pr", SessionID: "ao-1", Number: 1, TargetBranch: "does-not-exist", BaseSHA: unrelated},
	}

	files, err := (&Service{store: st}).ListWorkspaceFiles(context.Background(), "ao-1")
	if err != nil {
		t.Fatal(err)
	}
	if files.CompareBaseSHA == unrelated {
		t.Fatalf("compare base resolved to the unrelated, raw PR SHA %q with no local candidate to fall back on", files.CompareBaseSHA)
	}
	byPath := map[string]WorkspaceFileSummary{}
	for _, file := range files.Files {
		byPath[file.Path] = file
	}
	if got, ok := byPath["unrelated-root.go"]; ok && got.Status != WorkspaceFileUnmodified {
		t.Fatalf("unrelated-root.go leaked into the diff via the rejected raw PR base: %#v", got)
	}
}

func TestWorkspaceFilesPRFallbackPrefersDefaultTargetPR(t *testing.T) {
	repo := newWorkspaceRepo(t)
	runGit(t, repo, "branch", "-M", "main")
	rootBase := strings.TrimSpace(runGit(t, repo, "rev-parse", "HEAD"))
	runGit(t, repo, "switch", "-c", "ao/root")
	writeWorkspaceFile(t, repo, "lower.go", "package main\n")
	runGit(t, repo, "add", "lower.go")
	runGit(t, repo, "commit", "-m", "lower stack change")
	childBase := strings.TrimSpace(runGit(t, repo, "rev-parse", "HEAD"))
	writeWorkspaceFile(t, repo, "upper.go", "package main\n")
	runGit(t, repo, "add", "upper.go")
	runGit(t, repo, "commit", "-m", "upper stack change")

	st := newFakeStore()
	st.projects["mer"] = domain.ProjectRecord{ID: "mer", Config: domain.ProjectConfig{DefaultBranch: "main"}}
	st.sessions["ao-1"] = domain.SessionRecord{
		ID:        "ao-1",
		ProjectID: "mer",
		Metadata:  domain.SessionMetadata{WorkspacePath: repo},
	}
	st.prs["ao-1"] = []domain.PullRequest{
		{URL: "child", SessionID: "ao-1", Number: 2, TargetBranch: "ao/root", BaseSHA: childBase, UpdatedAt: time.Unix(200, 0)},
		{URL: "root", SessionID: "ao-1", Number: 1, TargetBranch: "main", BaseSHA: rootBase, UpdatedAt: time.Unix(100, 0)},
	}

	files, err := (&Service{store: st}).ListWorkspaceFiles(context.Background(), "ao-1")
	if err != nil {
		t.Fatal(err)
	}
	if files.CompareBaseSHA != rootBase || files.CompareBaseRef != "main" {
		t.Fatalf("compare base = sha:%q ref:%q, want root PR %s main", files.CompareBaseSHA, files.CompareBaseRef, rootBase)
	}
	byPath := map[string]WorkspaceFileSummary{}
	for _, file := range files.Files {
		byPath[file.Path] = file
	}
	if byPath["lower.go"].Status != WorkspaceFileAdded || byPath["upper.go"].Status != WorkspaceFileAdded {
		t.Fatalf("stack files = lower:%#v upper:%#v, want both visible from root PR base", byPath["lower.go"], byPath["upper.go"])
	}
}

func TestWorkspaceFilesPRFallbackUsesMergeBaseWhenTargetBranchAdvances(t *testing.T) {
	repo := newWorkspaceRepo(t)
	runGit(t, repo, "branch", "-M", "main")
	forkBase := strings.TrimSpace(runGit(t, repo, "rev-parse", "HEAD"))
	runGit(t, repo, "switch", "-c", "ao/work")
	writeWorkspaceFile(t, repo, "worker.go", "package main\n")
	runGit(t, repo, "add", "worker.go")
	runGit(t, repo, "commit", "-m", "worker change")
	runGit(t, repo, "switch", "main")
	writeWorkspaceFile(t, repo, "mainonly.go", "package main\n")
	runGit(t, repo, "add", "mainonly.go")
	runGit(t, repo, "commit", "-m", "main advanced independently")
	prBaseSHA := strings.TrimSpace(runGit(t, repo, "rev-parse", "HEAD"))
	runGit(t, repo, "switch", "ao/work")

	st := newFakeStore()
	st.projects["mer"] = domain.ProjectRecord{ID: "mer", Config: domain.ProjectConfig{DefaultBranch: "main"}}
	st.sessions["ao-1"] = domain.SessionRecord{
		ID:        "ao-1",
		ProjectID: "mer",
		Metadata:  domain.SessionMetadata{WorkspacePath: repo},
	}
	st.prs["ao-1"] = []domain.PullRequest{
		{URL: "pr", SessionID: "ao-1", Number: 1, TargetBranch: "main", BaseSHA: prBaseSHA, UpdatedAt: time.Unix(100, 0)},
	}

	files, err := (&Service{store: st}).ListWorkspaceFiles(context.Background(), "ao-1")
	if err != nil {
		t.Fatal(err)
	}
	if files.CompareBaseSHA != forkBase || files.CompareBaseRef != "main" {
		t.Fatalf("compare base = sha:%q ref:%q, want merge base %s main", files.CompareBaseSHA, files.CompareBaseRef, forkBase)
	}
	byPath := map[string]WorkspaceFileSummary{}
	for _, file := range files.Files {
		byPath[file.Path] = file
	}
	if byPath["worker.go"].Status != WorkspaceFileAdded {
		t.Fatalf("worker.go = %#v, want added", byPath["worker.go"])
	}
	if got, ok := byPath["mainonly.go"]; ok {
		t.Fatalf("mainonly.go = %#v, want excluded once compare resolves to the merge base instead of the advanced target tip", got)
	}
}

func TestWorkspaceFilesReportCommittedDeletionsAgainstRecordedBase(t *testing.T) {
	repo := newWorkspaceRepo(t)
	base := strings.TrimSpace(runGit(t, repo, "rev-parse", "HEAD"))
	runGit(t, repo, "switch", "-c", "ao/work")
	runGit(t, repo, "rm", "src/app.go")
	runGit(t, repo, "commit", "-m", "delete app")

	st := newFakeStore()
	st.sessions["ao-1"] = domain.SessionRecord{
		ID:       "ao-1",
		Metadata: domain.SessionMetadata{WorkspacePath: repo, DiffBaseSHA: base, DiffBaseRef: "main"},
	}

	files, err := (&Service{store: st}).ListWorkspaceFiles(context.Background(), "ao-1")
	if err != nil {
		t.Fatal(err)
	}
	byPath := map[string]WorkspaceFileSummary{}
	for _, file := range files.Files {
		byPath[file.Path] = file
	}
	if byPath["src/app.go"].Status != WorkspaceFileDeleted {
		t.Fatalf("src/app.go summary = %#v, want deleted", byPath["src/app.go"])
	}

	detail, err := (&Service{store: st}).GetWorkspaceFile(context.Background(), "ao-1", "src/app.go", "")
	if err != nil {
		t.Fatal(err)
	}
	if !detail.Deleted || detail.Status != WorkspaceFileDeleted || !strings.Contains(detail.Diff, "deleted file mode") {
		t.Fatalf("deleted detail = %#v diff:\n%s", detail, detail.Diff)
	}
}

func TestWorkspaceFilesKeepBaseStatusWhenCommittedAddedFileIsModified(t *testing.T) {
	repo := newWorkspaceRepo(t)
	base := strings.TrimSpace(runGit(t, repo, "rev-parse", "HEAD"))
	runGit(t, repo, "switch", "-c", "ao/work")
	writeWorkspaceFile(t, repo, "new.go", "package main\n")
	runGit(t, repo, "add", "new.go")
	runGit(t, repo, "commit", "-m", "add file")
	writeWorkspaceFile(t, repo, "new.go", "package main\n\nfunc Later() {}\n")

	st := newFakeStore()
	st.sessions["ao-1"] = domain.SessionRecord{
		ID:       "ao-1",
		Metadata: domain.SessionMetadata{WorkspacePath: repo, DiffBaseSHA: base, DiffBaseRef: "main"},
	}

	files, err := (&Service{store: st}).ListWorkspaceFiles(context.Background(), "ao-1")
	if err != nil {
		t.Fatal(err)
	}
	byPath := map[string]WorkspaceFileSummary{}
	for _, file := range files.Files {
		byPath[file.Path] = file
	}
	if byPath["new.go"].Status != WorkspaceFileAdded {
		t.Fatalf("new.go status = %q, want added from base diff despite HEAD status", byPath["new.go"].Status)
	}
}

func workspaceSectionPaths(files []WorkspaceFileSummary) map[string]bool {
	out := map[string]bool{}
	for _, file := range files {
		out[file.Path] = true
	}
	return out
}

func TestWorkspaceFileSectionsSplitByGitState(t *testing.T) {
	repo := newWorkspaceRepo(t)
	base := strings.TrimSpace(runGit(t, repo, "rev-parse", "HEAD"))
	runGit(t, repo, "switch", "-c", "ao/work")

	// Committed since base.
	writeWorkspaceFile(t, repo, "committed.go", "package main\n")
	runGit(t, repo, "add", "committed.go")
	runGit(t, repo, "commit", "-m", "agent: add committed.go")

	// Partially staged: index differs from HEAD, worktree differs from index.
	writeWorkspaceFile(t, repo, "README.md", "hello\nstaged addition\n")
	runGit(t, repo, "add", "README.md")
	writeWorkspaceFile(t, repo, "README.md", "hello\nstaged addition\nunstaged addition\n")

	// Untracked.
	writeWorkspaceFile(t, repo, "scratch.txt", "untracked note\n")

	st := newFakeStore()
	st.sessions["ao-1"] = domain.SessionRecord{
		ID: "ao-1",
		Metadata: domain.SessionMetadata{
			Branch:        "ao/work",
			WorkspacePath: repo,
			DiffBaseSHA:   base,
			DiffBaseRef:   "main",
		},
	}

	files, err := (&Service{store: st}).ListWorkspaceFiles(context.Background(), "ao-1")
	if err != nil {
		t.Fatal(err)
	}

	staged := workspaceSectionPaths(files.Sections.Staged)
	if !staged["README.md"] {
		t.Fatalf("staged section = %v, want README.md", staged)
	}
	unstaged := workspaceSectionPaths(files.Sections.Unstaged)
	if !unstaged["README.md"] {
		t.Fatalf("unstaged section = %v, want README.md (partially staged file)", unstaged)
	}
	untracked := workspaceSectionPaths(files.Sections.Untracked)
	if !untracked["scratch.txt"] {
		t.Fatalf("untracked section = %v, want scratch.txt", untracked)
	}
	committed := workspaceSectionPaths(files.Sections.Committed)
	if !committed["committed.go"] {
		t.Fatalf("committed section = %v, want committed.go", committed)
	}
	if len(files.Commits) != 1 || files.Commits[0].Subject != "agent: add committed.go" {
		t.Fatalf("commits = %+v, want one commit for agent: add committed.go", files.Commits)
	}
	if len(files.Commits[0].Files) != 1 || files.Commits[0].Files[0].Path != "committed.go" || files.Commits[0].Files[0].Status != WorkspaceFileAdded || files.Commits[0].Files[0].Additions != 1 {
		t.Fatalf("commit files = %+v, want added committed.go with one addition", files.Commits[0].Files)
	}
	if files.Commits[0].Files[0].Editable {
		t.Fatal("historical commit file must not be editable")
	}
	if files.Summary.Files == 0 || files.Summary.Additions == 0 {
		t.Fatalf("summary = %+v, want non-zero files and additions", files.Summary)
	}
}

// TestWorkspaceFileDiffScopedToSection covers a partially staged file, where
// GetWorkspaceFile previously always returned the combined base..worktree
// diff no matter which section (Staged or Unstaged) the caller opened it
// from. Each section must resolve to its own diff: staged is index vs HEAD,
// unstaged is worktree vs index.
func TestWorkspaceFileDiffScopedToSection(t *testing.T) {
	repo := newWorkspaceRepo(t)

	// Partially staged: index differs from HEAD, worktree differs from index.
	writeWorkspaceFile(t, repo, "README.md", "hello\nstaged addition\n")
	runGit(t, repo, "add", "README.md")
	writeWorkspaceFile(t, repo, "README.md", "hello\nstaged addition\nunstaged addition\n")

	st := newFakeStore()
	st.sessions["ao-1"] = domain.SessionRecord{
		ID:       "ao-1",
		Metadata: domain.SessionMetadata{WorkspacePath: repo},
	}
	svc := &Service{store: st}

	staged, err := svc.GetWorkspaceFile(context.Background(), "ao-1", "README.md", WorkspaceFileSectionStaged)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(staged.Diff, "+staged addition") || strings.Contains(staged.Diff, "+unstaged addition") {
		t.Fatalf("staged diff = %q, want only the staged hunk", staged.Diff)
	}

	unstaged, err := svc.GetWorkspaceFile(context.Background(), "ao-1", "README.md", WorkspaceFileSectionUnstaged)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(unstaged.Diff, "+unstaged addition") || strings.Contains(unstaged.Diff, "+staged addition") {
		t.Fatalf("unstaged diff = %q, want only the unstaged hunk", unstaged.Diff)
	}
}

func TestWorkspaceFilesAheadReportsPushCount(t *testing.T) {
	remote := t.TempDir()
	runGit(t, remote, "init", "--bare")

	repo := newWorkspaceRepo(t)
	runGit(t, repo, "remote", "add", "origin", remote)
	runGit(t, repo, "push", "-u", "origin", "HEAD")
	writeWorkspaceFile(t, repo, "ahead.go", "package main\n")
	runGit(t, repo, "add", "ahead.go")
	runGit(t, repo, "commit", "-m", "local ahead commit")

	st := newFakeStore()
	st.sessions["ao-1"] = domain.SessionRecord{ID: "ao-1", Metadata: domain.SessionMetadata{WorkspacePath: repo}}

	files, err := (&Service{store: st}).ListWorkspaceFiles(context.Background(), "ao-1")
	if err != nil {
		t.Fatal(err)
	}
	if files.Ahead == nil || *files.Ahead != 1 {
		t.Fatalf("ahead = %v, want 1", files.Ahead)
	}
	if files.Behind == nil || *files.Behind != 0 {
		t.Fatalf("behind = %v, want 0", files.Behind)
	}
}

func TestWorkspaceFilesBehindReportsPullCount(t *testing.T) {
	remote := t.TempDir()
	runGit(t, remote, "init", "--bare")

	repo := newWorkspaceRepo(t)
	runGit(t, repo, "remote", "add", "origin", remote)
	writeWorkspaceFile(t, repo, "upstream.go", "package main\n")
	runGit(t, repo, "add", "upstream.go")
	runGit(t, repo, "commit", "-m", "upstream commit")
	runGit(t, repo, "push", "-u", "origin", "HEAD")
	// Simulate a session worktree that hasn't picked up the commit its
	// tracking ref already knows the remote has.
	runGit(t, repo, "reset", "--hard", "HEAD~1")

	st := newFakeStore()
	st.sessions["ao-1"] = domain.SessionRecord{ID: "ao-1", Metadata: domain.SessionMetadata{WorkspacePath: repo}}

	files, err := (&Service{store: st}).ListWorkspaceFiles(context.Background(), "ao-1")
	if err != nil {
		t.Fatal(err)
	}
	if files.Ahead == nil || *files.Ahead != 0 {
		t.Fatalf("ahead = %v, want 0", files.Ahead)
	}
	if files.Behind == nil || *files.Behind != 1 {
		t.Fatalf("behind = %v, want 1", files.Behind)
	}
}

func TestWorkspaceFilesAheadBehindNilWithoutUpstream(t *testing.T) {
	repo := newWorkspaceRepo(t)
	st := newFakeStore()
	st.sessions["ao-1"] = domain.SessionRecord{ID: "ao-1", Metadata: domain.SessionMetadata{WorkspacePath: repo}}

	files, err := (&Service{store: st}).ListWorkspaceFiles(context.Background(), "ao-1")
	if err != nil {
		t.Fatal(err)
	}
	if files.Ahead != nil || files.Behind != nil {
		t.Fatalf("ahead/behind = %v/%v, want nil/nil without a configured upstream", files.Ahead, files.Behind)
	}
}

func TestWorkspaceFilesReportRenamesAgainstRecordedBase(t *testing.T) {
	repo := newWorkspaceRepo(t)
	base := strings.TrimSpace(runGit(t, repo, "rev-parse", "HEAD"))
	runGit(t, repo, "switch", "-c", "ao/work")
	runGit(t, repo, "mv", "src/app.go", "src/main.go")
	runGit(t, repo, "commit", "-m", "rename app")

	st := newFakeStore()
	st.sessions["ao-1"] = domain.SessionRecord{
		ID: "ao-1",
		Metadata: domain.SessionMetadata{
			WorkspacePath: repo,
			DiffBaseSHA:   base,
			DiffBaseRef:   "main",
		},
	}

	files, err := (&Service{store: st}).ListWorkspaceFiles(context.Background(), "ao-1")
	if err != nil {
		t.Fatal(err)
	}
	var renamed WorkspaceFileSummary
	for _, file := range files.Files {
		if file.Path == "src/main.go" {
			renamed = file
			break
		}
	}
	if renamed.Status != WorkspaceFileRenamed || renamed.PreviousPath != "src/app.go" {
		t.Fatalf("renamed summary = %#v, want R src/app.go -> src/main.go", renamed)
	}

	detail, err := (&Service{store: st}).GetWorkspaceFile(context.Background(), "ao-1", "src/main.go", "")
	if err != nil {
		t.Fatal(err)
	}
	if detail.Status != WorkspaceFileRenamed || detail.PreviousPath != "src/app.go" {
		t.Fatalf("renamed detail = %#v, want previous path src/app.go", detail)
	}
	if !strings.Contains(detail.Diff, "rename from src/app.go") || !strings.Contains(detail.Diff, "rename to src/main.go") {
		t.Fatalf("rename diff missing rename headers:\n%s", detail.Diff)
	}
}

func TestWorkspaceFilesIncludeWorkspaceProjectChildRepoDiffs(t *testing.T) {
	root := newWorkspaceRepo(t)
	rootBase := strings.TrimSpace(runGit(t, root, "rev-parse", "HEAD"))
	child := filepath.Join(root, "api")
	if err := os.MkdirAll(child, 0o755); err != nil {
		t.Fatal(err)
	}
	runGit(t, child, "init")
	runGit(t, child, "config", "user.email", "ao@example.com")
	runGit(t, child, "config", "user.name", "AO Tests")
	writeWorkspaceFile(t, child, "service.go", "package api\n")
	runGit(t, child, "add", ".")
	runGit(t, child, "commit", "-m", "initial child")
	childBase := strings.TrimSpace(runGit(t, child, "rev-parse", "HEAD"))
	runGit(t, child, "switch", "-c", "ao/work")
	writeWorkspaceFile(t, child, "service.go", "package api\n\nfunc Added() {}\n")
	runGit(t, child, "add", "service.go")
	runGit(t, child, "commit", "-m", "child change")

	st := newFakeStore()
	st.projects["ws"] = domain.ProjectRecord{ID: "ws", Kind: domain.ProjectKindWorkspace}
	st.sessions["ws-1"] = domain.SessionRecord{
		ID:        "ws-1",
		ProjectID: "ws",
		Metadata:  domain.SessionMetadata{WorkspacePath: root},
	}
	st.worktrees["ws-1"] = []domain.SessionWorktreeRecord{
		{SessionID: "ws-1", RepoName: domain.RootWorkspaceRepoName, WorktreePath: root, BaseSHA: rootBase},
		{SessionID: "ws-1", RepoName: "api", WorktreePath: child, BaseSHA: childBase},
	}

	svc := &Service{store: st}
	paths, err := svc.WorkspaceWatchPaths(context.Background(), "ws-1")
	if err != nil {
		t.Fatal(err)
	}
	if len(paths) != 2 || paths[0] != root || paths[1] != child {
		t.Fatalf("workspace watch paths = %v, want root and child repo", paths)
	}

	files, err := svc.ListWorkspaceFiles(context.Background(), "ws-1")
	if err != nil {
		t.Fatal(err)
	}
	byPath := map[string]WorkspaceFileSummary{}
	for _, file := range files.Files {
		byPath[file.Path] = file
	}
	childFile := byPath["api/service.go"]
	if childFile.Status != WorkspaceFileModified || childFile.Additions == 0 {
		t.Fatalf("child repo file = %#v, want modified with additions", childFile)
	}
	if _, ok := byPath["api/.git/HEAD"]; ok {
		t.Fatal("child .git internals must not be listed through the workspace root")
	}

	detail, err := svc.GetWorkspaceFile(context.Background(), "ws-1", "api/service.go", "")
	if err != nil {
		t.Fatal(err)
	}
	if detail.Path != "api/service.go" || !strings.Contains(detail.Diff, "+func Added() {}") {
		t.Fatalf("child repo detail = %#v diff:\n%s", detail, detail.Diff)
	}
	if detail.CompareMode != WorkspaceCompareBase || detail.CompareBaseSHA != childBase {
		t.Fatalf("child detail compare = mode:%q sha:%q, want base %s", detail.CompareMode, detail.CompareBaseSHA, childBase)
	}
	if detail.CompareBaseRef != "" {
		t.Fatalf("child detail compare ref = %q, want empty when only the recorded SHA is authoritative", detail.CompareBaseRef)
	}
}

func TestWorkspaceProjectChildRepoRecomputesBaseAfterRebase(t *testing.T) {
	root := newWorkspaceRepo(t)
	rootBase := strings.TrimSpace(runGit(t, root, "rev-parse", "HEAD"))
	child := filepath.Join(root, "api")
	if err := os.MkdirAll(child, 0o755); err != nil {
		t.Fatal(err)
	}
	runGit(t, child, "init")
	runGit(t, child, "config", "user.email", "ao@example.com")
	runGit(t, child, "config", "user.name", "AO Tests")
	writeWorkspaceFile(t, child, "service.go", "package api\n")
	runGit(t, child, "add", ".")
	runGit(t, child, "commit", "-m", "initial child")
	runGit(t, child, "branch", "-M", "main")
	oldChildBase := strings.TrimSpace(runGit(t, child, "rev-parse", "HEAD"))
	runGit(t, child, "switch", "-c", "ao/work")
	writeWorkspaceFile(t, child, "agent.go", "package api\n\nfunc Agent() {}\n")
	runGit(t, child, "add", "agent.go")
	runGit(t, child, "commit", "-m", "agent change")
	runGit(t, child, "switch", "main")
	writeWorkspaceFile(t, child, "baseonly.go", "package api\n\nfunc BaseOnly() {}\n")
	runGit(t, child, "add", "baseonly.go")
	runGit(t, child, "commit", "-m", "base moved")
	newChildBase := strings.TrimSpace(runGit(t, child, "rev-parse", "HEAD"))
	runGit(t, child, "switch", "ao/work")
	runGit(t, child, "rebase", "main")

	st := newFakeStore()
	st.projects["ws"] = domain.ProjectRecord{ID: "ws", Kind: domain.ProjectKindWorkspace}
	st.sessions["ws-1"] = domain.SessionRecord{
		ID:        "ws-1",
		ProjectID: "ws",
		Metadata:  domain.SessionMetadata{WorkspacePath: root},
	}
	st.worktrees["ws-1"] = []domain.SessionWorktreeRecord{
		{SessionID: "ws-1", RepoName: domain.RootWorkspaceRepoName, WorktreePath: root, BaseSHA: rootBase},
		{SessionID: "ws-1", RepoName: "api", WorktreePath: child, BaseSHA: oldChildBase, BaseRef: "refs/heads/main"},
	}

	files, err := (&Service{store: st}).ListWorkspaceFiles(context.Background(), "ws-1")
	if err != nil {
		t.Fatal(err)
	}
	byPath := map[string]WorkspaceFileSummary{}
	for _, file := range files.Files {
		byPath[file.Path] = file
	}
	if byPath["api/agent.go"].Status != WorkspaceFileAdded {
		t.Fatalf("api/agent.go status = %q, want added", byPath["api/agent.go"].Status)
	}
	if got := byPath["api/baseonly.go"]; got.Status != WorkspaceFileUnmodified || got.Additions != 0 || got.Deletions != 0 {
		t.Fatalf("api/baseonly.go = %#v, want unmodified after recomputing child base", got)
	}

	detail, err := (&Service{store: st}).GetWorkspaceFile(context.Background(), "ws-1", "api/agent.go", "")
	if err != nil {
		t.Fatal(err)
	}
	if detail.CompareMode != WorkspaceCompareBase || detail.CompareBaseSHA != newChildBase || detail.CompareBaseRef != "refs/heads/main" {
		t.Fatalf("child detail compare = mode:%q sha:%q ref:%q, want base %s refs/heads/main", detail.CompareMode, detail.CompareBaseSHA, detail.CompareBaseRef, newChildBase)
	}
}

func TestWorkspaceProjectCompareModeStaysBaseWithPartialFallback(t *testing.T) {
	root := newWorkspaceRepo(t)
	rootBase := strings.TrimSpace(runGit(t, root, "rev-parse", "HEAD"))
	runGit(t, root, "switch", "-c", "ao/work")
	writeWorkspaceFile(t, root, "root.go", "package main\n")
	runGit(t, root, "add", "root.go")
	runGit(t, root, "commit", "-m", "root change")
	child := filepath.Join(root, "api")
	if err := os.MkdirAll(child, 0o755); err != nil {
		t.Fatal(err)
	}
	runGit(t, child, "init")
	runGit(t, child, "config", "user.email", "ao@example.com")
	runGit(t, child, "config", "user.name", "AO Tests")
	writeWorkspaceFile(t, child, "scratch.go", "package api\n")
	runGit(t, child, "add", ".")
	runGit(t, child, "commit", "-m", "initial child")
	writeWorkspaceFile(t, child, "scratch.go", "package api\n\nfunc Dirty() {}\n")

	st := newFakeStore()
	st.projects["ws"] = domain.ProjectRecord{ID: "ws", Kind: domain.ProjectKindWorkspace, Config: domain.ProjectConfig{DefaultBranch: "missing-main"}}
	st.sessions["ws-1"] = domain.SessionRecord{
		ID:        "ws-1",
		ProjectID: "ws",
		Metadata:  domain.SessionMetadata{WorkspacePath: root},
	}
	st.worktrees["ws-1"] = []domain.SessionWorktreeRecord{
		{SessionID: "ws-1", RepoName: domain.RootWorkspaceRepoName, WorktreePath: root, BaseSHA: rootBase},
		{SessionID: "ws-1", RepoName: "api", WorktreePath: child, BaseSHA: "missing-base"},
	}

	files, err := (&Service{store: st}).ListWorkspaceFiles(context.Background(), "ws-1")
	if err != nil {
		t.Fatal(err)
	}
	if files.CompareMode != WorkspaceCompareBase {
		t.Fatalf("workspace compare mode = %q, want base when at least one repo resolved", files.CompareMode)
	}
	if files.CompareBaseSHA != "" {
		t.Fatalf("workspace compare sha = %q, want empty for mixed repo bases", files.CompareBaseSHA)
	}
}

func TestAppendWorkspaceFilesWithCapEnforcesGlobalLimit(t *testing.T) {
	existing := make([]WorkspaceFileSummary, maxWorkspaceFiles-1)
	added := []WorkspaceFileSummary{{Path: "one.go"}, {Path: "two.go"}}

	got, truncated := appendWorkspaceFilesWithCap(existing, added, false)
	if len(got) != maxWorkspaceFiles || !truncated {
		t.Fatalf("len,truncated = %d,%v; want %d,true", len(got), truncated, maxWorkspaceFiles)
	}
	if got[len(got)-1].Path != "one.go" {
		t.Fatalf("last appended path = %q, want one.go", got[len(got)-1].Path)
	}
}

func TestWorkspaceBaseRefCandidatesPreferRemoteDefault(t *testing.T) {
	got := workspaceBaseRefCandidates("main")
	want := []string{"origin/main", "refs/remotes/origin/main", "main"}
	if strings.Join(got, ",") != strings.Join(want, ",") {
		t.Fatalf("workspace base candidates = %#v, want %#v", got, want)
	}

	got = workspaceBaseRefCandidates("")
	if len(got) != 0 {
		t.Fatalf("empty workspace base candidates = %#v, want none rather than a guessed main", got)
	}
}

func TestListWorkspaceFilesScratchUsesFilesystem(t *testing.T) {
	root := t.TempDir()
	writeWorkspaceFile(t, root, "README.md", "one\ntwo\n")
	writeWorkspaceFile(t, root, ".env", "TOKEN=secret\n")
	writeWorkspaceFile(t, root, "nested/task.txt", "do it")
	writeWorkspaceFile(t, root, "notes/long.md", strings.Repeat("a line of notes\n", 3000))
	writeWorkspaceFile(t, root, ".git/config", "[core]\n")
	if err := os.WriteFile(filepath.Join(root, "image.bin"), []byte{0, 1, 2, 3}, 0o644); err != nil {
		t.Fatal(err)
	}
	st := newFakeStore()
	st.projects["scratch"] = domain.ProjectRecord{ID: "scratch", Kind: domain.ProjectKindScratch}
	st.sessions["scratch-1"] = domain.SessionRecord{
		ID:        "scratch-1",
		ProjectID: "scratch",
		Metadata:  domain.SessionMetadata{WorkspacePath: root},
	}

	got, err := (&Service{store: st}).ListWorkspaceFiles(context.Background(), "scratch-1")
	if err != nil {
		t.Fatal(err)
	}
	byPath := map[string]WorkspaceFileSummary{}
	var paths []string
	for _, file := range got.Files {
		paths = append(paths, file.Path)
		byPath[file.Path] = file
		if file.Status != WorkspaceFileAdded {
			t.Fatalf("%s status = %q, want added", file.Path, file.Status)
		}
	}
	wantPaths := []string{".env", "README.md", "image.bin", "nested/task.txt", "notes/long.md"}
	if strings.Join(paths, "|") != strings.Join(wantPaths, "|") {
		t.Fatalf("paths = %#v, want %#v", paths, wantPaths)
	}
	// Every scratch file is new: the row counts its lines, as opening it does.
	if byPath["README.md"].Additions != 2 || byPath["README.md"].Deletions != 0 {
		t.Fatalf("README counts = +%d -%d, want +2 -0", byPath["README.md"].Additions, byPath["README.md"].Deletions)
	}
	if byPath["nested/task.txt"].Additions != 1 {
		t.Fatalf("nested/task.txt additions = %d, want 1", byPath["nested/task.txt"].Additions)
	}
	if byPath["notes/long.md"].Additions != 3000 {
		t.Fatalf("notes/long.md additions = %d, want 3000 past the binary sniff", byPath["notes/long.md"].Additions)
	}
	if !byPath["image.bin"].Binary || byPath["image.bin"].Additions != 0 || byPath["image.bin"].Deletions != 0 {
		t.Fatalf("binary summary = %#v, want binary with zero counts", byPath["image.bin"])
	}
	if !byPath["README.md"].Editable || byPath["image.bin"].Editable {
		t.Fatalf("editable flags = README:%v image:%v, want true/false", byPath["README.md"].Editable, byPath["image.bin"].Editable)
	}
	if _, ok := byPath[".git/config"]; ok {
		t.Fatal(".git content should not be listed for scratch")
	}
}

func TestListWorkspaceFilesScratchStopsAtFileLimit(t *testing.T) {
	root := t.TempDir()
	for i := 0; i < maxWorkspaceFiles+1; i++ {
		writeWorkspaceFile(t, root, fmt.Sprintf("file-%05d.txt", i), "content\n")
	}
	st := newFakeStore()
	st.projects["scratch"] = domain.ProjectRecord{ID: "scratch", Kind: domain.ProjectKindScratch}
	st.sessions["scratch-1"] = domain.SessionRecord{
		ID:        "scratch-1",
		ProjectID: "scratch",
		Metadata:  domain.SessionMetadata{WorkspacePath: root},
	}

	got, err := (&Service{store: st}).ListWorkspaceFiles(context.Background(), "scratch-1")
	if err != nil {
		t.Fatal(err)
	}
	if !got.Truncated {
		t.Fatal("Truncated = false, want true")
	}
	if len(got.Files) != maxWorkspaceFiles {
		t.Fatalf("file count = %d, want %d", len(got.Files), maxWorkspaceFiles)
	}
}

func TestListWorkspaceFilesScratchSkipsSymlinkEscapes(t *testing.T) {
	root := t.TempDir()
	outside := t.TempDir()
	writeWorkspaceFile(t, root, "real.txt", "inside\n")
	writeWorkspaceFile(t, outside, "secret.txt", "outside\n")
	if err := os.Symlink(filepath.Join(root, "real.txt"), filepath.Join(root, "inside-link.txt")); err != nil {
		t.Skipf("creating inside symlink: %v", err)
	}
	if err := os.Symlink(filepath.Join(outside, "secret.txt"), filepath.Join(root, "outside-link.txt")); err != nil {
		t.Skipf("creating outside symlink: %v", err)
	}
	st := newFakeStore()
	st.projects["scratch"] = domain.ProjectRecord{ID: "scratch", Kind: domain.ProjectKindScratch}
	st.sessions["scratch-1"] = domain.SessionRecord{
		ID:        "scratch-1",
		ProjectID: "scratch",
		Metadata:  domain.SessionMetadata{WorkspacePath: root},
	}

	got, err := (&Service{store: st}).ListWorkspaceFiles(context.Background(), "scratch-1")
	if err != nil {
		t.Fatal(err)
	}
	byPath := map[string]WorkspaceFileSummary{}
	for _, file := range got.Files {
		byPath[file.Path] = file
	}
	if _, ok := byPath["inside-link.txt"]; !ok {
		t.Fatalf("inside symlink was not listed: %#v", got.Files)
	}
	if _, ok := byPath["outside-link.txt"]; ok {
		t.Fatalf("outside symlink escape was listed: %#v", got.Files)
	}
}

func TestGetWorkspaceFileScratchReturnsContentWithEmptyDiff(t *testing.T) {
	root := t.TempDir()
	writeWorkspaceFile(t, root, "README.md", "one\ntwo\n")
	st := newFakeStore()
	st.projects["scratch"] = domain.ProjectRecord{ID: "scratch", Kind: domain.ProjectKindScratch}
	st.sessions["scratch-1"] = domain.SessionRecord{
		ID:        "scratch-1",
		ProjectID: "scratch",
		Metadata:  domain.SessionMetadata{WorkspacePath: root},
	}

	got, err := (&Service{store: st}).GetWorkspaceFile(context.Background(), "scratch-1", "README.md", "")
	if err != nil {
		t.Fatal(err)
	}
	if got.Status != WorkspaceFileAdded {
		t.Fatalf("status = %q, want added", got.Status)
	}
	if got.Content != "one\ntwo\n" {
		t.Fatalf("content = %q", got.Content)
	}
	if got.Additions != 2 || got.Deletions != 0 {
		t.Fatalf("counts = +%d -%d, want +2 -0", got.Additions, got.Deletions)
	}
	if got.Diff != "" || got.DiffTruncated {
		t.Fatalf("scratch diff = %q truncated=%v, want empty", got.Diff, got.DiffTruncated)
	}
	if !got.Editable {
		t.Fatal("Editable = false, want true for a complete UTF-8 text file")
	}
}

func TestGetWorkspaceFileMarksOversizedTextAsNotEditable(t *testing.T) {
	root := t.TempDir()
	writeWorkspaceFile(t, root, "large.yaml", strings.Repeat("a", maxWorkspaceFileBytes+1))
	st := newFakeStore()
	st.projects["scratch"] = domain.ProjectRecord{ID: "scratch", Kind: domain.ProjectKindScratch}
	st.sessions["scratch-1"] = domain.SessionRecord{ID: "scratch-1", ProjectID: "scratch", Metadata: domain.SessionMetadata{WorkspacePath: root}}

	got, err := (&Service{store: st}).GetWorkspaceFile(context.Background(), "scratch-1", "large.yaml", "")
	if err != nil {
		t.Fatal(err)
	}
	if got.Editable || !got.ContentTruncated {
		t.Fatalf("editable=%v truncated=%v, want false/true", got.Editable, got.ContentTruncated)
	}
}

func TestGetWorkspaceFileRejectsTraversal(t *testing.T) {
	repo := newWorkspaceRepo(t)
	st := newFakeStore()
	st.sessions["ao-1"] = domain.SessionRecord{ID: "ao-1", Metadata: domain.SessionMetadata{WorkspacePath: repo}}

	_, err := (&Service{store: st}).GetWorkspaceFile(context.Background(), "ao-1", "../secrets.txt", "")
	var e *apierr.Error
	if !errors.As(err, &e) || e.Kind != apierr.KindInvalid || e.Code != "INVALID_WORKSPACE_PATH" {
		t.Fatalf("err = %v, want bad request INVALID_WORKSPACE_PATH", err)
	}
}

func TestGetWorkspaceFileRejectsIntermediateSymlinkEscape(t *testing.T) {
	repo := newWorkspaceRepo(t)
	outside := t.TempDir()
	writeWorkspaceFile(t, outside, "secret.txt", "outside workspace\n")
	linkWorkspaceDir(t, outside, filepath.Join(repo, "link"))
	st := newFakeStore()
	st.sessions["ao-1"] = domain.SessionRecord{ID: "ao-1", Metadata: domain.SessionMetadata{WorkspacePath: repo}}

	_, err := (&Service{store: st}).GetWorkspaceFile(context.Background(), "ao-1", "link/secret.txt", "")
	var e *apierr.Error
	if !errors.As(err, &e) || e.Kind != apierr.KindInvalid || e.Code != "INVALID_WORKSPACE_PATH" {
		t.Fatalf("err = %v, want bad request INVALID_WORKSPACE_PATH", err)
	}
}

func TestUpdateWorkspaceFileReplacesExistingTextWithOptimisticFingerprint(t *testing.T) {
	repo := newWorkspaceRepo(t)
	writeWorkspaceFile(t, repo, "notes.txt", "before\n")
	st := newFakeStore()
	st.sessions["ao-1"] = domain.SessionRecord{ID: "ao-1", Metadata: domain.SessionMetadata{WorkspacePath: repo}}
	svc := &Service{store: st, workspaceCache: newWorkspaceCache(workspaceCacheTTL, time.Now)}

	before, err := svc.GetWorkspaceFile(context.Background(), "ao-1", "notes.txt", "")
	if err != nil {
		t.Fatal(err)
	}
	after, err := svc.UpdateWorkspaceFile(context.Background(), "ao-1", UpdateWorkspaceFileInput{
		Path:                    "notes.txt",
		Content:                 "after\n",
		ExpectedFileFingerprint: before.FileFingerprint,
	})
	if err != nil {
		t.Fatal(err)
	}
	if after.Content != "after\n" || after.FileFingerprint == before.FileFingerprint {
		t.Fatalf("updated detail = %#v", after)
	}
	data, err := os.ReadFile(filepath.Join(repo, "notes.txt"))
	if err != nil || string(data) != "after\n" {
		t.Fatalf("workspace content = %q err=%v", data, err)
	}
}

func TestUpdateWorkspaceFileRejectsStaleFingerprintWithoutWriting(t *testing.T) {
	repo := newWorkspaceRepo(t)
	writeWorkspaceFile(t, repo, "notes.txt", "current\n")
	st := newFakeStore()
	st.sessions["ao-1"] = domain.SessionRecord{ID: "ao-1", Metadata: domain.SessionMetadata{WorkspacePath: repo}}
	svc := &Service{store: st, workspaceCache: newWorkspaceCache(workspaceCacheTTL, time.Now)}

	_, err := svc.UpdateWorkspaceFile(context.Background(), "ao-1", UpdateWorkspaceFileInput{
		Path:                    "notes.txt",
		Content:                 "replacement\n",
		ExpectedFileFingerprint: "stale",
	})
	var apiError *apierr.Error
	if !errors.As(err, &apiError) || apiError.Kind != apierr.KindConflict || apiError.Code != "WORKSPACE_FILE_STALE" {
		t.Fatalf("err = %v, want conflict WORKSPACE_FILE_STALE", err)
	}
	data, readErr := os.ReadFile(filepath.Join(repo, "notes.txt"))
	if readErr != nil || string(data) != "current\n" {
		t.Fatalf("workspace content = %q err=%v", data, readErr)
	}
}

func TestWorkspaceFileSizeDoesNotTreatTruncatedUTF8RuneAsBinary(t *testing.T) {
	repo := t.TempDir()
	content := strings.Repeat("a", 8190) + "你tail"
	writeWorkspaceFile(t, repo, "translated.json", content)

	size, binary := workspaceFileSizeAndBinary(repo, "translated.json", WorkspaceFileModified)
	if binary {
		t.Fatal("valid UTF-8 file was classified as binary when the preview ended mid-rune")
	}
	if size != int64(len(content)) {
		t.Fatalf("size = %d, want %d", size, len(content))
	}
}

func TestSessionRenameMissingSessionReturnsNotFound(t *testing.T) {
	st := newFakeStore()

	err := (&Service{store: st}).Rename(context.Background(), "mer-404", "Missing")
	var e *apierr.Error
	if !errors.As(err, &e) || e.Kind != apierr.KindNotFound || e.Code != "SESSION_NOT_FOUND" {
		t.Fatalf("err = %v, want apierr NotFound SESSION_NOT_FOUND", err)
	}
}

// fakeCommander records Kill/Spawn calls so a test can assert the
// clean-orchestrator ordering without wiring a real session engine.
type fakeCommander struct {
	killed            []domain.SessionID
	retired           []domain.SessionID
	exited            []domain.SessionID
	resumed           []domain.SessionID
	ready             []domain.SessionID
	sent              []domain.SessionID
	sentMessages      []string
	cleanupProjects   []domain.ProjectID
	killErr           error
	retireErr         error
	retireFunc        func(context.Context, domain.SessionID) error
	sendErr           error
	sendFunc          func(domain.SessionID, string) error
	cleanupErr        error
	spawnErr          error
	spawnWaitsForCtx  bool
	spawnHook         func(context.Context)
	spawnRecord       domain.SessionRecord
	requestKillResult *sessionmanager.KillResult
	spawnFunc         func(ports.SpawnConfig) domain.SessionRecord
	spawnCalls        int
	spawned           bool
	spawnedCfg        ports.SpawnConfig
	spawnCtx          context.Context
	killsAtSpawn      int
	restoreErr        error
	restoredIDs       []domain.SessionID
	restoreResult     sessionmanager.RestoreResult
	restorePicks      sessionmanager.RestoreSettings
	readyErr          error
	backgroundResult  string
	backgroundErr     error
	backgroundFunc    func(backgroundTaskCall) (string, error)
	backgroundCalls   []backgroundTaskCall
	killFunc          func(domain.SessionID)
	killMu            sync.Mutex
}

type backgroundTaskCall struct {
	ctx          context.Context
	id           domain.SessionID
	systemPrompt string
	prompt       string
	attachments  []ports.SpawnAttachment
}

func (f *fakeCommander) Spawn(ctx context.Context, cfg ports.SpawnConfig) (domain.SessionRecord, int, int, error) {
	f.spawnCtx = ctx
	if f.spawnHook != nil {
		f.spawnHook(ctx)
	}
	if f.spawnWaitsForCtx {
		<-ctx.Done()
		return domain.SessionRecord{}, 0, 0, fmt.Errorf("spawn: %w", ctx.Err())
	}
	if f.spawnErr != nil {
		return domain.SessionRecord{}, 0, 0, f.spawnErr
	}
	f.spawned = true
	f.spawnCalls++
	f.spawnedCfg = cfg
	f.killsAtSpawn = len(f.retired)
	if f.spawnFunc != nil {
		return f.spawnFunc(cfg), len(cfg.Prompt), 0, nil
	}
	if f.spawnRecord.ID != "" {
		return f.spawnRecord, len(cfg.Prompt), 0, nil
	}
	return domain.SessionRecord{ID: "mer-9", ProjectID: cfg.ProjectID, Kind: cfg.Kind, Harness: cfg.Harness}, len(cfg.Prompt), 0, nil
}
func (*fakeCommander) PrepareTaskWorkspace(context.Context, domain.ProjectRecord) (domain.TaskPreparationToken, error) {
	return "", nil
}
func (*fakeCommander) CancelTaskPreparation(context.Context, domain.TaskPreparationToken) error {
	return nil
}
func (f *fakeCommander) RestoreWithSettings(_ context.Context, id domain.SessionID, picks sessionmanager.RestoreSettings) (sessionmanager.RestoreResult, error) {
	f.restoredIDs = append(f.restoredIDs, id)
	f.restorePicks = picks
	if f.restoreErr != nil {
		return sessionmanager.RestoreResult{}, f.restoreErr
	}
	return f.restoreResult, nil
}
func (f *fakeCommander) ResumeAgentWithMode(_ context.Context, id domain.SessionID) (sessionmanager.RestoreResult, error) {
	f.resumed = append(f.resumed, id)
	if f.restoreErr != nil {
		return sessionmanager.RestoreResult{}, f.restoreErr
	}
	return f.restoreResult, nil
}
func (f *fakeCommander) ExitAgent(_ context.Context, id domain.SessionID) (domain.SessionRecord, error) {
	f.exited = append(f.exited, id)
	if f.restoreErr != nil {
		return domain.SessionRecord{}, f.restoreErr
	}
	rec := f.restoreResult.Session
	rec.Activity.State = domain.ActivityExited
	return rec, nil
}
func (f *fakeCommander) Kill(_ context.Context, id domain.SessionID) (bool, error) {
	if f.killErr != nil {
		return false, f.killErr
	}
	f.killMu.Lock()
	f.killed = append(f.killed, id)
	f.killMu.Unlock()
	if f.killFunc != nil {
		f.killFunc(id)
	}
	return true, nil
}
func (f *fakeCommander) RetireForReplacement(ctx context.Context, id domain.SessionID) error {
	if f.retireFunc != nil {
		return f.retireFunc(ctx, id)
	}
	if f.retireErr != nil {
		return f.retireErr
	}
	f.retired = append(f.retired, id)
	return nil
}
func (f *fakeCommander) WaitForMessageDeliveryReady(_ context.Context, id domain.SessionID) error {
	f.ready = append(f.ready, id)
	return f.readyErr
}
func (f *fakeCommander) Send(_ context.Context, id domain.SessionID, message string, _ *ports.SpawnAttachment) error {
	if f.sendFunc != nil {
		return f.sendFunc(id, message)
	}
	if f.sendErr != nil {
		return f.sendErr
	}
	f.sent = append(f.sent, id)
	f.sentMessages = append(f.sentMessages, message)
	return nil
}
func (f *fakeCommander) SendWithOptions(_ context.Context, id domain.SessionID, message string, _ *ports.SpawnAttachment, _ ports.MessageDeliveryOptions) error {
	return f.Send(context.Background(), id, message, nil)
}
func (f *fakeCommander) RunBackgroundTask(ctx context.Context, id domain.SessionID, systemPrompt, prompt string) (string, error) {
	return f.RunBackgroundTaskWithAttachments(ctx, id, systemPrompt, prompt, nil)
}
func (f *fakeCommander) RunBackgroundTaskWithAttachments(ctx context.Context, id domain.SessionID, systemPrompt, prompt string, attachments []ports.SpawnAttachment) (string, error) {
	call := backgroundTaskCall{
		ctx: ctx, id: id, systemPrompt: systemPrompt, prompt: prompt, attachments: attachments,
	}
	f.backgroundCalls = append(f.backgroundCalls, call)
	if f.backgroundFunc != nil {
		return f.backgroundFunc(call)
	}
	if f.backgroundErr != nil {
		return "", f.backgroundErr
	}
	if f.backgroundResult != "" {
		return f.backgroundResult, nil
	}
	return "Generated task", nil
}
func (f *fakeCommander) Cleanup(_ context.Context, project domain.ProjectID) (sessionmanager.CleanupResult, error) {
	f.cleanupProjects = append(f.cleanupProjects, project)
	if f.cleanupErr != nil {
		return sessionmanager.CleanupResult{}, f.cleanupErr
	}
	return sessionmanager.CleanupResult{
		Cleaned: []domain.SessionID{"mer-1"},
		Skipped: []sessionmanager.CleanupSkip{{SessionID: "mer-2", Reason: "workspace has uncommitted changes"}},
	}, nil
}
func (f *fakeCommander) StopUnrecordedAgent(context.Context, domain.SessionID) error { return nil }

func (f *fakeCommander) RollbackSpawn(context.Context, domain.SessionID) (bool, bool, error) {
	return false, false, nil
}

func (f *fakeCommander) StageAttachments(
	context.Context,
	domain.SessionID,
	[]ports.SpawnAttachment,
) ([]string, error) {
	return nil, nil
}

// TestCleanupMapsManagerResult: the service forwards both reclaimed and
// skipped sessions, with non-nil slices so the wire shape stays stable.
func TestCleanupMapsManagerResult(t *testing.T) {
	svc := &Service{manager: &fakeCommander{}}
	out, err := svc.Cleanup(context.Background(), "mer")
	if err != nil {
		t.Fatalf("Cleanup: %v", err)
	}
	if len(out.Cleaned) != 1 || out.Cleaned[0] != "mer-1" {
		t.Fatalf("cleaned = %#v", out.Cleaned)
	}
	if len(out.Skipped) != 1 || out.Skipped[0].SessionID != "mer-2" || out.Skipped[0].Reason != "workspace has uncommitted changes" {
		t.Fatalf("skipped = %#v", out.Skipped)
	}
}

func TestTeardownProjectKillsActiveSessionsThenCleansProject(t *testing.T) {
	st := newFakeStore()
	st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", ProjectID: "mer"}
	st.sessions["mer-2"] = domain.SessionRecord{ID: "mer-2", ProjectID: "mer", IsTerminated: true}
	st.sessions["other-1"] = domain.SessionRecord{ID: "other-1", ProjectID: "other"}
	fc := &fakeCommander{}
	svc := &Service{manager: fc, store: st}

	if err := svc.TeardownProject(context.Background(), "mer"); err != nil {
		t.Fatalf("TeardownProject: %v", err)
	}
	if len(fc.killed) != 1 || fc.killed[0] != "mer-1" {
		t.Fatalf("killed = %#v, want only mer-1", fc.killed)
	}
	if len(fc.cleanupProjects) != 1 || fc.cleanupProjects[0] != "mer" {
		t.Fatalf("cleanup projects = %#v, want [mer]", fc.cleanupProjects)
	}
}

// Project removal must tear live sessions down in parallel: the per-session
// cost (agent/runtime shutdown, controller teardown) dominates and is
// independent, which is exactly what makes removing a many-session project
// slow when kills run one after another. Stalling one session's kill must not
// delay the others.
func TestTeardownProjectKillsActiveSessionsConcurrently(t *testing.T) {
	st := newFakeStore()
	st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", ProjectID: "mer"}
	st.sessions["mer-2"] = domain.SessionRecord{ID: "mer-2", ProjectID: "mer"}
	st.sessions["other-1"] = domain.SessionRecord{ID: "other-1", ProjectID: "other"}
	mer1Entered := make(chan struct{})
	mer2Killed := make(chan struct{})
	releaseMer1 := make(chan struct{})
	fc := &fakeCommander{killFunc: func(id domain.SessionID) {
		switch id {
		case "mer-1":
			close(mer1Entered)
			<-releaseMer1
		case "mer-2":
			close(mer2Killed)
		}
	}}
	svc := &Service{manager: fc, store: st}

	done := make(chan error, 1)
	go func() { done <- svc.TeardownProject(context.Background(), "mer") }()

	select {
	case <-mer1Entered:
	case <-time.After(5 * time.Second):
		t.Fatal("kill of mer-1 never started")
	}
	select {
	case <-mer2Killed:
		// mer-2 was killed while mer-1's teardown was still blocked.
	case <-time.After(5 * time.Second):
		t.Fatal("kill of mer-2 waited for mer-1's teardown to finish; kills are serial, not parallel")
	}
	close(releaseMer1)
	if err := <-done; err != nil {
		t.Fatalf("TeardownProject: %v", err)
	}

	fc.killMu.Lock()
	killed := append([]domain.SessionID(nil), fc.killed...)
	fc.killMu.Unlock()
	if len(killed) != 2 {
		t.Fatalf("killed = %#v, want mer-1 and mer-2", killed)
	}
	for _, id := range killed {
		if id != "mer-1" && id != "mer-2" {
			t.Fatalf("unexpected session killed: %s", id)
		}
	}
	if len(fc.cleanupProjects) != 1 || fc.cleanupProjects[0] != "mer" {
		t.Fatalf("cleanup projects = %#v, want [mer]", fc.cleanupProjects)
	}
}

func TestTeardownProjectStopsOnKillError(t *testing.T) {
	st := newFakeStore()
	st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", ProjectID: "mer"}
	boom := errors.New("boom")
	fc := &fakeCommander{killErr: boom}
	svc := &Service{manager: fc, store: st}

	err := svc.TeardownProject(context.Background(), "mer")
	if !errors.Is(err, boom) {
		t.Fatalf("TeardownProject err = %v, want boom", err)
	}
	if len(fc.cleanupProjects) != 0 {
		t.Fatalf("cleanup projects = %#v, want none after kill failure", fc.cleanupProjects)
	}
}

func TestSpawnOrchestratorCleanRetiresActiveOrchestratorsBeforeSpawn(t *testing.T) {
	st := newFakeStore()
	st.projects["mer"] = domain.ProjectRecord{ID: "mer"}
	// Two active orchestrators plus an unrelated worker and a terminated
	// orchestrator that must be left alone.
	st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", ProjectID: "mer", Kind: domain.KindOrchestrator}
	st.sessions["mer-2"] = domain.SessionRecord{ID: "mer-2", ProjectID: "mer", Kind: domain.KindOrchestrator}
	st.sessions["mer-3"] = domain.SessionRecord{ID: "mer-3", ProjectID: "mer", Kind: domain.KindWorker}
	st.sessions["mer-4"] = domain.SessionRecord{ID: "mer-4", ProjectID: "mer", Kind: domain.KindOrchestrator, IsTerminated: true}

	fc := &fakeCommander{}
	svc := &Service{manager: fc, store: st}

	if _, err := svc.SpawnOrchestrator(context.Background(), "mer", true, "", ""); err != nil {
		t.Fatalf("SpawnOrchestrator: %v", err)
	}

	if len(fc.retired) != 2 {
		t.Fatalf("retired = %v, want the two active orchestrators", fc.retired)
	}
	if len(fc.sent) != 2 {
		t.Fatalf("retire notices = %v, want the two active orchestrators", fc.sent)
	}
	if !fc.spawned || fc.killsAtSpawn != 2 {
		t.Fatalf("spawn must run after both retirements: spawned=%v retirementsAtSpawn=%d", fc.spawned, fc.killsAtSpawn)
	}
	if len(fc.killed) != 0 {
		t.Fatalf("interactive Kill must not be used for replacement: killed=%v", fc.killed)
	}
}

func TestSpawnOrchestratorCleanContinuesWhenRetireNoticeFails(t *testing.T) {
	st := newFakeStore()
	st.projects["mer"] = domain.ProjectRecord{ID: "mer"}
	st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", ProjectID: "mer", Kind: domain.KindOrchestrator}
	fc := &fakeCommander{sendErr: errors.New("pane closed")}
	svc := &Service{manager: fc, store: st}

	if _, err := svc.SpawnOrchestrator(context.Background(), "mer", true, "", ""); err != nil {
		t.Fatalf("SpawnOrchestrator: %v", err)
	}
	if len(fc.retired) != 1 || fc.retired[0] != "mer-1" {
		t.Fatalf("retired = %v, want mer-1 despite retire notice failure", fc.retired)
	}
	if !fc.spawned {
		t.Fatal("replacement should still spawn when retire notice delivery fails")
	}
}

func TestSpawnOrchestratorCleanPreservesCancellationForReplacement(t *testing.T) {
	st := newFakeStore()
	st.projects["mer"] = domain.ProjectRecord{ID: "mer"}
	st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", ProjectID: "mer", Kind: domain.KindOrchestrator}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	fc := &fakeCommander{retireFunc: func(retireCtx context.Context, _ domain.SessionID) error {
		cancel()
		if err := retireCtx.Err(); err != nil {
			t.Fatalf("retirement must finish after request cancellation: %v", err)
		}
		return nil
	}}
	svc := &Service{manager: fc, store: st}
	if _, err := svc.SpawnOrchestrator(ctx, "mer", true, "", ""); err != nil {
		t.Fatal(err)
	}
	if fc.spawnCtx == nil || !errors.Is(fc.spawnCtx.Err(), context.Canceled) {
		t.Fatal("replacement spawn must receive the cancelled request context")
	}
}

// A clean replacement runs the retired orchestrator's Cleanup before the
// spawn extends the request's budget; the request used to die at its base
// budget while the Cleanup ran.
func TestSpawnOrchestratorCleanBudgetCoversTheRetiredOrchestratorsCleanup(t *testing.T) {
	st := newFakeStore()
	st.projects["mer"] = domain.ProjectRecord{ID: "mer", Config: domain.ProjectConfig{PreRemove: []string{"make clean"}}}
	st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", ProjectID: "mer", Kind: domain.KindOrchestrator}
	ctx, _, release := ports.NewSpawnRequestContext(context.Background(), 30*time.Millisecond)
	defer release()
	var spawnErr error
	fc := &fakeCommander{
		retireFunc: func(context.Context, domain.SessionID) error {
			time.Sleep(80 * time.Millisecond)
			return nil
		},
		spawnHook: func(ctx context.Context) { spawnErr = ctx.Err() },
	}
	svc := &Service{manager: fc, store: st}
	if _, err := svc.SpawnOrchestrator(ctx, "mer", true, "", ""); err != nil {
		t.Fatal(err)
	}
	if spawnErr != nil {
		t.Fatalf("replacement spawn context Err() = %v, want live after the retirement's Cleanup", spawnErr)
	}
}

// The spawn's own extension, from its own start, is not capped by the
// orchestrator start's earlier one.
func TestSpawnOrchestratorLeavesTheSpawnsOwnBudgetExtensionUncapped(t *testing.T) {
	st := newFakeStore()
	st.projects["mer"] = domain.ProjectRecord{ID: "mer"}
	ctx, _, release := ports.NewSpawnRequestContext(context.Background(), 30*time.Millisecond)
	defer release()
	var spawnErr error
	fc := &fakeCommander{spawnHook: func(ctx context.Context) {
		ctx, cancel := ports.ExtendSpawnRequestBudget(ctx, 300*time.Millisecond)
		defer cancel()
		time.Sleep(100 * time.Millisecond)
		spawnErr = ctx.Err()
	}}
	svc := &Service{manager: fc, store: st}
	if _, err := svc.SpawnOrchestrator(ctx, "mer", false, "", ""); err != nil {
		t.Fatal(err)
	}
	if spawnErr != nil {
		t.Fatalf("spawn context Err() = %v, want live within the spawn's own extension", spawnErr)
	}
}

func TestSpawnOrchestratorCleanPreservesPersistedMode(t *testing.T) {
	st := newFakeStore()
	st.projects["mer"] = domain.ProjectRecord{ID: "mer"}
	st.sessions["mer-1"] = domain.SessionRecord{
		ID: "mer-1", ProjectID: "mer", Kind: domain.KindOrchestrator,
		Mode: domain.SessionModeChat, CreatedAt: time.Unix(100, 0).UTC(),
	}
	fc := &fakeCommander{}
	svc := &Service{manager: fc, store: st}

	if _, err := svc.SpawnOrchestrator(context.Background(), "mer", true, "", ""); err != nil {
		t.Fatalf("SpawnOrchestrator: %v", err)
	}
	if fc.spawnedCfg.RequestedMode != domain.SessionModeChat {
		t.Fatalf("replacement mode = %q, want persisted chat", fc.spawnedCfg.RequestedMode)
	}
}

func TestSpawnOrchestratorCleanHonorsExplicitReplacementMode(t *testing.T) {
	st := newFakeStore()
	st.projects["mer"] = domain.ProjectRecord{ID: "mer"}
	st.sessions["mer-1"] = domain.SessionRecord{
		ID: "mer-1", ProjectID: "mer", Kind: domain.KindOrchestrator,
		Mode: domain.SessionModeTUI, CreatedAt: time.Unix(100, 0).UTC(),
	}
	fc := &fakeCommander{}
	svc := &Service{manager: fc, store: st}

	if _, err := svc.SpawnOrchestrator(context.Background(), "mer", true, domain.SessionModeChat, ""); err != nil {
		t.Fatalf("SpawnOrchestrator: %v", err)
	}
	if fc.spawnedCfg.RequestedMode != domain.SessionModeChat {
		t.Fatalf("replacement mode = %q, want explicit chat", fc.spawnedCfg.RequestedMode)
	}
}

func TestSpawnOrchestratorUsesExplicitModeForNewProjectOrchestrator(t *testing.T) {
	st := newFakeStore()
	st.projects["mer"] = domain.ProjectRecord{ID: "mer"}
	fc := &fakeCommander{}
	svc := &Service{manager: fc, store: st}

	if _, err := svc.SpawnOrchestrator(context.Background(), "mer", false, domain.SessionModeChat, ""); err != nil {
		t.Fatalf("SpawnOrchestrator: %v", err)
	}
	if !fc.spawnedCfg.Async {
		t.Fatal("orchestrator startup must publish a session before Chat launches")
	}
	if fc.spawnedCfg.RequestedMode != domain.SessionModeChat {
		t.Fatalf("requested mode = %q, want chat", fc.spawnedCfg.RequestedMode)
	}
}

// A start that does not ask for a new orchestrator brings back the ended one,
// with its conversation, when it is what a new one would be.
func TestSpawnOrchestratorRestoresTheEndedOrchestrator(t *testing.T) {
	for _, tc := range []struct {
		name        string
		saved       domain.AgentHarness
		mode        domain.SessionMode
		clean       bool
		restoreErr  error
		wantRestore bool
	}{
		{name: "the ended orchestrator comes back", wantRestore: true},
		{name: "in the mode asked for", mode: domain.SessionModeChat, wantRestore: true},
		{name: "not in another mode", mode: domain.SessionModeTUI},
		{name: "not after the project moved to another agent", saved: domain.HarnessCodex},
		{name: "not when a clean start asks for a new one", clean: true},
		{name: "a new one starts when it cannot come back", restoreErr: sessionmanager.ErrNotRestorable},
	} {
		t.Run(tc.name, func(t *testing.T) {
			st := newFakeStore()
			project := domain.ProjectRecord{ID: "mer"}
			project.Config.Orchestrator.Harness = tc.saved
			st.projects["mer"] = project
			ended := domain.SessionRecord{
				ID: "mer-1", ProjectID: "mer", Kind: domain.KindOrchestrator, Harness: domain.HarnessClaudeCode,
				Mode: domain.SessionModeChat, IsTerminated: true, CreatedAt: time.Unix(100, 0).UTC(), UpdatedAt: time.Unix(100, 0).UTC(),
			}
			st.sessions["mer-1"] = ended
			back := ended
			back.IsTerminated = false
			fc := &fakeCommander{restoreErr: tc.restoreErr, restoreResult: sessionmanager.RestoreResult{Session: back}}
			fc.spawnFunc = func(cfg ports.SpawnConfig) domain.SessionRecord {
				return domain.SessionRecord{ID: "mer-9", ProjectID: cfg.ProjectID, Kind: cfg.Kind, Harness: tc.saved, Mode: cfg.RequestedMode}
			}
			svc := &Service{manager: fc, store: st}

			got, err := svc.SpawnOrchestrator(context.Background(), "mer", tc.clean, tc.mode, "")
			if err != nil {
				t.Fatalf("SpawnOrchestrator: %v", err)
			}
			if tc.wantRestore {
				if fc.spawned || got.ID != "mer-1" {
					t.Fatalf("got %s, spawned %v; want mer-1 restored and nothing spawned", got.ID, fc.spawned)
				}
				return
			}
			if !fc.spawned {
				t.Fatalf("got %s with nothing spawned; want a new orchestrator", got.ID)
			}
			if tc.restoreErr == nil && len(fc.restoredIDs) != 0 {
				t.Fatalf("restored %v; want no restore attempt", fc.restoredIDs)
			}
		})
	}
}

func TestSpawnOrchestratorPassesApprovalOverrideToSpawn(t *testing.T) {
	st := newFakeStore()
	st.projects["mer"] = domain.ProjectRecord{ID: "mer"}
	fc := &fakeCommander{}
	svc := &Service{manager: fc, store: st}

	if _, err := svc.SpawnOrchestrator(context.Background(), "mer", false, domain.SessionModeChat, domain.PermissionModeBypassPermissions); err != nil {
		t.Fatalf("SpawnOrchestrator: %v", err)
	}
	if fc.spawnedCfg.AgentConfig.Permissions != domain.PermissionModeBypassPermissions {
		t.Fatalf("spawn permissions = %q, want bypass", fc.spawnedCfg.AgentConfig.Permissions)
	}
}

func TestSpawnOrchestratorCleanRetireNoticeIsBranchNeutral(t *testing.T) {
	st := newFakeStore()
	st.projects["scratch"] = domain.ProjectRecord{ID: "scratch", Kind: domain.ProjectKindScratch}
	st.sessions["scratch-1"] = domain.SessionRecord{ID: "scratch-1", ProjectID: "scratch", Kind: domain.KindOrchestrator}
	fc := &fakeCommander{}
	svc := &Service{manager: fc, store: st}

	if _, err := svc.SpawnOrchestrator(context.Background(), "scratch", true, "", ""); err != nil {
		t.Fatalf("SpawnOrchestrator: %v", err)
	}
	if len(fc.sentMessages) != 1 {
		t.Fatalf("retire messages = %d, want 1", len(fc.sentMessages))
	}
	if strings.Contains(strings.ToLower(fc.sentMessages[0]), "branch") {
		t.Fatalf("retire notice must be branch-neutral, got %q", fc.sentMessages[0])
	}
}

// TestSpawnUnknownProjectReturns404 covers Bug 1: an HTTP spawn for an
// unregistered projectId must surface PROJECT_NOT_FOUND (apierr.NotFound)
// BEFORE any session row is created, so no orphan terminated row is left
// behind under `--include-terminated`.
func TestSpawnUnknownProjectReturns404(t *testing.T) {
	st := newFakeStore()
	fc := &fakeCommander{}
	svc := &Service{manager: fc, store: st}

	_, _, _, err := svc.Spawn(context.Background(), ports.SpawnConfig{ProjectID: "ghost", Kind: domain.KindWorker})
	var e *apierr.Error
	if !errors.As(err, &e) || e.Kind != apierr.KindNotFound || e.Code != "PROJECT_NOT_FOUND" {
		t.Fatalf("err = %v, want apierr.NotFound PROJECT_NOT_FOUND", err)
	}
	if fc.spawned {
		t.Fatal("manager.Spawn must NOT be invoked for an unknown project")
	}
}

func TestSpawnStandaloneWorkerDoesNotRequireProject(t *testing.T) {
	st := newFakeStore()
	fc := &fakeCommander{spawnRecord: domain.SessionRecord{
		ID: "standalone-1", Kind: domain.KindWorker, Harness: domain.HarnessCodex,
	}}
	svc := &Service{manager: fc, store: st}

	session, _, _, err := svc.Spawn(context.Background(), ports.SpawnConfig{
		Kind:    domain.KindWorker,
		Harness: domain.HarnessCodex,
		Prompt:  "Research release options",
	})
	if err != nil {
		t.Fatalf("Spawn standalone: %v", err)
	}
	if session.ID != "standalone-1" || session.ProjectID != "" {
		t.Fatalf("standalone session = %#v", session)
	}
	if fc.spawnedCfg.ProjectID != "" || fc.spawnedCfg.Kind != domain.KindWorker {
		t.Fatalf("manager config = %#v", fc.spawnedCfg)
	}
}

func TestSpawnStandaloneRejectsProjectFeatures(t *testing.T) {
	for _, cfg := range []ports.SpawnConfig{
		{Kind: domain.KindOrchestrator, Harness: domain.HarnessCodex},
		{Kind: domain.KindWorker, Harness: domain.HarnessCodex, Branch: "feature/x"},
		{Kind: domain.KindWorker, Harness: domain.HarnessCodex, IssueID: "42"},
		{Kind: domain.KindWorker},
	} {
		fc := &fakeCommander{}
		svc := &Service{manager: fc, store: newFakeStore()}
		if _, _, _, err := svc.Spawn(context.Background(), cfg); err == nil {
			t.Fatalf("Spawn(%#v) succeeded, want validation error", cfg)
		}
		if fc.spawned {
			t.Fatalf("manager called for invalid standalone config %#v", cfg)
		}
	}
}

func TestSpawnBlocksDefinitelyMissingHarnessBeforeManager(t *testing.T) {
	st := newFakeStore()
	st.projects["mer"] = domain.ProjectRecord{ID: "mer"}
	fc := &fakeCommander{}
	readiness := &fakeAgentReadiness{snapshot: domain.AgentReadinessSnapshot{
		ID: "codex", Installation: domain.AgentInstallationObservation{State: domain.AgentInstallationNotInstalled},
		Authentication: domain.AgentAuthenticationObservation{State: domain.AgentAuthenticationUnknown},
	}}
	svc := NewWithDeps(Deps{Manager: fc, Store: st, AgentReadiness: readiness})

	_, _, _, err := svc.Spawn(context.Background(), ports.SpawnConfig{ProjectID: "mer", Kind: domain.KindWorker, Harness: "codex"})
	var apiError *apierr.Error
	if !errors.As(err, &apiError) || apiError.Code != "AGENT_BINARY_NOT_FOUND" {
		t.Fatalf("Spawn error = %v, want AGENT_BINARY_NOT_FOUND", err)
	}
	if fc.spawnCalls != 0 {
		t.Fatal("manager.Spawn ran before a definitely-missing harness was blocked")
	}
	if readiness.calls != 1 || readiness.purpose != domain.AgentReadinessPurposeLaunch {
		t.Fatalf("readiness call = count %d purpose %q", readiness.calls, readiness.purpose)
	}
}

func TestSpawnProjectClaudeGatewayTreatsGlobalUnauthorizedAsAdvisory(t *testing.T) {
	st := newFakeStore()
	st.projects["mer"] = domain.ProjectRecord{
		ID: "mer",
		Config: domain.ProjectConfig{Env: map[string]string{
			"ANTHROPIC_BASE_URL": "https://gateway.example",
			"ANTHROPIC_API_KEY":  "project-fixture-key",
		}},
	}
	fc := &fakeCommander{}
	readiness := &fakeAgentReadiness{snapshot: domain.AgentReadinessSnapshot{
		ID: "claude-code", Installation: domain.AgentInstallationObservation{State: domain.AgentInstallationInstalled},
		Authentication: domain.AgentAuthenticationObservation{
			State: domain.AgentAuthenticationUnauthorized, Freshness: domain.AgentReadinessFresh,
		},
	}}
	svc := NewWithDeps(Deps{Manager: fc, Store: st, AgentReadiness: readiness})

	if _, _, _, err := svc.Spawn(context.Background(), ports.SpawnConfig{ProjectID: "mer", Kind: domain.KindWorker, Harness: domain.HarnessClaudeCode}); err != nil {
		t.Fatalf("Spawn: %v", err)
	}
	if fc.spawnCalls != 1 {
		t.Fatalf("manager.Spawn calls = %d, want project-aware launch to remain authoritative", fc.spawnCalls)
	}
}

func TestSpawnStillRejectsFreshUnauthorizedCodexAccount(t *testing.T) {
	st := newFakeStore()
	st.projects["mer"] = domain.ProjectRecord{ID: "mer"}
	fc := &fakeCommander{}
	readiness := &fakeAgentReadiness{snapshot: domain.AgentReadinessSnapshot{
		ID: "codex", Installation: domain.AgentInstallationObservation{State: domain.AgentInstallationInstalled},
		Authentication: domain.AgentAuthenticationObservation{
			State: domain.AgentAuthenticationUnauthorized, Freshness: domain.AgentReadinessFresh,
		},
	}}
	svc := NewWithDeps(Deps{Manager: fc, Store: st, AgentReadiness: readiness})

	_, _, _, err := svc.Spawn(context.Background(), ports.SpawnConfig{ProjectID: "mer", Kind: domain.KindWorker, Harness: domain.HarnessCodex})
	var apiError *apierr.Error
	if !errors.As(err, &apiError) || apiError.Code != "CODEX_ACCOUNT_AUTH_UNVERIFIED" {
		t.Fatalf("Spawn error = %v, want CODEX_ACCOUNT_AUTH_UNVERIFIED", err)
	}
	if fc.spawnCalls != 0 {
		t.Fatalf("manager.Spawn calls = %d, want fresh unauthorized Codex account blocked", fc.spawnCalls)
	}
}

// The readiness gate reads the computer's own Codex login. A task that will run
// on a saved account does not use that login, so its state is not a reason to
// refuse; the launch checks the account it runs on.
func TestSpawnOnASavedCodexAccountIgnoresTheComputersLogin(t *testing.T) {
	st := newFakeStore()
	st.projects["mer"] = domain.ProjectRecord{ID: "mer"}
	fc := &fakeCommander{}
	readiness := &fakeAgentReadiness{snapshot: domain.AgentReadinessSnapshot{
		ID: "codex", Installation: domain.AgentInstallationObservation{State: domain.AgentInstallationInstalled},
		Authentication: domain.AgentAuthenticationObservation{
			State: domain.AgentAuthenticationUnauthorized, Freshness: domain.AgentReadinessFresh,
		},
	}}
	svc := NewWithDeps(Deps{Manager: fc, Store: st, AgentReadiness: readiness})
	var asked []string
	svc.SetComputerLoginCheck(func(_ context.Context, harness domain.AgentHarness, accountID string) bool {
		asked = append(asked, string(harness)+":"+accountID)
		return false
	})

	if _, _, _, err := svc.Spawn(context.Background(), ports.SpawnConfig{ProjectID: "mer", Kind: domain.KindWorker, Harness: domain.HarnessCodex}); err != nil {
		t.Fatalf("Spawn: %v", err)
	}
	if fc.spawnCalls != 1 || len(asked) != 1 || asked[0] != "codex:" {
		t.Fatalf("spawn calls = %d, asked %v; want the saved default to launch", fc.spawnCalls, asked)
	}
}

func TestSpawnInvalidatesReadinessAfterTypedLaunchFailure(t *testing.T) {
	tests := []struct {
		name             string
		err              error
		wantInstallation bool
		wantAuth         bool
	}{
		{name: "binary missing", err: ports.ErrAgentBinaryNotFound, wantInstallation: true},
		{name: "auth required", err: ports.ErrChatAuthRequired, wantAuth: true},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			st := newFakeStore()
			st.projects["mer"] = domain.ProjectRecord{ID: "mer"}
			fc := &fakeCommander{spawnErr: tt.err}
			readiness := &fakeAgentReadiness{snapshot: domain.AgentReadinessSnapshot{
				ID: "codex", Installation: domain.AgentInstallationObservation{State: domain.AgentInstallationInstalled},
				Authentication: domain.AgentAuthenticationObservation{State: domain.AgentAuthenticationAuthorized},
			}}
			svc := NewWithDeps(Deps{Manager: fc, Store: st, AgentReadiness: readiness})

			_, _, _, _ = svc.Spawn(context.Background(), ports.SpawnConfig{ProjectID: "mer", Kind: domain.KindWorker, Harness: "codex"})
			if got := len(readiness.installationInvalidated) == 1; got != tt.wantInstallation {
				t.Fatalf("installation invalidated = %v, want %v", got, tt.wantInstallation)
			}
			if got := len(readiness.authInvalidated) == 1; got != tt.wantAuth {
				t.Fatalf("auth invalidated = %v, want %v", got, tt.wantAuth)
			}
			if len(readiness.rechecks) != 1 || readiness.rechecks[0] != "codex" {
				t.Fatalf("rechecks = %#v, want codex", readiness.rechecks)
			}
		})
	}
}

func TestSpawnEmitsFirstSessionOnboardingAndDuration(t *testing.T) {
	st := newFakeStore()
	st.projects["mer"] = domain.ProjectRecord{ID: "mer", RegisteredAt: time.Unix(100, 0).UTC()}
	sink := &fakeTelemetrySink{}
	fc := &fakeCommander{}
	svc := NewWithDeps(Deps{
		Manager:   fc,
		Store:     st,
		Telemetry: sink,
		Clock:     func() time.Time { return time.Unix(102, 0).UTC() },
	})

	if _, _, _, err := svc.Spawn(context.Background(), ports.SpawnConfig{ProjectID: "mer"}); err != nil {
		t.Fatalf("Spawn: %v", err)
	}
	if len(sink.events) != 2 {
		t.Fatalf("events = %#v, want spawned + first_session", sink.events)
	}
	if sink.events[0].Name != "ao.sessions.spawned" || sink.events[1].Name != "ao.sessions.first_spawned" {
		t.Fatalf("event names = %#v", []string{sink.events[0].Name, sink.events[1].Name})
	}
	if got := sink.events[0].Payload["duration_ms"]; got != int64(0) {
		t.Fatalf("spawn duration_ms = %#v, want 0 with fixed clock", got)
	}
	if got := sink.events[1].Payload["since_first_project_ms"]; got != int64(2000) {
		t.Fatalf("since_first_project_ms = %#v, want 2000", got)
	}
}

func TestStandaloneSessionTelemetryKind(t *testing.T) {
	rec := domain.SessionRecord{ID: "standalone-1", Kind: domain.KindWorker, Harness: domain.HarnessCodex}
	st := newFakeStore()
	st.sessions[rec.ID] = rec
	sink := &fakeTelemetrySink{}
	svc := NewWithDeps(Deps{Store: st, Telemetry: sink})
	svc.emitSpawned(rec, 1, 1, false, false, spawnFacts{createdBy: domain.SessionCreatedByUser})
	svc.emitSpawnFailed(spawnFailure{kind: domain.KindWorker, harness: domain.HarnessCodex}, errors.New("launch failed"), 1, 1)
	originalCapture := captureRelaunchError
	captureRelaunchError = func(context.Context, error, map[string]string, string) {}
	t.Cleanup(func() { captureRelaunchError = originalCapture })
	cause := &sessionmanager.RelaunchError{Step: "runtime", Err: errors.New("launch failed")}
	svc.emitRelaunchFailed(context.Background(), "resume_agent", rec.ID, cause, apierr.Conflict("AGENT_RESUME_FAILED", "Agent resume failed", nil))
	if len(sink.events) != 3 {
		t.Fatalf("events = %d, want three session outcomes", len(sink.events))
	}
	for _, ev := range sink.events {
		if got := ev.Payload["kind"]; got != "standalone" {
			t.Fatalf("%s kind = %#v, want standalone", ev.Name, got)
		}
	}
}

type fakeTracker struct {
	issue domain.Issue
	err   error
	ids   []domain.TrackerID
}

func (f *fakeTracker) Get(_ context.Context, id domain.TrackerID) (domain.Issue, error) {
	f.ids = append(f.ids, id)
	if f.err != nil {
		return domain.Issue{}, f.err
	}
	return f.issue, nil
}

func (f *fakeTracker) List(context.Context, domain.TrackerRepo, domain.ListFilter) ([]domain.Issue, error) {
	return nil, nil
}

func (f *fakeTracker) Preflight(context.Context) error { return nil }

func TestSpawnEnrichesIssueContextFromTracker(t *testing.T) {
	st := newFakeStore()
	st.projects["mer"] = domain.ProjectRecord{ID: "mer", RepoOriginURL: "https://github.com/acme/repo.git"}
	fc := &fakeCommander{}
	tracker := &fakeTracker{issue: domain.Issue{
		ID:        domain.TrackerID{Provider: domain.TrackerProviderGitHub, Native: "acme/repo#42"},
		Title:     "Fix generated prompts",
		Body:      "Prompt files should include standing instructions.",
		State:     domain.IssueInProgress,
		URL:       "https://github.com/acme/repo/issues/42",
		Labels:    []string{"bug", "prompts"},
		Assignees: []string{"dev"},
	}}
	svc := NewWithDeps(Deps{Manager: fc, Store: st, Tracker: tracker})

	if _, _, _, err := svc.Spawn(context.Background(), ports.SpawnConfig{ProjectID: "mer", Kind: domain.KindWorker, IssueID: "42"}); err != nil {
		t.Fatalf("Spawn: %v", err)
	}
	if len(tracker.ids) != 1 || tracker.ids[0].Provider != domain.TrackerProviderGitHub || tracker.ids[0].Native != "acme/repo#42" {
		t.Fatalf("tracker ids = %+v, want github acme/repo#42", tracker.ids)
	}
	issueContext := fc.spawnedCfg.IssueContext
	for _, want := range []string{
		"Issue: acme/repo#42",
		"Title: Fix generated prompts",
		"State: in_progress",
		"URL: https://github.com/acme/repo/issues/42",
		"Labels: bug, prompts",
		"Assignees: dev",
		"Body:\nPrompt files should include standing instructions.",
	} {
		if !strings.Contains(issueContext, want) {
			t.Fatalf("IssueContext missing %q:\n%s", want, issueContext)
		}
	}
}

func TestSpawnIssueContextFetchFailureFallsBack(t *testing.T) {
	st := newFakeStore()
	st.projects["mer"] = domain.ProjectRecord{ID: "mer", RepoOriginURL: "https://github.com/acme/repo"}
	fc := &fakeCommander{}
	tracker := &fakeTracker{err: errors.New("tracker unavailable")}
	svc := NewWithDeps(Deps{Manager: fc, Store: st, Tracker: tracker})

	if _, _, _, err := svc.Spawn(context.Background(), ports.SpawnConfig{ProjectID: "mer", Kind: domain.KindWorker, IssueID: "42"}); err != nil {
		t.Fatalf("Spawn: %v", err)
	}
	if len(tracker.ids) != 1 {
		t.Fatalf("tracker calls = %d, want 1", len(tracker.ids))
	}
	if fc.spawnedCfg.IssueContext != "" {
		t.Fatalf("IssueContext = %q, want fallback empty context", fc.spawnedCfg.IssueContext)
	}
}

// TestSpawnPreservesIssueIDWhenTrackerIsNil covers the issue #2685 boundary: when
// the daemon wiring cannot build a GitHub tracker (no token), it hands the session
// service a true-nil ports.Tracker. Spawn must still create the session, preserve
// IssueID, and skip only the GitHub issue-context enrichment — not panic on a
// typed-nil tracker the way the pre-fix wiring did.
func TestSpawnPreservesIssueIDWhenTrackerIsNil(t *testing.T) {
	st := newFakeStore()
	st.projects["mer"] = domain.ProjectRecord{ID: "mer", RepoOriginURL: "https://github.com/acme/repo"}
	fc := &fakeCommander{}
	svc := NewWithDeps(Deps{Manager: fc, Store: st, Tracker: nil})

	if _, _, _, err := svc.Spawn(context.Background(), ports.SpawnConfig{ProjectID: "mer", Kind: domain.KindWorker, IssueID: "107"}); err != nil {
		t.Fatalf("Spawn: %v", err)
	}
	if fc.spawnedCfg.IssueID != "107" {
		t.Fatalf("IssueID = %q, want 107 preserved", fc.spawnedCfg.IssueID)
	}
	if fc.spawnedCfg.IssueContext != "" {
		t.Fatalf("IssueContext = %q, want empty (no tracker enrichment)", fc.spawnedCfg.IssueContext)
	}
}

func TestSpawnIssueContextSkipsUnresolvableIssueRef(t *testing.T) {
	st := newFakeStore()
	st.projects["mer"] = domain.ProjectRecord{ID: "mer", RepoOriginURL: "https://github.com/acme/repo"}
	fc := &fakeCommander{}
	tracker := &fakeTracker{}
	svc := NewWithDeps(Deps{Manager: fc, Store: st, Tracker: tracker})

	if _, _, _, err := svc.Spawn(context.Background(), ports.SpawnConfig{ProjectID: "mer", Kind: domain.KindWorker, IssueID: "not-an-issue"}); err != nil {
		t.Fatalf("Spawn: %v", err)
	}
	if len(tracker.ids) != 0 {
		t.Fatalf("tracker calls = %d, want 0", len(tracker.ids))
	}
	if fc.spawnedCfg.IssueContext != "" {
		t.Fatalf("IssueContext = %q, want empty", fc.spawnedCfg.IssueContext)
	}
}

// TestSpawnIssueContextRoutesGitLabProviderToGitLabTracker covers the
// GitLab SCM-origin routing: when the project's SCM origin resolves to
// GitLab, trackerIDForIssue constructs a GitLab TrackerID (not a GitHub one)
// and the multi-tracker dispatches it to the GitLab adapter. The tracker IS
// called — the old behavior (skip, no GitHub fallback) is replaced by
// correct GitLab routing. fakeSCM.ParseRepository routes gitlab.com to
// provider "gitlab" via providerKey.
func TestSpawnIssueContextRoutesGitLabProviderToGitLabTracker(t *testing.T) {
	st := newFakeStore()
	st.projects["mer"] = domain.ProjectRecord{ID: "mer", RepoOriginURL: "https://gitlab.com/acme/repo.git"}
	fc := &fakeCommander{}
	tracker := &fakeTracker{issue: domain.Issue{
		ID:    domain.TrackerID{Provider: domain.TrackerProviderGitLab, Native: "acme/repo#42"},
		Title: "GitLab issue",
		Body:  "This should appear in a GitLab project's prompt.",
		State: domain.IssueOpen,
		URL:   "https://gitlab.com/acme/repo/-/issues/42",
	}}
	svc := NewWithDeps(Deps{Manager: fc, Store: st, Tracker: tracker, SCM: fakeSCM{}})

	if _, _, _, err := svc.Spawn(context.Background(), ports.SpawnConfig{ProjectID: "mer", Kind: domain.KindWorker, IssueID: "42"}); err != nil {
		t.Fatalf("Spawn: %v", err)
	}
	// The tracker must be called with a GitLab TrackerID — not skipped.
	if len(tracker.ids) != 1 {
		t.Fatalf("tracker calls = %d, want 1 (GitLab project must route to GitLab tracker)", len(tracker.ids))
	}
	if tracker.ids[0].Provider != domain.TrackerProviderGitLab {
		t.Fatalf("tracker id provider = %q, want %q", tracker.ids[0].Provider, domain.TrackerProviderGitLab)
	}
	if tracker.ids[0].Native != "acme/repo#42" {
		t.Fatalf("tracker id native = %q, want %q", tracker.ids[0].Native, "acme/repo#42")
	}
	// Issue context must be enriched with GitLab issue content.
	if fc.spawnedCfg.IssueContext == "" {
		t.Fatal("IssueContext empty, want GitLab issue enrichment")
	}
	for _, want := range []string{
		"Issue: acme/repo#42",
		"Title: GitLab issue",
		"State: open",
		"URL: https://gitlab.com/acme/repo/-/issues/42",
		"Body:",
	} {
		if !strings.Contains(fc.spawnedCfg.IssueContext, want) {
			t.Fatalf("IssueContext missing %q:\n%s", want, fc.spawnedCfg.IssueContext)
		}
	}
}

// TestSpawnIssueContextFromGitLabTracker verifies end-to-end enrichment when
// the issue ID is a full GitLab issue URL
// (https://gitlab.com/owner/repo/-/issues/N). The URL is parsed to the native
// "owner/repo#N" form and dispatched to the GitLab tracker adapter.
func TestSpawnIssueContextFromGitLabTracker(t *testing.T) {
	st := newFakeStore()
	st.projects["mer"] = domain.ProjectRecord{ID: "mer", RepoOriginURL: "https://gitlab.com/acme/repo.git"}
	fc := &fakeCommander{}
	tracker := &fakeTracker{issue: domain.Issue{
		ID:        domain.TrackerID{Provider: domain.TrackerProviderGitLab, Native: "acme/repo#42"},
		Title:     "Fix GitLab CI",
		Body:      "Pipeline is broken.",
		State:     domain.IssueInProgress,
		URL:       "https://gitlab.com/acme/repo/-/issues/42",
		Labels:    []string{"bug", "ci"},
		Assignees: []string{"dev"},
	}}
	svc := NewWithDeps(Deps{Manager: fc, Store: st, Tracker: tracker, SCM: fakeSCM{}})

	if _, _, _, err := svc.Spawn(context.Background(), ports.SpawnConfig{ProjectID: "mer", Kind: domain.KindWorker, IssueID: "https://gitlab.com/acme/repo/-/issues/42"}); err != nil {
		t.Fatalf("Spawn: %v", err)
	}
	if len(tracker.ids) != 1 {
		t.Fatalf("tracker calls = %d, want 1", len(tracker.ids))
	}
	if tracker.ids[0].Provider != domain.TrackerProviderGitLab {
		t.Fatalf("tracker id provider = %q, want %q", tracker.ids[0].Provider, domain.TrackerProviderGitLab)
	}
	if tracker.ids[0].Native != "acme/repo#42" {
		t.Fatalf("tracker id native = %q, want %q", tracker.ids[0].Native, "acme/repo#42")
	}
	if tracker.ids[0].Host != "" {
		t.Fatalf("tracker id host = %q, want empty (gitlab.com zero value)", tracker.ids[0].Host)
	}
	issueContext := fc.spawnedCfg.IssueContext
	for _, want := range []string{
		"Issue: acme/repo#42",
		"Title: Fix GitLab CI",
		"State: in_progress",
		"URL: https://gitlab.com/acme/repo/-/issues/42",
		"Labels: bug, ci",
		"Assignees: dev",
		"Body:",
		"Pipeline is broken.",
	} {
		if !strings.Contains(issueContext, want) {
			t.Fatalf("IssueContext missing %q:\n%s", want, issueContext)
		}
	}
}

// TestSpawnIssueContextFromSelfManagedGitLabTracker verifies that a
// self-managed GitLab URL (https://gitlab.internal/...) produces a
// TrackerID with Host set to "gitlab.internal" and is dispatched to the
// GitLab tracker.
func TestSpawnIssueContextFromSelfManagedGitLabTracker(t *testing.T) {
	st := newFakeStore()
	st.projects["mer"] = domain.ProjectRecord{ID: "mer", RepoOriginURL: "https://gitlab.internal/acme/repo.git"}
	fc := &fakeCommander{}
	tracker := &fakeTracker{issue: domain.Issue{
		ID:    domain.TrackerID{Provider: domain.TrackerProviderGitLab, Native: "acme/repo#42", Host: "gitlab.internal"},
		Title: "Self-managed issue",
		Body:  "Body text.",
		State: domain.IssueOpen,
		URL:   "https://gitlab.internal/acme/repo/-/issues/42",
	}}
	svc := NewWithDeps(Deps{Manager: fc, Store: st, Tracker: tracker, SCM: fakeSCM{}})

	if _, _, _, err := svc.Spawn(context.Background(), ports.SpawnConfig{ProjectID: "mer", Kind: domain.KindWorker, IssueID: "https://gitlab.internal/acme/repo/-/issues/42"}); err != nil {
		t.Fatalf("Spawn: %v", err)
	}
	if len(tracker.ids) != 1 {
		t.Fatalf("tracker calls = %d, want 1", len(tracker.ids))
	}
	if tracker.ids[0].Provider != domain.TrackerProviderGitLab {
		t.Fatalf("tracker id provider = %q, want %q", tracker.ids[0].Provider, domain.TrackerProviderGitLab)
	}
	if tracker.ids[0].Native != "acme/repo#42" {
		t.Fatalf("tracker id native = %q, want %q", tracker.ids[0].Native, "acme/repo#42")
	}
	if tracker.ids[0].Host != "gitlab.internal" {
		t.Fatalf("tracker id host = %q, want %q", tracker.ids[0].Host, "gitlab.internal")
	}
}

func TestSpawnFailedEmitsDuration(t *testing.T) {
	st := newFakeStore()
	st.projects["mer"] = domain.ProjectRecord{ID: "mer"}
	sink := &fakeTelemetrySink{}
	fc := &fakeCommander{spawnErr: errors.New("boom")}
	now := time.Unix(200, 0).UTC()
	svc := NewWithDeps(Deps{
		Manager:   fc,
		Store:     st,
		Telemetry: sink,
		Clock: func() time.Time {
			v := now
			now = now.Add(1500 * time.Millisecond)
			return v
		},
	})

	if _, _, _, err := svc.Spawn(context.Background(), ports.SpawnConfig{ProjectID: "mer"}); err == nil {
		t.Fatal("Spawn should fail")
	}
	if len(sink.events) != 1 || sink.events[0].Name != "ao.sessions.spawn_failed" {
		t.Fatalf("events = %#v, want one spawn_failed", sink.events)
	}
	if got := sink.events[0].Payload["duration_ms"]; got != int64(1500) {
		t.Fatalf("spawn_failed duration_ms = %#v, want 1500", got)
	}
	if got := sink.events[0].Payload["error_kind"]; got != "internal" {
		t.Fatalf("spawn_failed error_kind = %#v, want internal", got)
	}
	if got := sink.events[0].Payload["error_code"]; got != "SPAWN_INTERNAL" {
		t.Fatalf("spawn_failed error_code = %#v, want SPAWN_INTERNAL", got)
	}
	if got := sink.events[0].Payload["component"]; got != "session_service" {
		t.Fatalf("spawn_failed component = %#v, want session_service", got)
	}
	if got := sink.events[0].Payload["operation"]; got != "spawn_session" {
		t.Fatalf("spawn_failed operation = %#v, want spawn_session", got)
	}
	if got := sink.events[0].Payload["fingerprint"]; got == "" {
		t.Fatalf("spawn_failed fingerprint = %#v, want non-empty", got)
	}
}

func TestSpawnEmitsTelemetryOnSuccess(t *testing.T) {
	st := newFakeStore()
	st.projects["mer"] = domain.ProjectRecord{ID: "mer"}
	st.sessions["old-1"] = domain.SessionRecord{ID: "old-1", ProjectID: "other"}
	fc := &fakeCommander{}
	ts := &fakeTelemetrySink{}
	svc := NewWithDeps(Deps{Manager: fc, Store: st, Telemetry: ts, Clock: func() time.Time { return time.Unix(1700000000, 0).UTC() }})

	_, _, _, err := svc.Spawn(context.Background(), ports.SpawnConfig{
		ProjectID: "mer",
		Kind:      domain.KindWorker,
		Harness:   domain.HarnessCodex,
	})
	if err != nil {
		t.Fatalf("Spawn: %v", err)
	}
	if len(ts.events) != 1 {
		t.Fatalf("telemetry events = %d, want 1", len(ts.events))
	}
	ev := ts.events[0]
	if ev.Name != "ao.sessions.spawned" || ev.Source != "session_service" {
		t.Fatalf("event = %+v", ev)
	}
	if ev.ProjectID == nil || *ev.ProjectID != "mer" || ev.SessionID == nil || *ev.SessionID != "mer-9" {
		t.Fatalf("event ids = %+v", ev)
	}
	// With no GitHub identity resolver wired, the handle degrades to anonymous and
	// the carrier event omits github_actor entirely.
	if _, ok := ev.Payload["github_actor"]; ok {
		t.Fatalf("payload should omit github_actor without a resolver: %#v", ev.Payload)
	}
}

func TestSpawnEmitsTelemetryOnFailure(t *testing.T) {
	st := newFakeStore()
	st.projects["mer"] = domain.ProjectRecord{ID: "mer"}
	fc := &fakeCommander{spawnErr: errors.New("boom")}
	ts := &fakeTelemetrySink{}
	svc := NewWithDeps(Deps{Manager: fc, Store: st, Telemetry: ts, Clock: func() time.Time { return time.Unix(1700000000, 0).UTC() }})

	_, _, _, err := svc.Spawn(context.Background(), ports.SpawnConfig{
		ProjectID: "mer",
		Kind:      domain.KindWorker,
		Harness:   domain.HarnessCodex,
	})
	if err == nil {
		t.Fatal("Spawn error = nil, want failure")
	}
	if len(ts.events) != 1 {
		t.Fatalf("telemetry events = %d, want 1", len(ts.events))
	}
	ev := ts.events[0]
	if ev.Name != "ao.sessions.spawn_failed" || ev.Source != "session_service" || ev.Level != ports.TelemetryLevelError {
		t.Fatalf("event = %+v", ev)
	}
	if ev.ProjectID == nil || *ev.ProjectID != "mer" || ev.SessionID != nil {
		t.Fatalf("event ids = %+v", ev)
	}
	if got := ev.Payload["error_kind"]; got != "internal" {
		t.Fatalf("event payload error_kind = %#v, want internal", got)
	}
	if got := ev.Payload["error_code"]; got != "SPAWN_INTERNAL" {
		t.Fatalf("event payload error_code = %#v, want SPAWN_INTERNAL", got)
	}
	if got := ev.Payload["component"]; got != "session_service" {
		t.Fatalf("event payload component = %#v, want session_service", got)
	}
	if got := ev.Payload["operation"]; got != "spawn_session" {
		t.Fatalf("event payload operation = %#v, want spawn_session", got)
	}
	if got := ev.Payload["fingerprint"]; got == "" {
		t.Fatalf("event payload fingerprint = %#v, want non-empty", got)
	}
	if _, ok := ev.Payload["error"]; ok {
		t.Fatalf("event payload leaked raw error: %+v", ev.Payload)
	}
}

func TestSpawnEmitsTypedErrorCodeOnFailure(t *testing.T) {
	st := newFakeStore()
	st.projects["mer"] = domain.ProjectRecord{ID: "mer"}
	fc := &fakeCommander{spawnErr: fmt.Errorf("spawn: %w: %q", sessionmanager.ErrUnknownHarness, "bogus")}
	ts := &fakeTelemetrySink{}
	svc := NewWithDeps(Deps{Manager: fc, Store: st, Telemetry: ts, Clock: func() time.Time { return time.Unix(1700000000, 0).UTC() }})

	_, _, _, err := svc.Spawn(context.Background(), ports.SpawnConfig{
		ProjectID: "mer",
		Kind:      domain.KindWorker,
		Harness:   domain.HarnessCodex,
	})
	if err == nil {
		t.Fatal("Spawn error = nil, want failure")
	}
	if len(ts.events) != 1 {
		t.Fatalf("telemetry events = %d, want 1", len(ts.events))
	}
	ev := ts.events[0]
	if got := ev.Payload["error_kind"]; got != "invalid" {
		t.Fatalf("event payload error_kind = %#v, want invalid", got)
	}
	if got := ev.Payload["error_code"]; got != "UNKNOWN_HARNESS" {
		t.Fatalf("event payload error_code = %#v, want UNKNOWN_HARNESS", got)
	}
}

// A spawn whose request budget runs out before it extends it (its project's
// Setup steps) timed out; it is not a cancellation by the client.
func TestSpawnReportsTimeoutWhenTheBaseRequestBudgetRunsOut(t *testing.T) {
	st := newFakeStore()
	st.projects["mer"] = domain.ProjectRecord{ID: "mer"}
	svc := NewWithDeps(Deps{Manager: &fakeCommander{spawnWaitsForCtx: true}, Store: st, Clock: func() time.Time { return time.Unix(1700000000, 0).UTC() }})
	ctx, _, release := ports.NewSpawnRequestContext(context.Background(), 20*time.Millisecond)
	defer release()

	_, _, _, err := svc.Spawn(ctx, ports.SpawnConfig{ProjectID: "mer", Kind: domain.KindWorker, Harness: domain.HarnessCodex})
	var e *apierr.Error
	if !errors.As(err, &e) || e.Code != "SPAWN_TIMEOUT" {
		t.Fatalf("Spawn error = %v, want SPAWN_TIMEOUT", err)
	}
}

// TestSpawnOrchestratorUnknownProjectReturns404 is the orchestrator-side guard
// for Bug 1: same pre-validation, same typed envelope.
func TestSpawnOrchestratorUnknownProjectReturns404(t *testing.T) {
	st := newFakeStore()
	fc := &fakeCommander{}
	svc := &Service{manager: fc, store: st}

	_, err := svc.SpawnOrchestrator(context.Background(), "ghost", false, "", "")
	var e *apierr.Error
	if !errors.As(err, &e) || e.Kind != apierr.KindNotFound || e.Code != "PROJECT_NOT_FOUND" {
		t.Fatalf("err = %v, want apierr.NotFound PROJECT_NOT_FOUND", err)
	}
	if fc.spawned {
		t.Fatal("manager.Spawn must NOT be invoked for an unknown project")
	}
}

// TestToAPIErrorMapsWorkspaceBranchSentinels covers Bug 3: the workspace
// adapter's typed branch errors map to typed envelope errors instead of
// collapsing to a 500.
func TestToAPIErrorMapsWorkspaceBranchSentinels(t *testing.T) {
	cases := []struct {
		name     string
		err      error
		wantKind apierr.Kind
		wantCode string
	}{
		{"checked out elsewhere", fmt.Errorf("spawn mer-1: workspace: %w: \"x\" is checked out at \"/tmp\"", ports.ErrWorkspaceBranchCheckedOutElsewhere), apierr.KindConflict, "BRANCH_CHECKED_OUT_ELSEWHERE"},
		{"branch already exists", fmt.Errorf("spawn mer-1: %w", ports.ErrWorkspaceBranchAlreadyExists), apierr.KindConflict, "BRANCH_ALREADY_EXISTS"},
		{"default branch unresolved", fmt.Errorf("spawn mer-1: %w: configure defaultBranch", ports.ErrWorkspaceDefaultBranchUnresolved), apierr.KindInvalid, "DEFAULT_BRANCH_UNRESOLVED"},
		{"not fetched", fmt.Errorf("spawn mer-1: workspace: %w: \"x\" has no local head", ports.ErrWorkspaceBranchNotFetched), apierr.KindInvalid, "BRANCH_NOT_FETCHED"},
		{"invalid branch", fmt.Errorf("spawn mer-1: workspace: %w: \"bad!!\" (exit 1)", ports.ErrWorkspaceBranchInvalid), apierr.KindInvalid, "INVALID_BRANCH"},
		{"agent binary not found", fmt.Errorf("spawn mer-1: %w", ports.ErrAgentBinaryNotFound), apierr.KindInvalid, "AGENT_BINARY_NOT_FOUND"},
		{"Windows command line too long", fmt.Errorf("spawn: %w: escaped command line is 32769 UTF-16 code units", ports.ErrRuntimeCommandLineTooLong), apierr.KindInvalid, "WINDOWS_COMMAND_LINE_TOO_LONG"},
		{"workspace locked", fmt.Errorf("restore mer-1: %w: \"/tmp/ws\" (branch \"ao/mer-1\") is registered but its directory is missing", ports.ErrWorkspaceLocked), apierr.KindConflict, "WORKSPACE_LOCKED"},
		{"workspace path occupied", fmt.Errorf("spawn todo-app-orchestrator: %w: \"/tmp/ws\" exists but is not a worktree of \"/tmp/repo\"", ports.ErrWorkspacePathOccupied), apierr.KindConflict, "WORKSPACE_PATH_OCCUPIED"},
		{"project not a repo", fmt.Errorf("spawn mer-1: workspace: gitworktree: worktree list: %w", ports.ErrWorkspaceNotARepo), apierr.KindInvalid, "PROJECT_NOT_A_REPO"},
		{"cleanup script failed", fmt.Errorf("kill mer-1: %w: secret output", sessionmanager.ErrCleanupScript), apierr.KindConflict, "WORKSPACE_CLEANUP_FAILED"},
		{"delete live session", fmt.Errorf("delete mer-1: %w", sessionmanager.ErrSessionNotTerminated), apierr.KindConflict, "SESSION_NOT_TERMINATED"},
		{"delete unreleased workspace", fmt.Errorf("delete mer-1: %w", sessionmanager.ErrWorkspaceNotReleased), apierr.KindConflict, "WORKSPACE_NOT_RELEASED"},
		{"delete shared history", fmt.Errorf("delete mer-1: %w", domain.ErrSessionHistoryShared), apierr.KindConflict, "SESSION_HISTORY_SHARED"},
		{"delete cleanup refused", fmt.Errorf("delete mer-1: %w", &sessionmanager.CleanupRefusedError{Code: domain.CleanupSkipDirty, Reason: "workspace has uncommitted changes"}), apierr.KindConflict, "WORKSPACE_CLEANUP_REFUSED"},
		{"unknown harness", fmt.Errorf("spawn: %w: %q", sessionmanager.ErrUnknownHarness, "bogus"), apierr.KindInvalid, "UNKNOWN_HARNESS"},
		{"missing harness", fmt.Errorf("spawn: %w: configure project worker.agent or pass --harness", sessionmanager.ErrMissingHarness), apierr.KindInvalid, "AGENT_REQUIRED"},
		{"artifact output unavailable", fmt.Errorf("spawn: %w", sessionmanager.ErrArtifactOutputUnavailable), apierr.KindInvalid, "ARTIFACT_OUTPUT_UNAVAILABLE"},
		{"harness install active", fmt.Errorf("spawn: %w", sessionmanager.ErrHarnessInstallActive), apierr.KindConflict, "HARNESS_INSTALL_ACTIVE"},
		{"orchestrator permission ceiling", fmt.Errorf("spawn: %w", sessionmanager.ErrSpawnPermissionExceedsPolicy), apierr.KindInvalid, "SPAWN_PERMISSION_EXCEEDS_POLICY"},
		{"awaiting decision", fmt.Errorf("send mer-1: %w", sessionmanager.ErrAwaitingDecision), apierr.KindConflict, "SESSION_AWAITING_DECISION"},
		{"delivery unconfirmed", fmt.Errorf("send mer-1: %w", sessionmanager.ErrDeliveryUnconfirmed), apierr.KindConflict, "SESSION_DELIVERY_UNCONFIRMED"},
		{"startup pending", fmt.Errorf("send mer-1: %w", sessionmanager.ErrStartupPending), apierr.KindConflict, "SESSION_STARTUP_PENDING"},
		{"composer busy", fmt.Errorf("send mer-1: %w", sessionmanager.ErrComposerBusy), apierr.KindConflict, "SESSION_COMPOSER_BUSY"},
		{"agent exited", fmt.Errorf("send mer-1: %w", sessionmanager.ErrAgentExited), apierr.KindConflict, "AGENT_EXITED"},
		{"agent not exited", fmt.Errorf("resume agent mer-1: %w", sessionmanager.ErrAgentNotExited), apierr.KindConflict, "AGENT_NOT_EXITED"},
		{"resume in progress", fmt.Errorf("resume agent mer-1: %w", sessionmanager.ErrResumeInProgress), apierr.KindConflict, "AGENT_RESUME_IN_PROGRESS"},
		{"provider resume failed", fmt.Errorf("resume agent mer-1: %w", ports.ErrChatResumeFailed), apierr.KindConflict, "CHAT_RESUME_FAILED"},
		{"provider usage limited", fmt.Errorf("resume agent mer-1: %w: %w", ports.ErrChatResumeFailed, ports.ErrChatUsageLimited), apierr.KindConflict, "CHAT_USAGE_LIMITED"},
		{"chat permission unsupported", fmt.Errorf("spawn: %w", ports.ErrChatPermissionModeUnsupported), apierr.KindInvalid, "CHAT_PERMISSION_MODE_UNSUPPORTED"},
		{"chat mode unsupported", fmt.Errorf("spawn: %w", ports.ErrChatUnsupported), apierr.KindConflict, "SESSION_MODE_UNSUPPORTED"},
		{"chat recovery inconclusive with deadline", fmt.Errorf("resume agent mer-1: resume chat: %w: persistent ACP host: %w",
			ports.ErrChatRecoveryInconclusive, fmt.Errorf("chat host ownership is inconclusive: %w", context.DeadlineExceeded)),
			apierr.KindConflict, "CHAT_RECOVERY_INCONCLUSIVE"},
		{"chat driver unavailable", fmt.Errorf("spawn: %w", ports.ErrChatDriverUnavailable), apierr.KindConflict, "CHAT_DRIVER_UNAVAILABLE"},
		{"chat driver incompatible", fmt.Errorf("spawn: %w", ports.ErrChatDriverIncompatible), apierr.KindConflict, "CHAT_DRIVER_INCOMPATIBLE"},
		{"chat auth required", fmt.Errorf("spawn: %w", ports.ErrChatAuthRequired), apierr.KindConflict, "CHAT_AUTH_REQUIRED"},
		{"chat agent too old", fmt.Errorf("spawn: %w: %w", ports.ErrChatDriverIncompatible,
			&ports.ChatAgentVersionError{Harness: domain.HarnessCopilot, Product: "GitHub Copilot CLI", Installed: "1.0.80", Minimum: "1.0.93"}),
			apierr.KindConflict, "CHAT_AGENT_UPDATE_REQUIRED"},
		{"agent auth required", fmt.Errorf("spawn: %w", ports.ErrAgentAuthRequired), apierr.KindConflict, "AGENT_AUTH_REQUIRED"},
		{"chat resume refused its login", &sessionmanager.RelaunchError{Step: "chat start", Err: fmt.Errorf(
			"resume agent mer-1: resume chat: %w: persistent ACP host: %w", ports.ErrChatDriverUnavailable, ports.ErrAgentAuthRequired)},
			apierr.KindConflict, "AGENT_AUTH_REQUIRED"},
		{"chat spawn refused its login", fmt.Errorf("spawn: %w: persistent ACP host: %w", ports.ErrChatDriverUnavailable, ports.ErrAgentAuthRequired),
			apierr.KindConflict, "CHAT_DRIVER_UNAVAILABLE"},
		{"interface notice not acknowledgeable", fmt.Errorf("acknowledge interface notice: %w", sessionmanager.ErrInterfaceTransitionNoticeNotAcknowledgeable), apierr.KindConflict, "INTERFACE_TRANSITION_NOTICE_NOT_ACKNOWLEDGEABLE"},
		{"provider history recovery unavailable", fmt.Errorf("recover interface: %w", sessionmanager.ErrInterfaceProviderHistoryRecoveryUnavailable), apierr.KindConflict, "PROVIDER_HISTORY_RECOVERY_UNAVAILABLE"},
		{"native conversation missing", fmt.Errorf("switch interface: %w", sessionmanager.ErrNativeConversationMissing), apierr.KindConflict, "NATIVE_SESSION_MISSING"},
		{"native conversation unverified", fmt.Errorf("switch interface: %w", sessionmanager.ErrNativeConversationUnverified), apierr.KindConflict, "NATIVE_SESSION_UNVERIFIED"},
		{"unsupported effort", fmt.Errorf("spawn: %w", ports.ErrUnsupportedEffort), apierr.KindInvalid, "UNSUPPORTED_EFFORT"},
		{"model capabilities unavailable", fmt.Errorf("spawn: %w", ports.ErrModelCapabilitiesUnavailable), apierr.KindInvalid, "MODEL_CAPABILITIES_UNAVAILABLE"},
		{"standing instructions unsupported on spawn", fmt.Errorf("spawn mer-1: %w: freebuff: %w", sessionmanager.ErrSpawnPromptDelivery, ports.ErrStandingInstructionsUnsupported),
			apierr.KindInvalid, "STANDING_INSTRUCTIONS_UNSUPPORTED"},
		{"standing instructions unsupported on restore", &sessionmanager.RelaunchError{Step: "launch command", Err: fmt.Errorf(
			"restore mer-1: restore command: freebuff: %w", ports.ErrStandingInstructionsUnsupported)},
			apierr.KindInvalid, "STANDING_INSTRUCTIONS_UNSUPPORTED"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			mapped := toAPIError(tc.err)
			var e *apierr.Error
			if !errors.As(mapped, &e) || e.Kind != tc.wantKind || e.Code != tc.wantCode {
				t.Fatalf("mapped = %v, want %s %s", mapped, tc.wantCode, e)
			}
			if strings.Contains(e.Message, "secret output") {
				t.Fatalf("mapped message leaked script output: %q", e.Message)
			}
			if tc.wantCode == ChatAgentUpdateRequiredCode && (e.Details["agent"] != "copilot" || e.Details["minimumVersion"] != "1.0.93" || e.Details["installedVersion"] != "1.0.80") {
				t.Fatalf("details = %v, want the agent and its versions", e.Details)
			}
		})
	}
}

// The launch probe checks whichever credential the agent launched with: the
// session's account, a project's gateway key or an exported API key. The
// message names none of them, so it never points at the wrong one.
func TestAgentAuthRequiredBlamesNoParticularCredential(t *testing.T) {
	const want = "The agent is installed but its credential was rejected"
	cases := []struct {
		name string
		err  error
	}{
		{"spawn", fmt.Errorf("spawn: %w", ports.ErrAgentAuthRequired)},
		{"relaunch", &sessionmanager.RelaunchError{Step: "chat start", Err: fmt.Errorf(
			"resume agent mer-1: resume chat: %w: persistent ACP host: %w", ports.ErrChatDriverUnavailable, ports.ErrAgentAuthRequired)}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var e *apierr.Error
			if !errors.As(toAPIError(tc.err), &e) || e.Code != "AGENT_AUTH_REQUIRED" || e.Message != want {
				t.Fatalf("mapped = %#v, want AGENT_AUTH_REQUIRED %q", e, want)
			}
		})
	}
}

// TestToSpawnAPIErrorMapsProjectNotARepo covers #8905: a registered project
// (or workspace root) whose .git was deleted surfaces a typed error naming the
// folder and how to recover, not git's raw exit 128.
func TestToSpawnAPIErrorMapsProjectNotARepo(t *testing.T) {
	raw := fmt.Errorf("spawn ws-1: %w: gitworktree: worktree list: %w", sessionmanager.ErrWorkspaceCreate, &ports.WorkspaceNotARepoError{
		Path: "/work/ws",
		Err:  errors.New("git -C /work/ws worktree list --porcelain: exit status 128: fatal: not a git repository (or any of the parent directories): .git"),
	})
	var e *apierr.Error
	if !errors.As(toSpawnAPIError(raw), &e) {
		t.Fatalf("mapped = %v, want *apierr.Error", toSpawnAPIError(raw))
	}
	if e.Kind != apierr.KindInvalid || e.Code != "PROJECT_NOT_A_REPO" {
		t.Fatalf("mapped = %v %s, want invalid PROJECT_NOT_A_REPO", e.Kind, e.Code)
	}
	if strings.Contains(e.Message, "exit status 128") {
		t.Fatalf("message leaked raw git failure: %q", e.Message)
	}
	if !strings.Contains(e.Message, "/work/ws") || !strings.Contains(e.Message, "git init") {
		t.Fatalf("message = %q, want folder and recovery guidance", e.Message)
	}
	if e.Details["path"] != "/work/ws" || e.Details["suggestedFix"] == "" {
		t.Fatalf("details = %v, want path and suggestedFix", e.Details)
	}
}

func TestMapSessionErrorDescribesResumeDeadline(t *testing.T) {
	err := mapSessionError(fmt.Errorf("initialize: %w: %w", ports.ErrChatResumeFailed, context.DeadlineExceeded))
	var mapped *apierr.Error
	if !errors.As(err, &mapped) || mapped.Code != "CHAT_RESUME_FAILED" || !strings.Contains(mapped.Message, "timed out") {
		t.Fatalf("mapSessionError() = %v, want CHAT_RESUME_FAILED describing the timeout", err)
	}
}

func TestToSpawnAPIErrorMapsSpawnStageSentinels(t *testing.T) {
	cases := []struct {
		name     string
		err      error
		wantKind apierr.Kind
		wantCode string
	}{
		{
			"workspace create",
			fmt.Errorf("spawn mer-1: %w: git worktree add failed", sessionmanager.ErrWorkspaceCreate),
			apierr.KindConflict,
			"WORKSPACE_CREATE_FAILED",
		},
		{
			"workspace provision",
			fmt.Errorf("spawn mer-1: %w: postCreate \"pnpm install\": exit 1", sessionmanager.ErrWorkspaceProvision),
			apierr.KindConflict,
			"WORKSPACE_PROVISION_FAILED",
		},
		{
			"runtime create",
			fmt.Errorf("spawn mer-1: %w: runtime: create session mer-1: context deadline exceeded", sessionmanager.ErrRuntimeCreate),
			apierr.KindInternal,
			"RUNTIME_CREATE_FAILED",
		},
		{
			"chat controller",
			fmt.Errorf("spawn mer-1: %w: app-server exited", sessionmanager.ErrChatController),
			apierr.KindConflict,
			"CHAT_CONTROLLER_FAILED",
		},
		{
			"spawn timeout",
			context.DeadlineExceeded,
			apierr.KindConflict,
			"SPAWN_TIMEOUT",
		},
		{
			"timeout wins over runtime stage",
			fmt.Errorf("spawn mer-1: %w: %w", sessionmanager.ErrRuntimeCreate, context.DeadlineExceeded),
			apierr.KindConflict,
			"SPAWN_TIMEOUT",
		},
		{
			"spawn cancelled",
			context.Canceled,
			apierr.KindConflict,
			"SPAWN_CANCELLED",
		},
		{
			"branch sentinel wins over workspace stage",
			fmt.Errorf("spawn mer-1: %w: %w", sessionmanager.ErrWorkspaceCreate, ports.ErrWorkspaceBranchNotFetched),
			apierr.KindInvalid,
			"BRANCH_NOT_FETCHED",
		},
		{
			"artifact output without a data dir",
			fmt.Errorf("spawn: %w", sessionmanager.ErrArtifactOutputUnavailable),
			apierr.KindInvalid,
			"ARTIFACT_OUTPUT_UNAVAILABLE",
		},
		{
			"unclassified fallback",
			errors.New("boom"),
			apierr.KindInternal,
			"SPAWN_INTERNAL",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			mapped := toSpawnAPIError(tc.err)
			var e *apierr.Error
			if !errors.As(mapped, &e) || e.Kind != tc.wantKind || e.Code != tc.wantCode {
				t.Fatalf("mapped = %v, want kind=%v code=%s", mapped, tc.wantKind, tc.wantCode)
			}
		})
	}
}

func TestSpawnEmitsTypedErrorCodeForRuntimeFailure(t *testing.T) {
	st := newFakeStore()
	st.projects["mer"] = domain.ProjectRecord{ID: "mer"}
	fc := &fakeCommander{
		spawnErr: fmt.Errorf("spawn mer-1: %w: runtime: create session mer-1: boom", sessionmanager.ErrRuntimeCreate),
	}
	ts := &fakeTelemetrySink{}
	svc := NewWithDeps(Deps{Manager: fc, Store: st, Telemetry: ts, Clock: func() time.Time { return time.Unix(1700000000, 0).UTC() }})

	_, _, _, err := svc.Spawn(context.Background(), ports.SpawnConfig{
		ProjectID: "mer",
		Kind:      domain.KindWorker,
		Harness:   domain.HarnessCodex,
	})
	if err == nil {
		t.Fatal("Spawn error = nil, want failure")
	}
	var apiError *apierr.Error
	if !errors.As(err, &apiError) || apiError.Code != "RUNTIME_CREATE_FAILED" {
		t.Fatalf("err = %v, want RUNTIME_CREATE_FAILED", err)
	}
	if len(ts.events) != 1 {
		t.Fatalf("telemetry events = %d, want 1", len(ts.events))
	}
	if got := ts.events[0].Payload["error_code"]; got != "RUNTIME_CREATE_FAILED" {
		t.Fatalf("event payload error_code = %#v, want RUNTIME_CREATE_FAILED", got)
	}
	if got := ts.events[0].Payload["error_kind"]; got != "internal" {
		t.Fatalf("event payload error_kind = %#v, want internal", got)
	}
}

func TestEmitSpawnFailedClassifiesRawStageSentinel(t *testing.T) {
	ts := &fakeTelemetrySink{}
	svc := NewWithDeps(Deps{
		Telemetry: ts,
		Clock:     func() time.Time { return time.Unix(1700000000, 0).UTC() },
	})

	raw := fmt.Errorf("spawn mer-1: %w: runtime: create session mer-1: boom", sessionmanager.ErrRuntimeCreate)
	svc.emitSpawnFailed(spawnFailure{
		projectID: "mer",
		kind:      domain.KindWorker,
		harness:   domain.HarnessCodex,
	}, raw, 42, 42)

	if len(ts.events) != 1 {
		t.Fatalf("telemetry events = %d, want 1", len(ts.events))
	}
	if got := ts.events[0].Payload["error_code"]; got != "RUNTIME_CREATE_FAILED" {
		t.Fatalf("event payload error_code = %#v, want RUNTIME_CREATE_FAILED", got)
	}
	if got := ts.events[0].Payload["error_kind"]; got != "internal" {
		t.Fatalf("event payload error_kind = %#v, want internal", got)
	}
}

func TestToSpawnAPIErrorIsIdempotentForMappedErrors(t *testing.T) {
	raw := fmt.Errorf("spawn mer-1: %w: runtime: create session mer-1: boom", sessionmanager.ErrRuntimeCreate)
	first := toSpawnAPIError(raw)
	second := toSpawnAPIError(first)

	var firstErr, secondErr *apierr.Error
	if !errors.As(first, &firstErr) || !errors.As(second, &secondErr) {
		t.Fatalf("mapped = %v / %v, want *apierr.Error", first, second)
	}
	if firstErr.Code != "RUNTIME_CREATE_FAILED" || secondErr.Code != "RUNTIME_CREATE_FAILED" {
		t.Fatalf("codes = %q / %q, want RUNTIME_CREATE_FAILED", firstErr.Code, secondErr.Code)
	}
}

func TestToAPIErrorDefaultsUnownedErrorsToHTTP(t *testing.T) {
	mapped := toAPIError(errors.New("pre-admission storage unavailable"))
	if got := ownership.OwnerOf(mapped); got != ownership.OwnerHTTP {
		t.Fatalf("OwnerOf(mapped) = %q, want %q", got, ownership.OwnerHTTP)
	}
}

func TestToAPIErrorPreservesMissingChatCapabilityRecoveryDetails(t *testing.T) {
	mapped := toAPIError(fmt.Errorf("spawn: %w", &ports.ChatCapabilityError{
		Harness:                domain.HarnessPi,
		Missing:                []ports.ChatCapability{ports.ChatCapabilityApprovals},
		AllowedPermissionModes: []ports.PermissionMode{ports.PermissionModeBypassPermissions},
	}))

	var apiError *apierr.Error
	if !errors.As(mapped, &apiError) {
		t.Fatalf("mapped = %v, want *apierr.Error", mapped)
	}
	if apiError.Code != "SESSION_MODE_UNSUPPORTED" {
		t.Fatalf("code = %q, want SESSION_MODE_UNSUPPORTED", apiError.Code)
	}
	missing, ok := apiError.Details["missingCapabilities"].([]string)
	if !ok || len(missing) != 1 || missing[0] != "approvals" {
		t.Fatalf("missingCapabilities = %#v, want [approvals]", apiError.Details["missingCapabilities"])
	}
	allowed, ok := apiError.Details["allowedApprovalModes"].([]string)
	if !ok || len(allowed) != 1 || allowed[0] != "bypass-permissions" {
		t.Fatalf("allowedApprovalModes = %#v, want [bypass-permissions]", apiError.Details["allowedApprovalModes"])
	}
}

// TestToAPIError_NotResumable asserts that ErrNotResumable (promptless worker
// with no adapter resume handle) maps to a Conflict with code SESSION_NOT_RESUMABLE.
func TestToAPIError_NotResumable(t *testing.T) {
	err := fmt.Errorf("restore mer-1: %w", sessionmanager.ErrNotResumable)
	mapped := toAPIError(err)
	var e *apierr.Error
	if !errors.As(mapped, &e) || e.Kind != apierr.KindConflict || e.Code != "SESSION_NOT_RESUMABLE" {
		t.Fatalf("mapped = %v, want Conflict SESSION_NOT_RESUMABLE", mapped)
	}
}

// A send to a chat session with no live controller (it stopped, or never
// started because provisioning failed) must answer the same 409
// CHAT_CONTROLLER_NOT_READY that steer-or-send gives, not a bare 500.
func TestSendWithoutChatControllerIsControllerNotReady(t *testing.T) {
	for _, sentinel := range []error{chatsvc.ErrNoController, chatsvc.ErrNotProvisioning} {
		svc := &Service{manager: &fakeCommander{sendErr: fmt.Errorf("send mer-1: %w", sentinel)}}
		for name, send := range map[string]func() error{
			"send": func() error { return svc.Send(context.Background(), "mer-1", "hello", nil) },
			"send with options": func() error {
				return svc.SendWithOptions(context.Background(), "mer-1", "hello", nil, ports.MessageDeliveryOptions{AuthoredByUser: true})
			},
		} {
			t.Run(sentinel.Error()+"/"+name, func(t *testing.T) {
				rec := httptest.NewRecorder()
				envelope.WriteError(rec, httptest.NewRequest(http.MethodPost, "/api/v1/sessions/mer-1/send", nil), send())
				var body envelope.APIError
				if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
					t.Fatal(err)
				}
				if rec.Code != http.StatusConflict || body.Code != "CHAT_CONTROLLER_NOT_READY" ||
					body.Message != "the agent controller for this session is not running" {
					t.Fatalf("status=%d body=%s, want 409 CHAT_CONTROLLER_NOT_READY", rec.Code, rec.Body)
				}
			})
		}
	}
}

func TestRestoreMapsManagerModeToServiceView(t *testing.T) {
	st := newFakeStore()
	rec := domain.SessionRecord{
		ID:        "mer-1",
		ProjectID: "mer",
		Kind:      domain.KindWorker,
		Harness:   domain.HarnessCodex,
		Activity:  domain.Activity{State: domain.ActivityIdle},
	}
	fc := &fakeCommander{
		restoreResult: sessionmanager.RestoreResult{
			Session: rec,
			Mode:    sessionmanager.RestoreModeSavedPrompt,
		},
	}
	svc := &Service{manager: fc, store: st}

	got, err := svc.Restore(context.Background(), "mer-1")
	if err != nil {
		t.Fatalf("Restore: %v", err)
	}
	if got.Session.ID != "mer-1" {
		t.Fatalf("session id = %q, want mer-1", got.Session.ID)
	}
	if got.Mode != RestoreModeViewSavedPrompt {
		t.Fatalf("mode = %q, want %q", got.Mode, RestoreModeViewSavedPrompt)
	}
}

func TestResumeAgentMapsManagerModeToServiceView(t *testing.T) {
	st := newFakeStore()
	rec := domain.SessionRecord{
		ID:        "mer-1",
		ProjectID: "mer",
		Kind:      domain.KindWorker,
		Harness:   domain.HarnessCodex,
		Activity:  domain.Activity{State: domain.ActivityIdle},
	}
	fc := &fakeCommander{
		restoreResult: sessionmanager.RestoreResult{
			Session: rec,
			Mode:    sessionmanager.RestoreModeNative,
		},
	}
	svc := &Service{manager: fc, store: st}

	got, err := svc.ResumeAgent(context.Background(), "mer-1")
	if err != nil {
		t.Fatalf("ResumeAgent: %v", err)
	}
	if got.Session.ID != "mer-1" || got.Mode != RestoreModeViewNative {
		t.Fatalf("resume outcome = %+v", got)
	}
}

func TestExitAgentPreservesSessionAndMapsExitedReadModel(t *testing.T) {
	st := newFakeStore()
	rec := domain.SessionRecord{
		ID:        "mer-1",
		ProjectID: "mer",
		Kind:      domain.KindWorker,
		Harness:   domain.HarnessCodex,
		Activity:  domain.Activity{State: domain.ActivityIdle},
	}
	fc := &fakeCommander{restoreResult: sessionmanager.RestoreResult{Session: rec}}
	svc := &Service{manager: fc, store: st}

	got, err := svc.ExitAgent(context.Background(), "mer-1")
	if err != nil {
		t.Fatalf("ExitAgent: %v", err)
	}
	if got.Session.ID != "mer-1" || got.Session.IsTerminated || got.Session.Activity.State != domain.ActivityExited {
		t.Fatalf("exit outcome = %+v", got)
	}
	if len(fc.exited) != 1 || fc.exited[0] != "mer-1" {
		t.Fatalf("exit calls = %v", fc.exited)
	}
}

func TestSpawnGenericOrchestratorReturnsExistingActiveSession(t *testing.T) {
	st := newFakeStore()
	st.projects["mer"] = domain.ProjectRecord{ID: "mer"}
	st.sessions["mer-orch"] = domain.SessionRecord{
		ID:        "mer-orch",
		ProjectID: "mer",
		Kind:      domain.KindOrchestrator,
		Harness:   domain.HarnessCodex,
	}
	fc := &fakeCommander{}
	svc := &Service{manager: fc, store: st}

	got, promptBytes, systemPromptBytes, err := svc.Spawn(context.Background(), ports.SpawnConfig{
		ProjectID:   "mer",
		Kind:        domain.KindOrchestrator,
		Harness:     domain.HarnessClaudeCode,
		Prompt:      "start another orchestrator",
		DisplayName: "duplicate",
	})
	if err != nil {
		t.Fatalf("Spawn: %v", err)
	}
	if got.ID != "mer-orch" {
		t.Fatalf("returned id = %q, want existing orchestrator mer-orch", got.ID)
	}
	if promptBytes != 0 || systemPromptBytes != 0 {
		t.Fatalf("prompt sizes = (%d, %d), want zero for reused session", promptBytes, systemPromptBytes)
	}
	if fc.spawned {
		t.Fatal("manager.Spawn must not be called when an active orchestrator already exists")
	}
}

// A scheduled orchestrator must never be falsely linked to an unrelated
// interactive orchestrator. It stays retryable until the active one exits.
func TestSpawnAutomationOrchestratorConflictsWithUnrelatedActiveSession(t *testing.T) {
	st := newFakeStore()
	st.projects["mer"] = domain.ProjectRecord{ID: "mer"}
	st.sessions["mer-orch"] = domain.SessionRecord{ID: "mer-orch", ProjectID: "mer", Kind: domain.KindOrchestrator}
	fc := &fakeCommander{}
	svc := &Service{manager: fc, store: st}
	runID := domain.AutomationRunID("run-1")

	_, _, _, err := svc.Spawn(context.Background(), ports.SpawnConfig{ProjectID: "mer", Kind: domain.KindOrchestrator, AutomationRunID: &runID})
	var apiError *apierr.Error
	if !errors.As(err, &apiError) || apiError.Kind != apierr.KindConflict || apiError.Code != "ORCHESTRATOR_ALREADY_ACTIVE" {
		t.Fatalf("Spawn error = %v, want ORCHESTRATOR_ALREADY_ACTIVE conflict", err)
	}
	if fc.spawned {
		t.Fatal("manager.Spawn must not run while another orchestrator is active")
	}
}

func TestSpawnGenericOrchestratorAllowsReplacementAfterTermination(t *testing.T) {
	st := newFakeStore()
	st.projects["mer"] = domain.ProjectRecord{ID: "mer"}
	st.sessions["mer-old"] = domain.SessionRecord{
		ID:           "mer-old",
		ProjectID:    "mer",
		Kind:         domain.KindOrchestrator,
		IsTerminated: true,
	}
	fc := &fakeCommander{spawnRecord: domain.SessionRecord{
		ID:        "mer-new",
		ProjectID: "mer",
		Kind:      domain.KindOrchestrator,
		Harness:   domain.HarnessClaudeCode,
	}}
	svc := &Service{manager: fc, store: st}
	cfg := ports.SpawnConfig{
		ProjectID:   "mer",
		Kind:        domain.KindOrchestrator,
		Harness:     domain.HarnessClaudeCode,
		Branch:      "feature/orchestrator",
		Prompt:      "coordinate this project",
		DisplayName: "coordinator",
	}

	got, _, _, err := svc.Spawn(context.Background(), cfg)
	if err != nil {
		t.Fatalf("Spawn: %v", err)
	}
	if got.ID != "mer-new" {
		t.Fatalf("returned id = %q, want replacement mer-new", got.ID)
	}
	if fc.spawnCalls != 1 {
		t.Fatalf("manager.Spawn calls = %d, want 1", fc.spawnCalls)
	}
	if fc.spawnedCfg.ProjectID != cfg.ProjectID ||
		fc.spawnedCfg.Kind != cfg.Kind ||
		fc.spawnedCfg.Harness != cfg.Harness ||
		fc.spawnedCfg.Branch != cfg.Branch ||
		fc.spawnedCfg.Prompt != cfg.Prompt ||
		fc.spawnedCfg.DisplayName != cfg.DisplayName {
		t.Fatalf("spawn config = %#v, want request config %#v", fc.spawnedCfg, cfg)
	}
}

func TestSpawnGenericWorkerUnaffectedByActiveOrchestrator(t *testing.T) {
	st := newFakeStore()
	st.projects["mer"] = domain.ProjectRecord{ID: "mer"}
	st.sessions["mer-orch"] = domain.SessionRecord{
		ID:        "mer-orch",
		ProjectID: "mer",
		Kind:      domain.KindOrchestrator,
	}
	fc := &fakeCommander{spawnRecord: domain.SessionRecord{
		ID:        "mer-worker",
		ProjectID: "mer",
		Kind:      domain.KindWorker,
	}}
	svc := &Service{manager: fc, store: st}

	got, _, _, err := svc.Spawn(context.Background(), ports.SpawnConfig{ProjectID: "mer", Kind: domain.KindWorker})
	if err != nil {
		t.Fatalf("Spawn: %v", err)
	}
	if got.ID != "mer-worker" || fc.spawnCalls != 1 {
		t.Fatalf("worker spawn = %#v, manager.Spawn calls = %d", got, fc.spawnCalls)
	}
}

func TestSpawnGenericOrchestratorSerializesConcurrentRequests(t *testing.T) {
	st := newFakeStore()
	st.projects["mer"] = domain.ProjectRecord{ID: "mer"}
	fc := &fakeCommander{}
	fc.spawnFunc = func(cfg ports.SpawnConfig) domain.SessionRecord {
		rec := domain.SessionRecord{
			ID:        "mer-orch",
			ProjectID: cfg.ProjectID,
			Kind:      domain.KindOrchestrator,
			Harness:   cfg.Harness,
		}
		st.sessions[rec.ID] = rec
		return rec
	}
	svc := &Service{manager: fc, store: st}
	cfg := ports.SpawnConfig{ProjectID: "mer", Kind: domain.KindOrchestrator, Harness: domain.HarnessCodex}

	start := make(chan struct{})
	results := make(chan domain.Session, 2)
	errs := make(chan error, 2)
	var wg sync.WaitGroup
	for i := 0; i < 2; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			session, _, _, err := svc.Spawn(context.Background(), cfg)
			results <- session
			errs <- err
		}()
	}
	close(start)
	wg.Wait()
	close(results)
	close(errs)

	for err := range errs {
		if err != nil {
			t.Fatalf("concurrent Spawn: %v", err)
		}
	}
	for session := range results {
		if session.ID != "mer-orch" {
			t.Fatalf("returned id = %q, want mer-orch", session.ID)
		}
	}
	if fc.spawnCalls != 1 {
		t.Fatalf("manager.Spawn calls = %d, want 1", fc.spawnCalls)
	}
	if len(st.sessions) != 1 {
		t.Fatalf("session count = %d, want 1", len(st.sessions))
	}
}

// TestSpawnOrchestratorNoCleanReturnsExistingWhenActiveExists is the RED test
// for the idempotency fix: when an active orchestrator already exists and
// clean=false, SpawnOrchestrator must return that orchestrator without minting
// a second one. Before the fix this test fails because a duplicate is spawned.
func TestSpawnOrchestratorNoCleanReturnsExistingWhenActiveExists(t *testing.T) {
	st := newFakeStore()
	st.projects["mer"] = domain.ProjectRecord{ID: "mer"}
	// Pre-load an active orchestrator.
	st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", ProjectID: "mer", Kind: domain.KindOrchestrator}

	fc := &fakeCommander{}
	svc := &Service{manager: fc, store: st}

	got, err := svc.SpawnOrchestrator(context.Background(), "mer", false, "", "")
	if err != nil {
		t.Fatalf("SpawnOrchestrator: %v", err)
	}
	// Must return the existing orchestrator, not a newly minted one.
	if got.ID != "mer-1" {
		t.Fatalf("returned id = %q, want existing orchestrator mer-1", got.ID)
	}
	// Must NOT have called manager.Spawn (no duplicate created).
	if fc.spawned {
		t.Fatal("manager.Spawn must NOT be called when an active orchestrator already exists")
	}
	// Must NOT have killed anything.
	if len(fc.killed) != 0 {
		t.Fatalf("no kills expected with clean=false, got %v", fc.killed)
	}
	// Exactly one session in the store (no duplicate).
	if len(st.sessions) != 1 {
		t.Fatalf("session count = %d, want 1 (no duplicate)", len(st.sessions))
	}
}

// TestSpawnOrchestratorNoCleanSpawnsWhenNoneExists: clean=false spawns a new
// orchestrator when no active one exists for the project.
func TestSpawnOrchestratorNoCleanSpawnsWhenNoneExists(t *testing.T) {
	st := newFakeStore()
	st.projects["mer"] = domain.ProjectRecord{ID: "mer"}
	// No active orchestrator present.

	fc := &fakeCommander{}
	svc := &Service{manager: fc, store: st}

	got, err := svc.SpawnOrchestrator(context.Background(), "mer", false, "", "")
	if err != nil {
		t.Fatalf("SpawnOrchestrator: %v", err)
	}
	if !fc.spawned {
		t.Fatal("manager.Spawn must be called when no active orchestrator exists")
	}
	if len(fc.killed) != 0 {
		t.Fatalf("no kills expected with clean=false, got %v", fc.killed)
	}
	if got.ID == "" {
		t.Fatal("returned session must have an id")
	}
}

func TestSpawnOrchestratorVerifiesReplacementHarness(t *testing.T) {
	st := newFakeStore()
	st.projects["mer"] = domain.ProjectRecord{
		ID:     "mer",
		Config: domain.ProjectConfig{Orchestrator: domain.RoleOverride{Harness: domain.HarnessCodex}},
	}
	fc := &fakeCommander{
		spawnRecord: domain.SessionRecord{
			ID:        "mer-9",
			ProjectID: "mer",
			Kind:      domain.KindOrchestrator,
			Harness:   domain.HarnessClaudeCode,
			Metadata:  domain.SessionMetadata{Branch: "ao/mer-orchestrator"},
		},
	}
	svc := &Service{manager: fc, store: st}

	_, err := svc.SpawnOrchestrator(context.Background(), "mer", false, "", "")
	if err == nil || !strings.Contains(err.Error(), `uses harness "claude-code", want "codex"`) {
		t.Fatalf("SpawnOrchestrator err = %v, want harness verification failure", err)
	}
}

func TestDelegateTaskPassesAttachmentsToSpawnConfig(t *testing.T) {
	st := newFakeStore()
	st.projects["mer"] = domain.ProjectRecord{ID: "mer"}
	fc := &fakeCommander{}
	svc := NewWithDeps(Deps{Manager: fc, Store: st})
	// This test only inspects the worker spawn. Keep asynchronous title
	// refinement from issuing a second Spawn against the recording fake.
	svc.runBackground = func(func()) {}

	_, err := svc.DelegateTask(context.Background(), DelegateTaskInput{
		ProjectID:      "mer",
		Brief:          "Use the attached image.",
		RequestedAgent: domain.HarnessCodex,
		Attachments: []ports.SpawnAttachment{
			{Ext: ".png", Data: []byte{1, 2, 3}},
		},
	})
	if err != nil {
		t.Fatalf("DelegateTask: %v", err)
	}
	if !fc.spawned {
		t.Fatal("DelegateTask did not call Spawn")
	}
	if fc.spawnedCfg.ProjectID != "mer" || fc.spawnedCfg.Kind != domain.KindWorker {
		t.Fatalf("spawned cfg identity = %#v", fc.spawnedCfg)
	}
	if fc.spawnedCfg.Harness != domain.HarnessCodex || fc.spawnedCfg.Prompt != "Use the attached image." {
		t.Fatalf("spawned cfg fields = %#v", fc.spawnedCfg)
	}
	if len(fc.spawnedCfg.Attachments) != 1 {
		t.Fatalf("attachments = %#v, want one", fc.spawnedCfg.Attachments)
	}
	if got := fc.spawnedCfg.Attachments[0]; got.Ext != ".png" || string(got.Data) != "\x01\x02\x03" {
		t.Fatalf("attachment = %#v, want decoded png", got)
	}
}

type fakePRClaimer struct {
	out        errorFreeClaimOutcome
	err        error
	gotPR      domain.PullRequest
	gotMode    ports.ReviewWriteMode
	gotThreads []domain.PullRequestReviewThread
	called     bool
}

type errorFreeClaimOutcome struct {
	ports.ClaimOutcome
}

func (f *fakePRClaimer) ClaimPR(_ context.Context, pr domain.PullRequest, _ []domain.PullRequestCheck, _ []domain.PullRequestReview, threads []domain.PullRequestReviewThread, _ []domain.PullRequestComment, mode ports.ReviewWriteMode, _ bool) (ports.ClaimOutcome, error) {
	f.gotPR = pr
	f.gotMode = mode
	f.gotThreads = threads
	f.called = true
	return f.out.ClaimOutcome, f.err
}

type fakeSCM struct {
	obs       ports.SCMObservation
	review    ports.SCMReviewObservation
	fetchErr  error
	reviewErr error
}

func TestClaimRowsFromSCMSnapshotsSessionReviewPolicy(t *testing.T) {
	now := time.Date(2026, 8, 8, 12, 0, 0, 0, time.UTC)
	obs := ports.SCMObservation{
		PR: ports.SCMPRObservation{URL: "https://github.com/acme/repo/pull/7", Number: 7},
		Review: ports.SCMReviewObservation{
			Reviews: []ports.SCMReviewSummaryObservation{{ID: "r1", State: string(domain.ReviewChangesRequest), Body: "review body"}},
			Threads: []ports.SCMReviewThreadObservation{{ID: "t1", IsBot: true, Comments: []ports.SCMReviewCommentObservation{{ID: "c1", Author: "human", IsBot: false, Body: "inline comment"}}}},
		},
	}
	for _, autoInject := range []bool{false, true} {
		t.Run(fmt.Sprintf("auto_inject_%t", autoInject), func(t *testing.T) {
			_, _, reviews, _, comments := claimRowsFromSCM("mer-1", obs, ports.ReviewWriteReplace, now, domain.SessionRecord{AutoInjectReview: autoInject})
			if len(reviews) != 1 || reviews[0].AutoInjectReview != autoInject {
				t.Fatalf("reviews = %+v, want policy %t", reviews, autoInject)
			}
			if len(comments) != 1 || comments[0].AutoInjectReview != autoInject {
				t.Fatalf("comments = %+v, want policy %t", comments, autoInject)
			}
			if comments[0].IsBot {
				t.Fatalf("human comment in bot-started thread was persisted as bot-authored: %+v", comments[0])
			}
		})
	}
}

func (f fakeSCM) ParseRepository(remote string) (ports.SCMRepo, bool) {
	host, owner, repo, err := repoFromURL(remote)
	if err != nil {
		return ports.SCMRepo{}, false
	}
	return ports.SCMRepo{Provider: providerKey(host), Host: host, Owner: owner, Name: repo, Repo: owner + "/" + repo}, true
}

func (f fakeSCM) FetchPullRequests(_ context.Context, refs []ports.SCMPRRef) ([]ports.SCMObservation, error) {
	if f.fetchErr != nil {
		return nil, f.fetchErr
	}
	out := make([]ports.SCMObservation, len(refs))
	if !f.obs.Fetched && f.obs.PR.URL == "" && f.obs.PR.Number == 0 {
		for i := range out {
			out[i].Error = ports.ErrSCMNotFound
		}
		return out, nil
	}
	for i := range out {
		out[i] = f.obs
	}
	return out, nil
}

func (f fakeSCM) FetchReviewThreads(context.Context, ports.SCMPRRef) (ports.SCMReviewObservation, error) {
	return f.review, f.reviewErr
}

func TestClaimPRRejectsScratchProject(t *testing.T) {
	st := newFakeStore()
	st.sessions["scratch-1"] = domain.SessionRecord{
		ID:        "scratch-1",
		ProjectID: "scratch",
		Kind:      domain.KindWorker,
		Metadata:  domain.SessionMetadata{WorkspacePath: "/ws/scratch-1"},
	}
	st.projects["scratch"] = domain.ProjectRecord{ID: "scratch", Kind: domain.ProjectKindScratch}
	svc := NewWithDeps(Deps{
		Store:     st,
		PRClaimer: &fakePRClaimer{},
		SCM: fakeSCM{
			obs: ports.SCMObservation{
				Fetched:  true,
				Provider: "github",
				Host:     "github.com",
				Repo:     "acme/repo",
				PR:       ports.SCMPRObservation{URL: "https://github.com/acme/repo/pull/7", Number: 7},
			},
		},
	})

	for _, ref := range []string{"https://github.com/acme/repo/pull/7", "7"} {
		t.Run(ref, func(t *testing.T) {
			_, err := svc.ClaimPR(context.Background(), "scratch-1", ref, ClaimPROptions{})
			if !errors.Is(err, ErrSessionNotClaimable) {
				t.Fatalf("ClaimPR scratch err = %v, want ErrSessionNotClaimable", err)
			}
		})
	}
}

func TestClaimPRMapsObserverAndStoreErrors(t *testing.T) {
	st := newFakeStore()
	now := time.Date(2026, 6, 4, 12, 0, 0, 0, time.UTC)
	st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", ProjectID: "mer", Kind: domain.KindWorker, Metadata: domain.SessionMetadata{WorkspacePath: "/ws"}}
	st.projects["mer"] = domain.ProjectRecord{ID: "mer", RepoOriginURL: "https://github.com/acme/repo"}

	cases := []struct {
		name string
		svc  *Service
		want error
	}{
		{"missing scm", NewWithDeps(Deps{Store: st}), ErrSCMUnavailable},
		{"not found error", NewWithDeps(Deps{Store: st, PRClaimer: &fakePRClaimer{}, SCM: fakeSCM{fetchErr: ports.ErrSCMNotFound}}), ErrPRNotFound},
		{"not found placeholder", NewWithDeps(Deps{Store: st, PRClaimer: &fakePRClaimer{}, SCM: fakeSCM{}}), ErrPRNotFound},
		{"closed", NewWithDeps(Deps{Store: st, PRClaimer: &fakePRClaimer{}, SCM: fakeSCM{obs: ports.SCMObservation{Fetched: true, Provider: "github", Host: "github.com", Repo: "acme/repo", PR: ports.SCMPRObservation{URL: "https://github.com/acme/repo/pull/7", Number: 7, Closed: true}}}}), ErrPRNotOpen},
		{"merged", NewWithDeps(Deps{Store: st, PRClaimer: &fakePRClaimer{}, SCM: fakeSCM{obs: ports.SCMObservation{Fetched: true, Provider: "github", Host: "github.com", Repo: "acme/repo", PR: ports.SCMPRObservation{URL: "https://github.com/acme/repo/pull/7", Number: 7, Merged: true}}}}), ErrPRNotOpen},
		{"draft merged", NewWithDeps(Deps{Store: st, PRClaimer: &fakePRClaimer{}, SCM: fakeSCM{obs: ports.SCMObservation{Fetched: true, Provider: "github", Host: "github.com", Repo: "acme/repo", PR: ports.SCMPRObservation{URL: "https://github.com/acme/repo/pull/7", Number: 7, Draft: true, Merged: true}}}}), ErrPRNotOpen},
		{"draft closed", NewWithDeps(Deps{Store: st, PRClaimer: &fakePRClaimer{}, SCM: fakeSCM{obs: ports.SCMObservation{Fetched: true, Provider: "github", Host: "github.com", Repo: "acme/repo", PR: ports.SCMPRObservation{URL: "https://github.com/acme/repo/pull/7", Number: 7, Draft: true, Closed: true}}}}), ErrPRNotOpen},
		{"active owner", NewWithDeps(Deps{Store: st, PRClaimer: &fakePRClaimer{err: ports.PRClaimedByActiveSessionError{Owner: "mer-2"}}, SCM: fakeSCM{obs: ports.SCMObservation{Fetched: true, Provider: "github", Host: "github.com", Repo: "acme/repo", PR: ports.SCMPRObservation{URL: "https://github.com/acme/repo/pull/7", Number: 7}}}}), ports.ErrPRClaimedByActiveSession},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := tc.svc.ClaimPR(context.Background(), "mer-1", "7", ClaimPROptions{AllowTakeover: false})
			if !errors.Is(err, tc.want) {
				t.Fatalf("err=%v, want %v", err, tc.want)
			}
		})
	}

	st.pr["mer-1"] = domain.PRFacts{URL: "https://github.com/acme/repo/pull/7", Number: 7, CI: domain.CIPassing, UpdatedAt: now}
	svc := NewWithDeps(Deps{Store: st, PRClaimer: &fakePRClaimer{out: errorFreeClaimOutcome{ports.ClaimOutcome{PreviousOwner: "mer-2"}}}, SCM: fakeSCM{obs: ports.SCMObservation{Fetched: true, Provider: "github", Host: "github.com", Repo: "acme/repo", PR: ports.SCMPRObservation{URL: "https://github.com/acme/repo/pull/7", Number: 7}}}})
	res, err := svc.ClaimPR(context.Background(), "mer-1", "7", ClaimPROptions{AllowTakeover: true})
	if err != nil {
		t.Fatal(err)
	}
	if len(res.TakenOverFrom) != 1 || res.TakenOverFrom[0] != "mer-2" || len(res.PRs) != 1 || res.PRs[0].URL == "" {
		t.Fatalf("claim result = %+v", res)
	}
}

// TestClaimPRAllowsDraftPR pins the fix for #4171: a draft PR is open work and
// must be claimable, with the draft fact carried onto the persisted PR row and
// the returned read model rather than being rejected as PR_NOT_OPEN.
func TestClaimPRAllowsDraftPR(t *testing.T) {
	st := newFakeStore()
	now := time.Date(2026, 8, 20, 12, 0, 0, 0, time.UTC)
	st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", ProjectID: "mer", Kind: domain.KindWorker, Metadata: domain.SessionMetadata{WorkspacePath: "/ws"}}
	st.projects["mer"] = domain.ProjectRecord{ID: "mer", RepoOriginURL: "https://github.com/acme/repo"}
	// Stands in for the row the claimer would have written.
	st.pr["mer-1"] = domain.PRFacts{URL: "https://github.com/acme/repo/pull/7", Number: 7, Draft: true, CI: domain.CIPending, UpdatedAt: now}

	claimer := &fakePRClaimer{out: errorFreeClaimOutcome{ports.ClaimOutcome{}}}
	svc := NewWithDeps(Deps{
		Store:     st,
		PRClaimer: claimer,
		SCM: fakeSCM{obs: ports.SCMObservation{
			Fetched:  true,
			Provider: "github",
			Host:     "github.com",
			Repo:     "acme/repo",
			PR:       ports.SCMPRObservation{URL: "https://github.com/acme/repo/pull/7", Number: 7, Draft: true},
		}},
	})

	res, err := svc.ClaimPR(context.Background(), "mer-1", "7", ClaimPROptions{})
	if err != nil {
		t.Fatalf("claim draft PR: %v", err)
	}
	if !claimer.called {
		t.Fatal("ClaimPR was not called for a draft PR")
	}
	if !claimer.gotPR.Draft || claimer.gotPR.Merged || claimer.gotPR.Closed {
		t.Fatalf("persisted PR = %+v, want draft preserved and not merged/closed", claimer.gotPR)
	}
	if len(res.PRs) != 1 || res.PRs[0].URL != "https://github.com/acme/repo/pull/7" || !res.PRs[0].Draft {
		t.Fatalf("claim result = %+v, want the draft PR", res.PRs)
	}
}

type fakeOutputTypeReconciler struct {
	reconciled []domain.SessionID
	err        error
}

func (f *fakeOutputTypeReconciler) ReconcileSessionOutputType(_ context.Context, id domain.SessionID) error {
	f.reconciled = append(f.reconciled, id)
	return f.err
}

// A session that already produced artifacts must flip to pr OutputType as
// soon as a PR is claimed, not on the next artifact-output poll tick — the
// same immediacy claiming a PR always had before OutputType was persisted.
func TestClaimPRReconcilesOutputTypeImmediately(t *testing.T) {
	st := newFakeStore()
	st.sessions["mer-1"] = domain.SessionRecord{
		ID: "mer-1", ProjectID: "mer", Kind: domain.KindWorker,
		Metadata:   domain.SessionMetadata{WorkspacePath: "/ws"},
		OutputType: domain.SessionOutputArtifact,
	}
	st.projects["mer"] = domain.ProjectRecord{ID: "mer", RepoOriginURL: "https://github.com/acme/repo"}
	st.pr["mer-1"] = domain.PRFacts{URL: "https://github.com/acme/repo/pull/7", Number: 7, CI: domain.CIPending}

	reconciler := &fakeOutputTypeReconciler{}
	svc := NewWithDeps(Deps{
		Store:     st,
		PRClaimer: &fakePRClaimer{out: errorFreeClaimOutcome{ports.ClaimOutcome{}}},
		SCM: fakeSCM{obs: ports.SCMObservation{
			Fetched: true, Provider: "github", Host: "github.com", Repo: "acme/repo",
			PR: ports.SCMPRObservation{URL: "https://github.com/acme/repo/pull/7", Number: 7},
		}},
		OutputTypeReconciler: reconciler,
	})

	if _, err := svc.ClaimPR(context.Background(), "mer-1", "7", ClaimPROptions{}); err != nil {
		t.Fatalf("claim PR: %v", err)
	}
	if len(reconciler.reconciled) != 1 || reconciler.reconciled[0] != "mer-1" {
		t.Fatalf("reconciled = %v, want [mer-1]", reconciler.reconciled)
	}
}

// TestGetBackfillsEmptyArtifactDirOnRead covers the review-flagged gap: a
// session row created before artifact_dir existed carries it as ” (the
// migration's default), even though session_manager always prompts the
// agent to write into the deterministic dataDir/artifacts/<id> path. Get
// must fall back to that derived path immediately, rather than showing no
// artifacts (and a broken preview root) until the artifact poller's next
// tick persists the backfill.
func TestGetBackfillsEmptyArtifactDirOnRead(t *testing.T) {
	dataDir := t.TempDir()
	artifactDir := filepath.Join(dataDir, "artifacts", "mer-1")
	if err := os.MkdirAll(artifactDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(artifactDir, "report.html"), []byte("<html></html>"), 0o644); err != nil {
		t.Fatal(err)
	}

	st := newFakeStore()
	st.sessions["mer-1"] = domain.SessionRecord{
		ID: "mer-1", ProjectID: "mer", Kind: domain.KindWorker,
		Metadata: domain.SessionMetadata{WorkspacePath: "/ws", ArtifactDir: ""},
	}

	got, err := (&Service{store: st, dataDir: dataDir}).Get(context.Background(), "mer-1")
	if err != nil {
		t.Fatal(err)
	}
	if got.Metadata.ArtifactDir != artifactDir {
		t.Fatalf("ArtifactDir = %q, want backfilled %q", got.Metadata.ArtifactDir, artifactDir)
	}
	if len(got.ArtifactFiles) != 1 || got.ArtifactFiles[0].Name != "report.html" {
		t.Fatalf("ArtifactFiles = %+v, want [report.html]", got.ArtifactFiles)
	}
	if got.OutputType != domain.SessionOutputArtifact {
		t.Fatalf("OutputType = %q, want %q reflected in this same response, not just a future one", got.OutputType, domain.SessionOutputArtifact)
	}
}

// TestGetBackfillsArtifactDirAndReconcilesEvenForTerminatedSessions is the
// review regression for a gap in the read-triggered backfill above: the
// artifact-output poller (observe/artifacts.Observer) explicitly skips
// terminated sessions, so a terminated legacy row (ArtifactDir == "" from
// before that column existed) could never get its durable OutputType
// repaired through the poller alone, leaving its real artifact files hidden
// from anything that filters on OutputType. Get must trigger the durable
// reconcile unconditionally of IsTerminated.
func TestGetBackfillsArtifactDirAndReconcilesEvenForTerminatedSessions(t *testing.T) {
	dataDir := t.TempDir()
	artifactDir := filepath.Join(dataDir, "artifacts", "mer-1")
	if err := os.MkdirAll(artifactDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(artifactDir, "report.html"), []byte("<html></html>"), 0o644); err != nil {
		t.Fatal(err)
	}

	st := newFakeStore()
	st.sessions["mer-1"] = domain.SessionRecord{
		ID: "mer-1", ProjectID: "mer", Kind: domain.KindWorker,
		IsTerminated: true,
		Metadata:     domain.SessionMetadata{WorkspacePath: "/ws", ArtifactDir: ""},
	}

	reconciler := &fakeOutputTypeReconciler{}
	svc := NewWithDeps(Deps{Store: st, DataDir: dataDir, OutputTypeReconciler: reconciler})

	got, err := svc.Get(context.Background(), "mer-1")
	if err != nil {
		t.Fatal(err)
	}
	if got.Metadata.ArtifactDir != artifactDir {
		t.Fatalf("ArtifactDir = %q, want backfilled %q even though the session is terminated", got.Metadata.ArtifactDir, artifactDir)
	}
	if got.OutputType != domain.SessionOutputArtifact {
		t.Fatalf("OutputType = %q, want %q", got.OutputType, domain.SessionOutputArtifact)
	}
	if len(reconciler.reconciled) != 1 || reconciler.reconciled[0] != "mer-1" {
		t.Fatalf("reconciled = %v, want the durable reconcile triggered for the terminated session too", reconciler.reconciled)
	}
}

// A terminated session whose agent wrote an artifact before any reconcile ran
// keeps a persisted ArtifactDir but a stale OutputType of none, and the
// artifact poller skips terminated sessions. Get must repair it durably.
func TestGetReconcilesTerminatedSessionWithPersistedDirAndUnreconciledArtifact(t *testing.T) {
	dataDir := t.TempDir()
	artifactDir := filepath.Join(dataDir, "artifacts", "mer-1")
	if err := os.MkdirAll(artifactDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(artifactDir, "notes.md"), []byte("# notes"), 0o644); err != nil {
		t.Fatal(err)
	}

	st := newFakeStore()
	st.sessions["mer-1"] = domain.SessionRecord{
		ID: "mer-1", ProjectID: "mer", Kind: domain.KindWorker,
		IsTerminated: true,
		OutputType:   domain.SessionOutputNone,
		Metadata:     domain.SessionMetadata{WorkspacePath: "/ws", ArtifactDir: artifactDir},
	}

	reconciler := &fakeOutputTypeReconciler{}
	svc := NewWithDeps(Deps{Store: st, DataDir: dataDir, OutputTypeReconciler: reconciler})

	got, err := svc.Get(context.Background(), "mer-1")
	if err != nil {
		t.Fatal(err)
	}
	if got.OutputType != domain.SessionOutputArtifact {
		t.Fatalf("OutputType = %q, want %q", got.OutputType, domain.SessionOutputArtifact)
	}
	if len(reconciler.reconciled) != 1 || reconciler.reconciled[0] != "mer-1" {
		t.Fatalf("reconciled = %v, want the durable reconcile triggered on read", reconciler.reconciled)
	}
}

func TestGetToleratesUnwalkableArtifactRoot(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("chmod permissions are not enforced on Windows")
	}
	dataDir := t.TempDir()
	artifactDir := filepath.Join(dataDir, "artifacts", "mer-1")
	if err := os.MkdirAll(artifactDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(artifactDir, 0); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(artifactDir, 0o755) })

	st := newFakeStore()
	st.sessions["mer-1"] = domain.SessionRecord{
		ID: "mer-1", ProjectID: "mer", Kind: domain.KindWorker,
		Metadata: domain.SessionMetadata{WorkspacePath: "/ws", ArtifactDir: artifactDir},
	}
	svc := NewWithDeps(Deps{Store: st, DataDir: dataDir})

	got, err := svc.Get(context.Background(), "mer-1")
	if err != nil {
		t.Fatalf("Get failed on an unwalkable artifact root: %v", err)
	}
	if len(got.ArtifactFiles) != 0 {
		t.Fatalf("ArtifactFiles = %+v, want empty", got.ArtifactFiles)
	}
}

func TestGetDoesNotReconcileWhenPersistedOutputTypeAlreadyHasArtifact(t *testing.T) {
	dataDir := t.TempDir()
	artifactDir := filepath.Join(dataDir, "artifacts", "mer-1")
	if err := os.MkdirAll(artifactDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(artifactDir, "notes.md"), []byte("# notes"), 0o644); err != nil {
		t.Fatal(err)
	}

	st := newFakeStore()
	st.sessions["mer-1"] = domain.SessionRecord{
		ID: "mer-1", ProjectID: "mer", Kind: domain.KindWorker,
		OutputType: domain.SessionOutputArtifact,
		Metadata:   domain.SessionMetadata{WorkspacePath: "/ws", ArtifactDir: artifactDir},
	}

	reconciler := &fakeOutputTypeReconciler{}
	svc := NewWithDeps(Deps{Store: st, DataDir: dataDir, OutputTypeReconciler: reconciler})
	if _, err := svc.Get(context.Background(), "mer-1"); err != nil {
		t.Fatal(err)
	}
	if len(reconciler.reconciled) != 0 {
		t.Fatalf("reconciled = %v, want none for an already-reconciled session", reconciler.reconciled)
	}
}

// A reconcile failure must not fail an otherwise-successful claim: the
// artifact-output poller still corrects OutputType on its next tick.
func TestClaimPRSucceedsWhenOutputTypeReconcileFails(t *testing.T) {
	st := newFakeStore()
	st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", ProjectID: "mer", Kind: domain.KindWorker, Metadata: domain.SessionMetadata{WorkspacePath: "/ws"}}
	st.projects["mer"] = domain.ProjectRecord{ID: "mer", RepoOriginURL: "https://github.com/acme/repo"}
	st.pr["mer-1"] = domain.PRFacts{URL: "https://github.com/acme/repo/pull/7", Number: 7, CI: domain.CIPending}

	svc := NewWithDeps(Deps{
		Store:     st,
		PRClaimer: &fakePRClaimer{out: errorFreeClaimOutcome{ports.ClaimOutcome{}}},
		SCM: fakeSCM{obs: ports.SCMObservation{
			Fetched: true, Provider: "github", Host: "github.com", Repo: "acme/repo",
			PR: ports.SCMPRObservation{URL: "https://github.com/acme/repo/pull/7", Number: 7},
		}},
		OutputTypeReconciler: &fakeOutputTypeReconciler{err: errors.New("boom")},
	})

	if _, err := svc.ClaimPR(context.Background(), "mer-1", "7", ClaimPROptions{}); err != nil {
		t.Fatalf("claim PR should succeed despite reconcile failure: %v", err)
	}
}

func TestClaimPRGitLabMR(t *testing.T) {
	st := newFakeStore()
	st.sessions["gl-1"] = domain.SessionRecord{ID: "gl-1", ProjectID: "gl", Kind: domain.KindWorker, Metadata: domain.SessionMetadata{WorkspacePath: "/ws"}}
	st.projects["gl"] = domain.ProjectRecord{ID: "gl", RepoOriginURL: "https://gitlab.com/castai/ctxd"}
	st.pr["gl-1"] = domain.PRFacts{URL: "https://gitlab.com/castai/ctxd/-/merge_requests/9", Number: 9, CI: domain.CIPassing, UpdatedAt: time.Date(2026, 6, 4, 12, 0, 0, 0, time.UTC)}

	obs := ports.SCMObservation{
		Fetched:  true,
		Provider: "gitlab",
		Host:     "gitlab.com",
		Repo:     "castai/ctxd",
		PR:       ports.SCMPRObservation{URL: "https://gitlab.com/castai/ctxd/-/merge_requests/9", Number: 9},
	}
	svc := NewWithDeps(Deps{Store: st, PRClaimer: &fakePRClaimer{out: errorFreeClaimOutcome{ports.ClaimOutcome{}}}, SCM: fakeSCM{obs: obs}})
	res, err := svc.ClaimPR(context.Background(), "gl-1", "https://gitlab.com/castai/ctxd/-/merge_requests/9", ClaimPROptions{AllowTakeover: true})
	if err != nil {
		t.Fatalf("claim gitlab MR: %v", err)
	}
	if len(res.PRs) != 1 || res.PRs[0].URL != "https://gitlab.com/castai/ctxd/-/merge_requests/9" {
		t.Fatalf("claim result = %+v", res)
	}
}

func TestClaimPRReviewFetchFailureProceedsWithPreserve(t *testing.T) {
	st := newFakeStore()
	st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", ProjectID: "mer", Kind: domain.KindWorker, Metadata: domain.SessionMetadata{WorkspacePath: "/ws"}}
	st.projects["mer"] = domain.ProjectRecord{ID: "mer", RepoOriginURL: "https://github.com/acme/repo"}
	st.pr["mer-1"] = domain.PRFacts{URL: "https://github.com/acme/repo/pull/7", Number: 7, CI: domain.CIPassing, UpdatedAt: time.Date(2026, 6, 4, 12, 0, 0, 0, time.UTC)}
	obs := ports.SCMObservation{
		Fetched:  true,
		Provider: "github",
		Host:     "github.com",
		Repo:     "acme/repo",
		PR:       ports.SCMPRObservation{URL: "https://github.com/acme/repo/pull/7", Number: 7},
	}
	claimer := &fakePRClaimer{out: errorFreeClaimOutcome{ports.ClaimOutcome{}}}
	svc := NewWithDeps(Deps{
		Store:     st,
		PRClaimer: claimer,
		SCM: fakeSCM{
			obs:       obs,
			reviewErr: errors.New("review API down"),
		},
	})
	res, err := svc.ClaimPR(context.Background(), "mer-1", "7", ClaimPROptions{})
	if err != nil {
		t.Fatalf("claim should succeed when FetchReviewThreads fails: %v", err)
	}
	if !claimer.called {
		t.Fatalf("ClaimPR was not called")
	}
	if claimer.gotMode != ports.ReviewWritePreserve {
		t.Fatalf("review mode = %v, want ReviewWritePreserve", claimer.gotMode)
	}
	if len(claimer.gotThreads) != 0 {
		t.Fatalf("no threads should be persisted on fetch failure, got %#v", claimer.gotThreads)
	}
	if len(res.PRs) != 1 || res.PRs[0].URL != "https://github.com/acme/repo/pull/7" {
		t.Fatalf("claim result = %+v", res)
	}
}

func TestClaimPRReviewFetchNotFoundErrors(t *testing.T) {
	st := newFakeStore()
	st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", ProjectID: "mer", Kind: domain.KindWorker, Metadata: domain.SessionMetadata{WorkspacePath: "/ws"}}
	st.projects["mer"] = domain.ProjectRecord{ID: "mer", RepoOriginURL: "https://github.com/acme/repo"}
	obs := ports.SCMObservation{
		Fetched:  true,
		Provider: "github",
		Host:     "github.com",
		Repo:     "acme/repo",
		PR:       ports.SCMPRObservation{URL: "https://github.com/acme/repo/pull/7", Number: 7},
	}
	claimer := &fakePRClaimer{out: errorFreeClaimOutcome{ports.ClaimOutcome{}}}
	svc := NewWithDeps(Deps{
		Store:     st,
		PRClaimer: claimer,
		SCM: fakeSCM{
			obs:       obs,
			reviewErr: ports.ErrSCMNotFound,
		},
	})
	_, err := svc.ClaimPR(context.Background(), "mer-1", "7", ClaimPROptions{})
	if !errors.Is(err, ErrPRNotFound) {
		t.Fatalf("err = %v, want ErrPRNotFound", err)
	}
	if claimer.called {
		t.Fatalf("ClaimPR should not be called when PR was deleted")
	}
}

func TestNormalizePRRefGitLab(t *testing.T) {
	cases := []struct {
		name       string
		ref        string
		repoOrigin string
		wantURL    string
		wantNum    int
		wantErr    bool
	}{
		{
			name:       "gitlab MR URL",
			ref:        "https://gitlab.com/castai/ctxd/-/merge_requests/9",
			repoOrigin: "https://gitlab.com/castai/ctxd",
			wantURL:    "https://gitlab.com/castai/ctxd/-/merge_requests/9",
			wantNum:    9,
		},
		{
			name:       "gitlab MR URL with nested groups",
			ref:        "https://gitlab.com/group/subgroup/repo/-/merge_requests/42",
			repoOrigin: "https://gitlab.com/group/subgroup/repo",
			wantURL:    "https://gitlab.com/group/subgroup/repo/-/merge_requests/42",
			wantNum:    42,
		},
		{
			name:       "numeric ref with gitlab repo",
			ref:        "9",
			repoOrigin: "https://gitlab.com/castai/ctxd",
			wantURL:    "https://gitlab.com/castai/ctxd/-/merge_requests/9",
			wantNum:    9,
		},
		{
			name:       "github PR URL unchanged",
			ref:        "https://github.com/owner/repo/pull/42",
			repoOrigin: "https://github.com/owner/repo",
			wantURL:    "https://github.com/owner/repo/pull/42",
			wantNum:    42,
		},
		{
			name:       "numeric ref with github repo unchanged",
			ref:        "7",
			repoOrigin: "https://github.com/acme/repo",
			wantURL:    "https://github.com/acme/repo/pull/7",
			wantNum:    7,
		},
		{
			name:       "invalid URL",
			ref:        "https://example.com/foo",
			repoOrigin: "",
			wantErr:    true,
		},
		{
			name:       "empty ref",
			ref:        "",
			repoOrigin: "",
			wantErr:    true,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			url, n, err := normalizePRRef(tc.ref, tc.repoOrigin)
			if tc.wantErr {
				if err == nil {
					t.Fatalf("expected error, got url=%s n=%d", url, n)
				}
				return
			}
			if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			if url != tc.wantURL || n != tc.wantNum {
				t.Fatalf("got url=%s n=%d, want url=%s n=%d", url, n, tc.wantURL, tc.wantNum)
			}
		})
	}
}

func TestRequireSameRepoGitLab(t *testing.T) {
	cases := []struct {
		name       string
		prURL      string
		repoOrigin string
		wantErr    error
	}{
		{"matching gitlab", "https://gitlab.com/castai/ctxd/-/merge_requests/9", "https://gitlab.com/castai/ctxd", nil},
		{"matching github", "https://github.com/owner/repo/pull/42", "https://github.com/owner/repo", nil},
		{"empty origin rejects", "https://gitlab.com/castai/ctxd/-/merge_requests/9", "", ErrProjectMismatch},
		{"mismatch", "https://gitlab.com/castai/ctxd/-/merge_requests/9", "https://github.com/other/repo", ErrProjectMismatch},
		{"gitlab mismatch repo", "https://gitlab.com/castai/ctxd/-/merge_requests/9", "https://gitlab.com/other/repo", ErrProjectMismatch},
		// Cross-provider mismatch: same owner/repo name on GitHub and GitLab
		// must not validate
		{"cross-provider github origin vs gitlab mr", "https://gitlab.com/owner/repo/-/merge_requests/1", "https://github.com/owner/repo.git", ErrProjectMismatch},
		{"cross-provider gitlab origin vs github pr", "https://github.com/owner/repo/pull/1", "https://gitlab.com/owner/repo.git", ErrProjectMismatch},
		// Cross-host mismatch: gitlab.com origin vs self-managed gitlab MR
		// must not validate even though both are GitLab
		{"cross-host gitlab.com origin vs self-managed mr", "https://gitlab.mycompany.com/owner/repo/-/merge_requests/1", "https://gitlab.com/owner/repo.git", ErrProjectMismatch},
		{"matching self-managed gitlab", "https://gitlab.mycompany.com/eng/team/-/merge_requests/3", "https://gitlab.mycompany.com/eng/team.git", nil},
		// Nested namespaces must match end-to-end
		{"matching nested namespace gitlab", "https://gitlab.com/group/subgroup/repo/-/merge_requests/5", "https://gitlab.com/group/subgroup/repo.git", nil},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			err := requireSameRepo(tc.prURL, tc.repoOrigin)
			if tc.wantErr == nil {
				if err != nil {
					t.Fatalf("unexpected error: %v", err)
				}
				return
			}
			if !errors.Is(err, tc.wantErr) {
				t.Fatalf("err=%v, want %v", err, tc.wantErr)
			}
		})
	}
}

func TestScmRepoForClaimGitLab(t *testing.T) {
	// The SCM target comes from the claimed URL, including its provider.
	repo, err := scmRepoForClaim("https://gitlab.com/castai/ctxd/-/merge_requests/9")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if repo.Provider != "gitlab" || repo.Host != "gitlab.com" || repo.Owner != "castai" || repo.Name != "ctxd" {
		t.Fatalf("repo = %+v", repo)
	}
}

func TestListPRsOrdersActiveBeforeClosedThenUpdatedDesc(t *testing.T) {
	st := newFakeStore()
	st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", ProjectID: "mer", Kind: domain.KindWorker}
	now := time.Date(2026, 6, 4, 12, 0, 0, 0, time.UTC)
	st.pr = map[domain.SessionID]domain.PRFacts{}
	stList := &multiPRFakeStore{fakeStore: st, prs: []domain.PullRequest{
		{URL: "closed-new", SessionID: "mer-1", Number: 1, Closed: true, UpdatedAt: now.Add(2 * time.Hour)},
		{URL: "open-old", SessionID: "mer-1", Number: 2, UpdatedAt: now},
		{URL: "open-new", SessionID: "mer-1", Number: 3, UpdatedAt: now.Add(time.Hour)},
	}}
	got, err := (&Service{store: stList}).ListPRs(context.Background(), "mer-1")
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 3 || got[0].URL != "open-new" || got[1].URL != "open-old" || got[2].URL != "closed-new" {
		t.Fatalf("order = %+v", got)
	}
}

func TestListPRListingKeepsExternalReportsLinkedAndDedupesTracked(t *testing.T) {
	st := newFakeStore()
	st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", ProjectID: "mer", Kind: domain.KindWorker}
	st.prs["mer-1"] = []domain.PullRequest{{
		URL: "https://github.com/acme/app/pull/7", SessionID: "mer-1", Number: 7,
		CI: domain.CIUnknown, Review: domain.ReviewNone, Mergeability: domain.MergeUnknown,
		UpdatedAt: time.Now().UTC(),
	}}
	st.reportedPRURLs["mer-1"] = []string{
		"https://www.github.com/ACME/App/pull/007", // tracked through existing SCM facts
		"https://gitlab.com/release/notes/-/merge_requests/9",
		"https://gitlab.com/release/notes/-/merge_requests/9", // report retry
	}
	got, err := (&Service{store: st}).ListPRListing(context.Background(), "mer-1")
	if err != nil {
		t.Fatal(err)
	}
	if len(got.Tracked) != 1 || len(got.Linked) != 1 || got.Linked[0].URL != "https://gitlab.com/release/notes/-/merge_requests/9" {
		t.Fatalf("listing = %+v", got)
	}
}

func TestListPRListingDedupesReportsUnderARenamedRepositorysOldName(t *testing.T) {
	st := newFakeStore()
	st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", ProjectID: "mer", Kind: domain.KindWorker}
	st.prs["mer-1"] = []domain.PullRequest{{
		URL: "https://github.com/New-Owner/example/pull/31", SessionID: "mer-1", Number: 31,
		CI: domain.CIUnknown, Review: domain.ReviewNone, Mergeability: domain.MergeUnknown,
		UpdatedAt: time.Now().UTC(),
	}}
	st.repositoryRenames = []domain.RepositoryRename{{Host: "github.com", OldName: "old-owner/example", Name: "new-owner/example"}}
	st.reportedPRURLs["mer-1"] = []string{
		"https://github.com/old-owner/example/pull/31",
		"http://www.github.com/Old-Owner/example/pull/31/",
		"https://github.com/other/example/pull/31", // same number, another repository
	}
	got, err := (&Service{store: st}).ListPRListing(context.Background(), "mer-1")
	if err != nil {
		t.Fatal(err)
	}
	if len(got.Linked) != 1 || got.Linked[0].URL != "https://github.com/other/example/pull/31" {
		t.Fatalf("linked = %+v, want only the other repository's PR", got.Linked)
	}
}

func TestListPRSummariesExposesReviewSummariesButKeepsRawLogsAndCommentBodiesPrivate(t *testing.T) {
	st := newFakeStore()
	now := time.Date(2026, 6, 4, 12, 0, 0, 0, time.UTC)
	st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", ProjectID: "mer", Kind: domain.KindWorker}
	prURL := "https://github.com/acme/repo/pull/7"
	stList := &multiPRFakeStore{fakeStore: st, prs: []domain.PullRequest{{
		URL:                      prURL,
		HTMLURL:                  prURL,
		SessionID:                "mer-1",
		Number:                   7,
		CI:                       domain.CIFailing,
		Review:                   domain.ReviewChangesRequest,
		Mergeability:             domain.MergeConflicting,
		Provider:                 "github",
		Repo:                     "acme/repo",
		Title:                    "Fix dashboard",
		Author:                   "ada",
		AuthorAvatarURL:          "https://avatars.githubusercontent.com/u/123?v=4",
		SourceBranch:             "fix/dashboard",
		TargetBranch:             "main",
		HeadSHA:                  "abc123",
		ProviderMergeStateStatus: "dirty",
		UpdatedAt:                now,
		ObservedAt:               now.Add(-time.Minute),
		CIObservedAt:             now.Add(-time.Minute),
		ReviewObservedAt:         now.Add(-time.Minute),
	}}}
	stList.checks[prURL] = []domain.PullRequestCheck{
		{Name: "unit", Status: domain.PRCheckFailed, Conclusion: "failure", URL: "https://github.com/acme/repo/actions/runs/1", LogTail: "panic: secret"},
		{Name: "lint", Status: domain.PRCheckPassed, Conclusion: "success", URL: "https://github.com/acme/repo/actions/runs/2"},
	}
	stList.reviews[prURL] = []domain.PullRequestReview{
		{ID: "review-1", Author: "reviewer-a", State: domain.ReviewChangesRequest, URL: "https://github.com/acme/repo/pull/7#pullrequestreview-1", Body: "summary: please fix the failing unit test", SubmittedAt: now.Add(-30 * time.Second), AutoInjectReview: false},
	}
	stList.comments[prURL] = []domain.PullRequestComment{
		{Author: "reviewer-a", ReviewID: "4876751117", File: "main.go", Line: 12, Body: "raw body must stay private", URL: "https://github.com/acme/repo/pull/7#discussion_r1", AutoInjectReview: false},
		{Author: "ci-bot", File: "main.go", Line: 13, Body: "bot body", URL: "https://github.com/acme/repo/pull/7#discussion_r2", IsBot: true},
		{Author: "reviewer-a", File: "main.go", Line: 14, Body: "resolved body", URL: "https://github.com/acme/repo/pull/7#discussion_r4", Resolved: true},
		{Author: "reviewer-a", File: "test.go", Line: 22, Body: "another raw body", URL: "https://github.com/acme/repo/pull/7#discussion_r3", AutoInjectReview: true},
	}
	stList.threads[prURL] = []domain.PullRequestReviewThread{
		{ThreadID: "thread-1"},
		{ThreadID: "thread-2"},
		{ThreadID: "thread-3", Resolved: true},
		{ThreadID: "thread-4", IsBot: true},
	}

	got, err := (&Service{store: stList}).ListPRSummaries(context.Background(), "mer-1")
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 1 {
		t.Fatalf("summaries = %+v", got)
	}
	pr := got[0]
	if pr.Title != "Fix dashboard" || pr.State != domain.PRStateOpen || pr.Provider != "github" || pr.Repo != "acme/repo" || pr.HeadSHA != "abc123" {
		t.Fatalf("metadata = %+v", pr)
	}
	if pr.Author != "ada" || pr.AuthorAvatarURL != "https://avatars.githubusercontent.com/u/123?v=4" {
		t.Fatalf("author metadata = %+v", pr)
	}
	if len(pr.CI.FailingChecks) != 1 || pr.CI.FailingChecks[0].Name != "unit" || pr.CI.FailingChecks[0].URL == "" {
		t.Fatalf("failing checks = %+v", pr.CI.FailingChecks)
	}
	if pr.Review.Decision != domain.ReviewChangesRequest || !pr.Review.HasUnresolvedHumanComments || pr.Review.UnresolvedThreadCount == nil || *pr.Review.UnresolvedThreadCount != 2 || len(pr.Review.UnresolvedBy) != 1 {
		t.Fatalf("review = %+v", pr.Review)
	}
	if reviewer := pr.Review.UnresolvedBy[0]; reviewer.ReviewerID != "reviewer-a" || reviewer.Count != 2 || len(reviewer.Links) != 2 {
		t.Fatalf("reviewer = %+v", reviewer)
	} else if reviewer.ReviewURL != "https://github.com/acme/repo/pull/7#pullrequestreview-1" {
		t.Fatalf("review url = %q", reviewer.ReviewURL)
	} else if reviewer.Links[0].AutoInjectReview || !reviewer.Links[1].AutoInjectReview {
		t.Fatalf("comment injection decisions = %+v, want false then true", reviewer.Links)
	} else if reviewer.Links[0].ReviewID != "4876751117" || reviewer.Links[1].ReviewID != "" {
		t.Fatalf("comment review ids = %+v, want first linked and second legacy", reviewer.Links)
	} else if reviewer.Links[0].Body != "raw body must stay private" || reviewer.Links[1].Body != "another raw body" {
		t.Fatalf("comment bodies = %+v", reviewer.Links)
	}
	if len(pr.Review.ResolvedBy) != 1 || pr.Review.ResolvedBy[0].Count != 1 || pr.Review.ResolvedBy[0].Links[0].Body != "resolved body" {
		t.Fatalf("resolved comments = %+v", pr.Review.ResolvedBy)
	}
	if pr.Mergeability.State != domain.MergeConflicting || len(pr.Mergeability.ConflictFiles) != 0 || !containsString(pr.Mergeability.Reasons, "conflicts") {
		t.Fatalf("mergeability = %+v", pr.Mergeability)
	}
	if len(pr.Review.Reviews) != 1 {
		t.Fatalf("review summaries = %+v", pr.Review.Reviews)
	}
	if entry := pr.Review.Reviews[0]; entry.Reviewer != "reviewer-a" || entry.Verdict != domain.ReviewChangesRequest ||
		entry.Body != "summary: please fix the failing unit test" ||
		entry.URL != "https://github.com/acme/repo/pull/7#pullrequestreview-1" || entry.AutoInjectReview {
		t.Fatalf("review summary entry = %+v", entry)
	}
	// Human inline review comment bodies are surfaced for display, but bot bodies
	// and CI log tails must still stay out of the PR summary.
	blob := fmt.Sprintf("%+v", got)
	for _, text := range []string{"raw body must stay private", "another raw body"} {
		if !strings.Contains(blob, text) {
			t.Fatalf("summary omitted review comment body %q", text)
		}
	}
	for _, secret := range []string{"bot body", "panic: secret"} {
		if strings.Contains(blob, secret) {
			t.Fatalf("summary leaked private text %q", secret)
		}
	}
}

func TestListPRSummariesThreadCountKnownOnlyForCompleteObservations(t *testing.T) {
	now := time.Date(2026, 9, 8, 12, 0, 0, 0, time.UTC)
	unresolved := []domain.PullRequestReviewThread{{ThreadID: "thread-1"}, {ThreadID: "thread-2"}}

	cases := []struct {
		name string
		pr   domain.PullRequest
		want *int // nil means the count must stay unknown
	}{
		{
			name: "complete observation publishes the exact count",
			pr:   domain.PullRequest{URL: "https://github.com/acme/repo/pull/1", SessionID: "mer-1", Number: 1, ReviewObservedAt: now},
			want: intPtrForTest(2),
		},
		{
			name: "partial observation omits the count",
			pr:   domain.PullRequest{URL: "https://github.com/acme/repo/pull/2", SessionID: "mer-1", Number: 2, ReviewObservedAt: now, ReviewPartial: true},
			want: nil,
		},
		{
			name: "never-observed reviews omit the count",
			pr:   domain.PullRequest{URL: "https://github.com/acme/repo/pull/3", SessionID: "mer-1", Number: 3},
			want: nil,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			st := newFakeStore()
			st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", ProjectID: "mer", Kind: domain.KindWorker}
			stList := &multiPRFakeStore{fakeStore: st, prs: []domain.PullRequest{tc.pr}}
			stList.threads[tc.pr.URL] = unresolved

			got, err := (&Service{store: stList}).ListPRSummaries(context.Background(), "mer-1")
			if err != nil {
				t.Fatal(err)
			}
			if len(got) != 1 {
				t.Fatalf("summaries = %+v", got)
			}
			count := got[0].Review.UnresolvedThreadCount
			if tc.want == nil {
				if count != nil {
					t.Fatalf("unresolvedThreadCount = %d, want unknown (nil)", *count)
				}
				return
			}
			if count == nil || *count != *tc.want {
				t.Fatalf("unresolvedThreadCount = %v, want %d", count, *tc.want)
			}
		})
	}
}

func TestListPRSummariesThreadCountSerializesObservedZero(t *testing.T) {
	// An observed zero must survive the DTO round trip as an explicit 0 rather
	// than being dropped by omitempty.
	now := time.Date(2026, 9, 8, 12, 0, 0, 0, time.UTC)
	prURL := "https://github.com/acme/repo/pull/4"
	st := newFakeStore()
	st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", ProjectID: "mer", Kind: domain.KindWorker}
	stList := &multiPRFakeStore{fakeStore: st, prs: []domain.PullRequest{{URL: prURL, SessionID: "mer-1", Number: 4, ReviewObservedAt: now}}}
	stList.threads[prURL] = []domain.PullRequestReviewThread{{ThreadID: "thread-1", Resolved: true}}

	got, err := (&Service{store: stList}).ListPRSummaries(context.Background(), "mer-1")
	if err != nil {
		t.Fatal(err)
	}
	if count := got[0].Review.UnresolvedThreadCount; count == nil || *count != 0 {
		t.Fatalf("unresolvedThreadCount = %v, want explicit 0", count)
	}
}

func TestListPRSummariesDedupesAliasReviewThreads(t *testing.T) {
	// The same provider thread persisted under two repository-URL aliases of
	// one canonical PR must count once, with the fresher alias record winning
	// a disagreement.
	now := time.Date(2026, 9, 8, 12, 0, 0, 0, time.UTC)
	oldURL := "https://github.com/acme/repo/pull/9"
	newURL := "https://github.com/acme-corp/repo/pull/9"
	st := newFakeStore()
	st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", ProjectID: "mer", Kind: domain.KindWorker}
	pr := func(url string) domain.PullRequest {
		return domain.PullRequest{
			URL: url, SessionID: "mer-1", Number: 9, Provider: "github",
			SourceBranch: "fix/alias", HeadSHA: "abc123",
			ReviewObservedAt: now, UpdatedAt: now,
		}
	}
	stList := &multiPRFakeStore{fakeStore: st, prs: []domain.PullRequest{pr(oldURL), pr(newURL)}}
	// Same unresolved thread under both aliases: one thread, not two.
	stList.threads[oldURL] = []domain.PullRequestReviewThread{{ThreadID: "thread-1", UpdatedAt: now.Add(-time.Hour)}}
	stList.threads[newURL] = []domain.PullRequestReviewThread{{ThreadID: "thread-1", UpdatedAt: now}}

	got, err := (&Service{store: stList}).ListPRSummaries(context.Background(), "mer-1")
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 1 {
		t.Fatalf("aliases did not group: %+v", got)
	}
	if count := got[0].Review.UnresolvedThreadCount; count == nil || *count != 1 {
		t.Fatalf("unresolvedThreadCount = %v, want 1", count)
	}

	// Conflicting aliases: the old alias still has the thread unresolved, the
	// newer alias records it resolved. The fresher record wins, so the exact
	// count is 0.
	stList.threads[oldURL] = []domain.PullRequestReviewThread{{ThreadID: "thread-1", UpdatedAt: now.Add(-time.Hour)}}
	stList.threads[newURL] = []domain.PullRequestReviewThread{{ThreadID: "thread-1", Resolved: true, UpdatedAt: now}}

	got, err = (&Service{store: stList}).ListPRSummaries(context.Background(), "mer-1")
	if err != nil {
		t.Fatal(err)
	}
	if count := got[0].Review.UnresolvedThreadCount; count == nil || *count != 0 {
		t.Fatalf("unresolvedThreadCount = %v, want 0", count)
	}
}

func intPtrForTest(v int) *int { return &v }

func TestSummarizeReviewSurfacesSubmittedReviewSummaries(t *testing.T) {
	now := time.Now().UTC().Truncate(time.Second)
	reviews := []domain.PullRequestReview{
		// alice's approved review supersedes her earlier changes_requested one.
		{ID: "a-old", Author: "alice", State: domain.ReviewChangesRequest, Body: "old note", URL: "url-a-old", SubmittedAt: now.Add(-time.Hour)},
		{ID: "a-new", Author: "alice", State: domain.ReviewApproved, Body: "looks good now", URL: "url-a-new", SubmittedAt: now},
		{ID: "b", Author: "bob", State: domain.ReviewChangesRequest, Body: "please fix", URL: "url-b", SubmittedAt: now},
		{ID: "c", Author: "charlie", State: domain.ReviewNone, Body: "non-blocking suggestion", URL: "url-c", SubmittedAt: now},
	}

	got := summarizeReview(domain.PullRequest{URL: "u", Review: domain.ReviewChangesRequest}, nil, reviews, nil, false)

	byReviewer := map[string]PRReviewEntry{}
	for _, entry := range got.Reviews {
		byReviewer[entry.Reviewer] = entry
	}
	if len(got.Reviews) != 3 {
		t.Fatalf("review summaries = %+v, want alice + bob + charlie", got.Reviews)
	}
	if a := byReviewer["alice"]; a.Verdict != domain.ReviewApproved || a.Body != "looks good now" || a.URL != "url-a-new" {
		t.Fatalf("alice entry = %+v, want latest approved with its body", a)
	}
	if b := byReviewer["bob"]; b.Verdict != domain.ReviewChangesRequest || b.Body != "please fix" {
		t.Fatalf("bob entry = %+v, want changes_requested with its body", b)
	}
	if c := byReviewer["charlie"]; c.Verdict != domain.ReviewNone || c.Body != "non-blocking suggestion" || c.URL != "url-c" {
		t.Fatalf("charlie entry = %+v, want commented review with its body", c)
	}
}

func TestListPRSummariesExposesPRLifecycleTimes(t *testing.T) {
	st := newFakeStore()
	st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", ProjectID: "mer", Kind: domain.KindWorker}
	createdAt := time.Date(2026, 6, 4, 9, 0, 0, 0, time.UTC)
	readyAt := time.Date(2026, 6, 4, 10, 30, 0, 0, time.UTC)
	mergedAt := time.Date(2026, 6, 4, 11, 0, 0, 0, time.UTC)
	observedAt := time.Date(2026, 6, 4, 12, 0, 0, 0, time.UTC)
	stList := &multiPRFakeStore{fakeStore: st, prs: []domain.PullRequest{
		{URL: "draft", SessionID: "mer-1", Number: 1, Draft: true, CreatedAtProvider: createdAt, UpdatedAt: observedAt},
		{URL: "ready", SessionID: "mer-1", Number: 2, StateChangedAt: readyAt, CreatedAtProvider: createdAt, UpdatedAt: observedAt},
		{URL: "merged", SessionID: "mer-1", Number: 3, Merged: true, CreatedAtProvider: createdAt, MergedAtProvider: mergedAt, UpdatedAt: observedAt},
	}}

	got, err := (&Service{store: stList}).ListPRSummaries(context.Background(), "mer-1")
	if err != nil {
		t.Fatal(err)
	}
	byURL := map[string]PRSummary{}
	for _, pr := range got {
		byURL[pr.URL] = pr
	}
	if !byURL["draft"].StateChangedAt.Equal(createdAt) {
		t.Fatalf("draft stateChangedAt = %s, want created time %s", byURL["draft"].StateChangedAt, createdAt)
	}
	if !byURL["ready"].StateChangedAt.Equal(readyAt) {
		t.Fatalf("ready stateChangedAt = %s, want ready/open transition %s", byURL["ready"].StateChangedAt, readyAt)
	}
	if !byURL["merged"].StateChangedAt.Equal(mergedAt) {
		t.Fatalf("merged stateChangedAt = %s, want merged time %s", byURL["merged"].StateChangedAt, mergedAt)
	}
	for _, url := range []string{"draft", "ready", "merged"} {
		if !byURL[url].CreatedAt.Equal(createdAt) {
			t.Fatalf("%s createdAt = %s, want provider creation time %s", url, byURL[url].CreatedAt, createdAt)
		}
	}
}

func TestListPRSummariesSuppressesFailingChecksUnlessCIFailing(t *testing.T) {
	st := newFakeStore()
	st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", ProjectID: "mer", Kind: domain.KindWorker}
	prURL := "https://github.com/acme/repo/pull/8"
	stList := &multiPRFakeStore{fakeStore: st, prs: []domain.PullRequest{{
		URL:       prURL,
		SessionID: "mer-1",
		Number:    8,
		CI:        domain.CIPassing,
		HeadSHA:   "new-sha",
		UpdatedAt: time.Date(2026, 6, 4, 12, 0, 0, 0, time.UTC),
	}}}
	stList.checks[prURL] = []domain.PullRequestCheck{
		{Name: "copy-check", CommitHash: "old-sha", Status: domain.PRCheckFailed, Conclusion: "failure", URL: "https://github.com/acme/repo/actions/runs/1"},
	}

	got, err := (&Service{store: stList}).ListPRSummaries(context.Background(), "mer-1")
	if err != nil {
		t.Fatal(err)
	}
	if got[0].CI.State != domain.CIPassing || len(got[0].CI.FailingChecks) != 0 {
		t.Fatalf("ci summary = %+v", got[0].CI)
	}
}

func TestListPRSummariesListsCurrentCancelledChecksWhenCIFailing(t *testing.T) {
	cases := []struct {
		name string
		ci   domain.CIState
		want []string
	}{
		{name: "failing lists failures and cancellations", ci: domain.CIFailing, want: []string{"build", "lint"}},
		{name: "unknown lists nothing", ci: domain.CIUnknown},
		{name: "pending lists nothing", ci: domain.CIPending},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			st := newFakeStore()
			st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", ProjectID: "mer", Kind: domain.KindWorker}
			prURL := "https://github.com/acme/repo/pull/8"
			stList := &multiPRFakeStore{fakeStore: st, prs: []domain.PullRequest{{
				URL:       prURL,
				SessionID: "mer-1",
				Number:    8,
				CI:        tc.ci,
				HeadSHA:   "new-sha",
				UpdatedAt: time.Date(2026, 6, 4, 12, 0, 0, 0, time.UTC),
			}}}
			stList.checks[prURL] = []domain.PullRequestCheck{
				{Name: "build", CommitHash: "new-sha", Status: domain.PRCheckFailed, Conclusion: "failure"},
				{Name: "lint", CommitHash: "new-sha", Status: domain.PRCheckCancelled, Conclusion: "cancelled", URL: "https://github.com/acme/repo/actions/runs/2"},
			}

			got, err := (&Service{store: stList}).ListPRSummaries(context.Background(), "mer-1")
			if err != nil {
				t.Fatal(err)
			}
			if names := failingCheckNames(got[0].CI.FailingChecks); !sameStrings(names, tc.want) {
				t.Fatalf("listed checks = %v, want %v", names, tc.want)
			}
			if tc.ci == domain.CIFailing && got[0].CI.FailingChecks[1].URL != "https://github.com/acme/repo/actions/runs/2" {
				t.Fatalf("cancelled check link = %q", got[0].CI.FailingChecks[1].URL)
			}
		})
	}
}

func TestListPRSummariesExposesPerPRAutoInjectCIPolicy(t *testing.T) {
	st := newFakeStore()
	st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", ProjectID: "mer", Kind: domain.KindWorker}
	stList := &multiPRFakeStore{fakeStore: st, prs: []domain.PullRequest{
		{URL: "enabled-failing", SessionID: "mer-1", CI: domain.CIFailing, AutoInjectCI: true},
		{URL: "disabled-failing", SessionID: "mer-1", CI: domain.CIFailing, AutoInjectCI: false},
		{URL: "enabled-passing", SessionID: "mer-1", CI: domain.CIPassing, AutoInjectCI: true},
		{URL: "enabled-merged", SessionID: "mer-1", CI: domain.CIPassing, Merged: true, AutoInjectCI: true},
	}}

	got, err := (&Service{store: stList}).ListPRSummaries(context.Background(), "mer-1")
	if err != nil {
		t.Fatal(err)
	}
	byURL := map[string]PRSummary{}
	for _, pr := range got {
		byURL[pr.URL] = pr
	}
	if !byURL["enabled-failing"].CI.AutoInjectCI || byURL["disabled-failing"].CI.AutoInjectCI {
		t.Fatalf("failing CI policies = enabled:%v disabled:%v", byURL["enabled-failing"].CI.AutoInjectCI, byURL["disabled-failing"].CI.AutoInjectCI)
	}
	if !byURL["enabled-passing"].CI.AutoInjectCI {
		t.Fatal("passing PR lost its enabled CI injection policy")
	}
	if !byURL["enabled-merged"].CI.AutoInjectCI {
		t.Fatal("terminal PR lost its enabled CI injection policy")
	}
}

func TestListPRSummariesFiltersFailedChecksToCurrentHead(t *testing.T) {
	st := newFakeStore()
	st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", ProjectID: "mer", Kind: domain.KindWorker}
	prURL := "https://github.com/acme/repo/pull/9"
	stList := &multiPRFakeStore{fakeStore: st, prs: []domain.PullRequest{{
		URL:       prURL,
		SessionID: "mer-1",
		Number:    9,
		CI:        domain.CIFailing,
		HeadSHA:   "new-sha",
		UpdatedAt: time.Date(2026, 6, 4, 12, 0, 0, 0, time.UTC),
	}}}
	stList.checks[prURL] = []domain.PullRequestCheck{
		{Name: "old-copy-check", CommitHash: "old-sha", Status: domain.PRCheckFailed, Conclusion: "failure"},
		{Name: "current-lint", CommitHash: "new-sha", Status: domain.PRCheckFailed, Conclusion: "failure"},
	}

	got, err := (&Service{store: stList}).ListPRSummaries(context.Background(), "mer-1")
	if err != nil {
		t.Fatal(err)
	}
	checks := got[0].CI.FailingChecks
	if len(checks) != 1 || checks[0].Name != "current-lint" {
		t.Fatalf("failing checks = %+v", checks)
	}
}

func TestListPRSummariesSuppressesActiveDetailsForClosedOrMergedPRs(t *testing.T) {
	st := newFakeStore()
	st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", ProjectID: "mer", Kind: domain.KindWorker}
	prURL := "https://github.com/acme/repo/pull/10"
	stList := &multiPRFakeStore{fakeStore: st, prs: []domain.PullRequest{{
		URL:                      prURL,
		SessionID:                "mer-1",
		Number:                   10,
		Merged:                   true,
		CI:                       domain.CIFailing,
		Review:                   domain.ReviewChangesRequest,
		Mergeability:             domain.MergeConflicting,
		ProviderMergeStateStatus: "dirty",
		UpdatedAt:                time.Date(2026, 6, 4, 12, 0, 0, 0, time.UTC),
	}}}
	stList.checks[prURL] = []domain.PullRequestCheck{{Name: "unit", Status: domain.PRCheckFailed}}
	stList.comments[prURL] = []domain.PullRequestComment{{Author: "reviewer-a", File: "main.go", Line: 12, URL: "https://github.com/acme/repo/pull/10#discussion_r1"}}

	got, err := (&Service{store: stList}).ListPRSummaries(context.Background(), "mer-1")
	if err != nil {
		t.Fatal(err)
	}
	pr := got[0]
	if pr.State != domain.PRStateMerged {
		t.Fatalf("state = %q", pr.State)
	}
	if len(pr.CI.FailingChecks) != 0 || len(pr.Review.UnresolvedBy) != 0 || len(pr.Mergeability.Reasons) != 0 {
		t.Fatalf("active details should be suppressed for merged PR: ci=%+v review=%+v merge=%+v", pr.CI, pr.Review, pr.Mergeability)
	}
}

func TestListPRSummariesOnlyEmitsMergeReasonsForBlockedStates(t *testing.T) {
	st := newFakeStore()
	st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", ProjectID: "mer", Kind: domain.KindWorker}
	now := time.Date(2026, 6, 4, 12, 0, 0, 0, time.UTC)
	stList := &multiPRFakeStore{fakeStore: st, prs: []domain.PullRequest{
		{
			URL:                      "mergeable",
			SessionID:                "mer-1",
			Number:                   11,
			CI:                       domain.CIFailing,
			Review:                   domain.ReviewRequired,
			Mergeability:             domain.MergeMergeable,
			ProviderMergeStateStatus: "behind",
			UpdatedAt:                now,
		},
		{
			URL:                      "blocked",
			SessionID:                "mer-1",
			Number:                   12,
			Review:                   domain.ReviewRequired,
			Mergeability:             domain.MergeBlocked,
			ProviderMergeStateStatus: "behind",
			UpdatedAt:                now.Add(time.Minute),
		},
	}}

	got, err := (&Service{store: stList}).ListPRSummaries(context.Background(), "mer-1")
	if err != nil {
		t.Fatal(err)
	}
	byNumber := map[int]PRSummary{}
	for _, pr := range got {
		byNumber[pr.Number] = pr
	}
	if reasons := byNumber[11].Mergeability.Reasons; len(reasons) != 0 {
		t.Fatalf("mergeable reasons = %+v", reasons)
	}
	if reasons := byNumber[12].Mergeability.Reasons; !containsString(reasons, "behind_base") || !containsString(reasons, "review_required") {
		t.Fatalf("blocked reasons = %+v", reasons)
	}
}

func TestListPRSummariesCollapsesTransferredRepoAliases(t *testing.T) {
	st := newFakeStore()
	st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", ProjectID: "mer", Kind: domain.KindWorker}
	now := time.Date(2026, 7, 31, 10, 0, 0, 0, time.UTC)
	oldURL := "https://github.com/AgentWrapper/agent-orchestrator/pull/3193"
	newURL := "https://github.com/Untrivial-ai/agent-orchestrator/pull/3193"
	stList := &multiPRFakeStore{fakeStore: st, prs: []domain.PullRequest{
		{
			URL:          oldURL,
			SessionID:    "mer-1",
			Number:       3193,
			Provider:     "github",
			Host:         "github.com",
			Repo:         "AgentWrapper/agent-orchestrator",
			SourceBranch: "ao/mer-1/fix-sigpipe",
			TargetBranch: "main",
			HeadSHA:      "same-head",
			Title:        "old alias",
			CI:           domain.CIFailing,
			UpdatedAt:    now,
		},
		{
			URL:          newURL,
			HTMLURL:      newURL,
			SessionID:    "mer-1",
			Number:       3193,
			Provider:     "github",
			Host:         "github.com",
			Repo:         "Untrivial-ai/agent-orchestrator",
			SourceBranch: "ao/mer-1/fix-sigpipe",
			TargetBranch: "main",
			HeadSHA:      "same-head",
			Title:        "new alias",
			CI:           domain.CIFailing,
			UpdatedAt:    now.Add(time.Minute),
		},
	}}
	stList.checks[oldURL] = []domain.PullRequestCheck{{
		Name: "old-check", CommitHash: "same-head", Status: domain.PRCheckFailed, Conclusion: "failure", URL: "https://ci.example/old",
	}}
	stList.checks[newURL] = []domain.PullRequestCheck{{
		Name: "new-check", CommitHash: "same-head", Status: domain.PRCheckFailed, Conclusion: "failure", URL: "https://ci.example/new",
	}}

	got, err := (&Service{store: stList}).ListPRSummaries(context.Background(), "mer-1")
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 1 {
		t.Fatalf("summaries = %d, want 1: %+v", len(got), got)
	}
	if got[0].URL != newURL || got[0].Title != "new alias" {
		t.Fatalf("summary primary = %q %q, want new alias", got[0].URL, got[0].Title)
	}
	if names := failingCheckNames(got[0].CI.FailingChecks); !sameStrings(names, []string{"old-check", "new-check"}) {
		t.Fatalf("failing checks = %v, want old and new alias checks", names)
	}
}

func TestDeduplicatePRFactsKeepsSameNumberAcrossDifferentRepos(t *testing.T) {
	now := time.Date(2026, 7, 31, 10, 0, 0, 0, time.UTC)
	got := deduplicatePRFacts([]domain.PRFacts{
		{
			URL:          "https://github.com/acme/api/pull/7",
			Number:       7,
			SourceBranch: "fix-tests",
			UpdatedAt:    now,
		},
		{
			URL:          "https://github.com/acme/web/pull/7",
			Number:       7,
			SourceBranch: "fix-tests",
			UpdatedAt:    now.Add(time.Minute),
		},
	})
	if len(got) != 2 {
		t.Fatalf("facts = %d, want distinct same-number PRs from different repos: %+v", len(got), got)
	}
}

func TestDeduplicatePRFactsCarriesStackParentOnlyForTheSameBase(t *testing.T) {
	now := time.Date(2026, 11, 16, 10, 0, 0, 0, time.UTC)
	stale := domain.PRFacts{URL: "https://github.com/acme/app/pull/9", Number: 9, TargetBranch: "feat/base", StackParent: 8, UpdatedAt: now}

	// Retargeted onto main since: the old base's parent no longer applies.
	got := deduplicatePRFacts([]domain.PRFacts{stale, {URL: "https://github.com/Acme/App/pull/9", Number: 9, TargetBranch: "main", UpdatedAt: now.Add(time.Minute)}})
	if len(got) != 1 || got[0].TargetBranch != "main" || got[0].StackParent != 0 {
		t.Fatalf("retargeted alias = %+v, want main with no stack parent", got)
	}

	// An alias with no target inherits the base and its parent together.
	got = deduplicatePRFacts([]domain.PRFacts{stale, {URL: "https://github.com/Acme/App/pull/9", Number: 9, UpdatedAt: now.Add(time.Minute)}})
	if len(got) != 1 || got[0].TargetBranch != "feat/base" || got[0].StackParent != 8 {
		t.Fatalf("alias without a target = %+v, want feat/base waiting on #8", got)
	}

	// Branch names are case-sensitive: feat/Base is a different base, in
	// either input order.
	recased := domain.PRFacts{URL: "https://github.com/Acme/App/pull/9", Number: 9, TargetBranch: "feat/Base", UpdatedAt: now.Add(time.Minute)}
	for _, in := range [][]domain.PRFacts{{stale, recased}, {recased, stale}} {
		got = deduplicatePRFacts(in)
		if len(got) != 1 || got[0].TargetBranch != "feat/Base" || got[0].StackParent != 0 {
			t.Fatalf("alias retargeted to feat/Base = %+v, want no stack parent", got)
		}
	}
}

func TestDeduplicatePRFactsKeepsSameBasenameAcrossDifferentOwners(t *testing.T) {
	now := time.Date(2026, 7, 31, 10, 0, 0, 0, time.UTC)
	got := deduplicatePRFacts([]domain.PRFacts{
		{
			URL:          "https://github.com/acme/repo/pull/7",
			Number:       7,
			SourceBranch: "fix-tests",
			TargetBranch: "main",
			HeadSHA:      "acme-head",
			UpdatedAt:    now,
		},
		{
			URL:          "https://github.com/other/repo/pull/7",
			Number:       7,
			SourceBranch: "fix-tests",
			TargetBranch: "main",
			HeadSHA:      "other-head",
			UpdatedAt:    now.Add(time.Minute),
		},
	})
	if len(got) != 2 {
		t.Fatalf("facts = %d, want distinct same-basename PRs from different owners: %+v", len(got), got)
	}
}

func TestDeduplicatePRFactsCollapsesTransferredRepoAliasesWithSameHead(t *testing.T) {
	now := time.Date(2026, 7, 31, 10, 0, 0, 0, time.UTC)
	got := deduplicatePRFacts([]domain.PRFacts{
		{
			URL:                      "https://github.com/AgentWrapper/agent-orchestrator/pull/3193",
			Number:                   3193,
			ReviewComments:           true,
			ExternalChangesRequested: true,
			ExternalComments:         true,
			SourceBranch:             "ao/mer-1/fix-sigpipe",
			TargetBranch:             "main",
			HeadSHA:                  "same-head",
			UpdatedAt:                now,
		},
		{
			URL:              "https://github.com/Untrivial-ai/agent-orchestrator/pull/3193",
			Number:           3193,
			ExternalApproved: true,
			SourceBranch:     "ao/mer-1/fix-sigpipe",
			TargetBranch:     "main",
			HeadSHA:          "same-head",
			UpdatedAt:        now.Add(time.Minute),
		},
	})
	if len(got) != 1 {
		t.Fatalf("facts = %d, want transferred aliases collapsed: %+v", len(got), got)
	}
	if got[0].URL != "https://github.com/Untrivial-ai/agent-orchestrator/pull/3193" ||
		!got[0].ReviewComments ||
		!got[0].ExternalChangesRequested ||
		!got[0].ExternalComments ||
		!got[0].ExternalApproved {
		t.Fatalf("merged facts = %+v, want newest URL and preserved comments", got[0])
	}
}

func TestToSessionWithFactsRemapsTransferredAliasReviewRuns(t *testing.T) {
	st := newFakeStore()
	rec := domain.SessionRecord{
		ID:                "mer-1",
		ProjectID:         "mer",
		UpdatedAt:         time.Date(2026, 8, 28, 10, 0, 0, 0, time.UTC),
		AutoReviewEnabled: true,
		AutoInjectReview:  true,
	}
	oldURL := "https://github.com/AgentWrapper/agent-orchestrator/pull/3193"
	newURL := "https://github.com/Untrivial-ai/agent-orchestrator/pull/3193"
	st.prFacts[rec.ID] = []domain.PRFacts{
		{
			URL:                      oldURL,
			Number:                   3193,
			Review:                   domain.ReviewRequired,
			SourceBranch:             "ao/mer-1/fix-sigpipe",
			TargetBranch:             "main",
			HeadSHA:                  "same-head",
			UpdatedAt:                rec.UpdatedAt,
			ExternalChangesRequested: false,
		},
		{
			URL:          newURL,
			Number:       3193,
			Review:       domain.ReviewRequired,
			SourceBranch: "ao/mer-1/fix-sigpipe",
			TargetBranch: "main",
			HeadSHA:      "same-head",
			UpdatedAt:    rec.UpdatedAt.Add(time.Minute),
		},
	}
	st.reviewRuns[rec.ID] = []domain.CurrentHeadReviewRun{{
		SessionID: rec.ID,
		Harness:   "claude-code",
		PRURL:     oldURL,
		Status:    domain.ReviewRunRunning,
		ID:        "run-old",
		CreatedAt: rec.UpdatedAt,
	}}

	sess, err := (&Service{store: st, clock: func() time.Time { return rec.UpdatedAt.Add(2 * time.Minute) }}).toSessionWithFacts(context.Background(), rec, st.prFacts[rec.ID], st.reviewRuns[rec.ID], false, domain.ReportClaims{}, nil, domain.SessionCleanupRecord{}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if sess.KanbanColumn != "validating" {
		t.Fatalf("column = %q, want validating", sess.KanbanColumn)
	}
	if sess.DisplayStatus != "Reviewing" {
		t.Fatalf("displayStatus = %q, want Reviewing", sess.DisplayStatus)
	}
	if len(sess.PRs) != 1 || sess.PRs[0].URL != newURL {
		t.Fatalf("deduped PRs = %+v, want newest alias only", sess.PRs)
	}
}

func TestToSessionWithFactsCanonicalAliasRunSupersedesOlderAliasRun(t *testing.T) {
	st := newFakeStore()
	rec := domain.SessionRecord{
		ID:                "mer-2",
		ProjectID:         "mer",
		UpdatedAt:         time.Date(2026, 8, 29, 12, 0, 0, 0, time.UTC),
		AutoReviewEnabled: true,
		AutoInjectReview:  true,
	}
	oldURL := "https://github.com/AgentWrapper/agent-orchestrator/pull/4000"
	newURL := "https://github.com/Untrivial-ai/agent-orchestrator/pull/4000"
	st.prFacts[rec.ID] = []domain.PRFacts{
		{
			URL:          oldURL,
			Number:       4000,
			Review:       domain.ReviewRequired,
			SourceBranch: "ao/mer-2/fix-review",
			TargetBranch: "main",
			HeadSHA:      "same-head",
			UpdatedAt:    rec.UpdatedAt,
		},
		{
			URL:          newURL,
			Number:       4000,
			Review:       domain.ReviewRequired,
			SourceBranch: "ao/mer-2/fix-review",
			TargetBranch: "main",
			HeadSHA:      "same-head",
			UpdatedAt:    rec.UpdatedAt.Add(time.Minute),
		},
	}
	st.reviewRuns[rec.ID] = []domain.CurrentHeadReviewRun{
		{
			SessionID: rec.ID, Harness: "claude-code", PRURL: oldURL,
			Status: domain.ReviewRunRunning, ID: "run-old", CreatedAt: rec.UpdatedAt,
		},
		{
			SessionID: rec.ID, Harness: "claude-code", PRURL: newURL,
			Status: domain.ReviewRunCompleted, Verdict: domain.VerdictApproved,
			ID: "run-new", CreatedAt: rec.UpdatedAt.Add(time.Minute),
		},
	}

	sess, err := (&Service{store: st, clock: func() time.Time { return rec.UpdatedAt.Add(2 * time.Minute) }}).toSessionWithFacts(context.Background(), rec, st.prFacts[rec.ID], st.reviewRuns[rec.ID], false, domain.ReportClaims{}, nil, domain.SessionCleanupRecord{}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if sess.KanbanColumn != "ready" {
		t.Fatalf("column = %q, want ready", sess.KanbanColumn)
	}
	if sess.DisplayStatus != "Needs approval" {
		t.Fatalf("displayStatus = %q, want Needs approval", sess.DisplayStatus)
	}
}

type multiPRFakeStore struct {
	*fakeStore
	prs []domain.PullRequest
}

func (f *multiPRFakeStore) ListPRsBySession(context.Context, domain.SessionID) ([]domain.PullRequest, error) {
	return f.prs, nil
}

func containsString(values []string, want string) bool {
	for _, got := range values {
		if got == want {
			return true
		}
	}
	return false
}

func failingCheckNames(checks []PRFailingCheck) []string {
	out := make([]string, 0, len(checks))
	for _, check := range checks {
		out = append(out, check.Name)
	}
	return out
}

func sameStrings(got, want []string) bool {
	if len(got) != len(want) {
		return false
	}
	seen := map[string]int{}
	for _, value := range got {
		seen[value]++
	}
	for _, value := range want {
		seen[value]--
		if seen[value] < 0 {
			return false
		}
	}
	return true
}

// TestSpawnTelemetryCarriesRequestID pins the correlation the daemon needs:
// spawn telemetry detaches from the request context on purpose, so the request
// id has to be read at the emit site or every session_service row lands with an
// empty request_id and cannot be joined to the HTTP request that caused it.
func TestSpawnTelemetryCarriesRequestID(t *testing.T) {
	requestCtx := context.WithValue(context.Background(), middleware.RequestIDKey, "req-1")
	cases := []struct {
		name     string
		ctx      context.Context
		spawnErr error
		want     string
	}{
		{name: "request scoped", ctx: requestCtx, want: "req-1"},
		{
			name: "spawn failure",
			ctx:  requestCtx,
			spawnErr: fmt.Errorf(
				"spawn mer-1: %w: runtime: create session mer-1: boom",
				sessionmanager.ErrRuntimeCreate,
			),
			want: "req-1",
		},
		{name: "background context", ctx: context.Background(), want: ""},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			st := newFakeStore()
			st.projects["mer"] = domain.ProjectRecord{ID: "mer", RegisteredAt: time.Unix(100, 0).UTC()}
			sink := &fakeTelemetrySink{}
			svc := NewWithDeps(Deps{
				Manager:   &fakeCommander{spawnErr: tc.spawnErr},
				Store:     st,
				Telemetry: sink,
				Clock:     func() time.Time { return time.Unix(102, 0).UTC() },
			})

			_, _, _, err := svc.Spawn(tc.ctx, ports.SpawnConfig{ProjectID: "mer", Kind: domain.KindWorker})
			if (err != nil) != (tc.spawnErr != nil) {
				t.Fatalf("Spawn err = %v, want error: %t", err, tc.spawnErr != nil)
			}
			if len(sink.events) == 0 {
				t.Fatal("no telemetry events emitted")
			}
			for _, ev := range sink.events {
				if ev.RequestID != tc.want {
					t.Fatalf("%s RequestID = %q, want %q", ev.Name, ev.RequestID, tc.want)
				}
			}
		})
	}
}

func TestGetReconcilesWhenPersistedArtifactOutputHasNoFilesLeft(t *testing.T) {
	dataDir := t.TempDir()
	artifactDir := filepath.Join(dataDir, "artifacts", "mer-1")
	if err := os.MkdirAll(artifactDir, 0o755); err != nil {
		t.Fatal(err)
	}
	st := newFakeStore()
	st.sessions["mer-1"] = domain.SessionRecord{
		ID: "mer-1", ProjectID: "mer", Kind: domain.KindWorker,
		OutputType: domain.SessionOutputArtifact,
		Metadata:   domain.SessionMetadata{WorkspacePath: "/ws", ArtifactDir: artifactDir},
	}
	reconciler := &fakeOutputTypeReconciler{}
	svc := NewWithDeps(Deps{Store: st, DataDir: dataDir, OutputTypeReconciler: reconciler})

	got, err := svc.Get(context.Background(), "mer-1")
	if err != nil {
		t.Fatal(err)
	}
	if got.OutputType.HasArtifact() {
		t.Fatalf("OutputType = %q, want no artifact once the directory is empty", got.OutputType)
	}
	if len(reconciler.reconciled) != 1 {
		t.Fatalf("reconciled = %v, want the removal persisted", reconciler.reconciled)
	}
}

func (f *fakeStore) GetSessionCleanupFacts(_ context.Context, id domain.SessionID) (domain.SessionCleanupRecord, bool, error) {
	f.getCleanupFactsCalls++
	rec, ok := f.cleanupFacts[id]
	return rec, ok, nil
}

func (f *fakeStore) ListSessionCleanupFactsForSessions(_ context.Context, ids []domain.SessionID) (map[domain.SessionID]domain.SessionCleanupRecord, error) {
	f.listCleanupFactsCalls++
	f.cleanupFactsRequested = append(f.cleanupFactsRequested, ids...)
	out := make(map[domain.SessionID]domain.SessionCleanupRecord, len(ids))
	for _, id := range ids {
		if rec, ok := f.cleanupFacts[id]; ok {
			out[id] = rec
		}
	}
	return out, nil
}

func (f *fakeCommander) RequestKill(ctx context.Context, id domain.SessionID) (sessionmanager.KillResult, error) {
	if f.requestKillResult != nil {
		return *f.requestKillResult, nil
	}
	freed, err := f.Kill(ctx, id)
	return sessionmanager.KillResult{Freed: freed}, err
}

func TestAutomationResumeAndKillRecheckOwnershipUnderClaimLock(t *testing.T) {
	st := newFakeStore()
	st.sessions["s"] = domain.SessionRecord{ID: "s", OwnerID: "a", ProjectID: "mer", Kind: domain.KindWorker}
	fc := &fakeCommander{}
	svc := NewWithDeps(Deps{Manager: fc, Store: st})
	if err := svc.SetOwner(t.Context(), "s", "b", "B"); err != nil {
		t.Fatal(err)
	}
	if err := svc.ResumeAutomationAgent(t.Context(), "s", "a"); err == nil || len(fc.resumed) != 0 {
		t.Fatalf("previous owner resumed session: %v %v", fc.resumed, err)
	}
	fc.restoreResult.Session = st.sessions["s"]
	for i, owner := range []string{"b", ""} {
		if err := svc.ResumeAutomationAgent(t.Context(), "s", owner); err != nil || len(fc.resumed) != i+1 {
			t.Fatalf("resume for %q: %v %v", owner, fc.resumed, err)
		}
	}
	if _, err := svc.RequestAutomationKill(t.Context(), "s", "a"); err != nil || len(fc.killed) != 0 {
		t.Fatalf("previous owner killed session: %v %v", fc.killed, err)
	}
	svc.SetUsageArchiveFlush(func(context.Context) {
		ctx, cancel := context.WithCancel(t.Context())
		cancel()
		if err := svc.SetOwner(ctx, "s", "c", "C"); !errors.Is(err, context.Canceled) {
			t.Fatalf("claim during kill: %v", err)
		}
	})
	if _, err := svc.RequestAutomationKill(t.Context(), "s", "b"); err != nil || len(fc.killed) != 1 {
		t.Fatalf("current owner kill: %v %v", fc.killed, err)
	}
}

func TestSettleChildrenForArchive(t *testing.T) {
	ctx := context.Background()
	seed := func() *fakeStore {
		st := newFakeStore()
		for _, rec := range []domain.SessionRecord{
			{ID: "orch", Kind: domain.KindWorker},
			{ID: "lead", Kind: domain.KindWorker, ParentSessionID: "orch"},
			{ID: "w1", Kind: domain.KindWorker, ParentSessionID: "lead"},
			{ID: "w1a", Kind: domain.KindWorker, ParentSessionID: "w1"},
			{ID: "done", Kind: domain.KindWorker, ParentSessionID: "lead", IsTerminated: true},
			// Live, under a child archived earlier without a choice.
			{ID: "late", Kind: domain.KindWorker, ParentSessionID: "done"},
		} {
			rec.ProjectID = "mer"
			st.sessions[rec.ID] = rec
		}
		// Linked from another project, which the archive's access check did not cover.
		st.sessions["other"] = domain.SessionRecord{ID: "other", ProjectID: "elsewhere", Kind: domain.KindWorker, ParentSessionID: "lead"}
		return st
	}
	parentOf := func(st *fakeStore, id domain.SessionID) domain.SessionID { return st.sessions[id].ParentSessionID }

	st := seed()
	if err := NewWithDeps(Deps{Manager: &fakeCommander{}, Store: st}).SettleChildrenForArchive(ctx, "lead", ArchiveChildrenReparent); err != nil {
		t.Fatal(err)
	}
	// The live sessions whose nearest live ancestor was lead move up, the one
	// under the archived child too; the other project's session is left alone.
	if parentOf(st, "w1") != "orch" || parentOf(st, "w1a") != "w1" || parentOf(st, "done") != "lead" || parentOf(st, "late") != "orch" || parentOf(st, "other") != "lead" {
		t.Fatalf("after reparent: w1=%q w1a=%q done=%q late=%q other=%q, want w1 and late moved up to orch",
			parentOf(st, "w1"), parentOf(st, "w1a"), parentOf(st, "done"), parentOf(st, "late"), parentOf(st, "other"))
	}

	// A root has nowhere to move its children to: they keep their link rather
	// than lose who started them.
	st = seed()
	if err := NewWithDeps(Deps{Manager: &fakeCommander{}, Store: st}).SettleChildrenForArchive(ctx, "orch", ArchiveChildrenReparent); err != nil || parentOf(st, "lead") != "orch" {
		t.Fatalf("a root's child: parent=%q err=%v, want it kept under orch", parentOf(st, "lead"), err)
	}

	cmd := &fakeCommander{}
	if err := NewWithDeps(Deps{Manager: cmd, Store: seed()}).SettleChildrenForArchive(ctx, "lead", ArchiveChildrenArchive); err != nil {
		t.Fatal(err)
	}
	slices.Sort(cmd.killed)
	if want := []domain.SessionID{"late", "w1", "w1a"}; !slices.Equal(cmd.killed, want) {
		t.Fatalf("archived = %v, want every live descendant in the project, through the archived one, %v", cmd.killed, want)
	}

	// A session that cannot be archived is reported, and the walk goes on to the rest.
	cmd = &fakeCommander{killErr: errors.New("busy")}
	err := NewWithDeps(Deps{Manager: cmd, Store: seed()}).SettleChildrenForArchive(ctx, "lead", ArchiveChildrenArchive)
	for _, child := range []string{"w1", "w1a", "late"} {
		if err == nil || !strings.Contains(err.Error(), "archive "+child+" with lead: busy") {
			t.Fatalf("failed kills: err = %v, want each live descendant named, %s included", err, child)
		}
	}

	cmd = &fakeCommander{}
	if err := NewWithDeps(Deps{Manager: cmd, Store: seed()}).SettleChildrenForArchive(ctx, "lead", ""); err != nil || len(cmd.killed) != 0 {
		t.Fatalf("no choice: killed=%v err=%v, want nothing done", cmd.killed, err)
	}
	var api *apierr.Error
	if err := NewWithDeps(Deps{Manager: cmd, Store: seed()}).SettleChildrenForArchive(ctx, "lead", "orphan"); !errors.As(err, &api) || api.Code != "INVALID_ARCHIVE_CHILDREN" {
		t.Fatalf("unknown choice: err=%v, want INVALID_ARCHIVE_CHILDREN", err)
	}
}

func TestArchiveFlushesPendingUsageSummary(t *testing.T) {
	st := newFakeStore()
	st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", ProjectID: "mer", Kind: domain.KindWorker}
	svc := NewWithDeps(Deps{Manager: &fakeCommander{}, Store: st})
	flushed := 0
	svc.SetUsageArchiveFlush(func(context.Context) { flushed++ })
	if _, err := svc.RequestKill(context.Background(), "mer-1"); err != nil {
		t.Fatal(err)
	}
	if flushed != 1 {
		t.Fatalf("usage flushes = %d, want 1 after archive", flushed)
	}
}

func TestSessionReadsExposeOnlyCurrentTerminatedCleanupFacts(t *testing.T) {
	st := newFakeStore()
	st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", ProjectID: "mer", IsTerminated: true, CleanupGeneration: 2}
	st.cleanupFacts = map[domain.SessionID]domain.SessionCleanupRecord{
		"mer-1": {SessionID: "mer-1", SessionGeneration: 2, WorkspaceDisposition: domain.DispositionFailed, ReportOnly: true},
	}
	svc := &Service{store: st}
	for _, tc := range []struct {
		terminated bool
		generation int64
		want       domain.WorkspaceDisposition
	}{
		{true, 2, domain.DispositionFailed}, {false, 2, ""}, {true, 3, ""},
	} {
		wantReportOnly := tc.want != ""
		rec := st.sessions["mer-1"]
		rec.IsTerminated, rec.CleanupGeneration = tc.terminated, tc.generation
		st.sessions[rec.ID] = rec
		got, err := svc.Get(context.Background(), rec.ID)
		if err != nil || got.WorkspaceCleanup != tc.want || got.WorkspaceCleanupReportOnly != wantReportOnly {
			t.Fatalf("cleanup=%q reportOnly=%v want=%q err=%v", got.WorkspaceCleanup, got.WorkspaceCleanupReportOnly, tc.want, err)
		}
		list, err := svc.List(context.Background(), ListFilter{})
		if err != nil || len(list) != 1 || list[0].WorkspaceCleanup != tc.want || list[0].WorkspaceCleanupReportOnly != wantReportOnly {
			t.Fatalf("list=%+v err=%v", list, err)
		}
	}
}

type fakeArtifactDeleter struct {
	deleted []domain.SessionID
	files   []map[string]domain.CountedArtifact
	err     error
}

func (f *fakeArtifactDeleter) DeleteSession(_ context.Context, id domain.SessionID) error {
	f.deleted = append(f.deleted, id)
	return f.err
}

func (f *fakeArtifactDeleter) DeleteFiles(_ context.Context, _ domain.SessionRecord, ids map[string]domain.CountedArtifact) ([]string, error) {
	f.files = append(f.files, ids)
	return nil, f.err
}

func TestDeleteArtifactsWithFilesDeletesOnlyThoseFiles(t *testing.T) {
	st := newFakeStore()
	st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", ProjectID: "mer", Kind: domain.KindWorker, IsTerminated: true}
	deleter := &fakeArtifactDeleter{}
	svc := NewWithDeps(Deps{Store: st, DataDir: t.TempDir(), ArtifactDeleter: deleter})
	ids := map[string]domain.CountedArtifact{"report.html": {ID: "art-1", DeleteToken: "one"}, "Brand.icon/icon.json": {ID: "art-2", DeleteToken: "two"}}

	if _, err := svc.DeleteArtifacts(context.Background(), "mer-1", ids); err != nil {
		t.Fatal(err)
	}
	if len(deleter.deleted) != 0 {
		t.Fatalf("whole directory deleted for %v, want only the given files", deleter.deleted)
	}
	if len(deleter.files) != 1 || !maps.Equal(deleter.files[0], ids) {
		t.Fatalf("files deleted = %v, want [%v]", deleter.files, ids)
	}
}

func TestDeleteArtifactsDeletesThroughTheDeleterAndReconciles(t *testing.T) {
	st := newFakeStore()
	st.sessions["mer-1"] = domain.SessionRecord{
		ID: "mer-1", ProjectID: "mer", Kind: domain.KindWorker, IsTerminated: true,
		OutputType: domain.SessionOutputArtifact,
	}
	deleter := &fakeArtifactDeleter{}
	reconciler := &fakeOutputTypeReconciler{}
	svc := NewWithDeps(Deps{Store: st, DataDir: t.TempDir(), OutputTypeReconciler: reconciler, ArtifactDeleter: deleter})

	if _, err := svc.DeleteArtifacts(context.Background(), "mer-1", nil); err != nil {
		t.Fatal(err)
	}
	if len(deleter.deleted) != 1 || deleter.deleted[0] != "mer-1" {
		t.Fatalf("deleted = %v, want [mer-1]", deleter.deleted)
	}
	if len(reconciler.reconciled) != 1 || reconciler.reconciled[0] != "mer-1" {
		t.Fatalf("reconciled = %v, want [mer-1]", reconciler.reconciled)
	}
}

func TestDeleteArtifactsReconcilesAndReportsAFailedDelete(t *testing.T) {
	st := newFakeStore()
	st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", ProjectID: "mer", Kind: domain.KindWorker, IsTerminated: true}
	deleter := &fakeArtifactDeleter{err: errors.New("file in use")}
	reconciler := &fakeOutputTypeReconciler{}
	svc := NewWithDeps(Deps{Store: st, DataDir: t.TempDir(), OutputTypeReconciler: reconciler, ArtifactDeleter: deleter})

	if _, err := svc.DeleteArtifacts(context.Background(), "mer-1", nil); err == nil {
		t.Fatal("DeleteArtifacts succeeded, want the deleter's error")
	}
	if len(reconciler.reconciled) != 1 {
		t.Fatalf("reconciled = %v, want a reconcile after the failure too", reconciler.reconciled)
	}
}

func TestDeleteArtifactsRefusesLiveSession(t *testing.T) {
	st := newFakeStore()
	st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", ProjectID: "mer", Kind: domain.KindWorker}
	deleter := &fakeArtifactDeleter{}
	svc := NewWithDeps(Deps{Store: st, DataDir: t.TempDir(), ArtifactDeleter: deleter})

	_, err := svc.DeleteArtifacts(context.Background(), "mer-1", nil)
	var apiErr *apierr.Error
	if !errors.As(err, &apiErr) || apiErr.Code != "SESSION_NOT_TERMINATED" {
		t.Fatalf("err = %v, want SESSION_NOT_TERMINATED", err)
	}
	if len(deleter.deleted) != 0 {
		t.Fatalf("deleted = %v for a live session, want none", deleter.deleted)
	}
}

func TestDeleteArtifactsRefusesAnArtifactDirOutsideTheDataDir(t *testing.T) {
	st := newFakeStore()
	st.sessions["mer-1"] = domain.SessionRecord{
		ID: "mer-1", ProjectID: "mer", Kind: domain.KindWorker, IsTerminated: true,
		Metadata: domain.SessionMetadata{ArtifactDir: filepath.Join(t.TempDir(), "old-data", "artifacts", "mer-1")},
	}
	deleter := &fakeArtifactDeleter{}
	svc := NewWithDeps(Deps{Store: st, DataDir: t.TempDir(), ArtifactDeleter: deleter})

	if _, err := svc.DeleteArtifacts(context.Background(), "mer-1", nil); err == nil {
		t.Fatal("DeleteArtifacts succeeded, want a refusal")
	}
	if len(deleter.deleted) != 0 {
		t.Fatalf("deleted = %v, want none", deleter.deleted)
	}
}

func TestDeleteArtifactsAcceptsTheCanonicalArtifactDir(t *testing.T) {
	dataDir := t.TempDir()
	st := newFakeStore()
	st.sessions["mer-1"] = domain.SessionRecord{
		ID: "mer-1", ProjectID: "mer", Kind: domain.KindWorker, IsTerminated: true,
		Metadata: domain.SessionMetadata{ArtifactDir: filepath.Join(dataDir, "artifacts", "mer-1")},
	}
	deleter := &fakeArtifactDeleter{}
	svc := NewWithDeps(Deps{Store: st, DataDir: dataDir, ArtifactDeleter: deleter})

	if _, err := svc.DeleteArtifacts(context.Background(), "mer-1", nil); err != nil {
		t.Fatal(err)
	}
	if len(deleter.deleted) != 1 {
		t.Fatalf("deleted = %v, want [mer-1]", deleter.deleted)
	}
}

func TestResumeAgentMapsRelaunchFailureToConflict(t *testing.T) {
	var sentryErrs []error
	var sentryTags []map[string]string
	originalCapture := captureRelaunchError
	captureRelaunchError = func(_ context.Context, err error, tags map[string]string, _ string) {
		sentryErrs = append(sentryErrs, err)
		sentryTags = append(sentryTags, tags)
	}
	t.Cleanup(func() { captureRelaunchError = originalCapture })
	cause := sessionmanager.RelaunchError{Step: "runtime", Err: errors.New("runtime: secret-token failed")}
	fc := &fakeCommander{restoreErr: fmt.Errorf("resume agent mer-1: %w", &cause)}
	sink := &fakeTelemetrySink{}
	svc := NewWithDeps(Deps{Manager: fc, Store: newFakeStore(), Telemetry: sink})

	_, err := svc.ResumeAgent(context.Background(), "mer-1")
	var apiErr *apierr.Error
	if !errors.As(err, &apiErr) || apiErr.Kind != apierr.KindConflict || apiErr.Code != "AGENT_RESUME_FAILED" {
		t.Fatalf("err = %#v, want conflict AGENT_RESUME_FAILED", err)
	}
	if apiErr.Details["step"] != "runtime" || strings.Contains(apiErr.Message, "secret-token") {
		t.Fatalf("details/message = %v / %q", apiErr.Details, apiErr.Message)
	}
	// Restore relaunches the same way and answers the same 409.
	if _, err := svc.Restore(context.Background(), "mer-1"); !errors.As(err, &apiErr) || apiErr.Code != "AGENT_RESUME_FAILED" {
		t.Fatalf("restore err = %#v, want AGENT_RESUME_FAILED", err)
	}
	// The failures left ao.http.5xx, so each must still be counted on its own event.
	if len(sink.events) != 2 {
		t.Fatalf("events = %#v, want one relaunch_failed per operation", sink.events)
	}
	for i, operation := range []string{"resume_agent", "restore_session"} {
		ev := sink.events[i]
		if ev.Name != "ao.session.relaunch_failed" || ev.Payload["operation"] != operation ||
			ev.Payload["step"] != "runtime" || ev.Payload["cause_type"] != "*errors.errorString" {
			t.Fatalf("event %d = %#v, want relaunch_failed for %s step runtime", i, ev, operation)
		}
		if strings.Contains(fmt.Sprint(ev.Payload), "secret-token") {
			t.Fatalf("telemetry payload leaked the raw error: %v", ev.Payload)
		}
	}

	fc.restoreErr = fmt.Errorf("resume agent mer-1: %w", &sessionmanager.RelaunchError{Step: "runtime", Err: context.DeadlineExceeded})
	_, err = svc.ResumeAgent(context.Background(), "mer-1")
	if errors.As(err, &apiErr) {
		t.Fatalf("deadline must stay unmapped for the 503 path, got %v", err)
	}
	if len(sink.events) != 2 {
		t.Fatalf("a deadline is already counted as ao.http.5xx; events = %#v", sink.events)
	}
	fc.restoreErr = fmt.Errorf("resume agent mer-1: %w", &sessionmanager.RelaunchError{Step: "runtime", Err: context.Canceled})
	_, _ = svc.ResumeAgent(context.Background(), "mer-1")
	if len(sink.events) != 2 {
		t.Fatalf("a client that left mid-relaunch is not a failure to count; events = %#v", sink.events)
	}
	// The capture boundary receives the error, then removes its text before send.
	if len(sentryErrs) != 2 || !strings.Contains(sentryErrs[0].Error(), "secret-token") ||
		sentryTags[1]["operation"] != "restore_session" || sentryTags[1]["step"] != "runtime" {
		t.Fatalf("sentry captures = %v / %v, want the raw error for both operations", sentryErrs, sentryTags)
	}
}

// memMilestones is an in-memory ports.InstallMilestones.
type memMilestones map[string]bool

func (m memMilestones) Claim(name string) (bool, bool) {
	if m[name] {
		return false, true
	}
	m[name] = true
	return true, true
}

func spawnedFirstForInstall(t *testing.T, sink *fakeTelemetrySink) (any, bool) {
	t.Helper()
	for i := len(sink.events) - 1; i >= 0; i-- {
		if sink.events[i].Name == "ao.sessions.spawned" {
			v, ok := sink.events[i].Payload["first_for_install"]
			return v, ok
		}
	}
	t.Fatalf("no ao.sessions.spawned in %#v", sink.events)
	return nil, false
}

func TestSpawnFirstForInstallIsDurableNotTableEmpty(t *testing.T) {
	st := newFakeStore()
	st.projects["mer"] = domain.ProjectRecord{ID: "mer"}
	sink := &fakeTelemetrySink{}
	svc := NewWithDeps(Deps{Manager: &fakeCommander{}, Store: st, Telemetry: sink, Milestones: memMilestones{}})

	if _, _, _, err := svc.Spawn(context.Background(), ports.SpawnConfig{ProjectID: "mer"}); err != nil {
		t.Fatalf("Spawn: %v", err)
	}
	if got, _ := spawnedFirstForInstall(t, sink); got != true {
		t.Fatalf("first spawn first_for_install = %#v, want true", got)
	}
	// The fake store stays empty, so the legacy table-empty event fires again;
	// the durable flag must not.
	if _, _, _, err := svc.Spawn(context.Background(), ports.SpawnConfig{ProjectID: "mer"}); err != nil {
		t.Fatalf("Spawn again: %v", err)
	}
	if got, _ := spawnedFirstForInstall(t, sink); got != false {
		t.Fatalf("second spawn first_for_install = %#v, want false", got)
	}
	var legacy int
	for _, ev := range sink.events {
		if ev.Name == "ao.sessions.first_spawned" {
			legacy++
		}
	}
	if legacy != 2 {
		t.Fatalf("legacy first_session_spawned count = %d, want 2 (kept for continuity)", legacy)
	}
}

func TestSpawnFirstForInstallFalseForUpgradedInstallWithSessions(t *testing.T) {
	st := newFakeStore()
	st.projects["mer"] = domain.ProjectRecord{ID: "mer"}
	st.sessions["old"] = domain.SessionRecord{ID: "old", ProjectID: "mer"}
	sink := &fakeTelemetrySink{}
	milestones := memMilestones{}
	svc := NewWithDeps(Deps{Manager: &fakeCommander{}, Store: st, Telemetry: sink, Milestones: milestones})

	if _, _, _, err := svc.Spawn(context.Background(), ports.SpawnConfig{ProjectID: "mer"}); err != nil {
		t.Fatalf("Spawn: %v", err)
	}
	if got, _ := spawnedFirstForInstall(t, sink); got != false {
		t.Fatalf("first_for_install = %#v, want false for an install with prior sessions", got)
	}
	if !milestones["session_spawned"] {
		t.Fatal("marker not claimed; a later empty table would report a false first")
	}
}

func TestSpawnOmitsFirstForInstallWithoutMilestones(t *testing.T) {
	st := newFakeStore()
	st.projects["mer"] = domain.ProjectRecord{ID: "mer"}
	sink := &fakeTelemetrySink{}
	svc := NewWithDeps(Deps{Manager: &fakeCommander{}, Store: st, Telemetry: sink})

	if _, _, _, err := svc.Spawn(context.Background(), ports.SpawnConfig{ProjectID: "mer"}); err != nil {
		t.Fatalf("Spawn: %v", err)
	}
	if got, ok := spawnedFirstForInstall(t, sink); ok {
		t.Fatalf("first_for_install = %#v, want absent", got)
	}
}

// seedingStore guards the session map so a held spawn can write its seed row
// while another spawn lists sessions.
type seedingStore struct {
	*fakeStore
	mu *sync.Mutex
}

func (s seedingStore) ListAllSessions(ctx context.Context) ([]domain.SessionRecord, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.fakeStore.ListAllSessions(ctx)
}

// seedingCommander persists a seed row before "provisioning", like the real
// manager, and can hold a spawn after that row exists.
type seedingCommander struct {
	*fakeCommander
	store *seedingStore
	hold  map[domain.SessionID]chan struct{}
	ready map[domain.SessionID]chan struct{}
}

func (c *seedingCommander) Spawn(_ context.Context, cfg ports.SpawnConfig) (domain.SessionRecord, int, int, error) {
	id := domain.SessionID(cfg.DisplayName)
	rec := domain.SessionRecord{ID: id, ProjectID: cfg.ProjectID}
	c.store.mu.Lock()
	c.store.sessions[id] = rec
	c.store.mu.Unlock()
	if ready := c.ready[id]; ready != nil {
		close(ready)
	}
	if hold := c.hold[id]; hold != nil {
		<-hold
	}
	return rec, 0, 0, nil
}

type lockedTelemetrySink struct {
	mu     sync.Mutex
	events []ports.TelemetryEvent
}

func (f *lockedTelemetrySink) Emit(_ context.Context, ev ports.TelemetryEvent) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.events = append(f.events, ev)
}
func (f *lockedTelemetrySink) Close(context.Context) error { return nil }

func TestSpawnFirstForInstallSurvivesALaterSpawnFinishingFirst(t *testing.T) {
	st := &seedingStore{fakeStore: newFakeStore(), mu: &sync.Mutex{}}
	st.projects["mer"] = domain.ProjectRecord{ID: "mer"}
	holdA, readyA := make(chan struct{}), make(chan struct{})
	cmd := &seedingCommander{
		fakeCommander: &fakeCommander{},
		store:         st,
		hold:          map[domain.SessionID]chan struct{}{"a": holdA},
		ready:         map[domain.SessionID]chan struct{}{"a": readyA},
	}
	sink := &lockedTelemetrySink{}
	milestones := memMilestones{}
	svc := NewWithDeps(Deps{Manager: cmd, Store: st, Telemetry: sink, Milestones: milestones})
	project := domain.ProjectRecord{ID: "mer"}

	errA := make(chan error, 1)
	go func() {
		_, _, _, err := svc.spawnWithTelemetry(context.Background(), ports.SpawnConfig{ProjectID: "mer", DisplayName: "a"}, project)
		errA <- err
	}()
	<-readyA // A's seed row exists; A is still provisioning.
	if _, _, _, err := svc.spawnWithTelemetry(context.Background(), ports.SpawnConfig{ProjectID: "mer", DisplayName: "b"}, project); err != nil {
		t.Fatalf("spawn B: %v", err)
	}
	if milestones["session_spawned"] {
		t.Fatal("ineligible spawn B claimed the marker while eligible spawn A was in flight")
	}
	close(holdA)
	if err := <-errA; err != nil {
		t.Fatalf("spawn A: %v", err)
	}

	got := map[domain.SessionID]any{}
	sink.mu.Lock()
	for _, ev := range sink.events {
		if ev.Name == "ao.sessions.spawned" {
			got[*ev.SessionID] = ev.Payload["first_for_install"]
		}
	}
	sink.mu.Unlock()
	if got["a"] != true || got["b"] != false {
		t.Fatalf("first_for_install = %#v, want a=true b=false", got)
	}
	if !milestones["session_spawned"] {
		t.Fatal("marker not claimed after A finished")
	}
}

func TestSpawnFirstForInstallFailedEligibleSpawnReleasesTheClaim(t *testing.T) {
	st := newFakeStore()
	st.projects["mer"] = domain.ProjectRecord{ID: "mer"}
	sink := &fakeTelemetrySink{}
	milestones := memMilestones{}
	fc := &fakeCommander{spawnErr: errors.New("boom")}
	svc := NewWithDeps(Deps{Manager: fc, Store: st, Telemetry: sink, Milestones: milestones})

	if _, _, _, err := svc.spawnWithTelemetry(context.Background(), ports.SpawnConfig{ProjectID: "mer"}, domain.ProjectRecord{ID: "mer"}); err == nil {
		t.Fatal("want spawn error")
	}
	if milestones["session_spawned"] || svc.firstSession.eligibleInFlight != 0 {
		t.Fatalf("failed spawn claimed=%t inFlight=%d", milestones["session_spawned"], svc.firstSession.eligibleInFlight)
	}
	fc.spawnErr = nil
	if _, _, _, err := svc.spawnWithTelemetry(context.Background(), ports.SpawnConfig{ProjectID: "mer"}, domain.ProjectRecord{ID: "mer"}); err != nil {
		t.Fatalf("retry: %v", err)
	}
	if got, _ := spawnedFirstForInstall(t, sink); got != true {
		t.Fatalf("retry first_for_install = %#v, want true", got)
	}
}

type expiringStore struct {
	*fakeStore
	archived []domain.ArchivedSession
}

func (s *expiringStore) ListReleasedArchivedSessions(context.Context) ([]domain.ArchivedSession, error) {
	return s.archived, nil
}

type deletingCommander struct {
	*fakeCommander
	deleted []domain.SessionID
	refuse  map[domain.SessionID]error
}

func (c *deletingCommander) DeleteSession(_ context.Context, id domain.SessionID, _ bool) error {
	if err := c.refuse[id]; err != nil {
		return err
	}
	c.deleted = append(c.deleted, id)
	return nil
}

// Retention deletes only sessions archived longer than the setting, passes over
// one a delete refuses, and reports a delete that failed for another reason.
func TestDeleteExpiredDeletesSessionsArchivedLongEnough(t *testing.T) {
	ctx := context.Background()
	now := time.Date(2026, 10, 30, 12, 0, 0, 0, time.UTC)
	store := &expiringStore{fakeStore: newFakeStore(), archived: []domain.ArchivedSession{
		{ID: "mer-old", ArchivedAt: now.AddDate(0, 0, -31)},
		{ID: "mer-shared", ArchivedAt: now.AddDate(0, 0, -40)},
		{ID: "mer-recent", ArchivedAt: now.AddDate(0, 0, -29)},
	}}
	mgr := &deletingCommander{fakeCommander: &fakeCommander{}, refuse: map[domain.SessionID]error{
		"mer-shared": fmt.Errorf("delete mer-shared: %w", domain.ErrSessionHistoryShared),
	}}
	svc := NewWithDeps(Deps{Manager: mgr, Store: store})
	svc.clock = func() time.Time { return now }

	if err := svc.DeleteExpired(ctx, 0); err != nil || len(mgr.deleted) != 0 {
		t.Fatalf("retention off: deleted=%v err=%v", mgr.deleted, err)
	}
	if err := svc.DeleteExpired(ctx, 30); err != nil || !slices.Equal(mgr.deleted, []domain.SessionID{"mer-old"}) {
		t.Fatalf("30 days: deleted=%v err=%v, want only mer-old", mgr.deleted, err)
	}
	mgr.refuse["mer-old"] = errors.New("disk I/O error")
	if err := svc.DeleteExpired(ctx, 30); err == nil || !strings.Contains(err.Error(), "mer-old") {
		t.Fatalf("failed delete err = %v, want it reported", err)
	}
}

// A polled read against a repository stuck in one broken state reports to
// Sentry once per state change, not once per poll (AO-DAEMON-9).
func TestWorkspaceGitReadFailureReportsOncePerStateChange(t *testing.T) {
	root := filepath.Join(t.TempDir(), "w-1")
	read := func(detail string) error {
		return classifyWorkspaceGitError(context.Background(), root, "status", errors.New("git exit"), detail)
	}
	steps := []struct {
		name   string
		run    func() error
		repeat bool
	}{
		{"first failure", func() error { return read("fatal: bad object HEAD") }, false},
		{"same failure on the next poll", func() error { return read("fatal: bad object HEAD") }, true},
		{"and the poll after", func() error { return read("fatal: bad object HEAD") }, true},
		{"a different failure", func() error { return read("fatal: your current branch appears to be broken") }, false},
		{"after a successful read", func() error {
			noteWorkspaceGitReadOK(root, "status")
			return read("fatal: your current branch appears to be broken")
		}, false},
	}
	for _, step := range steps {
		err := step.run()
		var apiErr *apierr.Error
		if !errors.As(err, &apiErr) || apiErr.Code != "WORKSPACE_GIT_READ_FAILED" {
			t.Fatalf("%s: client sees %v, want WORKSPACE_GIT_READ_FAILED", step.name, err)
		}
		if got := sentryobs.IsRepeat(err); got != step.repeat {
			t.Errorf("%s: skipped by Sentry = %v, want %v", step.name, got, step.repeat)
		}
	}
	other := classifyWorkspaceGitError(context.Background(), filepath.Join(t.TempDir(), "w-2"), "status", errors.New("git exit"), "fatal: bad object HEAD")
	if sentryobs.IsRepeat(other) {
		t.Error("a second workspace's first failure was skipped")
	}
}

func TestWorkspaceGitRecoveryIsScopedToOperation(t *testing.T) {
	root := newWorkspaceRepo(t)
	read := func(op string) error {
		return classifyWorkspaceGitError(t.Context(), root, op, errors.New("git exit"), "fatal: bad object HEAD")
	}
	read("diff")
	for _, capped := range []bool{false, true} {
		read("status")
		if capped {
			if _, _, err := gitWorkspaceOutputCapped(t.Context(), root, 1, "status"); err != nil {
				t.Fatal(err)
			}
		} else {
			if _, err := gitWorkspaceOutput(t.Context(), root, "status"); err != nil {
				t.Fatal(err)
			}
		}
		if sentryobs.IsRepeat(read("status")) {
			t.Error("recovered status was still suppressed")
		}
		if !sentryobs.IsRepeat(read("diff")) {
			t.Error("successful status rearmed unrelated diff")
		}
	}
}

type renewingCommander struct {
	*fakeCommander
	renewed []domain.TaskPreparationToken
}

func (c *renewingCommander) RenewTaskPreparation(token domain.TaskPreparationToken) {
	c.renewed = append(c.renewed, token)
}

func TestWorkspaceFileReadsRenewAHeldPreparation(t *testing.T) {
	st := newFakeStore()
	// Still being created: no worktree yet, which the page polls through.
	st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", IsTaskPreparation: true}
	st.sessions["mer-2"] = domain.SessionRecord{ID: "mer-2"}
	commander := &renewingCommander{fakeCommander: &fakeCommander{}}
	svc := &Service{store: st, manager: commander}

	if _, err := svc.ListWorkspaceFiles(context.Background(), "mer-1"); err == nil {
		t.Fatal("listed files of a preparation with no worktree yet")
	}
	if _, err := svc.ListWorkspaceFiles(context.Background(), "mer-2"); err == nil {
		t.Fatal("listed files of a session with no worktree")
	}
	if want := []domain.TaskPreparationToken{"mer-1"}; !slices.Equal(commander.renewed, want) {
		t.Fatalf("renewed = %v, want only the preparation %v", commander.renewed, want)
	}
}

func TestGetAttachmentRecordAllowsAndRenewsHeldPreparation(t *testing.T) {
	st := newFakeStore()
	st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", IsTaskPreparation: true}
	st.sessions["mer-2"] = domain.SessionRecord{ID: "mer-2"}
	commander := &renewingCommander{fakeCommander: &fakeCommander{}}
	svc := &Service{store: st, manager: commander}

	if _, err := svc.Get(context.Background(), "mer-1"); err == nil {
		t.Fatal("Get returned a held preparation")
	}
	rec, err := svc.GetAttachmentRecord(context.Background(), "mer-1")
	if err != nil || rec.ID != "mer-1" {
		t.Fatalf("GetAttachmentRecord(mer-1) = %+v, %v; want mer-1", rec, err)
	}
	if _, err := svc.GetAttachmentRecord(context.Background(), "mer-2"); err != nil {
		t.Fatalf("GetAttachmentRecord(mer-2) err = %v", err)
	}
	if want := []domain.TaskPreparationToken{"mer-1"}; !slices.Equal(commander.renewed, want) {
		t.Fatalf("renewed = %v, want only the preparation %v", commander.renewed, want)
	}
}

// An imported chat whose agent CLI changed between import and first open shows
// the adapter's version message, not the generic "check the daemon log".
func TestResumeAgentShowsImportVersionMessage(t *testing.T) {
	originalCapture := captureRelaunchError
	captureRelaunchError = func(context.Context, error, map[string]string, string) {}
	t.Cleanup(func() { captureRelaunchError = originalCapture })
	versionErr := &ports.ImportRefusedError{Message: "droid: session import supports only verified version 0.251.0"}
	cause := sessionmanager.RelaunchError{Step: "prepare_import", Err: fmt.Errorf("prepare imported session: %w", versionErr)}
	fc := &fakeCommander{restoreErr: fmt.Errorf("resume agent mer-1: %w", &cause)}
	svc := NewWithDeps(Deps{Manager: fc, Store: newFakeStore(), Telemetry: &fakeTelemetrySink{}})

	_, err := svc.ResumeAgent(context.Background(), "mer-1")
	var apiErr *apierr.Error
	if !errors.As(err, &apiErr) || apiErr.Code != "SESSION_IMPORT_RESUME_FAILED" || apiErr.Message != versionErr.Message {
		t.Fatalf("err = %#v, want SESSION_IMPORT_RESUME_FAILED with the version message", err)
	}
}

type uncertainFileSender struct{ *fakeCommander }

func (uncertainFileSender) SendWithDeliveryState(context.Context, domain.SessionID, string, *ports.SpawnAttachment, ports.MessageDeliveryOptions) (ports.MessageDeliveryState, error) {
	return "", sessionmanager.ErrDeliveryUnconfirmed
}

func TestFileSendUnconfirmedPreservesHandle(t *testing.T) {
	svc := &Service{manager: uncertainFileSender{&fakeCommander{}}}
	_, err := svc.SendWithDeliveryState(t.Context(), "mer-1", "check", nil, ports.MessageDeliveryOptions{ClientMessageID: "orbit"})
	var api *apierr.Error
	if !errors.As(err, &api) || api.Code != "SESSION_DELIVERY_UNCONFIRMED" || !strings.Contains(api.Message, "orbit") || strings.Contains(api.Message, "was written") {
		t.Fatalf("delivery failure: %v", err)
	}
}

// A spawn that names an archived session as its parent is refused: that
// session's agent is gone, and an archive that settled its children must not
// gain a live one afterwards.
func TestSpawnRefusesAnArchivedParent(t *testing.T) {
	st := newFakeStore()
	st.projects["mer"] = domain.ProjectRecord{ID: "mer"}
	st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", ProjectID: "mer", Kind: domain.KindWorker, IsTerminated: true}
	cmd := &fakeCommander{}
	_, _, _, err := NewWithDeps(Deps{Manager: cmd, Store: st}).Spawn(context.Background(), ports.SpawnConfig{ProjectID: "mer", Kind: domain.KindWorker, Harness: domain.HarnessClaudeCode, ParentSessionID: "mer-1"})
	var e *apierr.Error
	if !errors.As(err, &e) || e.Code != "PARENT_SESSION_ARCHIVED" || cmd.spawned {
		t.Fatalf("spawn under an archived parent: err = %v, spawned = %v; want PARENT_SESSION_ARCHIVED and no spawn", err, cmd.spawned)
	}
}

// Archive settlement waits for a spawn under way that names a parent, so the
// child it commits is archived too instead of staying live.
func TestSettleChildrenForArchiveWaitsForASpawnUnderWay(t *testing.T) {
	ctx := context.Background()
	st := newFakeStore()
	st.projects["mer"] = domain.ProjectRecord{ID: "mer"}
	st.sessions["lead"] = domain.SessionRecord{ID: "lead", ProjectID: "mer", Kind: domain.KindWorker}
	st.sessions["b"] = domain.SessionRecord{ID: "b", ProjectID: "mer", Kind: domain.KindWorker, ParentSessionID: "lead"}
	entered, release := make(chan struct{}), make(chan struct{})
	cmd := &fakeCommander{
		spawnHook: func(context.Context) { close(entered); <-release },
		spawnFunc: func(cfg ports.SpawnConfig) domain.SessionRecord {
			rec := domain.SessionRecord{ID: "c", ProjectID: "mer", Kind: domain.KindWorker, ParentSessionID: cfg.ParentSessionID}
			st.sessions[rec.ID] = rec
			return rec
		},
	}
	svc := NewWithDeps(Deps{Manager: cmd, Store: st})
	spawned := make(chan error, 1)
	go func() {
		_, _, _, err := svc.Spawn(ctx, ports.SpawnConfig{ProjectID: "mer", Kind: domain.KindWorker, Harness: domain.HarnessClaudeCode, ParentSessionID: "b"})
		spawned <- err
	}()
	<-entered
	settled := make(chan error, 1)
	go func() { settled <- svc.SettleChildrenForArchive(ctx, "lead", ArchiveChildrenArchive) }()
	select {
	case err := <-settled:
		t.Fatalf("settlement finished (err %v) while a child's spawn was under way", err)
	case <-time.After(50 * time.Millisecond):
	}
	close(release)
	if err := <-spawned; err != nil {
		t.Fatalf("spawn: %v", err)
	}
	if err := <-settled; err != nil {
		t.Fatalf("settle: %v", err)
	}
	cmd.killMu.Lock()
	killed := slices.Clone(cmd.killed)
	cmd.killMu.Unlock()
	slices.Sort(killed)
	if want := []domain.SessionID{"b", "c"}; !slices.Equal(killed, want) {
		t.Fatalf("archived = %v, want %v: the child spawned during settlement is archived too", killed, want)
	}
}
