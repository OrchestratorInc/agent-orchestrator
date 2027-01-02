package artifactversions

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	sessionsvc "github.com/OrchestratorInc/agent-orchestrator/backend/internal/service/session"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/sessionartifacts"
)

func (h *harness) needsFileIdentity() {
	h.t.Helper()
	h.write("probe", "x")
	observation, err := sessionartifacts.Observe(h.ctx, h.dir, nil)
	if err != nil {
		h.t.Fatal(err)
	}
	for _, row := range observation.Changes(nil, time.Now(), func() string { return "probe" }).Insert {
		if !row.File.SameFile(row.File) {
			h.t.Skip("this file system does not report stable file identity")
		}
	}
	if err := os.Remove(filepath.Join(h.dir, "probe")); err != nil {
		h.t.Fatal(err)
	}
}

func (h *harness) rename(from, to string) {
	h.t.Helper()
	if err := os.Rename(filepath.Join(h.dir, from), filepath.Join(h.dir, to)); err != nil {
		h.t.Fatal(err)
	}
}

func (h *harness) register(rel string) domain.SessionArtifactRecord {
	h.t.Helper()
	row := h.row(rel)
	at := h.sess.CreatedAt
	if _, _, err := h.store.AddSessionArtifacts(h.ctx, h.sess.ID, []domain.SessionArtifactRegistration{{Path: rel, File: row.File}}, at); err != nil {
		h.t.Fatal(err)
	}
	return h.row(rel)
}

func (h *harness) row(rel string) domain.SessionArtifactRecord {
	h.t.Helper()
	rows, err := h.store.ListSessionArtifacts(h.ctx, h.sess.ID)
	if err != nil {
		h.t.Fatal(err)
	}
	for _, row := range rows {
		if row.Path == rel {
			return row
		}
	}
	return domain.SessionArtifactRecord{}
}

func (h *harness) bodies(rel string) []string {
	h.t.Helper()
	var out []string
	for _, v := range h.versions(rel) {
		body, ok := h.blob(v.SHA256)
		if !ok {
			h.t.Fatalf("%s version %d lost its content", rel, v.Version)
		}
		out = append(out, body)
	}
	return out
}

func savesWithoutAScan(h *harness) map[string]func(rel string) error {
	return map[string]func(rel string) error{
		"save":     func(rel string) error { return h.cap.RecordSave(h.ctx, h.sess, rel) },
		"restore":  func(rel string) error { return h.cap.RecordRestore(h.ctx, h.sess, rel, 1) },
		"history":  func(rel string) error { return h.cap.Sync(h.ctx, h.sess, rel) },
		"snapshot": func(rel string) error { _, err := h.cap.Snapshot(h.ctx, h.sess, rel); return err },
		"session":  func(string) error { return h.cap.SnapshotSession(h.ctx, h.sess) },
		"turn":     func(string) error { return h.cap.SnapshotTurn(h.ctx, h.sess, []string{"turn-1"}) },
	}
}

// A file renamed since the last scan keeps its artifact when a save reaches it
// before the next scan does.
func TestRenameJustBeforeASaveKeepsTheArtifact(t *testing.T) {
	for name := range savesWithoutAScan(nil) {
		t.Run(name, func(t *testing.T) {
			h := newHarness(t)
			h.needsFileIdentity()
			h.write("draft.html", "one")
			h.tick()
			h.tick()
			before := h.register("draft.html")
			h.rename("draft.html", "report.html")

			if err := savesWithoutAScan(h)[name]("report.html"); err != nil {
				t.Fatal(err)
			}
			after := h.row("report.html")
			if after.ID != before.ID || after.RegisteredAt == nil || !after.RegisteredAt.Equal(*before.RegisteredAt) {
				t.Fatalf("artifact after the save = %+v, want %+v", after, before)
			}
			if !slices.Equal(after.PreviousPaths, []string{"draft.html"}) {
				t.Fatalf("previous paths = %v", after.PreviousPaths)
			}
			if got := h.bodies("report.html"); !slices.Equal(got, []string{"one"}) {
				t.Fatalf("history = %q", got)
			}
			h.write("report.html", "two")
			h.tick()
			h.tick()
			if got := h.bodies("report.html"); !slices.Equal(got, []string{"two", "one"}) || h.row("report.html").ID != before.ID {
				t.Fatalf("history after an edit = %q", got)
			}
		})
	}
}

// An agent that renames a file and registers its new name in one command keeps
// the artifact, and so its history, comments and published link.
func TestRenameJustBeforeRegisteringKeepsTheArtifact(t *testing.T) {
	h := newHarness(t)
	h.needsFileIdentity()
	h.write("draft.html", "one")
	h.tick()
	h.tick()
	before := h.register("draft.html")
	h.rename("draft.html", "report.html")

	svc := sessionsvc.NewWithDeps(sessionsvc.Deps{Store: h.store, DataDir: h.cap.dataDir, ArtifactTracker: h.cap})
	if _, err := svc.RegisterArtifacts(h.ctx, h.sess.ID, "", []string{"report.html"}); err != nil {
		t.Fatal(err)
	}
	if after := h.row("report.html"); after.ID != before.ID || !slices.Equal(after.PreviousPaths, []string{"draft.html"}) {
		t.Fatalf("artifact after registering = %+v, want %+v", after, before)
	}
	if gone := h.row("draft.html"); gone.ID != "" {
		t.Fatalf("a second artifact stayed at the old name: %+v", gone)
	}
	if got := h.bodies("report.html"); !slices.Equal(got, []string{"one"}) {
		t.Fatalf("history = %q", got)
	}
}

// Only a published file confirmed gone from disk counts as missing: closing a
// link is final, and the listing leaves files out past its limit.
func TestMissingSharedFilesAreConfirmedOnDisk(t *testing.T) {
	h := newHarness(t)
	h.needsFileIdentity()
	for _, rel := range []string{"gone.html", "report.html", "draft.html"} {
		h.write(rel, rel)
	}
	h.tick()
	key := func(rel string) string {
		return sessionartifacts.ArtifactRecordKey("https://cp.test", string(h.sess.ID), h.row(rel).ID)
	}
	gone, report, renamed := key("gone.html"), key("report.html"), key("draft.html")
	oldGone := sessionartifacts.ShareRecordKey("https://cp.test", string(h.sess.ID), "old-gone.html")
	oldReport := sessionartifacts.ShareRecordKey("https://cp.test", string(h.sess.ID), "report.html")

	h.rename("draft.html", "a.html")
	if err := os.Remove(filepath.Join(h.dir, "gone.html")); err != nil {
		t.Fatal(err)
	}
	for i := range sessionartifacts.MaxFiles {
		h.write(fmt.Sprintf("assets/%04d.txt", i), "x")
	}
	svc := sessionsvc.NewWithDeps(sessionsvc.Deps{Store: h.store, DataDir: h.cap.dataDir, ArtifactTracker: h.cap})
	missing, err := svc.MissingSharedFiles(h.ctx, h.sess.ID, []string{gone, report, renamed, oldGone, oldReport})
	if err != nil {
		t.Fatal(err)
	}
	want := []string{gone, oldGone}
	slices.Sort(want)
	if !slices.Equal(missing, want) {
		t.Fatalf("missing = %v, want %v", missing, want)
	}
}

func TestMissingSharedFilesStopsAtAnUnreadableFolder(t *testing.T) {
	if runtime.GOOS == "windows" || os.Getuid() == 0 {
		t.Skip("folder permissions do not stop this user")
	}
	h := newHarness(t)
	h.needsFileIdentity()
	h.write("report.html", "one")
	h.write("private/notes.md", "x")
	h.tick()
	before := h.register("report.html")
	key := sessionartifacts.ArtifactRecordKey("https://cp.test", string(h.sess.ID), before.ID)
	h.rename("report.html", "private/report.html")
	private := filepath.Join(h.dir, "private")
	if err := os.Chmod(private, 0); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(private, 0o700) })
	svc := sessionsvc.NewWithDeps(sessionsvc.Deps{Store: h.store, DataDir: h.cap.dataDir, ArtifactTracker: h.cap})
	if missing, err := svc.MissingSharedFiles(h.ctx, h.sess.ID, []string{key}); !errors.Is(err, os.ErrPermission) {
		t.Fatalf("missing = %v, %v; want a permission error", missing, err)
	}
	h.write("new.md", "x")
	h.tick()
	if h.row("new.md").ID == "" {
		t.Fatal("an unreadable folder stopped a new file from being tracked")
	}

	if err := os.Chmod(private, 0o700); err != nil {
		t.Fatal(err)
	}
	if missing, err := svc.MissingSharedFiles(h.ctx, h.sess.ID, []string{key}); err != nil || len(missing) != 0 {
		t.Fatalf("missing once readable = %v, %v; want none", missing, err)
	}
	if after := h.row("private/report.html"); after.ID != before.ID || after.RegisteredAt == nil {
		t.Fatalf("artifact once readable = %+v, want %+v", after, before)
	}
}

func TestSwappedNamesJustBeforeASaveKeepTheirArtifacts(t *testing.T) {
	h := newHarness(t)
	h.needsFileIdentity()
	h.write("a.html", "a")
	h.write("b.html", "b")
	h.tick()
	h.tick()
	a, b := h.row("a.html"), h.row("b.html")
	h.rename("a.html", "tmp")
	h.rename("b.html", "a.html")
	h.rename("tmp", "b.html")
	if err := h.cap.SnapshotSession(h.ctx, h.sess); err != nil {
		t.Fatal(err)
	}
	if h.row("b.html").ID != a.ID || h.row("a.html").ID != b.ID {
		t.Fatalf("a.html = %+v, b.html = %+v", h.row("a.html"), h.row("b.html"))
	}
	if gotA, gotB := h.bodies("a.html"), h.bodies("b.html"); !slices.Equal(gotA, []string{"b"}) || !slices.Equal(gotB, []string{"a"}) {
		t.Fatalf("history at a.html = %q, at b.html = %q", gotA, gotB)
	}
}

func TestMoveOverAnArtifactJustBeforeASaveKeepsTheOneThere(t *testing.T) {
	h := newHarness(t)
	h.needsFileIdentity()
	h.write("report.html", "old")
	h.write("report.tmp", "new")
	h.tick()
	h.tick()
	report := h.register("report.html")
	h.rename("report.tmp", "report.html")
	if err := h.cap.RecordSave(h.ctx, h.sess, "report.html"); err != nil {
		t.Fatal(err)
	}
	if got := h.row("report.html"); got.ID != report.ID || got.RegisteredAt == nil {
		t.Fatalf("report.html = %+v, want %+v", got, report)
	}
	if got := h.bodies("report.html"); !slices.Equal(got, []string{"new", "old"}) {
		t.Fatalf("history = %q", got)
	}
}

type busyStore struct {
	versionStore
	conflicts int
}

func (s *busyStore) ApplySessionArtifactChanges(ctx context.Context, id domain.SessionID, changes domain.SessionArtifactChanges) error {
	if s.conflicts > 0 {
		s.conflicts--
		return domain.ErrSessionArtifactsChanged
	}
	return s.versionStore.ApplySessionArtifactChanges(ctx, id, changes)
}

func TestSaveScansAgainWhenTheRowsChangedAndSavesNothingUnscanned(t *testing.T) {
	h := newHarness(t)
	h.write("report.html", "one")
	h.cap.store = &busyStore{versionStore: h.store, conflicts: maxScans}
	if err := h.cap.RecordSave(h.ctx, h.sess, "report.html"); !errors.Is(err, ErrScanFailed) || !errors.Is(err, domain.ErrSessionArtifactsChanged) {
		t.Fatalf("save without a scan err = %v", err)
	}
	if h.row("report.html").ID != "" || len(h.versions("report.html")) != 0 {
		t.Fatal("a save without a scan started an artifact")
	}
	h.cap.store = &busyStore{versionStore: h.store, conflicts: maxScans - 1}
	if err := h.cap.RecordSave(h.ctx, h.sess, "report.html"); err != nil {
		t.Fatal(err)
	}
	if got := h.bodies("report.html"); !slices.Equal(got, []string{"one"}) {
		t.Fatalf("history = %q", got)
	}
}

// Registering, or telling which shared files are gone, must not go by rows
// that miss a rename because another scan changed them first.
func TestRegisteringAndMissingFilesScanAgainWhenTheRowsChanged(t *testing.T) {
	h := newHarness(t)
	h.needsFileIdentity()
	h.write("draft.html", "one")
	h.tick()
	before := h.register("draft.html")
	key := sessionartifacts.ArtifactRecordKey("https://cp.test", string(h.sess.ID), before.ID)
	svc := sessionsvc.NewWithDeps(sessionsvc.Deps{Store: h.store, DataDir: h.cap.dataDir, ArtifactTracker: h.cap})
	h.rename("draft.html", "report.html")

	h.cap.store = &busyStore{versionStore: h.store, conflicts: 2 * maxScans}
	if _, err := svc.RegisterArtifacts(h.ctx, h.sess.ID, "", []string{"report.html"}); !errors.Is(err, ErrScanFailed) {
		t.Fatalf("register without a scan err = %v", err)
	}
	if missing, err := svc.MissingSharedFiles(h.ctx, h.sess.ID, []string{key}); !errors.Is(err, ErrScanFailed) {
		t.Fatalf("missing without a scan = %v, %v", missing, err)
	}
	h.cap.store = &busyStore{versionStore: h.store, conflicts: 1}
	if missing, err := svc.MissingSharedFiles(h.ctx, h.sess.ID, []string{key}); err != nil || len(missing) != 0 {
		t.Fatalf("missing after a retried scan = %v, %v", missing, err)
	}
	if _, err := svc.RegisterArtifacts(h.ctx, h.sess.ID, "", []string{"report.html"}); err != nil {
		t.Fatal(err)
	}
	if after := h.row("report.html"); after.ID != before.ID {
		t.Fatalf("artifact = %+v, want %+v", after, before)
	}
}

// A capture whose scan fails records nothing and leaves the edit for the next.
func TestCaptureRecordsNothingWhenTheScanFails(t *testing.T) {
	h := newHarness(t)
	h.write("report.html", "one")
	h.tick()
	h.tick()
	h.write("report.html", "two")
	h.write("notes.md", "new")
	h.cap.store = &busyStore{versionStore: h.store, conflicts: 2 * maxScans}
	for range 2 {
		if err := h.cap.CaptureSession(h.ctx, h.sess); !errors.Is(err, ErrScanFailed) {
			t.Fatalf("capture err = %v, want ErrScanFailed", err)
		}
	}
	if got := h.bodies("report.html"); !slices.Equal(got, []string{"one"}) || len(h.versions("notes.md")) != 0 {
		t.Fatalf("history after failed scans = %q, notes = %+v", got, h.versions("notes.md"))
	}
	h.tick()
	h.tick()
	if got := h.bodies("report.html"); !slices.Equal(got, []string{"two", "one"}) || !slices.Equal(h.bodies("notes.md"), []string{"new"}) {
		t.Fatalf("history once a scan works = %q, notes = %q", got, h.bodies("notes.md"))
	}
}

type failedRegisterStore struct{ versionStore }

var errRegisterWrite = errors.New("register write failed")

func (failedRegisterStore) RegisterSavedSessionArtifacts(context.Context, domain.SessionID, time.Time) error {
	return errRegisterWrite
}

func TestTrackListsTheFilesWhenRegisteringASavedOneFails(t *testing.T) {
	h := newHarness(t)
	h.write("report.html", "report")
	h.tick()
	h.register("report.html")
	h.write("shot.png", "shot")
	if err := h.store.MarkSessionArtifactSaved(h.ctx, h.sess.ID, domain.SessionArtifactRegistration{Path: "shot.png"}, h.sess.CreatedAt); err != nil {
		t.Fatal(err)
	}
	h.cap.store = failedRegisterStore{h.store}
	rows, err := h.store.ListSessionArtifacts(h.ctx, h.sess.ID)
	if err != nil {
		t.Fatal(err)
	}

	files, err := h.cap.Track(h.ctx, h.sess, rows)
	if err != nil || len(files) != 2 {
		t.Fatalf("Track = %+v, %v, want both files", files, err)
	}
	if err := h.cap.Scan(h.ctx, h.sess); !errors.Is(err, ErrScanFailed) || !errors.Is(err, errRegisterWrite) {
		t.Fatalf("Scan = %v, want the registration failure", err)
	}
}

func TestTrackListsASavedFileBeyondTheWalkLimitOnceRegistered(t *testing.T) {
	h := newHarness(t)
	h.write("report.html", "report")
	h.tick()
	h.register("report.html")
	h.write("shot.png", "shot")
	if err := h.store.MarkSessionArtifactSaved(h.ctx, h.sess.ID, domain.SessionArtifactRegistration{Path: "shot.png", File: sessionartifacts.Identity(filepath.Join(h.dir, "shot.png"))}, h.sess.CreatedAt); err != nil {
		t.Fatal(err)
	}
	for i := range sessionartifacts.MaxFiles {
		h.write(fmt.Sprintf("a%04d.txt", i), "x")
	}
	rows, err := h.store.ListSessionArtifacts(h.ctx, h.sess.ID)
	if err != nil {
		t.Fatal(err)
	}

	files, err := h.cap.Track(h.ctx, h.sess, rows)
	if err != nil {
		t.Fatal(err)
	}
	if !slices.ContainsFunc(files, func(file domain.SessionArtifactFile) bool { return file.Path == "shot.png" && file.Registered }) {
		t.Fatalf("the first of %d files listed lacks the saved one", len(files))
	}
}

type renameOnRegisterStore struct {
	versionStore
	rename func()
}

func (s renameOnRegisterStore) RegisterSavedSessionArtifacts(ctx context.Context, id domain.SessionID, at time.Time) error {
	s.rename()
	return s.versionStore.RegisterSavedSessionArtifacts(ctx, id, at)
}

func TestRenameWhileRegisteringASavedFileKeepsTheArtifact(t *testing.T) {
	h := newHarness(t)
	h.needsFileIdentity()
	h.write("draft.html", "report")
	h.write("shot.png", "shot")
	h.tick()
	h.tick()
	before := h.register("draft.html")
	if err := h.store.MarkSessionArtifactSaved(h.ctx, h.sess.ID, domain.SessionArtifactRegistration{Path: "shot.png"}, h.sess.CreatedAt); err != nil {
		t.Fatal(err)
	}
	h.cap.store = renameOnRegisterStore{h.store, func() { h.rename("draft.html", "report.html") }}
	rows, err := h.store.ListSessionArtifacts(h.ctx, h.sess.ID)
	if err != nil {
		t.Fatal(err)
	}

	files, err := h.cap.Track(h.ctx, h.sess, rows)
	if err != nil || len(files) != 2 || files[0].Path != "report.html" || files[1].Path != "shot.png" {
		t.Fatalf("Track = %+v, %v, want report.html and shot.png", files, err)
	}
	if files[0].ID != before.ID || !files[0].Registered || !files[1].Registered || !slices.Equal(files[0].PreviousPaths, []string{"draft.html"}) {
		t.Fatalf("files = %+v, want both registered and report.html to keep ID %s and its old path", files, before.ID)
	}
}
