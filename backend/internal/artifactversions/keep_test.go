package artifactversions

import (
	"context"
	"crypto/rand"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite"
)

func (h *harness) archive() {
	h.t.Helper()
	h.sess.IsTerminated = true
	if err := h.store.UpdateSession(h.ctx, h.sess); err != nil {
		h.t.Fatal(err)
	}
}

func (h *harness) deleteKeeping() {
	h.t.Helper()
	h.deleteKeepingWhile(func() {})
}

// deleteKeepingWhile runs change between the final save and the clean-up.
func (h *harness) deleteKeepingWhile(change func()) {
	h.t.Helper()
	files, err := h.cap.SaveForKeeping(h.ctx, h.sess)
	if err != nil {
		h.t.Fatal(err)
	}
	if deleted, err := h.store.DeleteTerminatedSessionKeepingArtifacts(h.ctx, domain.KeptArtifactSession{SessionID: h.sess.ID, KeptAt: h.mtime}, files); err != nil || !deleted {
		h.t.Fatalf("delete = %v, %v", deleted, err)
	}
	change()
	if err := h.cap.FinishKeeping(h.ctx, h.sess.ID, files.Gone); err != nil {
		h.t.Fatal(err)
	}
}

// Each file kept with a deleted session keeps its ID and one version, the file
// as it was at the delete. Everything else in the version store goes.
func TestKeepingArtifactsKeepsTheFinalVersionOfEachFile(t *testing.T) {
	h := newHarness(t)
	h.write("report.html", "draft")
	h.write("copy.html", "final")
	h.write("large.bin", "small once")
	h.write("gone.md", "deleted later")
	if err := h.cap.SnapshotTurn(h.ctx, h.sess, []string{"turn-1"}); err != nil {
		t.Fatal(err)
	}
	report, large, gone := h.register("report.html"), h.row("large.bin"), h.register("gone.md")
	h.write("report.html", "final")
	if err := os.Truncate(filepath.Join(h.dir, "large.bin"), MaxFileBytes+1); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(filepath.Join(h.dir, "gone.md")); err != nil {
		t.Fatal(err)
	}
	h.archive()
	h.deleteKeeping()

	if got := h.row("report.html"); got.ID != report.ID || got.RegisteredAt == nil {
		t.Fatalf("report.html = %+v, want artifact %s", got, report.ID)
	}
	if vs := h.versions("report.html"); len(vs) != 1 || vs[0].Version != 2 || !slices.Equal(h.bodies("report.html"), []string{"final"}) {
		t.Fatalf("report.html versions = %+v, want only version 2, the last edit", vs)
	}
	if !slices.Equal(h.bodies("copy.html"), []string{"final"}) {
		t.Fatalf("copy.html = %q", h.bodies("copy.html"))
	}
	if got := h.row("large.bin"); got.ID != large.ID || len(h.versions("large.bin")) != 0 {
		t.Fatalf("large.bin = %+v with %d versions, want its row and no version of older content", got, len(h.versions("large.bin")))
	}
	if h.row("gone.md").ID != "" {
		t.Fatalf("artifact %s of a deleted file was kept", gone.ID)
	}
	var stored []string
	if err := filepath.WalkDir(filepath.Join(h.dir, ".versions"), func(path string, d os.DirEntry, err error) error {
		if err == nil && !d.IsDir() {
			stored = append(stored, d.Name())
		}
		return err
	}); err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(stored, []string{sum("final")}) {
		t.Fatalf("stored = %v, want only the shared final content", stored)
	}

	if err := os.Remove(filepath.Join(h.dir, "report.html")); err != nil {
		t.Fatal(err)
	}
	if err := h.cap.DeleteArtifact(h.ctx, h.sess, "report.html"); err != nil {
		t.Fatal(err)
	}
	if h.row("report.html").ID != "" || !slices.Equal(h.bodies("copy.html"), []string{"final"}) {
		t.Fatal("deleting one kept file left its artifact or took the content another file uses")
	}
	if err := os.Remove(filepath.Join(h.dir, "copy.html")); err != nil {
		t.Fatal(err)
	}
	if err := h.cap.DeleteArtifact(h.ctx, h.sess, "copy.html"); err != nil {
		t.Fatal(err)
	}
	if h.blobCount() != 0 {
		t.Fatal("content of deleted kept files is still stored")
	}
}

// A program can put new content into a file and set its old time again.
func TestKeepingArtifactsReadsAFileWhoseSizeAndTimeAreUnchanged(t *testing.T) {
	h := newHarness(t)
	h.write("report.html", "draft")
	if err := h.cap.SnapshotSession(h.ctx, h.sess); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(h.dir, "report.html")
	if err := os.WriteFile(path, []byte("final"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(path, h.mtime, h.mtime); err != nil {
		t.Fatal(err)
	}
	h.archive()
	h.deleteKeeping()
	if got := h.bodies("report.html"); !slices.Equal(got, []string{"final"}) {
		t.Fatalf("kept content = %q, want the file's", got)
	}
}

type zeros struct{}

func (zeros) Read(p []byte) (int, error) {
	clear(p)
	return len(p), nil
}

// A full disk stops every copy into the version store, but costs no file the
// version that already has its content.
func TestAFailedCopyKeepsAVersionWithTheFilesContent(t *testing.T) {
	h := newHarness(t)
	h.write("report.html", "one")
	h.write("touched.html", "two")
	if err := h.cap.SnapshotSession(h.ctx, h.sess); err != nil {
		t.Fatal(err)
	}
	h.touch("touched.html")
	h.archive()
	random := rand.Reader
	t.Cleanup(func() { rand.Reader = random })
	rand.Reader = zeros{}
	// The only name a copy can now get is taken.
	if err := os.WriteFile(filepath.Join(h.dir, blobsDir, incomingPrefix+"0000000000000000"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	h.deleteKeeping()
	if one, two := h.bodies("report.html"), h.bodies("touched.html"); !slices.Equal(one, []string{"one"}) || !slices.Equal(two, []string{"two"}) {
		t.Fatalf("kept content = %q and %q, want each file's", one, two)
	}
}

// Going back to an older database copy can name content that is gone.
func TestKeepingArtifactsStoresMissingContentAgain(t *testing.T) {
	h := newHarness(t)
	h.write("report.html", "one")
	h.write("cut-off.html", "two")
	if err := h.cap.SnapshotSession(h.ctx, h.sess); err != nil {
		t.Fatal(err)
	}
	if err := errors.Join(os.Remove(filepath.Join(h.dir, blobPath(sum("one")))), os.Truncate(filepath.Join(h.dir, blobPath(sum("two"))), 1)); err != nil {
		t.Fatal(err)
	}
	h.archive()
	h.deleteKeeping()
	if one, two := h.bodies("report.html"), h.bodies("cut-off.html"); !slices.Equal(one, []string{"one"}) || !slices.Equal(two, []string{"two"}) {
		t.Fatalf("kept content = %q and %q, want each file's", one, two)
	}
}

// renamingStore runs a rename once: after a version is added, or at the last
// look at the artifacts, two after it.
type renamingStore struct {
	*sqlite.Store
	afterAppend, atLastList func()
	lists                   int
}

func (s *renamingStore) AppendSessionArtifactVersion(ctx context.Context, v domain.SessionArtifactVersion, keep int) (domain.SessionArtifactVersion, []string, error) {
	out, pruned, err := s.Store.AppendSessionArtifactVersion(ctx, v, keep)
	if s.lists = 2; s.afterAppend != nil {
		s.afterAppend()
		s.afterAppend = nil
	}
	return out, pruned, err
}

func (s *renamingStore) ListSessionArtifacts(ctx context.Context, id domain.SessionID) ([]domain.SessionArtifactRecord, error) {
	if s.lists--; s.lists == 0 && s.atLastList != nil {
		s.atLastList()
	}
	return s.Store.ListSessionArtifacts(ctx, id)
}

func TestAFileRenamedBeforeItsFinalSaveKeepsItsIdentityAndVersion(t *testing.T) {
	h := newHarness(t)
	h.write("a.html", "first")
	h.write("draft.html", "one")
	draft := h.register("draft.html")
	h.archive()
	h.cap.store = &renamingStore{Store: h.store, afterAppend: func() {
		if err := os.Rename(filepath.Join(h.dir, "draft.html"), filepath.Join(h.dir, "report.html")); err != nil {
			t.Error(err)
		}
		h.write("draft.html", "another file")
	}}
	h.deleteKeeping()
	if got := h.row("report.html"); got.ID != draft.ID || got.RegisteredAt == nil || !slices.Equal(h.bodies("report.html"), []string{"one"}) {
		t.Fatalf("report.html = %+v with %q, want artifact %s, registered, and its final version", got, h.bodies("report.html"), draft.ID)
	}
}

// Anything that lists the session's artifacts meanwhile notices the rename.
func TestAFileRenamedDuringTheKeepKeepsItsFinalVersion(t *testing.T) {
	h := newHarness(t)
	h.write("draft.html", "one")
	draft := h.register("draft.html")
	h.archive()
	h.cap.store = &renamingStore{Store: h.store, atLastList: func() {
		if err := os.Rename(filepath.Join(h.dir, "draft.html"), filepath.Join(h.dir, "report.html")); err != nil {
			t.Fatal(err)
		}
		if _, err := h.cap.Track(h.ctx, h.sess, []domain.SessionArtifactRecord{h.row("draft.html")}); err != nil {
			t.Fatal(err)
		}
	}}
	h.deleteKeeping()
	if got := h.row("report.html"); got.ID != draft.ID || !slices.Equal(h.bodies("report.html"), []string{"one"}) {
		t.Fatalf("report.html = %+v with %q, want artifact %s and its final version", got, h.bodies("report.html"), draft.ID)
	}
}

type brokenStore struct{ versionStore }

func (brokenStore) AppendSessionArtifactVersion(context.Context, domain.SessionArtifactVersion, int) (domain.SessionArtifactVersion, []string, error) {
	return domain.SessionArtifactVersion{}, nil, errors.New("disk I/O error")
}

// A file that cannot be saved is kept as it is, without a version of its older
// content. A database error stops the keep instead, and nothing is lost.
func TestOnlyADatabaseErrorStopsTheKeep(t *testing.T) {
	h := newHarness(t)
	h.write("report.html", "one")
	h.write("other.md", "other")
	if err := h.cap.SnapshotSession(h.ctx, h.sess); err != nil {
		t.Fatal(err)
	}
	h.write("report.html", "two")
	// A file where the content's folder goes makes only this one fail.
	if err := os.WriteFile(filepath.Join(h.dir, blobsDir, sum("two")[:2]), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	h.write("other.md", "other, edited")
	h.archive()
	h.cap.store = brokenStore{h.store}
	if _, err := h.cap.SaveForKeeping(h.ctx, h.sess); err == nil {
		t.Fatal("a database error did not stop the keep")
	}
	if !slices.Equal(h.bodies("report.html"), []string{"one"}) || !slices.Equal(h.bodies("other.md"), []string{"other"}) {
		t.Fatalf("history after a stopped keep = %q, %q", h.bodies("report.html"), h.bodies("other.md"))
	}
	h.cap.store = h.store
	report := h.row("report.html").ID
	h.deleteKeeping()
	if h.row("report.html").ID != report || len(h.versions("report.html")) != 0 || !slices.Equal(h.bodies("other.md"), []string{"other, edited"}) {
		t.Fatalf("kept report versions = %d, other = %q", len(h.versions("report.html")), h.bodies("other.md"))
	}
	if body, err := os.ReadFile(filepath.Join(h.dir, "report.html")); err != nil || string(body) != "two" {
		t.Fatalf("kept report = %q, %v", body, err)
	}
}

// A program can remove a file and write it again while the session is deleted.
func TestKeepingArtifactsKeepsTheIdentityOfAFileMissingForAMoment(t *testing.T) {
	h := newHarness(t)
	h.write("report.html", "one")
	h.write("other.md", "other")
	report := h.register("report.html")
	if err := os.Remove(filepath.Join(h.dir, "report.html")); err != nil {
		t.Fatal(err)
	}
	h.archive()
	h.deleteKeepingWhile(func() { h.write("report.html", "two") })
	if got := h.row("report.html"); got.ID != report.ID || got.RegisteredAt == nil {
		t.Fatalf("report.html = %+v, want artifact %s, still registered", got, report.ID)
	}
}

// folderLosingStore moves the artifact folder away once it was scanned.
type folderLosingStore struct {
	versionStore
	dir string
}

func (s folderLosingStore) ApplySessionArtifactChanges(ctx context.Context, id domain.SessionID, changes domain.SessionArtifactChanges) error {
	if err := s.versionStore.ApplySessionArtifactChanges(ctx, id, changes); err != nil {
		return err
	}
	return os.Rename(s.dir, s.dir+"-away")
}

// A folder that cannot be opened says nothing about its files, so it stops the
// keep instead of costing every file its history.
func TestAnArtifactFolderThatCannotBeOpenedStopsTheKeep(t *testing.T) {
	h := newHarness(t)
	h.write("report.html", "one")
	if err := h.cap.SnapshotSession(h.ctx, h.sess); err != nil {
		t.Fatal(err)
	}
	h.write("new.md", "not seen yet")
	h.archive()
	h.cap.store = folderLosingStore{h.store, h.dir}
	if _, err := h.cap.SaveForKeeping(h.ctx, h.sess); !errors.Is(err, ErrScanFailed) {
		t.Fatalf("err = %v, want the keep stopped", err)
	}
}
