package primeagent

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/hookutil"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// daemonKeysFileName lists the provider variables, names only, that AO's Prime
// daemon started with.
const daemonKeysFileName = "ao-daemon-keys"

// retireStaleDaemon stops AO's idle Prime daemon when it started with a provider
// key this launch no longer has. Prime fills variables missing from a client's
// environment with the daemon's, so the daemon would keep a removed key working.
// A daemon still in use is left alone and checked again at the next launch.
func (p *Plugin) retireStaleDaemon(ctx context.Context, cfg ports.LaunchConfig) error {
	dir, err := primeDataDir(cfg.DataDir)
	if err != nil {
		return err
	}
	p.daemonMu.Lock()
	defer p.daemonMu.Unlock()
	path := filepath.Join(dir, daemonKeysFileName)
	current := launchKeyNames(cfg.Env)
	if _, err := os.Stat(primeDaemonSocket(dir)); err == nil {
		started, err := os.ReadFile(path) //nolint:gosec // stable AO-owned path under DataDir
		if err == nil && !slices.ContainsFunc(strings.Fields(string(started)), func(name string) bool { return !slices.Contains(current, name) }) {
			return nil
		}
		output, err := p.executePrimeCommand(ctx, cfg.DataDir, "list", "--json")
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
		if output, err := p.executePrimeCommand(ctx, cfg.DataDir, "shutdown", "--force", "--json"); err != nil {
			return errors.Errorf("stop idle daemon: %w: %s", err, boundedPrimeOutput(output))
		}
	}
	return hookutil.AtomicWriteFile(path, []byte(strings.Join(current, "\n")), 0o600)
}

// inUse reports whether stopping the agent could interrupt someone. A closed
// Chat leaves its agent live but idle, with its transcript saved for resume.
func (s primeSessionSummary) inUse() bool {
	return s.AttachedClients == nil || *s.AttachedClients > 0 || s.Activity != "idle" ||
		s.IsSessionActive || s.HasRegisteredCronJob || s.HasBackgroundWakeWork
}

// launchKeyNames lists the provider keys a daemon started by this launch inherits.
func launchKeyNames(env map[string]string) []string {
	var names []string
	for _, name := range primeAPIKeyEnvVars {
		value, ok := env[name]
		if !ok {
			value = os.Getenv(name)
		}
		if strings.TrimSpace(value) != "" {
			names = append(names, name)
		}
	}
	return names
}
