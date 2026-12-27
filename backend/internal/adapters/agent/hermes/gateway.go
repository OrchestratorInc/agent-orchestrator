package hermes

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	aoprocess "github.com/aoagents/agent-orchestrator/backend/internal/process"
)

const gatewayStopTimeout = 45 * time.Second

var gatewayMu sync.Mutex

// PreLaunch implements the scoped native adapter contract.
func (p *Plugin) PreLaunch(ctx context.Context, cfg ports.LaunchConfig) error {
	binary, err := p.ResolveBinary(ctx)
	if err != nil {
		return err
	}
	return ReplaceStaleGateway(ctx, binary, cfg.Env)
}

// ReplaceStaleGateway stops the shared Hermes gateway when an Orchestrator launch started it with
// different provider keys. Every turn runs in that process, so it would keep using a changed or
// removed key; Hermes starts a new one, with the current keys, for the next client.
func ReplaceStaleGateway(ctx context.Context, binary string, env map[string]string) error {
	home, err := ResolveHome(env)
	if err != nil {
		return err
	}
	gatewayMu.Lock()
	defer gatewayMu.Unlock()
	if !gatewayStale(home, env) {
		return nil
	}
	stopCtx, cancel := context.WithTimeout(ctx, gatewayStopTimeout)
	defer cancel()
	cmd := aoprocess.CommandContext(stopCtx, binary, "gateway", "stop")
	aoprocess.ConfigureTreeCancellation(cmd)
	cmd.Env = os.Environ()
	for name, value := range env {
		cmd.Env = append(cmd.Env, name+"="+value)
	}
	cmd.Env = append(cmd.Env, "HERMES_HOME="+home)
	_ = cmd.Run()
	if gatewayStale(home, env) {
		return errors.Errorf("hermes: the running Hermes gateway still uses the previous provider key and is busy; wait for running Hermes turns to finish, then try again")
	}
	return nil
}

func gatewayStale(home string, env map[string]string) bool {
	b, err := os.ReadFile(filepath.Join(home, "gateway.pid"))
	if err != nil {
		return false
	}
	var owner struct {
		PID int `json:"pid"`
	}
	if json.Unmarshal(b, &owner) != nil || owner.PID <= 0 {
		return false
	}
	args, environ, ok := aoprocess.Inspect(owner.PID)
	if !ok || !slices.Contains(args, "gateway") || !slices.Contains(args, "--idle-exit") {
		return false
	}
	return startedWithOtherKeys(home, environ, childEnvLookup(env))
}

// startedWithOtherKeys ignores gateways the user started and keys Hermes takes from its own .env.
func startedWithOtherKeys(home string, environ []string, lookup envLookup) bool {
	started := make(map[string]string, len(environ))
	for _, entry := range environ {
		name, value, _ := strings.Cut(entry, "=")
		started[name] = value
	}
	if started["AO_SESSION_ID"] == "" && started["AO_DATA_DIR"] == "" {
		return false
	}
	assigned, known := overridingAssignments(home)
	if !known {
		return false
	}
	return slices.ContainsFunc(hermesCredentialEnv, func(name string) bool {
		// GITHUB_TOKEN is usually a short-lived git credential, not a chosen provider key.
		if _, ok := assigned[processEnvName(name)]; ok || name == "GITHUB_TOKEN" {
			return false
		}
		want, _ := lookup(name)
		return started[name] != want
	})
}
