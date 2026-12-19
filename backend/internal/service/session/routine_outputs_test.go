package session

import (
	"context"
	"log/slog"
	"os"
	"path/filepath"
	"slices"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
)

func routineOutputsFixture(t *testing.T) (*Service, *fakeStore, domain.SessionRecord, string, string) {
	t.Helper()
	dataDir := t.TempDir()
	src := filepath.Join(dataDir, "artifacts", "rt-2")
	dst := filepath.Join(dataDir, "artifacts", "rt-1")
	st := newFakeStore()
	if st.artifacts == nil {
		st.artifacts = map[domain.SessionID][]string{}
	}
	st.sessions["rt-1"] = domain.SessionRecord{ID: "rt-1", ProjectID: "p", Kind: domain.KindOrchestrator, Metadata: domain.SessionMetadata{ArtifactDir: dst}}
	worker := domain.SessionRecord{
		ID: "rt-2", ProjectID: "p", Kind: domain.KindWorker, ParentSessionID: "rt-1",
		RequestedOutput: domain.RequestedOutputRoutine, Metadata: domain.SessionMetadata{ArtifactDir: src},
	}
	st.sessions["rt-2"] = worker
	return NewWithDeps(Deps{Store: st, DataDir: dataDir, Logger: slog.New(slog.NewTextHandler(os.Stderr, nil))}), st, worker, src, dst
}

func writeTestFile(t *testing.T, path, text string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(text), 0o600); err != nil {
		t.Fatal(err)
	}
}

func TestAdoptRoutineOutputsMakesTheWorkersFilesTheOrchestratorsArtifacts(t *testing.T) {
	svc, st, worker, src, dst := routineOutputsFixture(t)
	writeTestFile(t, filepath.Join(src, "brief.md"), "# Brief")
	writeTestFile(t, filepath.Join(src, "app.icon", "icon.json"), "{}")
	writeTestFile(t, filepath.Join(src, "draft.md"), "not a deliverable")
	outside := filepath.Join(t.TempDir(), "secret.md")
	writeTestFile(t, outside, "secret")
	if err := os.Symlink(outside, filepath.Join(src, "link.md")); err != nil {
		t.Fatal(err)
	}
	st.artifacts["rt-2"] = []string{"app.icon", "link.md"}

	got := svc.AdoptRoutineOutputs(context.Background(), worker, "rt-1", []domain.ReportOutput{
		{Kind: domain.ReportOutputArtifact, Reference: filepath.Join(src, "brief.md")},
	})

	if want := filepath.Join(dst, "brief.md"); len(got) != 1 || got[0].Reference != want {
		t.Fatalf("outputs = %+v, want the brief at %s", got, want)
	}
	for rel, want := range map[string]string{"brief.md": "# Brief", "app.icon/icon.json": "{}"} {
		data, err := os.ReadFile(filepath.Join(dst, filepath.FromSlash(rel)))
		if err != nil || string(data) != want {
			t.Fatalf("orchestrator's %s = %q, %v; want %q", rel, data, err, want)
		}
	}
	for _, rel := range []string{"draft.md", "link.md"} {
		if _, err := os.Lstat(filepath.Join(dst, rel)); !os.IsNotExist(err) {
			t.Fatalf("%s was handed over: %v", rel, err)
		}
	}
	if paths := st.artifacts["rt-1"]; !slices.Contains(paths, "brief.md") || !slices.Contains(paths, "app.icon") {
		t.Fatalf("orchestrator registered %v, want brief.md and app.icon", paths)
	}
}

func TestAdoptRoutineOutputsKeepsEachRunsFileApart(t *testing.T) {
	svc, st, worker, src, dst := routineOutputsFixture(t)
	writeTestFile(t, filepath.Join(src, "brief.md"), "Monday")
	writeTestFile(t, filepath.Join(src, "app.icon", "icon.json"), "{}")
	st.artifacts["rt-2"] = []string{"app.icon"}
	first := svc.AdoptRoutineOutputs(context.Background(), worker, "rt-1", []domain.ReportOutput{
		{Kind: domain.ReportOutputArtifact, Reference: filepath.Join(src, "brief.md")},
	})
	writeTestFile(t, filepath.Join(src, "brief.md"), "Tuesday")
	second := svc.AdoptRoutineOutputs(context.Background(), worker, "rt-1", []domain.ReportOutput{
		{Kind: domain.ReportOutputArtifact, Reference: filepath.Join(src, "brief.md")},
	})

	if first[0].Label != "brief.md" || second[0].Label != "brief-2.md" || second[0].Reference != filepath.Join(dst, "brief-2.md") {
		t.Fatalf("first %+v, second %+v; want brief.md then brief-2.md", first, second)
	}
	for rel, want := range map[string]string{"brief.md": "Monday", "brief-2.md": "Tuesday", "app-2.icon/icon.json": "{}"} {
		if data, err := os.ReadFile(filepath.Join(dst, filepath.FromSlash(rel))); err != nil || string(data) != want {
			t.Fatalf("orchestrator's %s = %q, %v; want %q", rel, data, err, want)
		}
	}
	if paths := st.artifacts["rt-1"]; !slices.Contains(paths, "brief-2.md") || !slices.Contains(paths, "app-2.icon") {
		t.Fatalf("orchestrator registered %v, want the second run's copies too", paths)
	}
}

func TestAdoptRoutineOutputsNeverWritesOverAnEarlierFile(t *testing.T) {
	svc, _, worker, src, dst := routineOutputsFixture(t)
	writeTestFile(t, filepath.Join(dst, "brief.md.routine-tmp"), "earlier")
	writeTestFile(t, filepath.Join(src, "brief.md"), "new")
	got := svc.AdoptRoutineOutputs(context.Background(), worker, "rt-1", []domain.ReportOutput{
		{Kind: domain.ReportOutputArtifact, Reference: filepath.Join(src, "brief.md")},
	})
	if got[0].Label != "brief.md" {
		t.Fatalf("outputs = %+v, want brief.md handed over", got)
	}
	for rel, want := range map[string]string{"brief.md.routine-tmp": "earlier", "brief.md": "new"} {
		if data, err := os.ReadFile(filepath.Join(dst, rel)); err != nil || string(data) != want {
			t.Fatalf("orchestrator's %s = %q, %v; want %q", rel, data, err, want)
		}
	}
}

func TestAdoptRoutineOutputsAddsTheLinkOfAPRTheWorkerDidNotReport(t *testing.T) {
	svc, st, worker, _, _ := routineOutputsFixture(t)
	reported := "https://github.com/o/r/pull/1"
	opened := "https://github.com/o/r/pull/2"
	st.prs["rt-2"] = []domain.PullRequest{{URL: reported, SessionID: "rt-2", Number: 1}, {URL: opened, SessionID: "rt-2", Number: 2}}

	got := svc.AdoptRoutineOutputs(context.Background(), worker, "rt-1", []domain.ReportOutput{{Kind: domain.ReportOutputPRCreated, Reference: reported}})

	want := []domain.ReportOutput{{Kind: domain.ReportOutputPRCreated, Reference: reported}, {Kind: domain.ReportOutputPRCreated, Reference: opened}}
	if !slices.Equal(got, want) {
		t.Fatalf("outputs = %+v, want %+v", got, want)
	}
}

func TestAdoptRoutineOutputsLeavesOtherWorkersAlone(t *testing.T) {
	svc, st, worker, src, _ := routineOutputsFixture(t)
	writeTestFile(t, filepath.Join(src, "brief.md"), "# Brief")
	worker.RequestedOutput = ""
	outputs := []domain.ReportOutput{{Kind: domain.ReportOutputArtifact, Reference: filepath.Join(src, "brief.md")}}

	if got := svc.AdoptRoutineOutputs(context.Background(), worker, "rt-1", outputs); !slices.Equal(got, outputs) || len(st.artifacts["rt-1"]) != 0 {
		t.Fatalf("outputs = %+v, orchestrator artifacts %v; want nothing handed over", got, st.artifacts["rt-1"])
	}
}
