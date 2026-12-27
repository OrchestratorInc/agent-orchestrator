package primeagent

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"log/slog"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/hookutil"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

// daemonKeysFileName holds a digest of the provider keys AO's Prime daemon
// started with, or nothing when they are uncertain.
const daemonKeysFileName = "ao-daemon-keys"

// daemonGate is a lock that a canceled launch can stop waiting for. It is
// package-wide because Chat and terminal launches use separate Plugins.
var daemonGate = make(chan struct{}, 1)

// RetireStaleDaemon stops AO's idle Prime daemon when it started with other
// provider keys than this launch has. Prime fills variables missing from a
// client's environment with the daemon's, and a closed Chat's agent stays live
// in it with the keys it was opened with, so either would keep an old key in use.
// Every launch that can start the daemon must call it, to keep the record right.
// A daemon still in use is left alone and checked again at the next launch.
func (p *Plugin) RetireStaleDaemon(ctx context.Context, dataDir string, env map[string]string) {
	dir, err := primeDataDir(dataDir)
	if err != nil {
		return
	}
	select {
	case daemonGate <- struct{}{}:
		defer func() { <-daemonGate }()
	case <-ctx.Done():
		return
	}
	record := filepath.Join(dir, daemonKeysFileName)
	if err := p.retireStaleDaemon(ctx, dataDir, dir, record, launchKeysDigest(env)); err != nil {
		// Without the record the next launch checks the daemon again.
		_ = os.Remove(record)
		slog.Warn("prime-agent: could not retire the background service", "error", err)
	}
}

func (p *Plugin) retireStaleDaemon(ctx context.Context, dataDir, dir, record, current string) error {
	started, readErr := os.ReadFile(record) //nolint:gosec // stable AO-owned path under DataDir
	if readErr == nil && string(started) == current {
		return nil
	}
	if _, err := os.Stat(primeDaemonSocket(dir)); err != nil {
		if !errors.Is(err, os.ErrNotExist) {
			return err
		}
		if readErr == nil {
			// Another launch may be starting the daemon with its own keys right now.
			current = ""
		}
		return writeDaemonKeys(record, current)
	}
	output, err := p.executePrimeCommand(ctx, dataDir, "list", "--json")
	if err != nil {
		return errors.Errorf("list live sessions: %w: %s", err, boundedPrimeOutput(output))
	}
	var live primeListResponse
	if err := json.Unmarshal(output, &live); err != nil {
		return errors.Errorf("decode session list: %w", err)
	}
	if slices.ContainsFunc(live.Sessions, primeSessionSummary.inUse) {
		return nil
	}
	if output, err := p.executePrimeCommand(ctx, dataDir, "shutdown", "--force", "--json"); err != nil {
		return errors.Errorf("stop idle daemon: %w: %s", err, boundedPrimeOutput(output))
	}
	return writeDaemonKeys(record, current)
}

func writeDaemonKeys(record, digest string) error {
	if err := os.MkdirAll(filepath.Dir(record), 0o700); err != nil {
		return err
	}
	return hookutil.AtomicWriteFile(record, []byte(digest), 0o600)
}

// inUse reports whether stopping the agent could interrupt someone. A closed
// Chat leaves its agent live but idle, with its transcript saved for resume.
func (s primeSessionSummary) inUse() bool {
	return s.AttachedClients == nil || *s.AttachedClients > 0 || s.Activity != "idle" ||
		s.IsSessionActive || s.HasRegisteredCronJob || s.HasBackgroundWakeWork
}

// launchKeysDigest identifies the provider keys a daemon started by this launch inherits.
func launchKeysDigest(env map[string]string) string {
	digest := sha256.New()
	for _, name := range primeAPIKeyEnvVars {
		value, ok := env[name]
		if !ok {
			value = os.Getenv(name)
		}
		if value = strings.TrimSpace(value); value != "" {
			digest.Write([]byte(name + "=" + value + "\x00"))
		}
	}
	return hex.EncodeToString(digest.Sum(nil))
}
