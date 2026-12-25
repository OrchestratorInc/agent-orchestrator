package artifactversions

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite"
)

func (h *harness) dataDir() string {
	return filepath.Dir(filepath.Dir(h.dir))
}

func TestDeleteSessionRemovesFilesAndVersionsAndKeepsAnEmptyDir(t *testing.T) {
	h := newHarness(t)
	h.write("report.html", "<h1>v1</h1>")
	h.tick()
	h.tick()
	if len(h.versions("report.html")) != 1 || h.blobCount() != 1 {
		t.Fatalf("setup: versions=%d blobs=%d, want one captured version", len(h.versions("report.html")), h.blobCount())
	}

	if err := h.cap.DeleteSession(h.ctx, h.sess.ID); err != nil {
		t.Fatal(err)
	}

	entries, err := os.ReadDir(h.dir)
	if err != nil {
		t.Fatalf("artifact dir should remain for a restore: %v", err)
	}
	if len(entries) != 0 {
		t.Fatalf("artifact dir entries = %v, want empty", entries)
	}
	if vs := h.versions("report.html"); len(vs) != 0 || h.row("report.html").ID != "" {
		t.Fatalf("after delete: row = %+v, versions = %+v, want none", h.row("report.html"), vs)
	}
	if trash, _ := os.ReadDir(filepath.Join(h.dataDir(), trashDir)); len(trash) != 0 {
		t.Fatalf("trash entries = %v, want the moved dir removed", trash)
	}
	// A capture queued behind the delete finds nothing to record.
	h.tick()
	if vs := h.versions("report.html"); len(vs) != 0 {
		t.Fatalf("versions after a later capture = %+v, want none", vs)
	}
}

func TestDeleteSessionLeavesEverythingWhenTheMoveFails(t *testing.T) {
	h := newHarness(t)
	h.write("report.html", "<h1>v1</h1>")
	h.tick()
	h.tick()
	// A file where the trash directory belongs makes the move fail up front.
	if err := os.WriteFile(filepath.Join(h.dataDir(), trashDir), nil, 0o600); err != nil {
		t.Fatal(err)
	}

	if err := h.cap.DeleteSession(h.ctx, h.sess.ID); err == nil {
		t.Fatal("DeleteSession succeeded, want an error")
	}
	if _, err := os.Stat(filepath.Join(h.dir, "report.html")); err != nil {
		t.Fatalf("artifact removed by a failed delete: %v", err)
	}
	if vs := h.versions("report.html"); len(vs) != 1 {
		t.Fatalf("versions after a failed delete = %d, want 1", len(vs))
	}
}

func TestDeleteSessionEmptiesLeftoverTrash(t *testing.T) {
	h := newHarness(t)
	leftover := filepath.Join(h.dataDir(), trashDir, "old-1", "page.html")
	if err := os.MkdirAll(filepath.Dir(leftover), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(leftover, []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}

	if err := h.cap.DeleteSession(h.ctx, h.sess.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Dir(leftover)); !os.IsNotExist(err) {
		t.Fatalf("leftover trash still present: %v", err)
	}
}

func (h *harness) exists(rel string) bool {
	h.t.Helper()
	_, err := os.Lstat(filepath.Join(h.dir, filepath.FromSlash(rel)))
	if err != nil && !os.IsNotExist(err) {
		h.t.Fatal(err)
	}
	return err == nil
}

func TestDeleteEntriesDeletesTheGivenEntriesAndKeepsTheRest(t *testing.T) {
	h := newHarness(t)
	h.write("report.html", "<h1>v1</h1>")
	h.write("copy.html", "<h1>v1</h1>")
	h.write("Brand.icon/icon.json", "{}")
	h.write("start.sh", "echo start")
	h.write("notes/draft.md", "# draft")
	h.write("node_modules/tool/index.js", "module.exports = 1")
	outside := filepath.Join(filepath.Dir(h.dir), "outside.txt")
	if err := os.WriteFile(outside, []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	h.tick()
	h.tick()
	h.write("report.html", "<h1>v2</h1>")
	h.tick()
	h.tick()
	own := h.versions("report.html")[0].SHA256
	shared := h.versions("copy.html")[0].SHA256

	paths := []string{"report.html", "Brand.icon", "notes", "node_modules/tool/index.js", ".versions", "../outside.txt"}
	if err := h.cap.DeleteEntries(h.ctx, h.sess, paths); err != nil {
		t.Fatal(err)
	}

	for _, gone := range []string{"report.html", "Brand.icon"} {
		if h.exists(gone) {
			t.Errorf("%s is still there, want it deleted", gone)
		}
	}
	for _, kept := range []string{"copy.html", "start.sh", "notes/draft.md", "node_modules/tool/index.js"} {
		if !h.exists(kept) {
			t.Errorf("%s was deleted, want it kept", kept)
		}
	}
	if _, err := os.Stat(outside); err != nil {
		t.Errorf("a file outside the artifact directory was deleted: %v", err)
	}
	if len(h.versions("report.html")) != 0 || len(h.versions("Brand.icon/icon.json")) != 0 || h.row("report.html").ID != "" || h.row("Brand.icon").ID != "" {
		t.Fatal("a deleted artifact kept its row or versions")
	}
	if _, ok := h.blob(own); ok {
		t.Fatal("blob only report.html used is still stored")
	}
	if _, ok := h.blob(shared); !ok {
		t.Fatal("blob copy.html still uses was removed")
	}
	if len(h.versions("copy.html")) != 1 || len(h.versions("start.sh")) != 1 || len(h.versions("notes/draft.md")) != 1 {
		t.Fatal("a kept file lost its version history")
	}
	if trash, _ := os.ReadDir(filepath.Join(h.dataDir(), trashDir)); len(trash) != 0 {
		t.Fatalf("trash entries = %v, want the moved files removed", trash)
	}
	h.tick()
	h.tick()
	if vs := h.versions("report.html"); len(vs) != 0 {
		t.Fatalf("versions after a later capture = %+v, want none", vs)
	}
}

func TestDeleteEntriesSkipsAGoneEntryInsteadOfWidening(t *testing.T) {
	h := newHarness(t)
	h.write("report.html", "<h1>v1</h1>")
	h.write("start.sh", "echo start")
	h.write("backup.sql", "-- dump")
	h.tick()
	h.tick()
	h.register("report.html")

	for range 2 {
		if err := h.cap.DeleteEntries(h.ctx, h.sess, []string{"report.html"}); err != nil {
			t.Fatal(err)
		}
	}

	if h.exists("report.html") {
		t.Error("report.html is still there, want it deleted")
	}
	for _, kept := range []string{"start.sh", "backup.sql"} {
		if !h.exists(kept) || len(h.versions(kept)) != 1 {
			t.Errorf("%s or its version was deleted by the repeated delete, want both kept", kept)
		}
	}
}

func TestDeleteEntriesPutsEverythingBackWhenAMoveFails(t *testing.T) {
	if runtime.GOOS == "windows" || os.Geteuid() == 0 {
		t.Skip("needs a directory this user cannot change")
	}
	h := newHarness(t)
	h.write("a.html", "a")
	h.write("locked/b.html", "b")
	h.tick()
	h.tick()
	h.register("a.html")
	h.register("locked/b.html")
	locked := filepath.Join(h.dir, "locked")
	if err := os.Chmod(locked, 0o500); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(locked, 0o700) })

	if err := h.cap.DeleteEntries(h.ctx, h.sess, []string{"a.html", "locked/b.html"}); err == nil {
		t.Fatal("DeleteEntries succeeded, want the failed move's error")
	}

	for _, rel := range []string{"a.html", "locked/b.html"} {
		if !h.exists(rel) || len(h.versions(rel)) != 1 || h.row(rel).RegisteredAt == nil {
			t.Errorf("%s, its version or its registration is gone after a failed delete", rel)
		}
	}
}

type failingArtifactDeletes struct {
	*sqlite.Store
	before func()
}

func (s failingArtifactDeletes) DeleteSessionArtifactsWithVersions(context.Context, domain.SessionID, []string) ([]string, error) {
	if s.before != nil {
		s.before()
	}
	return nil, errors.New("database is locked")
}

func TestDeleteEntriesPutsEverythingBackWhenTheDatabaseFails(t *testing.T) {
	h := newHarness(t)
	h.write("a.html", "a")
	h.write("b.html", "b")
	h.tick()
	h.tick()
	h.register("a.html")
	h.register("b.html")

	if err := New(failingArtifactDeletes{Store: h.store}, h.dataDir(), nil).DeleteEntries(h.ctx, h.sess, []string{"a.html", "b.html"}); err == nil {
		t.Fatal("DeleteEntries succeeded, want the database error")
	}

	for _, rel := range []string{"a.html", "b.html"} {
		if !h.exists(rel) || len(h.versions(rel)) != 1 || h.row(rel).RegisteredAt == nil {
			t.Errorf("%s, its version or its registration is gone after a failed delete", rel)
		}
	}
	if trash, _ := os.ReadDir(filepath.Join(h.dataDir(), trashDir)); len(trash) != 0 {
		t.Fatalf("trash entries = %v, want none left for a later delete to empty", trash)
	}
}

func TestDeleteEntriesKeepsFilesItCannotPutBackFromLaterDeletes(t *testing.T) {
	if runtime.GOOS == "windows" || os.Geteuid() == 0 {
		t.Skip("needs a directory this user cannot change")
	}
	h := newHarness(t)
	h.write("a.html", "a")
	h.tick()
	h.tick()
	h.register("a.html")
	lock := func() { _ = os.Chmod(h.dir, 0o500) }
	t.Cleanup(func() { _ = os.Chmod(h.dir, 0o700) })

	if err := New(failingArtifactDeletes{Store: h.store, before: lock}, h.dataDir(), nil).DeleteEntries(h.ctx, h.sess, []string{"a.html"}); err == nil {
		t.Fatal("DeleteEntries succeeded, want the database error")
	}
	if err := os.Chmod(h.dir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := h.cap.DeleteSession(h.ctx, "other-1"); err != nil {
		t.Fatal(err)
	}

	trash := filepath.Join(h.dataDir(), trashDir)
	entries, _ := os.ReadDir(trash)
	if len(entries) != 1 {
		t.Fatalf("trash entries = %v, want the files that could not go back", entries)
	}
	if got, err := os.ReadFile(filepath.Join(trash, entries[0].Name(), "a.html")); err != nil || string(got) != "a" {
		t.Fatalf("a.html after another session's delete = %q, %v; want it kept", got, err)
	}
}

func TestDeleteArtifactRemovesOnePathAndKeepsSharedBlobs(t *testing.T) {
	h := newHarness(t)
	h.write("report.html", "<h1>v1</h1>")
	h.write("copy.html", "<h1>v1</h1>")
	h.tick()
	h.tick()
	h.write("report.html", "<h1>v2</h1>")
	h.tick()
	h.tick()
	if len(h.versions("report.html")) != 2 || h.blobCount() != 2 {
		t.Fatalf("setup: versions=%d blobs=%d, want 2 and 2", len(h.versions("report.html")), h.blobCount())
	}
	shared := h.versions("copy.html")[0].SHA256
	own := h.versions("report.html")[0].SHA256

	if err := os.Remove(filepath.Join(h.dir, "report.html")); err != nil {
		t.Fatal(err)
	}
	if err := h.cap.DeleteArtifact(h.ctx, h.sess, "report.html"); err != nil {
		t.Fatal(err)
	}

	if vs := h.versions("report.html"); len(vs) != 0 {
		t.Fatalf("versions after delete = %+v, want none", vs)
	}
	if _, ok := h.blob(own); ok {
		t.Fatal("blob only report.html used is still stored")
	}
	if _, ok := h.blob(shared); !ok {
		t.Fatal("blob copy.html still uses was removed")
	}
	if vs := h.versions("copy.html"); len(vs) != 1 {
		t.Fatalf("copy.html versions = %d, want 1", len(vs))
	}
	h.tick()
	h.tick()
	if vs := h.versions("report.html"); len(vs) != 0 {
		t.Fatalf("versions after a later capture = %+v, want none", vs)
	}
}
