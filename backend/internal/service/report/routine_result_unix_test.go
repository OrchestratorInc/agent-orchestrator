//go:build unix

package report

import (
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
)

func TestRoutineResultDoesNotBlockOnAFIFO(t *testing.T) {
	dir := t.TempDir()
	if err := syscall.Mkfifo(filepath.Join(dir, "brief.md"), 0o600); err != nil {
		t.Skipf("mkfifo: %v", err)
	}
	writeFile(t, filepath.Join(dir, "notes.txt"), "done")
	got := make(chan string, 1)
	go func() {
		got <- routineResult([]string{dir}, []domain.ReportOutput{artifact("brief.md"), artifact("notes.txt")})
	}()
	select {
	case result := <-got:
		if strings.Contains(result, "brief.md") || !strings.Contains(result, "done") {
			t.Fatalf("routineResult = %q, want the FIFO skipped and the text file read", result)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("routineResult blocked on a FIFO")
	}
}
