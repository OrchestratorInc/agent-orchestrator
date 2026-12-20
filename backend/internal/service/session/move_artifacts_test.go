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

// Files the app downloaded for a move land in the new session's artifact
// folder with their registrations, whatever does not is named, and a replayed
// import neither loses nor replaces anything.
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
	write(staged, "cut-01.mp4", "video")
	write(filepath.Dir(staged), "outside.txt", "not this move's")

	st := newFakeStore()
	st.projects["mer"] = domain.ProjectRecord{ID: "mer", Path: repo, RepoOriginURL: "https://github.com/acme/app"}
	fc := &fakeCommander{spawnFunc: func(cfg ports.SpawnConfig) domain.SessionRecord {
		rec := domain.SessionRecord{
			ID: "mer-9", ProjectID: cfg.ProjectID, Kind: cfg.Kind, Harness: cfg.Harness,
			ClientRequestID: cfg.ClientRequestID, ClientRequestHash: cfg.ClientRequestHash, ClientRequestCommitted: true,
		}
		st.sessions[rec.ID] = rec
		return rec
	}}
	svc := NewWithDeps(Deps{Manager: fc, Store: moveStore{fakeStore: st}, DataDir: dataDir})
	in := MoveImportInput{
		ProjectID: "mer", MoveID: "m-1", Manifest: importManifest(tip), HandoffNote: "NOTE",
		Artifacts: []MoveImportArtifact{
			{Path: "site/index.html", Registered: true}, {Path: "Logo.icon/icon.json", Registered: true}, {Path: "cut-01.mp4"},
			{Path: "../outside.txt"}, {Path: "never-arrived.pdf"},
		},
	}
	wantMissing := []string{"../outside.txt", "never-arrived.pdf"}
	dir := sessionartifacts.Dir(dataDir, "mer-9")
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
		if len(got) != 3 || !got["site/index.html"] || !got["Logo.icon/icon.json"] || got["cut-01.mp4"] {
			t.Fatalf("%s: files %v", attempt, got)
		}
		// The agent edits one before the app asks again.
		write(dir, "site/index.html", "edited")
		write(staged, "site/index.html", "page")
	}
	if body, _ := os.ReadFile(filepath.Join(dir, "site", "index.html")); string(body) != "edited" {
		t.Fatalf("a replay replaced the session's own file: %q", body)
	}
}
