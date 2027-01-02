package artifactversions

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"maps"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/sessionartifacts"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/storage/sqlite"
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

// counted maps each path to its artifact ID, as the archive dialog sends them.
func (h *harness) counted(paths ...string) map[string]domain.CountedArtifact {
	h.t.Helper()
	files, err := h.cap.scanAll(h.ctx, h.sess)
	if err != nil {
		h.t.Fatal(err)
	}
	ids := make(map[string]domain.CountedArtifact, len(paths))
	for _, file := range files {
		if slices.Contains(paths, file.Path) {
			ids[file.Path] = domain.CountedArtifact{ID: file.ID, DeleteToken: file.DeleteToken}
		}
	}
	if len(ids) != len(paths) {
		h.t.Fatalf("listed artifacts %v, want %v", ids, paths)
	}
	return ids
}

// files reads every file in the artifact directory, saved versions included.
func (h *harness) files() map[string]string {
	h.t.Helper()
	return readFiles(h.t, h.dir)
}

// pendingFiles reads the files the deletes left set aside, by their path in
// the folder they were moved from.
func (h *harness) pendingFiles() map[string]string {
	h.t.Helper()
	pending := filepath.Join(h.dataDir(), pendingDir)
	entries, err := os.ReadDir(pending)
	if err != nil && !os.IsNotExist(err) {
		h.t.Fatal(err)
	}
	files := make(map[string]string)
	for _, entry := range entries {
		for path, body := range readFiles(h.t, filepath.Join(pending, entry.Name())) {
			if held, rest, ok := strings.Cut(path, "/"); ok && strings.HasPrefix(held, ".delete-") {
				path = rest
			}
			files[path] = body
		}
	}
	return files
}

func readFiles(t *testing.T, root string) map[string]string {
	t.Helper()
	files := make(map[string]string)
	err := filepath.WalkDir(root, func(path string, entry fs.DirEntry, err error) error {
		if err != nil || entry.IsDir() {
			return err
		}
		data, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		rel, err := filepath.Rel(root, path)
		files[filepath.ToSlash(rel)] = string(data)
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
	return files
}

func TestDeleteFilesDeletesTheCountedFilesAndKeepsTheRest(t *testing.T) {
	h := newHarness(t)
	h.needsFileIdentity()
	h.write("report.html", "<h1>v1</h1>")
	h.write("copy.html", "<h1>v1</h1>")
	h.write("Brand.icon/icon.json", "{}")
	h.write("Brand.icon/Assets/logo.png", "png")
	h.write("Brand.icon/.DS_Store", "finder")
	h.write("start.sh", "echo start")
	h.write("notes/draft.md", "# draft")
	h.write("node_modules/tool/index.js", "module.exports = 1")
	if err := os.Symlink("../start.sh", filepath.Join(h.dir, "Brand.icon", "start")); err != nil && runtime.GOOS != "windows" {
		t.Fatal(err)
	}
	h.tick()
	h.tick()
	h.write("report.html", "<h1>v2</h1>")
	h.tick()
	h.tick()
	own := h.versions("report.html")[0].SHA256
	shared := h.versions("copy.html")[0].SHA256
	counted := h.counted("report.html", "Brand.icon/icon.json", "Brand.icon/Assets/logo.png")

	if _, err := h.cap.DeleteFiles(h.ctx, h.sess, counted); err != nil {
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
	for path := range counted {
		if len(h.versions(path)) != 0 || h.row(path).ID != "" {
			t.Fatalf("deleted %s kept its row or versions", path)
		}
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
	if pending, _ := os.ReadDir(filepath.Join(h.dataDir(), pendingDir)); len(pending) != 0 {
		t.Fatalf("pending entries = %v, want the moved files removed", pending)
	}
	kept := h.files()
	if _, err := h.cap.DeleteFiles(h.ctx, h.sess, counted); err == nil {
		t.Fatal("a repeated delete of files already gone succeeded, want it refused")
	}
	if got := h.files(); !maps.Equal(got, kept) {
		t.Fatalf("files after a repeated delete = %v, want %v", got, kept)
	}
	h.tick()
	h.tick()
	if vs := h.versions("report.html"); len(vs) != 0 {
		t.Fatalf("versions after a later capture = %+v, want none", vs)
	}
}

func TestDeleteFilesDeletesNothingWhenACountedFileChanged(t *testing.T) {
	for name, change := range map[string]func(h *harness){
		"removed": func(h *harness) {
			if err := os.Remove(filepath.Join(h.dir, "notes.md")); err != nil {
				h.t.Fatal(err)
			}
		},
		"renamed": func(h *harness) { h.rename("notes.md", "notes-old.md") },
		"swapped": func(h *harness) {
			h.needsFileIdentity()
			h.rename("notes.md", "tmp")
			h.rename("other.md", "notes.md")
			h.rename("tmp", "other.md")
		},
		"bundle gained a file": func(h *harness) { h.write("Brand.icon/extra.png", "png") },
	} {
		t.Run(name, func(t *testing.T) {
			h := newHarness(t)
			h.write("report.html", "report")
			h.write("notes.md", "notes")
			h.write("other.md", "other")
			h.write("Brand.icon/icon.json", "{}")
			h.tick()
			h.tick()
			counted := h.counted("report.html", "notes.md", "Brand.icon/icon.json")
			change(h)
			before := h.files()

			if _, err := h.cap.DeleteFiles(h.ctx, h.sess, counted); err == nil {
				t.Fatal("DeleteFiles succeeded, want it to delete nothing")
			}

			if got := h.files(); !maps.Equal(got, before) {
				t.Fatalf("files after a refused delete = %v, want %v", got, before)
			}
			for _, rel := range []string{"report.html", "Brand.icon/icon.json"} {
				if h.row(rel).ID != counted[rel].ID || len(h.versions(rel)) != 1 {
					t.Errorf("%s lost its artifact or its version, want both kept", rel)
				}
			}
		})
	}
}

func TestDeleteFilesRefusesAnOverwriteWithTheSameArtifactID(t *testing.T) {
	for _, refresh := range []bool{false, true} {
		t.Run(fmt.Sprintf("refresh=%t", refresh), func(t *testing.T) {
			h := newHarness(t)
			h.needsFileIdentity()
			h.write("report.md", "counted")
			h.write("notes.md", "keep")
			h.tick()
			h.tick()
			h.register("report.md")
			counted := h.counted("report.md")
			h.rename("notes.md", "report.md")
			if refresh {
				h.tick()
			}
			if _, err := h.cap.DeleteFiles(h.ctx, h.sess, counted); err == nil || h.files()["report.md"] != "keep" || len(h.versions("report.md")) == 0 {
				t.Fatal("overwrite lost its file or history, or delete reported success")
			}
		})
	}
}

func TestDeleteFilesRefusesRedirectedParent(t *testing.T) {
	for _, stage := range []string{"before scan", "after scan", "rollback"} {
		t.Run(stage, func(t *testing.T) {
			h := newHarness(t)
			h.needsFileIdentity()
			const path = "docs/report.md"
			h.write(path, "counted")
			h.tick()
			h.tick()
			h.register(path)
			counted := h.counted(path)
			outside := filepath.Join(t.TempDir(), "outside")
			redirect := func() {
				parent := filepath.Join(h.dir, "docs")
				if err := os.Rename(parent, outside); err != nil {
					t.Fatal(err)
				}
				if err := os.Symlink(outside, parent); err != nil {
					t.Skip(err)
				}
			}
			c := h.cap
			switch stage {
			case "before scan":
				redirect()
			case "after scan":
				reads := 0
				c.now = func() time.Time {
					reads++
					if reads == 2 {
						redirect()
					}
					return time.Now()
				}
			case "rollback":
				c = New(hookedArtifactDeletes{Store: h.store, before: redirect, err: errDatabaseLocked}, h.dataDir(), nil)
			}
			if _, err := c.DeleteFiles(h.ctx, h.sess, counted); err == nil {
				t.Error("delete succeeded with a redirected parent")
			}
			got := readFiles(t, outside)
			if stage == "rollback" {
				if len(got) != 0 || h.pendingFiles()[path] != "counted" {
					t.Fatal("rollback should leave the file staged and the outside directory untouched")
				}
			} else if got["report.md"] != "counted" {
				t.Fatal("file outside the artifact directory was removed")
			}
		})
	}
}

func TestDeleteFilesKeepsHistoryUnderAFormerDirectory(t *testing.T) {
	h := newHarness(t)
	h.needsFileIdentity()
	h.write("report/draft.md", "draft")
	h.tick()
	h.tick()
	if err := os.RemoveAll(filepath.Join(h.dir, "report")); err != nil {
		t.Fatal(err)
	}
	h.write("report", "counted")
	h.tick()
	h.tick()
	if _, err := h.cap.DeleteFiles(h.ctx, h.sess, h.counted("report")); err != nil {
		t.Fatal(err)
	}
	if h.exists("report") || !slices.Equal(h.bodies("report/draft.md"), []string{"draft"}) {
		t.Fatal("ordinary file delete should keep the former directory's history")
	}
}

func TestDeleteFilesKeepsHistoryOfABundleFileGoneBefore(t *testing.T) {
	const app, gone = "App.app/app.bin", "App.app/old.bin"
	h := newHarness(t)
	h.needsFileIdentity()
	h.write(app, "counted")
	h.write(gone, "old")
	h.tick()
	h.tick()
	if err := os.Remove(filepath.Join(h.dir, filepath.FromSlash(gone))); err != nil {
		t.Fatal(err)
	}
	h.tick()
	h.tick()
	if _, err := h.cap.DeleteFiles(h.ctx, h.sess, h.counted(app)); err != nil {
		t.Fatal(err)
	}
	if h.exists("App.app") || h.row(app).ID != "" {
		t.Error("the counted bundle or its artifact is still there")
	}
	if h.row(gone).ID == "" || !slices.Equal(h.bodies(gone), []string{"old"}) {
		t.Error("a file nobody counted lost its artifact or versions")
	}
}

func TestDeleteFilesDeletesNothingWhenABundleHoldsFilesPastTheListing(t *testing.T) {
	h := newHarness(t)
	h.needsFileIdentity()
	for i := range sessionartifacts.MaxFiles {
		h.write(fmt.Sprintf("App.app/Contents/f%04d.txt", i), "x")
	}
	h.tick()
	rows, err := h.store.ListSessionArtifacts(h.ctx, h.sess.ID)
	if err != nil {
		t.Fatal(err)
	}
	counted := make(map[string]domain.CountedArtifact)
	for _, row := range rows {
		if strings.HasPrefix(row.Path, "App.app/") {
			counted[row.Path] = sessionartifacts.Counted(row)
		}
	}
	if len(counted) != sessionartifacts.MaxFiles {
		t.Fatalf("setup: %d files counted, want %d", len(counted), sessionartifacts.MaxFiles)
	}
	h.write("App.app/Contents/zz-backup.sql", "backup")
	before := h.files()

	if _, err := h.cap.DeleteFiles(h.ctx, h.sess, counted); err == nil {
		t.Fatal("DeleteFiles succeeded, want it to delete nothing")
	}

	if got := h.files(); !maps.Equal(got, before) {
		t.Fatalf("%d files after a refused delete, want the %d there before", len(got), len(before))
	}
}

func TestDeleteFilesDeletesNothingWhenAFileIsReplacedDuringTheDelete(t *testing.T) {
	for name, tc := range map[string]struct {
		replace func(h *harness) error
		reads   string
	}{
		"by a new file": {
			replace: func(h *harness) error { h.write("a.md", "written since"); return nil },
			reads:   "written since",
		},
		"by a link to it": {
			replace: func(h *harness) error {
				return os.Symlink(filepath.Join(h.dir, "b.md"), filepath.Join(h.dir, "a.md"))
			},
			reads: "counted",
		},
	} {
		t.Run(name, func(t *testing.T) {
			h := newHarness(t)
			h.needsFileIdentity()
			h.write("a.md", "counted")
			h.tick()
			h.tick()
			counted := h.counted("a.md")
			reads := 0
			var replaced error
			h.cap.now = func() time.Time {
				reads++
				// The second read names the trash entry, after the files were checked.
				if reads == 2 {
					h.rename("a.md", "b.md")
					replaced = tc.replace(h)
				}
				return time.Now()
			}

			_, err := h.cap.DeleteFiles(h.ctx, h.sess, counted)
			if replaced != nil {
				t.Skip("cannot replace the file here:", replaced)
			}
			if err == nil {
				t.Fatal("DeleteFiles succeeded, want it to delete nothing")
			}

			if got := h.files(); got["a.md"] != tc.reads || got["b.md"] != "counted" {
				t.Fatalf("files after a refused delete = %v, want both kept", got)
			}
			h.tick()
			rows, err := h.store.ListSessionArtifacts(h.ctx, h.sess.ID)
			if err != nil {
				t.Fatal(err)
			}
			if !slices.ContainsFunc(rows, func(row domain.SessionArtifactRecord) bool {
				return row.ID == counted["a.md"].ID && len(h.versions(row.Path)) == 1
			}) {
				t.Fatal("the counted artifact lost its ID or its version, want both kept")
			}
		})
	}
}

func TestDeleteFilesNeverPutsAFileBackOverOneWrittenSince(t *testing.T) {
	h := newHarness(t)
	h.needsFileIdentity()
	h.write("a.html", "counted")
	h.tick()
	h.tick()
	writeAgain := func() { h.write("a.html", "written since") }

	if _, err := New(hookedArtifactDeletes{Store: h.store, before: writeAgain, err: errDatabaseLocked}, h.dataDir(), nil).DeleteFiles(h.ctx, h.sess, h.counted("a.html")); err == nil {
		t.Fatal("DeleteFiles succeeded, want the database error")
	}

	if got := h.files()["a.html"]; got != "written since" {
		t.Fatalf("a.html = %q, want the file written since kept", got)
	}
	pending := filepath.Join(h.dataDir(), pendingDir)
	entries, _ := os.ReadDir(pending)
	if len(entries) != 1 {
		t.Fatalf("pending entries = %v, want the counted file kept there", entries)
	}
	if got, err := os.ReadFile(filepath.Join(pending, entries[0].Name(), "a.html")); err != nil || string(got) != "counted" {
		t.Fatalf("counted a.html set aside = %q, %v; want it kept", got, err)
	}
}

func TestDeleteFilesPutsEverythingBackWhenAMoveFails(t *testing.T) {
	if runtime.GOOS == "windows" || os.Geteuid() == 0 {
		t.Skip("needs a directory this user cannot change")
	}
	for name, locked := range map[string]string{
		"from a folder that cannot change":             "locked",
		"from a folder in a bundle that cannot change": "App.app/Contents",
	} {
		t.Run(name, func(t *testing.T) {
			h := newHarness(t)
			h.needsFileIdentity()
			h.write("a.html", "a")
			h.write(locked+"/b.html", "b")
			h.tick()
			h.tick()
			counted := h.counted("a.html", locked+"/b.html")
			dir := filepath.Join(h.dir, filepath.FromSlash(locked))
			if err := os.Chmod(dir, 0o500); err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = os.Chmod(dir, 0o700) })

			if _, err := h.cap.DeleteFiles(h.ctx, h.sess, counted); err == nil {
				t.Fatal("DeleteFiles succeeded, want the failed move's error")
			}

			for rel, id := range counted {
				if !h.exists(rel) || h.row(rel).ID != id.ID || len(h.versions(rel)) != 1 {
					t.Errorf("%s, its artifact or its version is gone after a failed delete", rel)
				}
			}
		})
	}
}

type hookedArtifactDeletes struct {
	*sqlite.Store
	before, beforeList func()
	err                error
}

var errDatabaseLocked = errors.New("database is locked")

func (s hookedArtifactDeletes) ListSessionArtifacts(ctx context.Context, id domain.SessionID) ([]domain.SessionArtifactRecord, error) {
	if s.beforeList != nil {
		s.beforeList()
	}
	return s.Store.ListSessionArtifacts(ctx, id)
}

func (s hookedArtifactDeletes) DeleteSessionArtifactsWithVersions(ctx context.Context, id domain.SessionID, expected map[string]domain.SessionArtifactRecord, replaced func(domain.SessionArtifactRecord) bool) ([]string, error) {
	if s.before != nil {
		s.before()
	}
	if s.err != nil {
		return nil, s.err
	}
	return s.Store.DeleteSessionArtifactsWithVersions(ctx, id, expected, replaced)
}

func TestDeleteFilesKeepsWhatAWriterChangesInAMovedBundle(t *testing.T) {
	for name, tc := range map[string]struct {
		change        func(h *harness, bundle *os.Root) error
		err           error
		kept, pending map[string]string
	}{
		"new file": {
			change: func(_ *harness, bundle *os.Root) error {
				return bundle.WriteFile("Contents/new.sql", []byte("backup"), 0o600)
			},
			kept: map[string]string{"App.app/Contents/new.sql": "backup"},
		},
		"counted file renamed": {
			change: func(_ *harness, bundle *os.Root) error {
				if err := bundle.Rename("Contents/app.bin", "Contents/old.bin"); !errors.Is(err, fs.ErrNotExist) {
					return errors.Join(errors.New("the counted file is still in the bundle while its artifact is deleted"), err)
				}
				return bundle.WriteFile("Contents/app.bin", []byte("written since"), 0o600)
			},
			kept: map[string]string{"App.app/Contents/app.bin": "written since"},
		},
		"new file where the bundle was made again": {
			change: func(h *harness, bundle *os.Root) error {
				h.write("App.app/Contents/app.bin", "made again")
				return bundle.WriteFile("Contents/new.sql", []byte("backup"), 0o600)
			},
			kept:    map[string]string{"App.app/Contents/app.bin": "made again"},
			pending: map[string]string{"App.app/Contents/new.sql": "backup"},
		},
		"file written at the counted path when the database fails": {
			change: func(_ *harness, bundle *os.Root) error {
				return bundle.WriteFile("Contents/app.bin", []byte("written since"), 0o600)
			},
			err:     errDatabaseLocked,
			kept:    map[string]string{"App.app/Contents/app.bin": "written since"},
			pending: map[string]string{"App.app/Contents/app.bin": "counted"},
		},
	} {
		t.Run(name, func(t *testing.T) {
			const app = "App.app/Contents/app.bin"
			h := newHarness(t)
			h.needsFileIdentity()
			h.write(app, "counted")
			h.tick()
			h.tick()
			counted := h.counted(app)
			bundle, err := os.OpenRoot(filepath.Join(h.dir, "App.app"))
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = bundle.Close() })
			writer := func() {
				if err := tc.change(h, bundle); err != nil {
					t.Fatal(err)
				}
			}

			files := h.files()
			_, err = New(hookedArtifactDeletes{Store: h.store, before: writer, err: tc.err}, h.dataDir(), nil).DeleteFiles(h.ctx, h.sess, counted)
			if runtime.GOOS == "windows" {
				// Windows cannot move a folder another handle holds open, so the delete must refuse and change nothing.
				if err == nil {
					t.Fatal("DeleteFiles succeeded while a writer held the bundle open, want it refused")
				}
				if got := h.files(); !maps.Equal(got, files) {
					t.Errorf("files after the refused delete = %v, want %v", got, files)
				}
				if h.row(app).ID != counted[app].ID || len(h.versions(app)) != 1 {
					t.Error("the counted artifact or its version is gone after the refused delete")
				}
				return
			}
			if !errors.Is(err, tc.err) {
				t.Fatalf("DeleteFiles = %v, want %v", err, tc.err)
			}
			if err := h.cap.DeleteSession(h.ctx, "other-1"); err != nil {
				t.Fatal(err)
			}
			if kept := h.row(app).ID == counted[app].ID && len(h.versions(app)) == 1; kept != (tc.err != nil) {
				t.Errorf("counted artifact and its version kept = %v, want %v", kept, tc.err != nil)
			}

			kept := h.files()
			maps.DeleteFunc(kept, func(path, _ string) bool { return !strings.HasPrefix(path, "App.app/") })
			if !maps.Equal(kept, tc.kept) {
				t.Errorf("App.app holds %v, want %v", kept, tc.kept)
			}
			if got := h.pendingFiles(); !maps.Equal(got, tc.pending) {
				t.Errorf("set aside %v, want %v", got, tc.pending)
			}
		})
	}
}

type hookedErrContext struct {
	context.Context
	hook func()
}

func (c hookedErrContext) Err() error {
	c.hook()
	return c.Context.Err()
}

func TestDeleteFilesRefusesALinkReplacedByAFileDuringTheDelete(t *testing.T) {
	h := newHarness(t)
	h.needsFileIdentity()
	h.write("Kit.app/index.html", "counted")
	if err := os.Symlink("index.html", filepath.Join(h.dir, "Kit.app", "extra.txt")); err != nil {
		t.Skip("cannot make a symlink here:", err)
	}
	h.tick()
	h.tick()
	counted := h.counted("Kit.app/index.html")
	replaced, walked := false, 0
	ctx := hookedErrContext{Context: h.ctx, hook: func() {
		if replaced || h.exists("Kit.app") {
			return
		}
		// Reach the moved bundle by its path: Windows cannot move a folder held open.
		links, _ := filepath.Glob(filepath.Join(h.dataDir(), pendingDir, "*", "Kit.app", "extra.txt"))
		if len(links) != 1 {
			return
		}
		if info, err := os.Lstat(links[0]); err != nil || info.Mode().IsRegular() {
			return
		}
		pending, _ := filepath.Glob(filepath.Join(h.dataDir(), pendingDir, "*", ".delete-*"))
		if len(pending) == 0 {
			return
		}
		walked++
		if walked < 3 {
			return
		}
		replaced = true
		if err := errors.Join(os.Remove(links[0]), os.WriteFile(links[0], []byte("work"), 0o600)); err != nil {
			t.Error(err)
		}
	}}

	if _, err := h.cap.DeleteFiles(ctx, h.sess, counted); err == nil {
		t.Error("DeleteFiles succeeded, want it to delete nothing")
	}

	if !replaced {
		t.Fatal("setup: the link was not replaced during the delete")
	}
	if got := h.files(); got["Kit.app/extra.txt"] != "work" || got["Kit.app/index.html"] != "counted" {
		t.Fatalf("files after a refused delete = %v, want both kept", got)
	}
}

func TestDeleteFilesKeepsToolFilesInABundle(t *testing.T) {
	const app = "App.app/Contents/app.bin"
	h := newHarness(t)
	h.needsFileIdentity()
	h.write(app, "counted")
	h.write("App.app/.DS_Store", "finder")
	tools := map[string]string{
		"App.app/.git/HEAD":                  "ref: refs/heads/main",
		"App.app/Contents/.git":              "gitdir: elsewhere",
		"App.app/node_modules/tool/index.js": "module.exports = 1",
	}
	for path, body := range tools {
		h.write(path, body)
	}
	h.tick()
	h.tick()

	if _, err := h.cap.DeleteFiles(h.ctx, h.sess, h.counted(app)); err != nil {
		t.Fatal(err)
	}

	kept := h.files()
	maps.DeleteFunc(kept, func(path, _ string) bool { return !strings.HasPrefix(path, "App.app/") })
	if !maps.Equal(kept, tools) {
		t.Errorf("App.app holds %v, want %v", kept, tools)
	}
	if pending := h.pendingFiles(); len(pending) != 0 {
		t.Errorf("set aside %v, want nothing", pending)
	}
}

func TestDeleteFilesKeepsARegistrationMadeDuringTheDelete(t *testing.T) {
	const app, added = "App.app/Contents/app.bin", "App.app/new.md"
	h := newHarness(t)
	h.needsFileIdentity()
	h.write(app, "counted")
	h.tick()
	h.tick()
	counted := h.counted(app)
	registered := false
	register := func() {
		if registered || h.exists("App.app") {
			return
		}
		registered = true
		h.write(added, "# notes")
		registration, err := sessionartifacts.Registrable(h.dir, added)
		if err == nil {
			_, _, err = h.store.AddSessionArtifacts(h.ctx, h.sess.ID, []domain.SessionArtifactRegistration{registration}, time.Now())
		}
		if err != nil {
			t.Fatal(err)
		}
	}

	if _, err := New(hookedArtifactDeletes{Store: h.store, before: register, beforeList: register}, h.dataDir(), nil).DeleteFiles(h.ctx, h.sess, counted); err != nil {
		t.Fatal(err)
	}

	if h.exists(app) || h.row(app).ID != "" {
		t.Error("the counted file or its artifact is still there")
	}
	if !registered || !h.exists(added) || h.row(added).RegisteredAt == nil {
		t.Errorf("registered during the delete = %v, %s kept = %v with row %+v; want the file and its registration kept", registered, added, h.exists(added), h.row(added))
	}
}

func TestDeleteFilesRestoresFilesAfterADelayedRegistration(t *testing.T) {
	h := newHarness(t)
	h.needsFileIdentity()
	h.write("report.md", "old")
	stale, err := sessionartifacts.Registrable(h.dir, "report.md")
	if err != nil {
		t.Fatal(err)
	}
	h.rename("report.md", "old.md")
	h.write("report.md", "counted")
	h.write("a.md", "sibling")
	h.tick()
	h.tick()
	counted := h.counted("a.md", "report.md")
	register := func() {
		if _, _, err := h.store.AddSessionArtifacts(h.ctx, h.sess.ID, []domain.SessionArtifactRegistration{stale}, time.Now()); err != nil {
			t.Fatal(err)
		}
	}
	c := New(hookedArtifactDeletes{Store: h.store, before: register}, h.dataDir(), nil)
	if _, err := c.DeleteFiles(h.ctx, h.sess, counted); err == nil {
		t.Error("delete succeeded after a stale registration")
	}
	if h.files()["report.md"] != "counted" || h.files()["a.md"] != "sibling" || len(h.versions("report.md")) != 1 || len(h.versions("a.md")) != 1 {
		t.Fatal("stale registration lost files or history")
	}
}

func TestDeleteFilesKeepsAReplacementRegisteredAtTheCountedPath(t *testing.T) {
	const path = "report.md"
	h := newHarness(t)
	h.needsFileIdentity()
	h.write(path, "counted")
	h.write("other.md", "also counted")
	h.tick()
	h.tick()
	original := h.register(path)
	counted := h.counted(path, "other.md")
	var replacement domain.FileIdentity
	register := func() {
		h.write(path, "replacement")
		registration, err := sessionartifacts.Registrable(h.dir, path)
		if err != nil {
			t.Fatal(err)
		}
		replacement = registration.File
		if _, _, err := h.store.AddSessionArtifacts(h.ctx, h.sess.ID, []domain.SessionArtifactRegistration{registration}, time.Now()); err != nil {
			t.Fatal(err)
		}
		if replacement == original.File || h.row(path).ID != original.ID {
			t.Fatal("expected a different file registered under the same ID")
		}
	}

	kept, err := New(hookedArtifactDeletes{Store: h.store, before: register}, h.dataDir(), nil).DeleteFiles(h.ctx, h.sess, counted)
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(kept, []string{original.ID}) {
		t.Errorf("kept = %v, want the replaced artifact %s", kept, original.ID)
	}

	if got := h.row(path); got.ID != original.ID || got.File != replacement || got.RegisteredAt == nil {
		t.Errorf("replacement registration lost: %+v", got)
	}
	if h.files()[path] != "replacement" || !slices.Equal(h.bodies(path), []string{"counted"}) {
		t.Error("replacement or its version history lost")
	}
	if h.exists("other.md") || h.row("other.md").ID != "" || len(h.versions("other.md")) != 0 {
		t.Error("unchanged counted file, row or versions kept")
	}
}

func TestDeleteFilesPutsEverythingBackWhenTheDatabaseFails(t *testing.T) {
	h := newHarness(t)
	h.needsFileIdentity()
	h.write("a.html", "a")
	h.write("b.html", "b")
	h.tick()
	h.tick()
	h.register("a.html")
	h.register("b.html")

	if _, err := New(hookedArtifactDeletes{Store: h.store, err: errDatabaseLocked}, h.dataDir(), nil).DeleteFiles(h.ctx, h.sess, h.counted("a.html", "b.html")); err == nil {
		t.Fatal("DeleteFiles succeeded, want the database error")
	}

	for _, rel := range []string{"a.html", "b.html"} {
		if !h.exists(rel) || len(h.versions(rel)) != 1 || h.row(rel).RegisteredAt == nil {
			t.Errorf("%s, its version or its registration is gone after a failed delete", rel)
		}
	}
	if pending, _ := os.ReadDir(filepath.Join(h.dataDir(), pendingDir)); len(pending) != 0 {
		t.Fatalf("pending entries = %v, want none left", pending)
	}
}

func TestDeleteFilesKeepsFilesItCannotPutBackFromLaterDeletes(t *testing.T) {
	if runtime.GOOS == "windows" || os.Geteuid() == 0 {
		t.Skip("needs a directory this user cannot change")
	}
	h := newHarness(t)
	h.needsFileIdentity()
	h.write("a.html", "a")
	h.tick()
	h.tick()
	h.register("a.html")
	lock := func() { _ = os.Chmod(h.dir, 0o500) }
	t.Cleanup(func() { _ = os.Chmod(h.dir, 0o700) })

	if _, err := New(hookedArtifactDeletes{Store: h.store, before: lock, err: errDatabaseLocked}, h.dataDir(), nil).DeleteFiles(h.ctx, h.sess, h.counted("a.html")); err == nil {
		t.Fatal("DeleteFiles succeeded, want the database error")
	}
	if err := os.Chmod(h.dir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := h.cap.DeleteSession(h.ctx, "other-1"); err != nil {
		t.Fatal(err)
	}
	if err := os.RemoveAll(filepath.Join(h.dataDir(), trashDir)); err != nil {
		t.Fatal(err)
	}

	if got := h.pendingFiles(); !maps.Equal(got, map[string]string{"a.html": "a"}) {
		t.Fatalf("set aside after another session's delete and an older daemon's emptied trash = %v, want a.html kept", got)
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
