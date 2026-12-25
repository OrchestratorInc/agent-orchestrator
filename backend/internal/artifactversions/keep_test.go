package artifactversions

import (
	"os"
	"path/filepath"
	"slices"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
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
	files, err := h.cap.SaveForKeeping(h.ctx, h.sess)
	if err != nil {
		h.t.Fatal(err)
	}
	if deleted, err := h.store.DeleteTerminatedSessionKeepingArtifacts(h.ctx, domain.KeptArtifactSession{SessionID: h.sess.ID, KeptAt: h.mtime}, files); err != nil || !deleted {
		h.t.Fatalf("delete = %v, %v", deleted, err)
	}
	if err := h.cap.RemoveUnusedVersions(h.ctx, h.sess.ID); err != nil {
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

func TestAFileThatCannotBeSavedStopsTheKeepAndLosesNothing(t *testing.T) {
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
	h.archive()
	if _, err := h.cap.SaveForKeeping(h.ctx, h.sess); err == nil {
		t.Fatal("a failed save did not stop the keep")
	}
	if !slices.Equal(h.bodies("report.html"), []string{"one"}) || !slices.Equal(h.bodies("other.md"), []string{"other"}) {
		t.Fatalf("history after a failed save = %q, %q", h.bodies("report.html"), h.bodies("other.md"))
	}
}
