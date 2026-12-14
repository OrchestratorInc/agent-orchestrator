package persistenthost

import (
	"context"
	"path/filepath"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors/errorstest"
)

// A chat host that exits on a standard library error reached Sentry as a
// helper record with no frames (AO-DAEMON-FX). Run now records where it
// returned the error.
func TestRunFailureCarriesWhereTheHostStopped(t *testing.T) {
	dataDir := t.TempDir()
	err := Run(context.Background(), Config{
		SessionID: "mer-1", DataDir: dataDir, Workdir: dataDir,
		Argv: []string{filepath.Join(dataDir, "no-such-provider")}, Protocol: ProtocolRaw,
	})
	errorstest.RequireOriginStack(t, err, "adapters/chatdriver/persistenthost")
}
