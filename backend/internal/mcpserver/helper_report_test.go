package mcpserver

import (
	"bytes"
	"context"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/observe/helpererrors"
)

func TestRunDoesNotEmitHelperDiagnostics(t *testing.T) {
	dataDir := t.TempDir()
	t.Setenv("AO_DATA_DIR", dataDir)
	t.Setenv(EnvLaunchURL, "http://[::1")
	if err := Run(context.Background(), strings.NewReader(""), &bytes.Buffer{}, "test"); err == nil {
		t.Fatal("Run succeeded with an invalid launch URL")
	}
	var got []helpererrors.Record
	helpererrors.Drain(dataDir, time.Now(), func(rec helpererrors.Record) { got = append(got, rec) })
	if len(got) != 0 {
		t.Fatalf("records = %+v, want no helper diagnostics", got)
	}
}
