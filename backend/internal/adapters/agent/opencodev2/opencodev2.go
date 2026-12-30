// Package opencodev2 implements the official OpenCode 2 TUI contract. The
// executable name is still opencode; the registry identity is opencode-v2.
package opencodev2

import (
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"

	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/agentbase"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/browsertool"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/opencode"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	aoprocess "github.com/aoagents/agent-orchestrator/backend/internal/process"
	"github.com/aoagents/agent-orchestrator/backend/internal/providerkeys"
)

// Plugin is the OpenCode 2 TUI agent adapter.
type Plugin struct{ agentbase.Base }

// New returns an OpenCode 2 adapter.
func New() *Plugin { return &Plugin{} }

var _ adapters.Adapter = (*Plugin)(nil)
var _ ports.Agent = (*Plugin)(nil)
var _ ports.AgentAuthChecker = (*Plugin)(nil)
var _ ports.AgentBinaryResolver = (*Plugin)(nil)
var _ ports.SemanticMessageAcceptanceSignaler = (*Plugin)(nil)
var _ ports.AgentPromptReadinessProvider = (*Plugin)(nil)

// Manifest describes the adapter.
func (p *Plugin) Manifest() adapters.Manifest {
	return adapters.Manifest{ID: string(domain.HarnessOpenCodeV2), Name: "OpenCode", Description: "Run OpenCode 2 worker sessions.", Version: "0.0.1", Capabilities: []adapters.Capability{adapters.CapabilityAgent}}
}

// EmitsSemanticMessageAcceptance is false: OpenCode 2's prompt hook runs before
// durable prompt admission, so no hook can confirm a prompt was accepted.
func (p *Plugin) EmitsSemanticMessageAcceptance() bool { return false }

// ResolveBinary resolves the shared opencode executable and requires the v2
// command contract before catalog, authentication, install verification, or a
// session can use it.
func (p *Plugin) ResolveBinary(ctx context.Context) (string, error) {
	return opencode.ResolveBinaryForMajor(ctx, 2)
}

// GetConfigSpec returns the model override spec.
func (p *Plugin) GetConfigSpec(ctx context.Context) (ports.ConfigSpec, error) {
	return agentbase.ModelConfigSpec(ctx, "Model override for the OpenCode 2 session agent.")
}

// GetLaunchCommand builds the OpenCode 2 launch argv.
func (p *Plugin) GetLaunchCommand(ctx context.Context, cfg ports.LaunchConfig) ([]string, error) {
	binary, err := opencode.ResolveBinaryForMajor(ctx, 2)
	if err != nil {
		return nil, err
	}
	return command(ctx, binary, cfg, "")
}

// GetRestoreCommand builds the OpenCode 2 restore argv.
func (p *Plugin) GetRestoreCommand(ctx context.Context, cfg ports.RestoreConfig) ([]string, bool, error) {
	if err := ctx.Err(); err != nil {
		return nil, false, err
	}
	nativeID := strings.TrimSpace(cfg.Session.Metadata[ports.MetadataKeyAgentSessionID])
	if nativeID == "" {
		return nil, false, nil
	}
	binary, err := opencode.ResolveBinaryForMajor(ctx, 2)
	if err != nil {
		return nil, false, err
	}
	cmd, err := command(ctx, binary, ports.LaunchConfig{
		Config: cfg.Config, SessionID: cfg.Session.ID, Permissions: cfg.Permissions, Prompt: cfg.Prompt,
		SystemPrompt: cfg.SystemPrompt, SystemPromptFile: cfg.SystemPromptFile, WorkspacePath: cfg.Session.WorkspacePath, Env: cfg.Env,
		BrowserRunCommand: cfg.BrowserRunCommand,
	}, nativeID)
	return cmd, err == nil, err
}

// GetPromptDeliveryStrategy types the first task into the TUI once AO's agent
// is active whenever AO selects one. OpenCode 2 loads config agents and
// providers in the background, and its TUI submits --prompt as soon as any
// agent is listed, so a --prompt task can start on the built-in build agent
// and the fallback model (#9067). Without an AO agent, build is the intended
// agent and --prompt stays.
func (p *Plugin) GetPromptDeliveryStrategy(ctx context.Context, cfg ports.LaunchConfig) (ports.PromptDeliveryStrategy, error) {
	if err := ctx.Err(); err != nil {
		return "", err
	}
	prompt, err := systemPrompt(cfg)
	if err != nil {
		return "", err
	}
	if selectsAOAgent(prompt, cfg.Config.Model, cfg.Permissions) {
		return ports.PromptDeliveryAfterStart, nil
	}
	return ports.PromptDeliveryInCommand, nil
}

// PromptReadinessHints holds the first task until the TUI footer names AO's
// agent ("Ao-W-1 · model", or "Ao-W-1 auto · model" in auto mode), which shows
// the inline config has loaded for the session the task creates. While
// starting, the footer can name AO's agent before any provider has loaded
// ("No provider selected"); Enter then opens the connect dialog instead of
// sending, so that state holds delivery. Delivery requires the marker: typing
// without it could start the task on build, which is the bug this avoids, so
// a launch whose agent never appears fails instead.
func (p *Plugin) PromptReadinessHints(ctx context.Context, cfg ports.LaunchConfig) (ports.PromptReadinessHints, error) {
	if err := ctx.Err(); err != nil {
		return ports.PromptReadinessHints{}, err
	}
	return ports.PromptReadinessHints{
		RequireReady:     true,
		InitialDelay:     500 * time.Millisecond,
		Patterns:         []string{agentLabel(aoAgentName(cfg.SessionID))},
		BlockingPatterns: []string{noProviderSelected},
		PollInterval:     250 * time.Millisecond,
		Timeout:          45 * time.Second,
		Lines:            200,
		// The footer never ends with a newline, so only the rendered screen shows it.
		RenderedScreen: true,
	}, nil
}

// noProviderSelected is the TUI footer's model label before any provider loads.
const noProviderSelected = "No provider selected"

// agentLabel is how the TUI footer names an agent: Locale.titlecase, which
// upper-cases each word character that follows a non-word character.
func agentLabel(name string) string {
	word := func(b byte) bool {
		return b >= 'a' && b <= 'z' || b >= 'A' && b <= 'Z' || b >= '0' && b <= '9' || b == '_'
	}
	label := []byte(name)
	for i := range label {
		if word(label[i]) && (i == 0 || !word(label[i-1])) && label[i] >= 'a' && label[i] <= 'z' {
			label[i] -= 'a' - 'A'
		}
	}
	return string(label)
}

func systemPrompt(cfg ports.LaunchConfig) (string, error) {
	if cfg.SystemPrompt != "" || cfg.SystemPromptFile == "" {
		return cfg.SystemPrompt, nil
	}
	data, err := os.ReadFile(cfg.SystemPromptFile)
	if err != nil {
		return "", errors.Errorf("opencode-v2: read system prompt: %w", err)
	}
	return string(data), nil
}

// selectsAOAgent reports whether prepareConfigContent selects AO's agent.
func selectsAOAgent(prompt, model string, mode ports.PermissionMode) bool {
	mode = ports.NormalizePermissionMode(mode)
	return prompt != "" || strings.TrimSpace(model) != "" || mode == ports.PermissionModeAcceptEdits || mode == ports.PermissionModeBypassPermissions
}

// cliConfigEnv carries OpenCode 2's TUI settings, merged over the user's
// cli.json. After an OpenCode update the first TUI opens a "What's new" dialog
// that hides the agent marker and takes the typed task, so AO turns release
// highlights off whenever it types the task itself.
const cliConfigEnv = "OPENCODE_CLI_CONFIG_CONTENT"

// launchEnv reads key as the launched process will see it: env overrides
// the daemon's environment, and a key set to "" there is unset.
func launchEnv(env map[string]string, key string) string {
	if value, ok := env[key]; ok {
		return value
	}
	return os.Getenv(key)
}

// The OpenCode 2 reviewer types its task after start the same way, so it
// shares these instead of keeping its own copies.
const (
	// NoProviderSelected is noProviderSelected for other adapters.
	NoProviderSelected = noProviderSelected
	// CLIConfigEnv is cliConfigEnv for other adapters.
	CLIConfigEnv = cliConfigEnv
)

// SessionAgentLabel is the displayed name of the configured session agent.
func SessionAgentLabel(sessionID string) string { return agentLabel(aoAgentName(sessionID)) }

// CLIConfigContent returns OPENCODE_CLI_CONFIG_CONTENT with release highlights
// off, keeping the other settings from env (falling back to the daemon's
// environment), as a launch that types its own task gets it.
func CLIConfigContent(env map[string]string) (string, error) {
	return prepareCLIConfigContent(launchEnv(env, cliConfigEnv))
}

func prepareCLIConfigContent(existing string) (string, error) {
	config := map[string]json.RawMessage{}
	if strings.TrimSpace(existing) != "" {
		if err := json.Unmarshal([]byte(existing), &config); err != nil || config == nil {
			return "", errors.Errorf("opencode-v2: %s must be a JSON object", cliConfigEnv)
		}
	}
	config["highlights"] = json.RawMessage("false")
	data, err := json.Marshal(config)
	if err != nil {
		return "", err
	}
	return string(data), nil
}

// The v2 root TUI has no --model/--agent flags. Select the AO agent through
// default_agent in the highest-precedence inline config. --prompt=<value>
// keeps even leading-dash prompts a single string value in the Effect CLI.
func command(ctx context.Context, binary string, cfg ports.LaunchConfig, nativeID string) ([]string, error) {
	prompt, err := systemPrompt(cfg)
	if err != nil {
		return nil, err
	}
	content, err := prepareConfigContent(launchEnv(cfg.Env, "OPENCODE_CONFIG_CONTENT"), cfg.SessionID, prompt, cfg.Config.Model, cfg.Permissions, cfg.BrowserRunCommand)
	if err != nil {
		return nil, err
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	dataHome, err := LaunchDataHome(ctx, binary, cfg.WorkspacePath, nativeID, cfg.Env)
	if err != nil {
		return nil, errors.Errorf("opencode-v2: prepare data home: %w", err)
	}
	envArgs := opencode.V2StoreEnv(dataHome)
	if content != "" {
		envArgs = append(envArgs, "OPENCODE_CONFIG_CONTENT="+content)
	}
	// A fresh launch with an AO agent gets its task typed by AO, so the manager
	// has cleared cfg.Prompt (see GetPromptDeliveryStrategy); a launch with no
	// task looks the same and gets the same setting.
	if content != "" && cfg.Prompt == "" && nativeID == "" {
		cliContent, err := prepareCLIConfigContent(launchEnv(cfg.Env, cliConfigEnv))
		if err != nil {
			return nil, err
		}
		envArgs = append(envArgs, cliConfigEnv+"="+cliContent)
	}
	var cmd []string
	if len(envArgs) > 0 {
		cmd = append([]string{"env"}, envArgs...)
	}
	cmd = append(cmd, binary, "--standalone")
	switch ports.NormalizePermissionMode(cfg.Permissions) {
	case ports.PermissionModeAuto:
		cmd = append(cmd, "--auto")
	case ports.PermissionModeBypassPermissions:
		cmd = append(cmd, "--dangerously-skip-permissions")
	}
	if nativeID != "" {
		cmd = append(cmd, "--session", nativeID)
	}
	if cfg.Prompt != "" {
		cmd = append(cmd, "--prompt="+cfg.Prompt)
	}
	return cmd, nil
}

type permissionRule struct {
	Action   string `json:"action"`
	Resource string `json:"resource"`
	Effect   string `json:"effect"`
}

// Only AO's selected agent and default_agent are owned here. User config files,
// credentials, other agents, provider settings, and top-level permission rules
// remain intact. Native v2 applies inline config after project config and
// appends agent rules after global rules (last matching permission wins).
func prepareConfigContent(existing, sessionID, prompt, model string, mode ports.PermissionMode, browserRunCommand string) (string, error) {
	model = strings.TrimSpace(model)
	mode = ports.NormalizePermissionMode(mode)
	if prompt == "" && model == "" && mode != ports.PermissionModeAcceptEdits && mode != ports.PermissionModeBypassPermissions {
		return "", nil
	}
	config := map[string]json.RawMessage{}
	if strings.TrimSpace(existing) != "" {
		if err := json.Unmarshal([]byte(existing), &config); err != nil || config == nil {
			return "", errors.Errorf("opencode-v2: OPENCODE_CONFIG_CONTENT must be a JSON object")
		}
	}
	if browserRunCommand != "" {
		// V2 nests local servers under mcp.servers. Preserve sibling
		// servers, other MCP settings and any explicit ao override.
		mcp := map[string]any{}
		if raw, ok := config["mcp"]; ok && (json.Unmarshal(raw, &mcp) != nil || mcp == nil) {
			return "", errors.New("opencode-v2: OPENCODE_CONFIG_CONTENT mcp must be an object")
		}
		servers, ok := mcp["servers"].(map[string]any)
		if mcp["servers"] != nil && !ok {
			return "", errors.New("opencode-v2: OPENCODE_CONFIG_CONTENT mcp.servers must be an object")
		}
		if servers == nil {
			servers = map[string]any{}
			mcp["servers"] = servers
		}
		if _, exists := servers["ao"]; !exists {
			servers["ao"] = browsertool.OpenCodeServers(browserRunCommand)["ao"]
			var err error
			config["mcp"], err = json.Marshal(mcp)
			if err != nil {
				return "", err
			}
		}
	}
	agents := map[string]json.RawMessage{}
	if raw, ok := config["agents"]; ok {
		if err := json.Unmarshal(raw, &agents); err != nil || agents == nil {
			return "", errors.Errorf("opencode-v2: OPENCODE_CONFIG_CONTENT agents must be an object")
		}
	}
	name := aoAgentName(sessionID)
	agent := map[string]any{}
	if raw, ok := agents[name]; ok {
		if err := json.Unmarshal(raw, &agent); err != nil || agent == nil {
			return "", errors.Errorf("opencode-v2: OPENCODE_CONFIG_CONTENT agent %q must be an object", name)
		}
	}
	// agents.build.permissions is left untouched: inline config replaces arrays on
	// merge, so writing it would clear file-defined build-agent rules.
	agent["mode"] = "primary"
	if prompt != "" {
		agent["system"] = prompt
	}
	delete(agent, "model")
	if model != "" {
		agent["model"] = model
	}
	delete(agent, "permissions")
	switch mode {
	case ports.PermissionModeAcceptEdits:
		agent["permissions"] = []permissionRule{{Action: "edit", Resource: "*", Effect: "allow"}}
	case ports.PermissionModeBypassPermissions:
		agent["permissions"] = []permissionRule{{Action: "*", Resource: "*", Effect: "allow"}}
	}
	raw, err := json.Marshal(agent)
	if err != nil {
		return "", err
	}
	agents[name] = raw
	config["agents"], err = json.Marshal(agents)
	if err != nil {
		return "", err
	}
	config["default_agent"], err = json.Marshal(name)
	if err != nil {
		return "", err
	}
	data, err := json.Marshal(config)
	if err != nil {
		return "", err
	}
	return string(data), nil
}

// PrepareACPConfigContent merges AO's standing instructions and permission
// boundary into OpenCode 2's built-in build agent. OpenCode's ACP bridge may
// snapshot its built-in modes before custom agents finish loading, so AO keeps
// the provider-visible mode stable and answers its permission requests itself.
// User-owned providers, top-level permission rules, and unrelated agents remain
// untouched.
//
// noFileEdits (a V2 orchestrator) writes edit and bash ask rules on the build
// agent, so every edit and command reaches AO, which allows only edits of the
// session's artifacts folder and commands an orchestrator may run. That
// replaces any file-defined build-agent rules for this session, the price of
// a provider-enforced ask; AO still answers every other request.
func PrepareACPConfigContent(existing, systemPrompt string, _ ports.PermissionMode, noFileEdits bool) (string, error) {
	config := map[string]json.RawMessage{}
	if strings.TrimSpace(existing) != "" {
		if err := json.Unmarshal([]byte(existing), &config); err != nil || config == nil {
			return "", errors.Errorf("opencode-v2: OPENCODE_CONFIG_CONTENT must be a JSON object")
		}
	}
	agents := map[string]json.RawMessage{}
	if raw, ok := config["agents"]; ok {
		if err := json.Unmarshal(raw, &agents); err != nil || agents == nil {
			return "", errors.Errorf("opencode-v2: OPENCODE_CONFIG_CONTENT agents must be an object")
		}
	}
	const name = "build"
	agent := map[string]any{}
	if raw, ok := agents[name]; ok {
		if err := json.Unmarshal(raw, &agent); err != nil || agent == nil {
			return "", errors.Errorf("opencode-v2: OPENCODE_CONFIG_CONTENT agent %q must be an object", name)
		}
	}
	// agents.build.permissions is left untouched: inline config replaces arrays on
	// merge, so writing it would clear file-defined build-agent rules.
	agent["mode"] = "primary"
	if systemPrompt != "" {
		agent["system"] = systemPrompt
	}
	if noFileEdits {
		// Keep the inline build-agent rules and add the asks last, so they
		// win. File-defined build-agent rules cannot be read here and are
		// replaced for this session only.
		var rules []any
		if existing, ok := agent["permissions"]; ok {
			list, isList := existing.([]any)
			if !isList {
				return "", errors.Errorf("opencode-v2: OPENCODE_CONFIG_CONTENT agent %q permissions must be a list", name)
			}
			rules = list
		}
		agent["permissions"] = append(rules,
			permissionRule{Action: "edit", Resource: "*", Effect: "ask"},
			permissionRule{Action: "bash", Resource: "*", Effect: "ask"})
	}
	raw, err := json.Marshal(agent)
	if err != nil {
		return "", err
	}
	agents[name] = raw
	config["agents"], err = json.Marshal(agents)
	if err != nil {
		return "", err
	}
	config["default_agent"], err = json.Marshal(name)
	if err != nil {
		return "", err
	}
	data, err := json.Marshal(config)
	if err != nil {
		return "", errors.Errorf("opencode-v2: encode ACP agent config: %w", err)
	}
	return string(data), nil
}

func aoAgentName(sessionID string) string {
	name := strings.Map(func(r rune) rune {
		if r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || r == '-' || r == '_' {
			return r
		}
		return '-'
	}, strings.TrimSpace(sessionID))
	name = strings.Trim(name, "-_")
	if name == "" {
		return "ao-system-prompt"
	}
	return "ao-" + name
}

// SessionInfo returns the standard session info.
func (p *Plugin) SessionInfo(ctx context.Context, session ports.SessionRef) (ports.SessionInfo, bool, error) {
	if err := ctx.Err(); err != nil {
		return ports.SessionInfo{}, false, err
	}
	info, ok := agentbase.StandardSessionInfo(session)
	return info, ok, nil
}

// AuthConfigFingerprint keeps environment changes visible when a config file cannot be read.
func AuthConfigFingerprint(ctx context.Context) (environment, files string) {
	environment = authFingerprint(ctx, os.Environ(), nil, 0)
	config := os.Getenv("XDG_CONFIG_HOME")
	if config == "" {
		user, err := os.UserHomeDir()
		if err != nil {
			return environment, ""
		}
		config = filepath.Join(user, ".config")
	}
	paths := []string{os.Getenv("OPENCODE_CONFIG")}
	for _, dir := range []string{filepath.Join(config, "opencode"), os.Getenv("OPENCODE_CONFIG_DIR")} {
		if dir != "" {
			for _, name := range []string{"config.json", "opencode.json", "opencode.jsonc"} {
				paths = append(paths, filepath.Join(dir, name))
			}
		}
	}
	return environment, authFingerprint(ctx, nil, paths, 1<<20)
}

// AuthStoreFingerprint tracks login metadata without reading tokens or hashing session writes.
func AuthStoreFingerprint(ctx context.Context) string {
	if ctx.Err() != nil {
		return ""
	}
	home, err := opencode.V2DataHome()
	if err != nil {
		return ""
	}
	path := filepath.Join(home, "opencode", opencode.V2DatabaseName)
	metadata := "[]"
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		if err != nil {
			return ""
		}
		ctx, cancel := context.WithTimeout(ctx, 250*time.Millisecond)
		defer cancel()
		db, err := sql.Open("sqlite", opencode.ReadOnlyDSN(path, 100))
		if err != nil {
			return ""
		}
		defer func() { _ = db.Close() }()
		const query = `SELECT json_group_array(json_array(source, id, active, updated)) FROM (
			SELECT 1 AS source, id, active, time_updated AS updated FROM credential
			UNION ALL SELECT 2, id, NULL, time_updated FROM account
			UNION ALL SELECT 3, rowid, active, time_updated FROM control_account
			UNION ALL SELECT 4, active_account_id, active_org_id, NULL FROM account_state
			ORDER BY 1, 2
		)`
		if err := db.QueryRowContext(ctx, query).Scan(&metadata); err != nil {
			return ""
		}
	}
	return authFingerprint(ctx, []string{metadata}, []string{filepath.Join(home, "opencode", "auth.json")}, 0)
}

func authFingerprint(ctx context.Context, env, paths []string, contentLimit int64) string {
	h := sha256.New()
	for _, entry := range env {
		h.Write([]byte(entry))
		h.Write([]byte{0})
	}
	for _, path := range paths {
		if ctx.Err() != nil {
			return ""
		}
		if path == "" {
			continue
		}
		info, err := os.Stat(path)
		if os.IsNotExist(err) {
			continue
		}
		if err != nil {
			return ""
		}
		_, _ = fmt.Fprintf(h, "%s\x00%d:%d\x00", path, info.Size(), info.ModTime().UnixNano())
		if contentLimit == 0 {
			continue
		}
		if !info.Mode().IsRegular() || info.Size() > contentLimit {
			return ""
		}
		file, err := os.Open(path)
		if err != nil {
			return ""
		}
		n, err := io.Copy(h, io.LimitReader(file, contentLimit+1))
		_ = file.Close()
		if err != nil || n != info.Size() {
			return ""
		}
	}
	return string(h.Sum(nil))
}

// AuthStatus reports authenticated integrations, including environment connections.
// Keep this probe private so readiness never starts/replaces a shared service.
func (p *Plugin) AuthStatus(ctx context.Context) (ports.AgentAuthStatus, error) {
	return p.AuthStatusWithStore(ctx, nil)
}

// AuthStatusWithStore lets readiness sample the migrated store before the CLI runs.
func (p *Plugin) AuthStatusWithStore(ctx context.Context, record func()) (ports.AgentAuthStatus, error) {
	binary, err := opencode.ResolveBinaryForMajor(ctx, 2)
	if err != nil {
		return ports.AgentAuthStatusUnknown, err
	}
	dataHome, err := DataHome(ctx)
	if err != nil {
		return ports.AgentAuthStatusUnknown, err
	}
	if record != nil {
		record()
	}
	probeCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	cmd := aoprocess.CommandContext(probeCtx, binary, "auth", "list", "--standalone", "--format", "json")
	cmd.Env = append(providerkeys.EnvList(os.Environ(), ports.AuthEnvironmentOverrides(ctx)), opencode.V2StoreEnv(dataHome)...)
	cmd.WaitDelay = 100 * time.Millisecond
	out, err := cmd.Output()
	if probeCtx.Err() != nil {
		return ports.AgentAuthStatusUnknown, probeCtx.Err()
	}
	if err != nil {
		return ports.AgentAuthStatusUnknown, errors.Errorf("opencode-v2: auth list failed: %w", err)
	}
	var integrations []struct {
		Connections []map[string]json.RawMessage `json:"connections"`
	}
	if err := json.Unmarshal(out, &integrations); err != nil || integrations == nil {
		return ports.AgentAuthStatusUnknown, errors.New("opencode-v2: invalid auth list")
	}
	connected := false
	for _, integration := range integrations {
		if integration.Connections == nil {
			return ports.AgentAuthStatusUnknown, errors.New("opencode-v2: missing connections")
		}
		for _, connection := range integration.Connections {
			if len(connection) == 0 {
				return ports.AgentAuthStatusUnknown, errors.New("opencode-v2: invalid connection")
			}
			connected = true
		}
	}
	if connected {
		ports.RecordAuthEvidence(ctx, domain.CommandSource(binary, "auth", "list"))
		return ports.AgentAuthStatusAuthorized, nil
	}
	return ports.AgentAuthStatusUnknown, nil
}
