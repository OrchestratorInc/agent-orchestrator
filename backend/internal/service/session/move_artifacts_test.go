package session

import (
	"context"
	"os"
	"path/filepath"
	"slices"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/sessionartifacts"
)

// Files the app downloaded for a move are in the new session's artifact folder,
// with their registrations, before its agent starts. Whatever is not is named,
// nothing is written outside the folder, and a replayed import neither loses
// nor replaces anything.
func TestImportMovePlacesTheArtifacts(t *testing.T) {
	repo, tip := pushedBranch(t)
	dataDir := t.TempDir()
	staged := moveArtifactsDir(dataDir, "m-1")
	write := func(root, rel, body string) {
		t.Helper()
		full := filepath.Join(root, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(full), 0o750); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(full, []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	write(staged, "site/index.html", "page")
	write(staged, "Logo.icon/icon.json", "{}")
	write(staged, "Part.icon/a.json", "{}")
	write(staged, "Part.icon/b.json", "{}")
	write(staged, "cut-01.mp4", "video")
	write(staged, "linked/out.txt", "x")
	outside := t.TempDir()
	dir := sessionartifacts.Dir(dataDir, "mer-9")
	if err := os.MkdirAll(dir, 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(dir, "linked")); err != nil {
		t.Skipf("no symlinks here: %v", err)
	}
	write(filepath.Dir(staged), "outside.txt", "not this move's")

	st := newFakeStore()
	st.projects["mer"] = domain.ProjectRecord{ID: "mer", Path: repo, RepoOriginURL: "https://github.com/acme/app"}
	fc := &fakeCommander{spawnFunc: func(cfg ports.SpawnConfig) domain.SessionRecord {
		rec := domain.SessionRecord{
			ID: "mer-9", ProjectID: cfg.ProjectID, Kind: cfg.Kind, Harness: cfg.Harness,
			ClientRequestID: cfg.ClientRequestID, ClientRequestHash: cfg.ClientRequestHash, ClientRequestCommitted: true,
		}
		st.sessions[rec.ID] = rec
		cfg.BeforeStart(context.Background(), rec)
		if body, err := os.ReadFile(filepath.Join(dir, "site", "index.html")); err != nil || string(body) != "page" {
			t.Errorf("the agent starts without its files: %q, %v", body, err)
		}
		return rec
	}}
	svc := NewWithDeps(Deps{Manager: fc, Store: moveStore{fakeStore: st}, DataDir: dataDir})
	in := MoveImportInput{
		ProjectID: "mer", MoveID: "m-1", Manifest: importManifest(tip), HandoffNote: "NOTE",
		Artifacts: []MoveImportArtifact{
			{Path: "site/index.html", Registered: true}, {Path: "Logo.icon/icon.json", Registered: true}, {Path: "cut-01.mp4"},
			{Path: "Part.icon/a.json", Registered: true}, {Path: "Part.icon/b.json"},
			{Path: "../outside.txt"}, {Path: "never-arrived.pdf"}, {Path: "linked/out.txt"},
		},
	}
	wantMissing := []string{"../outside.txt", "never-arrived.pdf", "linked/out.txt"}
	for _, attempt := range []string{"first", "replay"} {
		out, err := svc.ImportMove(context.Background(), in)
		if err != nil || !slices.Equal(out.ArtifactsMissing, wantMissing) {
			t.Fatalf("%s: missing %q, err %v; want %q", attempt, out.ArtifactsMissing, err, wantMissing)
		}
		files, err := svc.MoveArtifacts(context.Background(), "mer-9")
		if err != nil {
			t.Fatal(err)
		}
		got := map[string]bool{}
		for _, file := range files {
			got[file.Path] = file.Registered
		}
		if len(got) != 5 || !got["site/index.html"] || !got["Logo.icon/icon.json"] || got["cut-01.mp4"] || !got["Part.icon/a.json"] || got["Part.icon/b.json"] {
			t.Fatalf("%s: files %v", attempt, got)
		}
	}
	if entries, _ := os.ReadDir(outside); len(entries) != 0 {
		t.Fatalf("a file was placed outside the session: %v", entries)
	}

	// A file of the same name with other content is kept, and the moved one is
	// not taken as placed.
	if err := os.Remove(filepath.Join(dir, "site", "index.html")); err != nil {
		t.Fatal(err)
	}
	write(dir, "site/index.html", "edited")
	if out, err := svc.ImportMove(context.Background(), in); err != nil || !slices.Contains(out.ArtifactsMissing, "site/index.html") {
		t.Fatalf("missing %q, err %v; want site/index.html too", out.ArtifactsMissing, err)
	}
	if body, _ := os.ReadFile(filepath.Join(dir, "site", "index.html")); string(body) != "edited" {
		t.Fatalf("a replay replaced the session's own file: %q", body)
	}
}

// On a disk without hard links, a file is copied under a temporary name that
// cannot be another artifact's, and never over a file that is there.
func TestCopyMovedArtifactKeepsTheOtherFiles(t *testing.T) {
	from, to, err := openMovedArtifacts(t.TempDir(), t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _, _ = from.Close(), to.Close() }()
	names := []string{"report.ao-part", "report"}
	for _, name := range names {
		if err := from.WriteFile(name, []byte(name), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := copyMovedArtifact(context.Background(), from, to, name); err != nil {
			t.Fatal(err)
		}
	}
	if err := to.WriteFile("report", []byte("edited"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := copyMovedArtifact(context.Background(), from, to, "report"); err == nil {
		t.Fatal("copied over a file that was there")
	}
	entries, _ := os.ReadDir(to.Name())
	part, _ := to.ReadFile("report.ao-part")
	report, _ := to.ReadFile("report")
	if len(entries) != 2 || string(part) != "report.ao-part" || string(report) != "edited" {
		t.Fatalf("%d files, %q and %q", len(entries), part, report)
	}
}
