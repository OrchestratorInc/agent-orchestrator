package persistenthost

import (
	"context"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors/errorstest"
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

// TestExitingProviderHelper is the provider for the exit tests below: it
// exits at once with AO_CHAT_HOST_EXIT_CODE.
func TestExitingProviderHelper(t *testing.T) {
	code := os.Getenv("AO_CHAT_HOST_EXIT_CODE")
	if code == "" {
		return
	}
	n, _ := strconv.Atoi(code)
	os.Exit(n)
}

func runExitingProvider(t *testing.T, code string) error {
	t.Helper()
	dataDir := t.TempDir()
	return Run(context.Background(), Config{
		SessionID: "exit-" + code, DataDir: dataDir, Workdir: dataDir,
		Env:  append(os.Environ(), "AO_CHAT_HOST_EXIT_CODE="+code),
		Argv: []string{os.Args[0], "-test.run=^TestExitingProviderHelper$"}, Protocol: ProtocolRaw,
	})
}

// A provider that exits on its own reached Sentry as a helper exit of type
// "unknown" (AO-DAEMON-HG): Run returned the end of the provider's output
// (io.EOF) instead of the provider's exit. It now returns the exit status.
func TestRunReturnsTheProviderExitStatus(t *testing.T) {
	err := runExitingProvider(t, "3")
	var exitErr *exec.ExitError
	if !errors.As(err, &exitErr) || exitErr.ExitCode() != 3 {
		t.Fatalf("Run error = %v, want the provider's exit status 3", err)
	}
	if errors.Is(err, io.EOF) {
		t.Fatalf("Run error %v still reports the end of the provider's output", err)
	}
	errorstest.RequireOriginStack(t, err, "adapters/chatdriver/persistenthost")
}

func TestRunTreatsACleanProviderExitAsSuccess(t *testing.T) {
	if err := runExitingProvider(t, "0"); err != nil {
		t.Fatalf("Run error = %v, want nil for a provider that exited 0", err)
	}
}
