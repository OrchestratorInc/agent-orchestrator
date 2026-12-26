package persistenthost

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/agentexit"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/observe/helpererrors"
)

// ErrCommandUsage distinguishes invalid arguments from runtime failures.
var ErrCommandUsage = errors.New("chat-host requires <session> <data-dir> <workdir> [acp|unreal <fingerprint>] -- <provider> [args...]")

// RunCommand serves both the packaged host executable and the CLI fallback.
// A runtime failure or panic also leaves a helper record for the daemon to
// report, since the host has no Sentry client of its own.
func RunCommand(ctx context.Context, args []string) error {
	cfg, err := commandConfig(args)
	if err != nil {
		return err
	}
	defer func() {
		if recovered := recover(); recovered != nil {
			helpererrors.WritePanic(cfg.DataDir, helpererrors.ProcessChatHost, recovered)
			panic(recovered)
		}
	}()
	cfg.Env = os.Environ()
	var reports sync.WaitGroup
	cfg.providerExited = func(r agentexit.Report) { reports.Go(func() { reportExit(ctx, cfg, r) }) }
	err = Run(ctx, cfg)
	// The host has let go of the session by now, so waiting here holds nothing up.
	reports.Wait()
	// Another host already serving the session is a lost race, not a fault.
	if !errors.Is(err, ErrHostExists) {
		helpererrors.WriteError(cfg.DataDir, helpererrors.ProcessChatHost, err)
	}
	return err
}

// exitRetryEvery is how often an exit that neither a daemon nor the disk took is offered again.
var exitRetryEvery = 10 * time.Second

// reportExit tells the daemon how the provider ended. With no daemon and no room for a note, the host stays to try
// again for as long as it would have waited for a daemon anyway.
func reportExit(ctx context.Context, cfg Config, r agentexit.Report) {
	dataDir := cfg.DataDir
	if cfg.Protocol == protocolCodexPool || cfg.Protocol == protocolClaudePool {
		dataDir = filepath.Dir(dataDir)
	}
	runFile := os.Getenv("AO_RUN_FILE")
	deadline := time.Now().Add(detachedLimit)
	for agentexit.Deliver(ctx, runFile, dataDir, r) != nil && time.Now().Before(deadline) {
		select {
		case <-ctx.Done():
			return
		case <-time.After(exitRetryEvery):
		}
	}
}

func commandConfig(args []string) (Config, error) {
	protocol := ProtocolRaw
	fingerprint := ""
	separator := 3
	if len(args) > 3 && (args[3] == string(ProtocolACP) || args[3] == string(ProtocolUnreal) || args[3] == string(protocolCodexPool) || args[3] == string(protocolClaudePool)) {
		protocol = Protocol(args[3])
		if len(args) > 4 {
			fingerprint = strings.TrimSpace(args[4])
		}
		separator = 5
	}
	if len(args) < separator+2 || args[separator] != "--" || (protocol != ProtocolRaw && fingerprint == "") {
		return Config{}, ErrCommandUsage
	}
	return Config{
		SessionID: strings.TrimSpace(args[0]), DataDir: args[1], Workdir: args[2],
		Argv: args[separator+1:], Protocol: protocol, OwnershipFingerprint: fingerprint,
	}, nil
}
