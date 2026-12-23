package report

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
)

func artifact(ref string) domain.ReportOutput {
	return domain.ReportOutput{Kind: domain.ReportOutputArtifact, Reference: ref}
}

func writeFile(t *testing.T, path, text string) {
	t.Helper()
	if err := os.WriteFile(path, []byte(text), 0o600); err != nil {
		t.Fatal(err)
	}
}

func TestRoutineResultReadsTextArtifactsInsideTheSessionDirectory(t *testing.T) {
	dir := t.TempDir()
	outside := t.TempDir()
	writeFile(t, filepath.Join(dir, "brief.md"), "# Brief\n")
	writeFile(t, filepath.Join(dir, "chart.png"), "\x89PNG")
	writeFile(t, filepath.Join(outside, "secret.md"), "secret")
	if err := os.Symlink(filepath.Join(outside, "secret.md"), filepath.Join(dir, "link.md")); err != nil {
		t.Fatal(err)
	}
	got := routineResult([]string{dir}, []domain.ReportOutput{
		artifact(filepath.Join(dir, "brief.md")),
		artifact(filepath.Join(dir, "chart.png")),
		artifact(filepath.Join(outside, "secret.md")),
		artifact(filepath.Join(dir, "link.md")),
		artifact(filepath.Join(dir, "..", filepath.Base(outside), "secret.md")),
		{Kind: domain.ReportOutputPRCreated, Reference: "https://example.com/pr/1"},
	})
	want := "<routine-result file=\"brief.md\">\n# Brief\n</routine-result>\n" +
		"<routine-result file=\"chart.png\">\n[not a text file, so not included; read it at " + filepath.Join(resolvedDir(dir), "chart.png") + "]\n</routine-result>"
	if got != want {
		t.Fatalf("routineResult = %q, want %q", got, want)
	}
}

func TestRoutineResultAcceptsAPathRelativeToTheSessionDirectory(t *testing.T) {
	dir := t.TempDir()
	writeFile(t, filepath.Join(dir, "notes.txt"), "done")
	if got := routineResult([]string{dir}, []domain.ReportOutput{artifact("notes.txt")}); !strings.Contains(got, "done") {
		t.Fatalf("routineResult = %q, want the relative artifact read", got)
	}
}

func TestRoutineResultCapsTheTextAndNamesWhereTheRestIs(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "brief.md")
	writeFile(t, path, strings.Repeat("é", RoutineResultLimit))
	got := routineResult([]string{dir}, []domain.ReportOutput{artifact(path), artifact(path)})
	if strings.Count(got, "<routine-result") != 1 || !strings.Contains(got, "the rest is in") {
		t.Fatalf("routineResult did not cap the text: %d bytes, tail %q", len(got), got[len(got)-120:])
	}
	if body := strings.SplitN(got, "\n", 2)[1]; len(body) > RoutineResultLimit+200 || strings.ContainsRune(body, '\uFFFD') {
		t.Fatalf("capped text is %d bytes or splits a character", len(body))
	}
}

func TestRoutineResultNamesFilesPastTheSharedLimit(t *testing.T) {
	dir := t.TempDir()
	writeFile(t, filepath.Join(dir, "big.md"), strings.Repeat("x", RoutineResultLimit))
	writeFile(t, filepath.Join(dir, "later.md"), "later")
	got := routineResult([]string{dir}, []domain.ReportOutput{artifact("big.md"), artifact("later.md")})
	want := "<routine-result file=\"later.md\">\n[not included: the 32 KB this result carries is used up; read it at " + filepath.Join(resolvedDir(dir), "later.md") + "]"
	if !strings.Contains(got, want) {
		t.Fatalf("routineResult tail = %q, want later.md named with where to read it", got[len(got)-200:])
	}
}

func TestRoutineResultIsEmptyWithoutADirectory(t *testing.T) {
	if got := routineResult([]string{""}, []domain.ReportOutput{artifact("/tmp/brief.md")}); got != "" {
		t.Fatalf("routineResult = %q, want empty", got)
	}
}
