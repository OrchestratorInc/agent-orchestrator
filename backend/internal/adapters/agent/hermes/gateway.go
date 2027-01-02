package hermes

import (
	"context"
	"encoding/json"
	"maps"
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

const (
	gatewayStopTimeout   = 45 * time.Second
	maxGatewayStopOutput = 500
)

// gatewayCredentialEnv adds the other keys Hermes 1.1.1's model providers read, and those Settings can save.
var gatewayCredentialEnv = append(slices.Clone(hermesCredentialEnv),
	"ANTHROPIC_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "Z_AI_API_KEY", "KIMI_CN_API_KEY", "KIMI_CODING_API_KEY", "MOONSHOT_API_KEY",
	"DASHSCOPE_API_KEY", "ALIBABA_CODING_PLAN_API_KEY", "ALIBABA_CODING_PLAN_CN_API_KEY", "ALIBABA_TOKEN_PLAN_API_KEY",
	"ALIBABA_TOKEN_PLAN_CN_API_KEY", "QWEN_API_KEY", "FIREWORKS_API_KEY", "GROQ_API_KEY", "MISTRAL_API_KEY", "ACTUAL_API_KEY",
	"AZURE_ANTHROPIC_KEY", "AZURE_FOUNDRY_API_KEY", "COMMANDCODE_API_KEY", "GMI_API_KEY", "LM_API_KEY", "META_API_KEY",
	"META_MODEL_API_KEY", "MODEL_API_KEY", "NEBIUS_API_KEY", "NEBIUS_TOKEN_FACTORY_API_KEY", "NOVITA_API_KEY",
	"OPENCODE_GO_API_KEY", "OPENCODE_ZEN_API_KEY", "RAMP_ROUTER_API_KEY", "ROUTER_API_KEY", "STEPFUN_API_KEY",
	"TOKENHUB_API_KEY", "TOKENPLAN_API_KEY", "UPSTAGE_API_KEY",
)

// accountFolderEnv names the folder variable of the account a session takes each key from.
var accountFolderEnv = map[string]string{ //nolint:gosec // variable names, not credentials
	"ANTHROPIC_API_KEY": "CLAUDE_CONFIG_DIR", "CLAUDE_CODE_OAUTH_TOKEN": "CLAUDE_CONFIG_DIR", "OPENAI_API_KEY": "CODEX_HOME",
}

// gatewayLocks holds a one-slot channel per Hermes home.
var gatewayLocks sync.Map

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
// removed key; Hermes starts a new one, with the current keys, for the next client. A busy gateway
// refuses the launch, unless it only belongs to a session on another Claude or Codex account.
func ReplaceStaleGateway(ctx context.Context, binary string, env map[string]string) error {
	home, err := ResolveHome(env)
	if err != nil {
		return err
	}
	slot, _ := gatewayLocks.LoadOrStore(home, make(chan struct{}, 1))
	lock := slot.(chan struct{}) //nolint:errcheck // only channels are stored
	select {
	case lock <- struct{}{}:
		defer func() { <-lock }()
	case <-ctx.Done():
		return ctx.Err()
	}
	if stale, _ := gatewayStale(home, env); !stale {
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
	output, runErr := cmd.CombinedOutput()
	if stale, otherAccount := gatewayStale(home, env); !stale || otherAccount {
		return nil
	}
	reason := strings.TrimSpace(string(output))
	if len(reason) > maxGatewayStopOutput {
		reason = strings.ToValidUTF8(reason[len(reason)-maxGatewayStopOutput:], "")
	}
	if runErr != nil {
		reason = strings.TrimSpace(runErr.Error() + ": " + reason)
	}
	return errors.Errorf("hermes: the running Hermes gateway uses a different provider key than this session and could not be stopped. "+
		"If Hermes turns are running, wait for them to finish, then try again (hermes gateway stop: %s)", reason)
}

func gatewayStale(home string, env map[string]string) (stale, otherAccount bool) {
	b, err := os.ReadFile(filepath.Join(home, "gateway.pid"))
	if err != nil {
		return false, false
	}
	var owner struct {
		PID int `json:"pid"`
	}
	if json.Unmarshal(b, &owner) != nil || owner.PID <= 0 {
		return false, false
	}
	args, environ, ok := aoprocess.Inspect(owner.PID)
	if !ok || !slices.Contains(args, "gateway") || !slices.Contains(args, "--idle-exit") {
		return false, false
	}
	return startedWithOtherKeys(home, environ, childEnvLookup(env))
}

// secretSources reports whether Hermes fills unset keys from its own secret sources. known is false
// when that can't be read, or when a source may also replace the keys Orchestrator passes.
func secretSources(home string) (fill, known bool) {
	raw, err := os.ReadFile(filepath.Join(home, "config.yaml"))
	if errors.Is(err, os.ErrNotExist) {
		return false, true
	}
	var config map[string]any
	if err != nil || unmarshalYAML11(raw, &config) != nil || refuseSecretSources(config) != nil {
		return false, false
	}
	return usesSecretSources(config), true
}

// fillingAssignments collects the names set by the dotenv layers Hermes loads without override.
func fillingAssignments(home string) (assigned map[string]string, known bool) {
	layers := []string{filepath.Join(home, ".op.env")}
	if _, err := os.Stat(filepath.Join(home, ".env")); err == nil {
		for _, root := range sourceRoots(home, nil) {
			layers = append(layers, filepath.Join(root, ".env"))
		}
	}
	assigned = map[string]string{}
	for _, layer := range layers {
		bindings, err := dotenvBindings(layer)
		if err != nil {
			return nil, false
		}
		maps.Copy(assigned, dotenvEnvironment(bindings, nil))
	}
	return assigned, true
}

// startedWithOtherKeys ignores gateways the user started and keys Hermes takes from its own .env or
// secret sources, which the gateway holds without Orchestrator ever seeing them. otherAccount is true
// when every difference comes from the session running on another account.
func startedWithOtherKeys(home string, environ []string, lookup envLookup) (stale, otherAccount bool) {
	started := make(map[string]string, len(environ))
	for _, entry := range environ {
		name, value, _ := strings.Cut(entry, "=")
		started[name] = value
	}
	if started["AO_SESSION_ID"] == "" && started["AO_DATA_DIR"] == "" {
		return false, false
	}
	before, known := overridingAssignments(home, func(name string) (string, bool) {
		value, ok := started[name]
		return value, ok
	})
	if !known {
		return false, false
	}
	after, known := overridingAssignments(home, lookup)
	if !known {
		return false, false
	}
	filled, known := secretSources(home)
	if !known {
		return false, false
	}
	filling, known := fillingAssignments(home)
	if !known {
		return false, false
	}
	otherAccount = true
	for _, name := range gatewayCredentialEnv {
		// GITHUB_TOKEN is usually a short-lived git credential, not a chosen provider key.
		if name == "GITHUB_TOKEN" {
			continue
		}
		had := started[name]
		want, _ := lookup(name)
		if value, ok := after[processEnvName(name)]; ok {
			had, want = before[processEnvName(name)], value
		}
		_, fills := filling[processEnvName(name)]
		if had == want || want == "" && (filled || fills) {
			continue
		}
		stale = true
		folder := accountFolderEnv[name]
		launchFolder, _ := lookup(folder)
		otherAccount = otherAccount && folder != "" && started[folder] != launchFolder
	}
	return stale, stale && otherAccount
}
