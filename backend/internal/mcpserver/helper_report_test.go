package mcpserver

import (
	"bytes"
	"context"
	"strings"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/observe/helpererrors"
)

func TestRunLeavesAHelperRecordForTheDaemon(t *testing.T) {
	dataDir := t.TempDir()
	t.Setenv("AO_DATA_DIR", dataDir)
	t.Setenv(EnvLaunchURL, "http://[::1")
	if err := Run(context.Background(), strings.NewReader(""), &bytes.Buffer{}, "test"); err == nil {
		t.Fatal("Run succeeded with an invalid launch URL")
	}
	var got []helpererrors.Record
	helpererrors.Drain(dataDir, time.Now(), func(rec helpererrors.Record) { got = append(got, rec) })
	if len(got) != 1 || got[0].Process != helpererrors.ProcessMCP || got[0].Kind != helpererrors.KindExit {
		t.Fatalf("records = %+v, want one mcp exit", got)
	}
}
