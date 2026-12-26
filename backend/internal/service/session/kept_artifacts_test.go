package session

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/sessionartifacts"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/sqlitetest"
	sqlitestore "github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/store"
)

// storeDeletingCommander deletes sessions through the store, as the manager does.
type storeDeletingCommander struct {
	*fakeCommander
	store *sqlitestore.Store
}

type refusingDeleteCommander struct{ *fakeCommander }

func (c *refusingDeleteCommander) DeleteSession(context.Context, domain.SessionID, bool) error {
	return errors.New("synthetic delete refusal")
}

type lookupErrorKeptStore struct {
	*sqlitestore.Store
	lookupError bool
}

func (s *lookupErrorKeptStore) GetSession(ctx context.Context, id domain.SessionID) (domain.SessionRecord, bool, error) {
	if s.lookupError {
		return domain.SessionRecord{}, false, errors.New("synthetic lookup failure")
	}
	return s.Store.GetSession(ctx, id)
}

type deleteThenRefuseCommander struct {
	*fakeCommander
	store *sqlitestore.Store
}

type lookupErrorRefusingCommander struct {
	*fakeCommander
	store *lookupErrorKeptStore
}

type gatedDeleteCommander struct {
	*fakeCommander
	store        *sqlitestore.Store
	mu           sync.Mutex
	calls        int
	winnerInside chan struct{}
	release      chan struct{}
	loserInside  chan struct{}
}

func (c *gatedDeleteCommander) DeleteSession(ctx context.Context, id domain.SessionID, _ bool) error {
	c.mu.Lock()
	c.calls++
	call := c.calls
	c.mu.Unlock()
	if call == 1 {
		close(c.winnerInside)
		<-c.release
		deleted, err := c.store.DeleteTerminatedSession(ctx, id)
		if err != nil {
			return err
		}
		if !deleted {
			return errors.New("synthetic winner found no session")
		}
		return nil
	}
	close(c.loserInside)
	return errors.New("synthetic operation in progress")
}

func (c *lookupErrorRefusingCommander) DeleteSession(context.Context, domain.SessionID, bool) error {
	c.store.lookupError = true
	return errors.New("synthetic delete refusal")
}

func (c *deleteThenRefuseCommander) DeleteSession(ctx context.Context, id domain.SessionID, _ bool) error {
	if _, err := c.store.DeleteTerminatedSession(ctx, id); err != nil {
		return err
	}
	return errors.New("synthetic post-delete error")
}

func (c *storeDeletingCommander) DeleteSession(ctx context.Context, id domain.SessionID, _ bool) error {
	deleted, err := c.store.DeleteTerminatedSession(ctx, id)
	if err != nil {
		return err
	}
	if !deleted {
		return errors.New("session not deleted")
	}
	return nil
}

// dirEmptier deletes a session's artifact files and leaves the directory, as
// the production deleter does.
type dirEmptier struct{ dataDir string }

func (d dirEmptier) DeleteSession(_ context.Context, id domain.SessionID) error {
	dir := sessionartifacts.Dir(d.dataDir, id)
	entries, err := os.ReadDir(dir)
	if err != nil {
		return err
	}
	for _, entry := range entries {
		if err := os.RemoveAll(filepath.Join(dir, entry.Name())); err != nil {
			return err
		}
	}
	return nil
}

type keptFixture struct {
	svc     *Service
	store   *sqlitestore.Store
	dataDir string
	now     time.Time
}

func newKeptFixture(t *testing.T) keptFixture {
	t.Helper()
	dataDir := t.TempDir()
	store := sqlitetest.MustOpenAt(t, dataDir)
	now := time.Date(2026, 11, 16, 10, 0, 0, 0, time.UTC)
	if err := store.UpsertProject(context.Background(), domain.ProjectRecord{ID: "mer", Path: "/tmp/mer", RegisteredAt: now}); err != nil {
		t.Fatal(err)
	}
	svc := NewWithDeps(Deps{
		Manager: &storeDeletingCommander{fakeCommander: &fakeCommander{}, store: store}, Store: store, DataDir: dataDir,
		ArtifactDeleter: dirEmptier{dataDir: dataDir}, Clock: func() time.Time { return now },
	})
	return keptFixture{svc: svc, store: store, dataDir: dataDir, now: now}
}

// archivedSession creates an archived session with no worktree, named name,
// with the given files in its artifact directory and the first registered.
func (f keptFixture) archivedSession(t *testing.T, name string, files ...string) domain.SessionID {
	t.Helper()
	ctx := context.Background()
	rec, err := f.store.CreateSession(ctx, domain.SessionRecord{
		ProjectID: "mer", Kind: domain.KindWorker, Harness: domain.HarnessClaudeCode, DisplayName: name,
		Activity: domain.Activity{State: domain.ActivityIdle, LastActivityAt: f.now}, CreatedAt: f.now, UpdatedAt: f.now,
	})
	if err != nil {
		t.Fatal(err)
	}
	rec.IsTerminated = true
	if err := f.store.UpdateSession(ctx, rec); err != nil {
		t.Fatal(err)
	}
	dir := sessionartifacts.Dir(f.dataDir, rec.ID)
	for _, rel := range append(files, sessionartifacts.VersionsDir+"/blobs/ab/abc") {
		path := filepath.Join(dir, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte("x"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	if len(files) > 0 {
		if _, _, err := f.store.AddSessionArtifacts(ctx, rec.ID, []domain.SessionArtifactRegistration{{Path: files[0]}}, f.now); err != nil {
			t.Fatal(err)
		}
	}
	return rec.ID
}

// Deleting a session and keeping its artifacts leaves its files, view only,
// listed under its project and served from the same directory, while its
// version history goes with it. Deleting the last file takes the rest.
func TestDeleteKeepingArtifactsKeepsTheFilesUntilEachIsDeleted(t *testing.T) {
	ctx := context.Background()
	f := newKeptFixture(t)
	id := f.archivedSession(t, "Quarterly report", "report.html", "img/chart.png")
	dir := sessionartifacts.Dir(f.dataDir, id)

	if err := f.svc.DeleteKeepingArtifacts(ctx, id, false); err != nil {
		t.Fatalf("DeleteKeepingArtifacts: %v", err)
	}
	if _, found, _ := f.store.GetSession(ctx, id); found {
		t.Fatal("session row survived")
	}
	if _, err := os.Stat(filepath.Join(dir, "report.html")); err != nil {
		t.Fatalf("kept file gone: %v", err)
	}
	if _, err := os.Stat(filepath.Join(dir, sessionartifacts.VersionsDir)); !os.IsNotExist(err) {
		t.Fatalf("version history kept: %v", err)
	}

	sets, err := f.svc.ListKeptArtifacts(ctx)
	if err != nil || len(sets) != 1 {
		t.Fatalf("kept sets = %+v, %v", sets, err)
	}
	set := sets[0]
	if set.SessionID != id || set.ProjectID != "mer" || set.Title != "Quarterly report" || !set.SessionDeleted || !set.At.Equal(f.now) {
		t.Fatalf("kept set = %+v", set)
	}
	var paths []string
	for _, file := range set.Files {
		paths = append(paths, file.Path)
		if file.Path == "report.html" && (!file.Registered || file.ID == "") {
			t.Fatalf("report.html lost its registration: %+v", file)
		}
	}
	if !slices.Equal(paths, []string{"img/chart.png", "report.html"}) {
		t.Fatalf("kept files = %v", paths)
	}

	if location, err := f.svc.ArtifactLocation(ctx, id); err != nil || location != dir {
		t.Fatalf("ArtifactLocation = %q, %v; want %q", location, err, dir)
	}
	stand, kept, err := f.svc.ArtifactSession(ctx, id)
	if err != nil || !kept || stand.Metadata.ArtifactDir != dir || !stand.IsTerminated || len(stand.ArtifactFiles) != 2 {
		t.Fatalf("ArtifactSession = %+v, %v, %v", stand, kept, err)
	}

	if rec, kept, err := f.svc.ArtifactRecord(ctx, id); err != nil || !kept || rec.Metadata.ArtifactDir != dir || !rec.IsTerminated {
		t.Fatalf("ArtifactRecord = %+v, %v, %v", rec, kept, err)
	}

	for _, rel := range []string{"report.html", "img/chart.png"} {
		if err := os.Remove(filepath.Join(dir, filepath.FromSlash(rel))); err != nil {
			t.Fatal(err)
		}
		if err := f.svc.ForgetKeptArtifact(ctx, id, rel); err != nil {
			t.Fatalf("ForgetKeptArtifact(%s): %v", rel, err)
		}
	}
	if _, err := os.Stat(dir); !os.IsNotExist(err) {
		t.Fatalf("empty kept dir left behind: %v", err)
	}
	if sets, err := f.svc.ListKeptArtifacts(ctx); err != nil || len(sets) != 0 {
		t.Fatalf("kept sets after the last delete = %+v, %v", sets, err)
	}
	if _, _, err := f.svc.ArtifactRecord(ctx, id); !isNotFound(err) {
		t.Fatalf("ArtifactRecord after the last delete err = %v, want not found", err)
	}
	if _, _, err := f.svc.ArtifactSession(ctx, id); !isNotFound(err) {
		t.Fatalf("ArtifactSession after the last delete err = %v, want not found", err)
	}
}

func TestDeleteKeepingArtifactsRollsBackKeptRecordWhenSessionDeleteFails(t *testing.T) {
	ctx := context.Background()
	f := newKeptFixture(t)
	id := f.archivedSession(t, "Report", "report.md")
	f.svc.manager = &refusingDeleteCommander{fakeCommander: &fakeCommander{}}

	err := f.svc.DeleteKeepingArtifacts(ctx, id, false)
	if err == nil {
		t.Fatal("DeleteKeepingArtifacts succeeded despite synthetic delete refusal")
	}
	if _, found, getErr := f.store.GetSession(ctx, id); getErr != nil || !found {
		t.Fatalf("session after refusal: found=%v err=%v", found, getErr)
	}
	rows, getErr := f.store.ListKeptArtifacts(ctx, id)
	if getErr != nil || len(rows) != 0 {
		t.Fatalf("kept artifact copy after refusal: rows=%+v err=%v", rows, getErr)
	}
	sets, listErr := f.svc.ListKeptArtifacts(ctx)
	if listErr != nil || len(sets) != 0 {
		t.Fatalf("kept sets after refusal = %+v, %v; want none", sets, listErr)
	}
}

func TestDeleteKeepingArtifactsFailurePreservesOtherKeptRecords(t *testing.T) {
	ctx := context.Background()
	f := newKeptFixture(t)
	keptID := f.archivedSession(t, "Already kept", "kept.md")
	if err := f.svc.DeleteKeepingArtifacts(ctx, keptID, false); err != nil {
		t.Fatal(err)
	}
	id := f.archivedSession(t, "Report", "report.md")
	f.svc.manager = &refusingDeleteCommander{fakeCommander: &fakeCommander{}}
	if err := f.svc.DeleteKeepingArtifacts(ctx, id, false); err == nil {
		t.Fatal("DeleteKeepingArtifacts succeeded despite synthetic delete refusal")
	}
	if _, found, err := f.store.GetKeptArtifactSession(ctx, keptID); err != nil || !found {
		t.Fatalf("preexisting kept record: found=%v err=%v", found, err)
	}
}

func TestDeleteKeepingArtifactsFailureLeavesKeptCopyWhenSessionLookupFails(t *testing.T) {
	ctx := context.Background()
	f := newKeptFixture(t)
	id := f.archivedSession(t, "Report", "report.md")
	store := &lookupErrorKeptStore{Store: f.store}
	f.svc.store = store
	f.svc.manager = &lookupErrorRefusingCommander{fakeCommander: &fakeCommander{}, store: store}

	if err := f.svc.DeleteKeepingArtifacts(ctx, id, false); err == nil {
		t.Fatal("DeleteKeepingArtifacts succeeded despite synthetic delete refusal")
	}
	if _, found, err := f.store.GetSession(ctx, id); err != nil || !found {
		t.Fatalf("session after refusal: found=%v err=%v", found, err)
	}
	rows, err := f.store.ListKeptArtifacts(ctx, id)
	if err != nil || len(rows) != 1 || rows[0].Path != "report.md" {
		t.Fatalf("kept copy after lookup failure = %+v, %v; want report.md", rows, err)
	}
}

func TestDeleteKeepingArtifactsPreservesKeptCopyWhenDeleteReturnsAfterRemoval(t *testing.T) {
	ctx := context.Background()
	f := newKeptFixture(t)
	id := f.archivedSession(t, "Report", "report.md")
	f.svc.manager = &deleteThenRefuseCommander{fakeCommander: &fakeCommander{}, store: f.store}

	if err := f.svc.DeleteKeepingArtifacts(ctx, id, false); err == nil {
		t.Fatal("DeleteKeepingArtifacts succeeded despite synthetic post-delete error")
	}
	if _, found, err := f.store.GetSession(ctx, id); err != nil || found {
		t.Fatalf("session after post-delete error: found=%v err=%v", found, err)
	}
	if _, found, err := f.store.GetKeptArtifactSession(ctx, id); err != nil || !found {
		t.Fatalf("kept record after post-delete error: found=%v err=%v", found, err)
	}
}

func TestDeleteKeepingArtifactsConcurrentLoserDoesNotEraseWinnerCopy(t *testing.T) {
	ctx := context.Background()
	f := newKeptFixture(t)
	id := f.archivedSession(t, "Report", "report.md")
	gate := &gatedDeleteCommander{
		fakeCommander: &fakeCommander{}, store: f.store,
		winnerInside: make(chan struct{}), release: make(chan struct{}), loserInside: make(chan struct{}),
	}
	f.svc.manager = gate
	winnerResult := make(chan error, 1)
	go func() { winnerResult <- f.svc.DeleteKeepingArtifacts(ctx, id, false) }()
	<-gate.winnerInside
	loserResult := make(chan error, 1)
	go func() { loserResult <- f.svc.DeleteKeepingArtifacts(ctx, id, false) }()
	<-gate.loserInside
	if err := <-loserResult; err == nil {
		t.Fatal("losing delete succeeded")
	}
	close(gate.release)
	if err := <-winnerResult; err != nil {
		t.Fatalf("winning delete: %v", err)
	}
	rows, err := f.store.ListKeptArtifacts(ctx, id)
	if err != nil || len(rows) != 1 || rows[0].Path != "report.md" {
		t.Fatalf("kept copy after winning delete = %+v, %v; want report.md", rows, err)
	}
}

func TestDeleteKeepingArtifactsFailurePreservesPreexistingSameSessionCopy(t *testing.T) {
	ctx := context.Background()
	f := newKeptFixture(t)
	id := f.archivedSession(t, "Report", "report.md")
	if err := f.store.KeepSessionArtifacts(ctx, domain.KeptArtifactSession{
		SessionID: id, ProjectID: "mer", Title: "earlier kept snapshot", KeptAt: f.now.Add(-time.Hour),
	}); err != nil {
		t.Fatal(err)
	}
	f.svc.manager = &refusingDeleteCommander{fakeCommander: &fakeCommander{}}
	if err := f.svc.DeleteKeepingArtifacts(ctx, id, false); err == nil {
		t.Fatal("DeleteKeepingArtifacts succeeded despite synthetic delete refusal")
	}
	rows, err := f.store.ListKeptArtifacts(ctx, id)
	if err != nil || len(rows) != 1 || rows[0].Path != "report.md" {
		t.Fatalf("kept copy after refusal = %+v, %v; want preexisting report.md", rows, err)
	}
}

// A session without artifact files is simply deleted, and a plain delete takes
// the files and forgets a kept record an earlier, failed keeping delete left.
func TestDeleteWithoutKeepingLeavesNothingKept(t *testing.T) {
	ctx := context.Background()
	f := newKeptFixture(t)
	empty := f.archivedSession(t, "Nothing")
	if err := f.svc.DeleteKeepingArtifacts(ctx, empty, false); err != nil {
		t.Fatalf("DeleteKeepingArtifacts: %v", err)
	}
	withFiles := f.archivedSession(t, "Report", "report.md")
	if err := f.store.KeepSessionArtifacts(ctx, domain.KeptArtifactSession{SessionID: withFiles, ProjectID: "mer", KeptAt: f.now}); err != nil {
		t.Fatal(err)
	}
	if err := f.svc.Delete(ctx, withFiles, false); err != nil {
		t.Fatalf("Delete: %v", err)
	}
	if _, err := os.Stat(sessionartifacts.Dir(f.dataDir, withFiles)); !os.IsNotExist(err) {
		t.Fatalf("artifact dir kept: %v", err)
	}
	if _, found, err := f.store.GetKeptArtifactSession(ctx, withFiles); err != nil || found {
		t.Fatalf("kept record left: %v, %v", found, err)
	}
	if sets, err := f.svc.ListKeptArtifacts(ctx); err != nil || len(sets) != 0 {
		t.Fatalf("kept sets = %+v, %v", sets, err)
	}
}

// Retention deletes expired sessions and keeps the artifacts of those that
// have any.
func TestDeleteExpiredKeepsArtifactsOfTheSessionsItDeletes(t *testing.T) {
	ctx := context.Background()
	f := newKeptFixture(t)
	withFiles := f.archivedSession(t, "Report", "report.md")
	without := f.archivedSession(t, "Nothing")
	// The store stamps archived_at with the wall clock, so expiry is measured from it, not from the fixture's date.
	f.svc.clock = func() time.Time { return time.Now().AddDate(0, 0, 60) }

	if err := f.svc.DeleteExpired(ctx, 30); err != nil {
		t.Fatalf("DeleteExpired: %v", err)
	}
	for _, id := range []domain.SessionID{withFiles, without} {
		if _, found, _ := f.store.GetSession(ctx, id); found {
			t.Fatalf("expired session %s not deleted", id)
		}
	}
	sets, err := f.svc.ListKeptArtifacts(ctx)
	if err != nil || len(sets) != 1 || sets[0].SessionID != withFiles {
		t.Fatalf("kept sets = %+v, %v; want %s's", sets, err, withFiles)
	}
}

// A removed project's sessions keep their rows, which no project lists, so
// their artifacts are listed as kept, with no project.
func TestListKeptArtifactsIncludesRemovedProjectSessions(t *testing.T) {
	ctx := context.Background()
	f := newKeptFixture(t)
	id := f.archivedSession(t, "Report", "report.md")
	f.archivedSession(t, "Nothing")
	if sets, err := f.svc.ListKeptArtifacts(ctx); err != nil || len(sets) != 0 {
		t.Fatalf("kept sets before removal = %+v, %v", sets, err)
	}
	if ok, err := f.store.ArchiveProject(ctx, "mer", f.now); err != nil || !ok {
		t.Fatalf("archive project = %v, %v", ok, err)
	}
	sets, err := f.svc.ListKeptArtifacts(ctx)
	if err != nil || len(sets) != 1 {
		t.Fatalf("kept sets = %+v, %v", sets, err)
	}
	if set := sets[0]; set.SessionID != id || set.ProjectID != "" || set.SessionDeleted || set.Title != "Report" || len(set.Files) != 1 {
		t.Fatalf("kept set = %+v", set)
	}
}
