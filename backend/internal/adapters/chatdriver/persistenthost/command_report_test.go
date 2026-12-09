package persistenthost

import (
	"context"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/observe/helpererrors"
)

func TestRunCommandLeavesAHelperRecordForTheDaemon(t *testing.T) {
	dataDir := t.TempDir()
	if err := RunCommand(context.Background(), []string{"ses_1", dataDir, "relative/workdir", "--", "agent"}); err == nil {
		t.Fatal("RunCommand succeeded with a relative workdir")
	}
	var got []helpererrors.Record
	helpererrors.Drain(dataDir, time.Now(), func(rec helpererrors.Record) { got = append(got, rec) })
	if len(got) != 1 || got[0].Process != helpererrors.ProcessChatHost || got[0].Kind != helpererrors.KindExit {
		t.Fatalf("records = %+v, want one chat host exit", got)
	}
}

func TestRunCommandDoesNotRecordUsageErrors(t *testing.T) {
	dataDir := t.TempDir()
	if err := RunCommand(context.Background(), []string{"ses_1", dataDir}); err == nil {
		t.Fatal("RunCommand accepted incomplete args")
	}
	helpererrors.Drain(dataDir, time.Now(), func(rec helpererrors.Record) { t.Fatalf("unexpected record %+v", rec) })
}
