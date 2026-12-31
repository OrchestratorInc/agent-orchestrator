// Package modelcatalog normalizes the heterogeneous model-list surfaces
// exposed by supported agent CLIs.
package modelcatalog

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"maps"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/agentbase"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/agy"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/authprobe"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/dockeragent"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/nativeconfig"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/opencodev2"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/openinterpreter"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/perplexity"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/tau"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/harnessendpoint"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	aoprocess "github.com/aoagents/agent-orchestrator/backend/internal/process"
	"github.com/aoagents/agent-orchestrator/backend/pkg/agentcreds"
)

const (
	// Model-list commands may initialize provider registries or refresh remote
	// metadata before printing their catalog. Kilo Code and OpenCode can exceed
	// eight seconds on a normal warm installation, so keep one consistent,
	// bounded allowance for every command-backed adapter.
	commandTimeout = 20 * time.Second

	// Give short-lived descendants time to release stdout/stderr after the
	// parent exits, while bounding the extra wait for a stuck output pipe.
	commandOutputWait = 5 * time.Second

	// Keep the interrupt grace short for CLIs that must release profile locks
	// before cancellation escalates to a forced kill.
	commandTerminationWait = 2 * time.Second
)

// commandInterruptSupported reports whether a canceled discovery can ask the
// CLI to exit cleanly. Windows has no deliverable interrupt for a child.
var commandInterruptSupported = runtime.GOOS != "windows"

type commandSpec struct {
	args       []string
	argsForEnv func(map[string]string) []string
	parser     func([]byte) ([]ports.AgentModelInfo, error)
	// signIn is set for CLIs whose model-list command opens an interactive
	// browser sign-in when signed out. Discovery only runs once it confirms a
	// login, so background refreshes never open that sign-in page.
	signIn *signInCheck
	// interruptOnCancel is set for CLIs that hold a profile lock while listing
	// models. A killed run orphans the lock and blocks every later command, so
	// cancellation interrupts first; where that cannot be delivered (Windows),
	// discovery is skipped.
	interruptOnCancel bool
	// retryEmpty reruns a listing that exits cleanly with no output once.
	// OpenCode 2 prints nothing the first time it runs in a new folder.
	retryEmpty bool
	// env adds to the environment of the model command.
	env map[string]string
	// killTree stops the command's children too when it times out, for CLIs
	// whose launcher waits on the real binary.
	killTree bool
}

func (s commandSpec) command(ctx context.Context, binary, workingDir string, env map[string]string) *exec.Cmd {
	merged := make(map[string]string, len(env)+len(s.env))
	maps.Copy(merged, env)
	agentbase.ApplyEnvOverrides(merged, s.env, runtime.GOOS == "windows")
	args := s.args
	if s.argsForEnv != nil {
		args = s.argsForEnv(merged)
	}
	cmd := modelCommand(ctx, binary, args, workingDir, merged)
	if s.killTree {
		aoprocess.ConfigureTreeCancellation(cmd)
	}
	if s.interruptOnCancel {
		aoprocess.InterruptOnCancel(cmd, commandTerminationWait)
	}
	return cmd
}

// signInCheck confirms a login before a sign-in-prompting model command runs.
type signInCheck struct {
	// args is the CLI's non-interactive auth status command.
	args []string
	// envKeys are credentials that authorize the CLI without an interactive login.
	envKeys []string
}

// kiroSignIn uses Kiro's documented auth status command; `chat --list-models`
// opens the browser sign-in page when Kiro is signed out.
var kiroSignIn = &signInCheck{args: []string{"whoami", "--format", "json"}, envKeys: []string{"KIRO_API_KEY"}}

// signInCheckTimeout bounds the status probe; tests shorten it.
var signInCheckTimeout = 5 * time.Second

// signInProbe runs the status command; tests replace it.
var signInProbe = func(ctx context.Context, binary string, args []string, workingDir string, env map[string]string) ([]byte, error) {
	return modelCommand(ctx, binary, args, workingDir, env).CombinedOutput()
}

// check returns nil when the model command may run. A clear signed-out answer
// returns ErrAgentModelDiscoverySignInRequired. A cancellation returns the
// context error, and an inconclusive probe (timeout, or a failed exit without
// recognizable status text) returns an ordinary discovery error so the caller
// records and retries it. The model command never runs unless check returns nil.
func (c *signInCheck) check(ctx context.Context, agentID, binary, workingDir string, env map[string]string) error {
	for _, key := range c.envKeys {
		if strings.TrimSpace(env[key]) != "" || strings.TrimSpace(os.Getenv(key)) != "" {
			return nil
		}
	}
	probeCtx, cancel := context.WithTimeout(ctx, signInCheckTimeout)
	defer cancel()
	output, err := signInProbe(probeCtx, binary, c.args, workingDir, env)
	if ctxErr := ctx.Err(); ctxErr != nil {
		return errors.Errorf("%s sign-in check canceled: %w", agentID, ctxErr)
	}
	if probeCtx.Err() != nil {
		return errors.Errorf("%s sign-in check timed out after %s", agentID, signInCheckTimeout)
	}
	switch authprobe.StatusFromText(string(output)) {
	case ports.AgentAuthStatusAuthorized:
		return nil
	case ports.AgentAuthStatusUnauthorized:
		return errors.Errorf("%s model discovery: %w", agentID, ports.ErrAgentModelDiscoverySignInRequired)
	}
	if err != nil {
		return errors.Errorf("%s sign-in check failed: %w", agentID, err)
	}
	return nil
}

var ansiPattern = regexp.MustCompile(`\x1b\[[0-9;]*[[:alpha:]]`)

var commandSpecs = map[string]commandSpec{
	"aider": {args: []string{"--no-check-update", "--no-git", "--no-gitignore", "--no-analytics", "--list-models", "."}, parser: parseAiderModels},
	// `models` alone, never `--pure models`: `--pure` (skip external plugins) is
	// a global flag whose acceptance varies across opencode builds — a binary that
	// does not take it globally aborts with "Unrecognized flag: --pure in command
	// opencode" and empties the picker. The `models` subcommand is the stable
	// contract every opencode ships; dropping the flag lists an identical catalog
	// (and still honors the provider-presence env used for cloud scoping) without
	// betting on a flag that can be rejected.
	"opencode":    {args: []string{"models"}, parser: parseProviderIDLines},
	"opencode-v2": {args: []string{"models"}, parser: parseProviderIDLines, retryEmpty: true},
	"grok":        {args: []string{"--no-auto-update", "models"}, parser: parseGrokModels},
	"cursor":      {args: []string{"models"}, parser: parseCursorModels},
	"agy":         {args: []string{"models"}, argsForEnv: agyModelArgs, parser: parseAgyModels},
	"kilocode":    {args: []string{"models"}, parser: parseProviderIDLines},
	"pi":          {args: []string{"--list-models"}, parser: parsePiModels},
	"tau":         {args: []string{"providers"}, parser: parseTauModels},
	"kimchi":      {args: []string{"--list-models"}, parser: parsePiModels},
	"prime-agent": {args: []string{"model", "list"}, parser: parsePiModels},
	"kimi":        {args: []string{"provider", "list", "--json"}, parser: parseJSONModels},
	"auggie":      {args: []string{"models", "list", "--json"}, parser: parseJSONModels},
	"kiro":        {args: []string{"chat", "--list-models", "--format", "json"}, parser: parseJSONModels, signIn: kiroSignIn},
	"omp":         {args: []string{"models", "--json"}, parser: parseJSONModels},
	"codewhale":   {args: []string{"models", "--json"}, parser: parseJSONModels},
	"copilot":     {args: []string{"help", "config"}, parser: parseCopilotConfigModels},
	"droid":       {args: []string{"exec", "--help"}, parser: parseDroidHelpModels},
	"crush":       {args: []string{"models"}, parser: parseProviderIDLines},
	"fx":          {args: []string{"models", "--json"}, parser: parseFXModels},
	"mimo-code": {
		args:   []string{"models"},
		parser: parseMiMoModels,
		// Every MiMo command but --version copies all Claude Code history into
		// MiMo's database at startup, so a listing must not start that scan.
		env: map[string]string{"MIMOCODE_DISABLE_CLAUDE_IMPORT": "1"},
		// `mimo` is a Node wrapper that waits on the real binary.
		killTree: true,
	},
	// `cmd --list-models` prints `provider/model` followed by a marketing
	// description, not a display name — see parseCommandCodeModels.
	"command-code":     {args: []string{"--list-models"}, parser: parseCommandCodeModels},
	"minimax-code":     {args: []string{"provider", "list", "--json"}, parser: parseMiniMaxModels, interruptOnCancel: true},
	"open-interpreter": {args: []string{"debug", "models"}, parser: parseOpenInterpreterModels},
	"perplexity":       {args: []string{"computer", "models", "--efforts", "--json"}, parser: perplexity.ParseModels},
	"openjarvis":       {args: []string{"model", "list"}, parser: parseOpenJarvisModels, env: map[string]string{"COLUMNS": "400", "NO_COLOR": "1"}},
}

// Accepts reports whether model may launch agentID. It rejects a model only
// when AO owns a complete static catalog that does not list it; dynamic
// catalogs and direct-entry agents defer validation to the agent at launch.
func Accepts(agentID, model string) bool {
	if strings.TrimSpace(model) == "" {
		return true
	}
	catalog := Base(agentID)
	if catalog.AllowCustom || len(catalog.Models) == 0 {
		return true
	}
	for _, item := range catalog.Models {
		if strings.EqualFold(item.ID, model) {
			return true
		}
	}
	return false
}

// Base returns the picker behavior AO can provide without executing a CLI.
func Base(agentID string) ports.AgentModelCatalog {
	now := time.Now().UTC()
	entryMode := customModelEntryMode(agentID)
	switch agentID {
	case "docker-agent":
		return catalog(agentID, "native-default", entryMode, now, model("default", "Agent default", true))
	case "memcode":
		// Memcode v0.38.1 embeds these pinnable labels in models.json. The
		// interactive /model picker accepts the labels, not the provider IDs.
		return catalog(agentID, "official-catalog", entryMode, now,
			model("grok-4.7", "Grok 4.7", false),
			model("gemini-pro", "Gemini 3.1 Pro", false),
			model("gemini-flash", "Gemini 3.8 Flash", false),
			model("opus", "Opus 5.5", false),
			model("fable", "Fable 5.1", false),
			model("sonnet", "Sonnet 5", false),
			model("haiku", "Haiku 4.5", false),
			model("astra", "GPT-6 Astra", false),
			model("sol", "GPT-5.6 Sol", false),
			model("terra", "GPT-5.6 Terra", false),
			model("luna", "GPT-5.6 Luna", false),
			model("glm-5p3", "GLM-5.3", false),
			model("glm-5p3-flash", "GLM-5.3 Flash", false),
			model("qwen3p8-max", "Qwen3.8 Max", false),
			model("kimi-k3", "Kimi K3", false),
			model("deepseek-v4-flash", "DeepSeek V4.1 Flash", false),
		)
	case "freebuff":
		// Freebuff 0.2.30's regular /model picker (FREEBUFF_MODELS), in picker order, with each row's own reasoning ladder.
		return catalog(agentID, "official-catalog", entryMode, now,
			model("mimo/mimo-v2.5", "MiMo v2.6 Flash Fast", true),
			withEfforts(model("z-ai/glm-5.3-flash", "GLM 5.3 Flash", false), "high", "low", "high"),
			withEfforts(model("deepseek/deepseek-v4-flash", "DeepSeek V4.1 Flash", false), "high", "low", "high", "max"),
			withEfforts(model("deepseek/deepseek-v4-flash-fast", "DeepSeek V4.1 Flash Fast", false), "high", "low", "high", "max"),
			withEfforts(model("openai/gpt-6-luna", "GPT-6 Luna", false), "high", "low", "medium", "high", "xhigh"),
			model("mimo/mimo-v2.6-pro", "MiMo 2.6 Pro", false),
			model("upstage/solar-mini4", "Solar Mini 4", false),
			model("upstage/solar-pro4", "Solar Pro 4", false),
			withEfforts(model("google/gemini-3.8-flash", "Gemini 3.8 Flash", false), "high", "high"),
			withEfforts(model("meta/muse-spark-1.3-contributor", "Muse Spark 1.3", false), "high", "low", "medium", "high"),
			withEfforts(model("google/gemini-4-argon", "Gemini 4 Argon", false), "medium", "low", "medium", "high"),
			withEfforts(model("openai/gpt-6.1-sol", "GPT-6.1 Sol", false), "medium", "low", "medium", "high"),
		)
	case "amp":
		c := catalog(agentID, "official-modes", entryMode, now,
			model("low", "Low", false),
			model("medium", "Medium", true),
			model("high", "High", false),
			model("ultra", "Ultra", false),
		)
		c.SelectionMode = ports.ModelSelectionModeList
		return c
	default:
		if hasDiscoverySource(agentID) {
			return ports.AgentModelCatalog{
				AgentID:          agentID,
				SelectionMode:    ports.ModelSelectionCatalog,
				Models:           []ports.AgentModelInfo{},
				CustomModelEntry: entryMode,
				AllowCustom:      entryMode == ports.CustomModelEntryDirect,
				Source:           "cli",
				FetchedAt:        now,
			}
		}
		return Manual(agentID)
	}
}

// Manual returns the capability-aware fallback used when an adapter has no
// reliable catalog or discovery fails before AO has a successful cache.
func Manual(agentID string) ports.AgentModelCatalog {
	entryMode := customModelEntryMode(agentID)
	selectionMode := ports.ModelSelectionCatalog
	if entryMode == ports.CustomModelEntryDirect {
		selectionMode = ports.ModelSelectionText
	}
	return ports.AgentModelCatalog{
		AgentID:          agentID,
		SelectionMode:    selectionMode,
		Models:           []ports.AgentModelInfo{},
		CustomModelEntry: entryMode,
		AllowCustom:      entryMode == ports.CustomModelEntryDirect,
		Source:           "manual",
		FetchedAt:        time.Now().UTC(),
	}
}

// customModelEntryMode is stable adapter capability policy. Model names and
// availability remain agent-owned and are never listed here.
func customModelEntryMode(agentID string) ports.CustomModelEntryMode {
	switch agentID {
	case "claude-code", "codex", "opencode", "opencode-v2", "grok", "cursor", "qwen", "gemini",
		"kimi", "muse", "aider", "goose", "autohand", "fx", "unreal-agent", "codewhale", "mimo-code", "deepseek-harness", "openhands", "devin", "hermes", "stakpak", "open-interpreter", "mastra-code", "openjarvis":
		return ports.CustomModelEntryDirect
	case "docker-agent", "minimax-code", "continue", "cline", "kilocode", "vibe", "pi", "tau", "kimchi", "prime-agent":
		return ports.CustomModelEntryConfigured
	default:
		return ports.CustomModelEntryNone
	}
}

// Discoverer implements the model-discovery port for production daemon wiring.
type Discoverer struct {
	CodexModels          CodexModelListFunc
	ACPOptions           map[string]ACPOptionListFunc
	ACPModelEffortProbes map[string]ACPModelEffortProbeFunc
	ClaudeModels         ClaudeModelListFunc
	ClaudeFingerprint    ClaudeFingerprintFunc
	ClaudeCurrentLogin   ClaudeLoginFunc
}

// CodexModelListFunc obtains Codex's account-scoped app-server catalog without
// opening a provider thread.
type CodexModelListFunc func(context.Context, ports.AgentModelDiscoveryRequest) ([]ports.ChatModel, error)

// ACPOptionListFunc obtains a harness's provider-owned model choices from the
// ACP configuration catalog advertised by session/new. It is keyed by harness
// id because each agent reaches that catalog through its own command line, and
// the value a session accepts is exactly the value the catalog advertised.
type ACPOptionListFunc func(context.Context, ports.AgentModelDiscoveryRequest) ([]ports.ChatConfigOption, error)

// ACPModelEffortProbeFunc selects one advertised model in a short-lived ACP
// session and returns the configuration catalog that model exposes. Keyed by
// harness id like ACPOptionListFunc.
type ACPModelEffortProbeFunc func(context.Context, ports.AgentModelDiscoveryRequest) ([]ports.ChatConfigOption, error)

// ClaudeModelListFunc obtains the Claude model IDs the configured provider
// actually serves, in that provider's own ID format. It returns an error
// whenever the provider could not be asked; the service then retains its
// matching cached catalog instead of replacing it with guessed models.
type ClaudeModelListFunc func(context.Context, ports.AgentModelDiscoveryRequest) ([]ports.AgentModelInfo, error)

// ClaudeFingerprintFunc supplies account/provider identity that is not present
// in settings files, such as subscription credentials and apiProvider.
type ClaudeFingerprintFunc func(context.Context, ports.AgentModelDiscoveryRequest) string

// ClaudeLoginFunc reads the stored Claude login: its fingerprint while the
// access token is valid, and whether Claude Code is due to renew it.
type ClaudeLoginFunc func(context.Context, ports.AgentModelDiscoveryRequest) (login string, renewalDue bool)

// Discover uses the agent-owned model surface configured for this adapter.
func (d Discoverer) Discover(ctx context.Context, request ports.AgentModelDiscoveryRequest) (ports.AgentModelCatalog, error) {
	catalog, err := d.discover(ctx, request)
	if err == nil {
		markConfiguredProviders(ctx, &catalog, request)
	}
	return catalog, err
}

// ProbeModelEfforts probes the reasoning levels of one advertised model. It is
// separate from catalog discovery so a probe timeout or refusal leaves the
// model list untouched.
func (d Discoverer) ProbeModelEfforts(ctx context.Context, request ports.AgentModelDiscoveryRequest) (ports.AgentModelEfforts, error) {
	model := strings.TrimSpace(request.Model)
	if model == "" {
		return ports.AgentModelEfforts{}, errors.New("a model is required to probe its efforts")
	}
	probe := d.ACPModelEffortProbes[request.AgentID]
	if probe == nil || request.CredentialType != "" {
		return ports.AgentModelEfforts{}, errors.Errorf("%s ACP model effort probe is unavailable: %w", request.AgentID, ports.ErrModelEffortProbeUnavailable)
	}
	request.Model = model
	options, err := probe(ctx, request)
	if err != nil {
		return ports.AgentModelEfforts{}, errors.Errorf("%s ACP model effort probe: %w", request.AgentID, err)
	}
	efforts, defaultEffort := []string{}, ""
	if option, ok := acpEffortOption(options); ok {
		efforts, defaultEffort = acpEffortLevels(option)
		if efforts == nil {
			efforts = []string{}
		}
	}
	return ports.AgentModelEfforts{Efforts: efforts, DefaultEffort: defaultEffort}, nil
}

func (d Discoverer) discover(ctx context.Context, request ports.AgentModelDiscoveryRequest) (ports.AgentModelCatalog, error) {
	if request.AgentID == "fx" && request.CredentialType == "" {
		return discoverFXCatalog(ctx, request, func(ctx context.Context, binary string, args []string, dir string, env map[string]string) ([]byte, error) {
			return modelCommand(ctx, binary, args, dir, env).Output()
		})
	}
	if request.AgentID == "claude-code" {
		return discoverClaudeCatalog(ctx, request, d.ClaudeModels)
	}
	if request.AgentID == "memcode" || request.AgentID == "freebuff" {
		return Base(request.AgentID), nil
	}
	if request.AgentID == "codex" {
		if _, _, _, ok := codexEndpoint(request.Env); ok {
			return discoverCodexEndpointCatalog(ctx, request)
		}
		return discoverCodexCatalog(ctx, request, d.CodexModels)
	}
	openCode := request.AgentID == "opencode" || request.AgentID == "opencode-v2"
	if openCode && request.CredentialType == "" {
		// The CLI and native provider cache include models ACP rejects. Only
		// session/new's choices are valid for the sessions this picker starts.
		list := d.ACPOptions[request.AgentID]
		if list == nil {
			return Base(request.AgentID), errors.Errorf("%s ACP model discovery is unavailable", request.AgentID)
		}
		catalog, err := discoverACPOptionCatalog(ctx, request, list)
		if err != nil {
			return catalog, err
		}
		for _, model := range catalog.Models {
			catalog.RunnableModels = append(catalog.RunnableModels, model.ID)
		}
		// Keep the native cache available for Settings browsing, while task
		// pickers use only the ACP choices recorded above as runnable.
		reported := localProviderCatalog(ctx, request.AgentID, request.Binary, request.WorkingDir, request.Env)
		for i := range reported.Models {
			reported.Models[i].IsDefault = false
		}
		catalog.Models = normalizeModels(append(catalog.Models, reported.Models...), false)
		catalog.Providers = reported.Providers
		return catalog, nil
	}
	if list := d.ACPOptions[request.AgentID]; list != nil && !openCode {
		catalog, err := discoverACPOptionCatalog(ctx, request, list)
		if err == nil {
			return catalog, nil
		}
		// A harness that also keeps configured provider selections (Cline) may be
		// an older release with no ACP config options. Fall back to those rather
		// than emptying the picker.
		//
		// A harness whose only source is ACP (DeepSeek Harness) has nothing to
		// fall back to: the generic path below has no command and no config
		// parser for it, so it would answer with an empty catalog and no error.
		// The caller records that as a successful discovery, which parks the
		// catalog until the next calendar day and never runs the retry ladder —
		// so an ACP session that merely needed a workspace looks like a harness
		// with no models. Report the failure instead.
		if !hasConfigDiscoverySource(request.AgentID) {
			return catalog, err
		}
	}
	if request.AgentID == "opencode" && request.CredentialType != "" {
		return discoverCommandCatalog(ctx, request.AgentID, request.Binary, request.WorkingDir,
			withOpenCodeCredentialPresence(request.Env, request.CredentialType), false)
	}
	env := request.Env
	if request.AgentID == "opencode-v2" {
		dataHome, err := opencodev2.DataHome(ctx)
		if err != nil {
			return ports.AgentModelCatalog{}, errors.Errorf("opencode-v2 model catalog: prepare data home: %w", err)
		}
		env = make(map[string]string, len(request.Env)+1)
		for key, value := range request.Env {
			env[key] = value
		}
		opencodev2.SetDataHome(env, dataHome)
	}
	return discoverCommandCatalog(ctx, request.AgentID, request.Binary, request.WorkingDir, env, request.CredentialType == "")
}

// opencodeCredentialEnv maps an opencode cloud credential type to the env var
// whose presence makes `opencode models` include that provider's catalog.
// opencode lists a provider's models when the variable is SET, without
// validating it, so a placeholder surfaces exactly what a cloud session holding
// the real credential can run — without the secret ever leaving the control
// plane.
var opencodeCredentialEnv = map[string]string{
	"opencode_api_key":   "OPENCODE_API_KEY",
	"anthropic_api_key":  "ANTHROPIC_API_KEY",
	"openai_api_key":     "OPENAI_API_KEY",
	"openrouter_api_key": "OPENROUTER_API_KEY",
}

// modelDiscoveryPresenceValue is a non-secret placeholder written to a provider
// key solely so opencode includes that provider when listing models. It is never
// a real credential and never leaves the local, read-only `opencode models` run.
const modelDiscoveryPresenceValue = "ao-model-discovery-presence"

// withOpenCodeCredentialPresence returns env with the credential type's provider
// key marked present, copied so the caller's map is left untouched. An unknown
// credential type is a no-op.
func withOpenCodeCredentialPresence(env map[string]string, credentialType string) map[string]string {
	envVar, ok := opencodeCredentialEnv[credentialType]
	if !ok {
		return env
	}
	next := make(map[string]string, len(env)+1)
	for key, value := range env {
		next[key] = value
	}
	next[envVar] = modelDiscoveryPresenceValue
	return next
}

// discoverClaudeCatalog reports only provider-discovered models. Errors leave
// the shared service to retain the matching cached catalog or allow manual
// entry when no successful catalog has been saved yet.
func discoverClaudeCatalog(
	ctx context.Context,
	request ports.AgentModelDiscoveryRequest,
	list ClaudeModelListFunc,
) (ports.AgentModelCatalog, error) {
	base := Manual(request.AgentID)
	if list == nil {
		return base, errors.New("claude-code model discovery is unavailable")
	}
	models, err := list(ctx, request)
	if errors.Is(err, ports.ErrAgentModelDiscoveryNoListing) {
		if configured, ok := claudeConfiguredOnlyCatalog(ctx, request); ok {
			return configured, nil
		}
	}
	if err != nil {
		return base, errors.Errorf("claude-code model discovery: %w", err)
	}
	normalized := normalize(models)
	if len(normalized) == 0 {
		return base, errors.New("claude-code model discovery returned no models")
	}
	settings := agentcreds.ResolveClaudeSettings(ctx, request.WorkingDir, request.Env, agentcreds.ResolveOptions{})
	// An explicitly configured alias may accompany the provider's concrete
	// models; use the discovered catalog to resolve its display version.
	base.Models = LabelClaudeAliasVersions(applyClaudeConfiguredDefault(normalized, settings.Model), normalized)
	base.SelectionMode = ports.ModelSelectionCatalog
	base.Source = "provider"
	return base, nil
}

// claudeConfiguredOnlyCatalog is the catalog of a provider that serves
// requests but lists no models, such as a gateway without a models endpoint:
// the model configured for it (a custom endpoint's default, or ANTHROPIC_MODEL
// in Claude settings) and the model IDs the user added to the endpoint are
// the models it is known to serve, so they are offered, the configured one as
// the default, instead of an error and an empty picker. Other model IDs can
// still be typed. With none configured there is nothing to offer.
func claudeConfiguredOnlyCatalog(ctx context.Context, request ports.AgentModelDiscoveryRequest) (ports.AgentModelCatalog, bool) {
	settings := agentcreds.ResolveClaudeSettings(ctx, request.WorkingDir, request.Env, agentcreds.ResolveOptions{})
	models := endpointModelInfos(request.AgentID, strings.TrimSpace(settings.Model), request.Env)
	if len(models) == 0 {
		return ports.AgentModelCatalog{}, false
	}
	base := Manual(request.AgentID)
	base.Models = models
	base.Source = "configured"
	return base, true
}

// endpointModelInfos lists the default model, then the model IDs the user
// added to agentID's custom endpoint, marking the default.
func endpointModelInfos(agentID, defaultModel string, env map[string]string) []ports.AgentModelInfo {
	spec, ok := harnessendpoint.Lookup(agentID)
	if !ok {
		if defaultModel == "" {
			return nil
		}
		return []ports.AgentModelInfo{{ID: defaultModel, Label: defaultModel, IsDefault: true}}
	}
	listed := map[string]string{spec.ModelListEnv: env[spec.ModelListEnv]}
	if spec.ModelEnv != "" {
		listed[spec.ModelEnv] = defaultModel
	}
	ids := spec.ModelList(listed)
	models := make([]ports.AgentModelInfo, 0, len(ids))
	for _, id := range ids {
		models = append(models, ports.AgentModelInfo{ID: id, Label: id, IsDefault: id == defaultModel})
	}
	return models
}

func applyClaudeConfiguredDefault(models []ports.AgentModelInfo, configured string) []ports.AgentModelInfo {
	if configured == "" {
		return models
	}
	matched := false
	for i := range models {
		models[i].IsDefault = strings.EqualFold(models[i].ID, configured)
		matched = matched || models[i].IsDefault
	}
	if !matched {
		// Preserve the user's explicit default, including custom aliases and
		// pinned snapshots. Its display version comes from the provider list.
		models = append(models, ports.AgentModelInfo{ID: configured, Label: configured, IsDefault: true})
	}
	return models
}

// CatalogFingerprint returns a stable fingerprint of the discovery inputs: the
// installed agent binary plus the configuration this adapter reads to build the
// catalog. Folding configuration in is what lets a settings edit invalidate a
// cached catalog, since the binary alone does not change when settings do.
func (d Discoverer) CatalogFingerprint(ctx context.Context, request ports.AgentModelDiscoveryRequest) string {
	fingerprint := CatalogFingerprint(ctx, request.AgentID, request.Binary, request.WorkingDir, request.Env)
	if request.AgentID == "fx" && request.CredentialType == "" {
		return fingerprint + ":shared-providers-v1:" + fingerprintConfigPaths([]string{fxSettingsPath(request.Env)})
	}
	if request.CredentialType == "" && (hasLocalProviderCatalog(request.AgentID) || browseProviderCredentials[request.AgentID] != nil) {
		// Replace older task-only snapshots through the normal background refresh.
		if listsRunnableModels(request.AgentID) {
			// Snapshots from before RunnableModels lack it.
			return fingerprint + ":shared-providers-v1:runnable-v1"
		}
		if request.AgentID == "pi" || request.AgentID == "kimchi" || request.AgentID == "prime-agent" || request.AgentID == "omp" {
			// Snapshots from before discovery kept Pi's thinking metadata and
			// matched Pi's level rules lack those levels.
			return fingerprint + ":shared-providers-v1:thinking-v3"
		}
		return fingerprint + ":shared-providers-v1"
	}
	if request.AgentID != "claude-code" || d.ClaudeFingerprint == nil {
		return fingerprint
	}
	extra := d.ClaudeFingerprint(ctx, request)
	// Snapshots from before context aliases kept their window label ("opus[1m]"
	// read "Opus 5.5", a twin of the plain model) are replaced on the next read.
	hash := sha256.Sum256([]byte(fingerprint + "\x00" + extra + "\x00alias-context-v1"))
	return fmt.Sprintf("%x", hash[:8])
}

// CurrentClaudeLogin returns the fingerprint of a stored Claude login whose
// access token is valid, or "" when there is none, and whether a renewal is due.
func (d Discoverer) CurrentClaudeLogin(ctx context.Context, request ports.AgentModelDiscoveryRequest) (login string, renewalDue bool) {
	if d.ClaudeCurrentLogin == nil {
		return "", false
	}
	return d.ClaudeCurrentLogin(ctx, request)
}

// Manual returns the manual-entry fallback catalog for an agent.
func (Discoverer) Manual(agentID string) ports.AgentModelCatalog { return Manual(agentID) }

// discoverCommandCatalog combines native output and local provider metadata.
// Credential-scoped cloud discovery excludes the device-local catalogs.
func discoverCommandCatalog(ctx context.Context, agentID, binary, workingDir string, env map[string]string, includeLocal bool) (ports.AgentModelCatalog, error) {
	base := Base(agentID)
	if agentID == "unreal-agent" {
		return discoverUnrealCatalog(env), nil
	}
	if hasConfigDiscoverySource(agentID) {
		return discoverConfigCatalog(agentID, workingDir, env)
	}
	spec, ok := commandSpecs[agentID]
	if !ok {
		return base, nil
	}
	if strings.TrimSpace(binary) == "" {
		return base, errors.New("agent binary is not installed")
	}
	if spec.signIn != nil {
		if err := spec.signIn.check(ctx, agentID, binary, workingDir, env); err != nil {
			return base, err
		}
	}
	if spec.interruptOnCancel && !commandInterruptSupported {
		// An error, not an empty success, so the service keeps cached models.
		return base, errors.New("model discovery is unavailable on this platform because AO cannot stop the agent without leaving its profile locked")
	}
	runCtx, cancel := context.WithTimeout(ctx, commandTimeout)
	defer cancel()
	output, stderr, err := runModelCommand(spec.command(runCtx, binary, workingDir, env))
	if err == nil && spec.retryEmpty && len(bytes.TrimSpace(output)) == 0 {
		cancel()
		runCtx, cancel = context.WithTimeout(ctx, commandTimeout)
		defer cancel()
		output, stderr, err = runModelCommand(spec.command(runCtx, binary, workingDir, env))
	}
	if err != nil {
		return base, modelDiscoveryError(runCtx, agentID, err, combineCommandOutput(output, stderr))
	}
	models, err := spec.parser(output)
	if err != nil {
		return base, errors.Errorf("%s model discovery: %w", agentID, err)
	}
	if agentID == "open-interpreter" {
		models = pinOpenInterpreterOpenAIModels(models, env)
		models = append(models, openInterpreterProviderModels(ctx, binary, workingDir, env)...)
	}
	base.Providers = reportedJSONProviders(output)
	if includeLocal {
		// The model command lists what it can run; the provider cache, every model.
		if listsRunnableModels(agentID) {
			for _, model := range normalize(models) {
				base.RunnableModels = append(base.RunnableModels, model.ID)
			}
		}
		reported := localProviderCatalog(runCtx, agentID, binary, workingDir, env)
		models = append(models, reported.Models...)
		base.Providers = append(base.Providers, reported.Providers...)
	}
	models = normalize(models)
	if len(models) == 0 && len(base.Providers) == 0 {
		return base, errors.Errorf("%s model discovery returned no models", agentID)
	}
	models = applyConfiguredDefault(models, configuredDefaultModel(agentID, workingDir, env))
	if agentID == "codewhale" {
		models = markCodewhaleResolvedDefault(ctx, binary, workingDir, env, models)
	}
	base.Models = models
	base.Source = "cli"
	base.FetchedAt = time.Now().UTC()
	return base, nil
}

var codewhaleResolvedModelPattern = regexp.MustCompile(`(?mi)^resolved:\s*(\S+)`)
var codewhaleResolvedProviderPattern = regexp.MustCompile(`(?mi)^provider:\s*(\S+)`)

// markCodewhaleResolvedDefault marks Codewhale's runtime-effective model as
// the catalog default by asking `codewhale model resolve`, which reads the
// same provider and model configuration a launched session would use. The
// result keeps the picker from reporting "model not reported": a resolved id
// is matched case-insensitively against the catalog, and a configured model
// the catalog does not list is appended the way Claude's configured model is.
// A failed or empty resolve is best-effort and leaves the catalog unchanged.
func markCodewhaleResolvedDefault(ctx context.Context, binary, workingDir string, env map[string]string, models []ports.AgentModelInfo) []ports.AgentModelInfo {
	if err := ctx.Err(); err != nil {
		return models
	}
	runCtx, cancel := context.WithTimeout(ctx, commandTimeout)
	defer cancel()
	output, err := modelCommand(runCtx, binary, []string{"model", "resolve"}, workingDir, env).Output()
	if err != nil {
		return models
	}
	return applyCodewhaleResolvedModel(models, output)
}

// applyCodewhaleResolvedModel marks the resolved model in the catalog.
func applyCodewhaleResolvedModel(models []ports.AgentModelInfo, resolveOutput []byte) []ports.AgentModelInfo {
	match := codewhaleResolvedModelPattern.FindSubmatch(resolveOutput)
	if len(match) < 2 {
		return models
	}
	resolved := strings.TrimSpace(string(match[1]))
	if resolved == "" {
		return models
	}
	found := false
	for i := range models {
		if strings.EqualFold(models[i].ID, resolved) {
			models[i].IsDefault = true
			found = true
		}
	}
	if !found {
		entry := ports.AgentModelInfo{ID: resolved, Label: resolved, IsDefault: true}
		if provider := codewhaleResolvedProviderPattern.FindSubmatch(resolveOutput); len(provider) >= 2 {
			entry.Provider = strings.TrimSpace(string(provider[1]))
		}
		models = append(models, entry)
	}
	return models
}

func discoverUnrealCatalog(env map[string]string) ports.AgentModelCatalog {
	base := Base("unreal-agent")
	base.SelectionMode = ports.ModelSelectionCatalog
	base.Source = "config"
	_, selected := unrealConfiguredModel(env)
	if selected != "" {
		base.Models = []ports.AgentModelInfo{model(selected, selected, true)}
	}
	return base
}

func unrealConfiguredModel(env map[string]string) (provider, selected string) {
	value := func(key string) string {
		if configured, ok := env[key]; ok {
			return strings.TrimSpace(configured)
		}
		return strings.TrimSpace(os.Getenv(key))
	}
	provider = value("UNREAL_HARNESS_LLM_PROVIDER")
	if provider == "" {
		provider = "openai"
	}
	selected = value("UNREAL_HARNESS_LLM_MODEL")
	if selected == "" && provider == "openai" {
		selected = "gpt-6-astra"
	}
	return provider, selected
}

func discoverCodexCatalog(ctx context.Context, request ports.AgentModelDiscoveryRequest, list CodexModelListFunc) (ports.AgentModelCatalog, error) {
	base := Base(request.AgentID)
	if list == nil {
		return base, errors.New("codex app-server model discovery is unavailable")
	}
	models, err := list(ctx, request)
	if err != nil {
		return base, errors.Errorf("codex model discovery: %w", err)
	}
	normalized := make([]ports.AgentModelInfo, 0, len(models))
	for _, item := range models {
		id := strings.TrimSpace(item.ID)
		if id == "" {
			continue
		}
		label := strings.TrimSpace(item.DisplayName)
		if label == "" {
			label = id
		}
		provider := ""
		if prefix, _, ok := strings.Cut(id, "/"); ok {
			provider = prefix
		}
		normalized = append(normalized, ports.AgentModelInfo{
			ID: id, Label: label, Provider: provider, IsDefault: item.Default,
			Efforts: append([]string(nil), item.Efforts...), DefaultEffort: item.DefaultEffort,
			SupportsFast: item.FastTier != "",
			Inputs:       modelInputs(item.Inputs),
		})
	}
	if len(normalized) == 0 {
		return base, errors.New("codex model discovery returned no models")
	}
	base.Models = sortNewestFirst(normalize(normalized))
	base.Source = "cli"
	base.FetchedAt = time.Now().UTC()
	return base, nil
}

var modelVersionPattern = regexp.MustCompile(`\d+(?:\.\d+)*`)

// sortNewestFirst orders models by the first version number in their label
// (then ID), highest first, so the latest release leads the picker. Models
// sharing a version keep base-before-variant order ("Sol 6" before
// "Sol 6 Astra"); unversioned models sort last, alphabetically.
func sortNewestFirst(models []ports.AgentModelInfo) []ports.AgentModelInfo {
	versions := make(map[string][]int, len(models))
	for _, item := range models {
		versions[item.ID] = modelVersion(item)
	}
	sort.SliceStable(models, func(i, j int) bool {
		if cmp := compareVersions(versions[models[i].ID], versions[models[j].ID]); cmp != 0 {
			return cmp > 0
		}
		return strings.ToLower(models[i].Label) < strings.ToLower(models[j].Label)
	})
	return models
}

func modelVersion(item ports.AgentModelInfo) []int {
	for _, source := range []string{item.Label, item.ID} {
		match := modelVersionPattern.FindString(source)
		if match == "" {
			continue
		}
		parts := strings.Split(match, ".")
		version := make([]int, 0, len(parts))
		for _, part := range parts {
			n, err := strconv.Atoi(part)
			if err != nil {
				break
			}
			version = append(version, n)
		}
		return version
	}
	return nil
}

// compareVersions returns >0 when a is newer than b. Missing components count
// as zero, and any version outranks none.
func compareVersions(a, b []int) int {
	if len(a) == 0 || len(b) == 0 {
		return len(a) - len(b)
	}
	for index := 0; index < max(len(a), len(b)); index++ {
		var left, right int
		if index < len(a) {
			left = a[index]
		}
		if index < len(b) {
			right = b[index]
		}
		if left != right {
			return left - right
		}
	}
	return 0
}

func acpEffortOption(options []ports.ChatConfigOption) (ports.ChatConfigOption, bool) {
	for _, option := range options {
		if option.Type == ports.ChatConfigOptionSelect &&
			(option.Category == "thought_level" || option.ID == "effort") {
			return option, true
		}
	}
	return ports.ChatConfigOption{}, false
}

func acpEffortLevels(option ports.ChatConfigOption) ([]string, string) {
	var efforts []string
	for _, choice := range option.Choices {
		level := strings.TrimSpace(choice.Value)
		if level == "" || strings.EqualFold(level, "default") || slices.Contains(efforts, level) {
			continue
		}
		efforts = append(efforts, level)
	}
	defaultEffort := ""
	if current := strings.TrimSpace(option.Current.Select); !strings.EqualFold(current, "default") && slices.Contains(efforts, current) {
		defaultEffort = current
	}
	return efforts, defaultEffort
}

func discoverACPOptionCatalog(
	ctx context.Context,
	request ports.AgentModelDiscoveryRequest,
	list ACPOptionListFunc,
) (ports.AgentModelCatalog, error) {
	base := Base(request.AgentID)
	options, err := list(ctx, request)
	if err != nil {
		return base, errors.Errorf("%s ACP model discovery: %w", request.AgentID, err)
	}
	var models []ports.AgentModelInfo
	var selected string
	for _, option := range options {
		if option.Type != ports.ChatConfigOptionSelect ||
			(option.Category != "model" && option.ID != "model") {
			continue
		}
		selected = strings.TrimSpace(option.Current.Select)
		for _, choice := range option.Choices {
			id := strings.TrimSpace(choice.Value)
			if id == "" {
				continue
			}
			label := strings.TrimSpace(choice.Name)
			if label == "" {
				label = id
			}
			provider := strings.TrimSpace(choice.Group)
			// Docker Agent values name native config entries, not providers.
			if provider == "" && request.AgentID != "docker-agent" {
				if prefix, _, ok := strings.Cut(id, "/"); ok {
					provider = prefix
				}
			}
			models = append(models, ports.AgentModelInfo{
				ID: id, Label: label, Provider: provider,
				IsDefault: id == strings.TrimSpace(option.Current.Select),
			})
		}
	}
	// ACP advertises effort levels for the selected model only, so they stay on it.
	var efforts []string
	var defaultEffort string
	if option, ok := acpEffortOption(options); ok {
		efforts, defaultEffort = acpEffortLevels(option)
	}
	// OpenCode reports the selected model explicitly. Choice names are display
	// labels, even when they say "Default" or end in " (default)".
	openCode := request.AgentID == "opencode" || request.AgentID == "opencode-v2"
	// Only drivers that send Effort may expose levels: Docker Agent rejects any
	// effort and Hermes drops it, and the composer auto-sends a fallback level.
	if openCode && selected != "" && len(efforts) > 0 {
		for index := range models {
			if models[index].ID == selected {
				models[index].Efforts = efforts
				models[index].DefaultEffort = defaultEffort
			}
		}
	}
	models = normalizeModels(models, !openCode)
	if len(models) == 0 {
		return base, errors.Errorf("%s ACP model discovery returned no models", request.AgentID)
	}
	base.Models = models
	base.Source = "acp"
	base.FetchedAt = time.Now().UTC()
	return base, nil
}

func hasDiscoverySource(agentID string) bool {
	switch agentID {
	// Harnesses whose catalog comes from a daemon-injected surface rather than a
	// command spec: Codex's app-server, Claude's provider probe, and the ACP
	// configuration catalog for Cline, DeepSeek Harness, Devin, Docker Agent,
	// and Muse.
	case "claude-code", "codex", "deepseek-harness", "devin", "docker-agent", "muse":
		return true
	}
	if hasConfigDiscoverySource(agentID) {
		return true
	}
	_, hasCommand := commandSpecs[agentID]
	return hasCommand
}

func modelCommand(ctx context.Context, binary string, args []string, workingDir string, env map[string]string) *exec.Cmd {
	cmd := aoprocess.CommandContext(ctx, binary, args...) //nolint:gosec // binary is adapter-resolved, args are static
	cmd.WaitDelay = commandOutputWait
	if strings.TrimSpace(workingDir) != "" {
		cmd.Dir = workingDir
	}
	cmd.Env = mergedEnvironment(os.Environ(), env)
	return cmd
}

func runModelCommand(cmd *exec.Cmd) (stdout, stderr []byte, err error) {
	var outBuf, errBuf bytes.Buffer
	cmd.Stdout = &outBuf
	cmd.Stderr = &errBuf
	err = cmd.Run()
	return outBuf.Bytes(), errBuf.Bytes(), err
}

func combineCommandOutput(stdout, stderr []byte) []byte {
	if len(stdout) == 0 {
		return stderr
	}
	if len(stderr) == 0 {
		return stdout
	}
	combined := make([]byte, 0, len(stdout)+1+len(stderr))
	combined = append(combined, stdout...)
	combined = append(combined, '\n')
	combined = append(combined, stderr...)
	return combined
}

func mergedEnvironment(base []string, overrides map[string]string) []string {
	if len(overrides) == 0 {
		return base
	}
	keys := make([]string, 0, len(overrides))
	for key := range overrides {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	out := make([]string, 0, len(base)+len(keys))
	for _, item := range base {
		key, _, _ := strings.Cut(item, "=")
		if _, replaced := overrides[key]; !replaced {
			out = append(out, item)
		}
	}
	for _, key := range keys {
		out = append(out, key+"="+overrides[key])
	}
	return out
}

// modelDiscoveryPipeError keeps command diagnostics available through Unwrap
// while Error supplies the warning shown by model-picker API clients.
type modelDiscoveryPipeError struct {
	agentID string
	cause   error
}

func (e modelDiscoveryPipeError) Error() string {
	return fmt.Sprintf("Could not load %s models: a background process kept the agent's output open after the command exited. Retry model refresh; if it keeps failing, restart or update the agent CLI.", e.agentID)
}

func (e modelDiscoveryPipeError) Unwrap() error { return e.cause }

func modelDiscoveryError(runCtx context.Context, agentID string, commandErr error, output []byte) error {
	if errors.Is(runCtx.Err(), context.DeadlineExceeded) {
		return errors.Errorf("%s model discovery timed out after %s", agentID, commandTimeout)
	}
	if errors.Is(runCtx.Err(), context.Canceled) {
		return errors.Errorf("%s model discovery canceled: %w", agentID, context.Canceled)
	}
	// A CLI's own stderr is the only place it explains a non-zero exit (a bad
	// config, a missing provider, a parse failure). Discarding it turns every
	// failure into an opaque "exit status 1"; surfacing a bounded tail makes the
	// cause visible in the cached RefreshError and the logs.
	diagnostic := errors.Errorf("%s model discovery: %w", agentID, commandErr)
	if detail := discoveryErrorDetail(output); detail != "" {
		diagnostic = errors.Errorf("%w: %s", diagnostic, detail)
	}
	if errors.Is(commandErr, exec.ErrWaitDelay) {
		return modelDiscoveryPipeError{agentID: agentID, cause: diagnostic}
	}
	return diagnostic
}

// discoveryErrorDetailMax bounds how much command output a discovery error
// carries — enough to show the CLI's explanation without letting a chatty tool
// flood the error string or the logs.
const discoveryErrorDetailMax = 500

// discoveryErrorDetail returns a bounded, single-line, ANSI-stripped tail of a
// failed model command's combined output. The tail is where a CLI's error
// summary lands after any progress noise; whitespace is collapsed so the result
// is a single log-friendly line.
func discoveryErrorDetail(output []byte) string {
	plain := ansiPattern.ReplaceAllString(string(output), "")
	// A Node CLI that crashed ends on its stack; the error is the line above it.
	if line := thrownErrorLine(plain); line != "" {
		plain = line
	}
	cleaned := strings.Join(strings.Fields(plain), " ")
	if cleaned == "" {
		return ""
	}
	if runes := []rune(cleaned); len(runes) > discoveryErrorDetailMax {
		cleaned = "…" + string(runes[len(runes)-discoveryErrorDetailMax:])
	}
	return cleaned
}

// thrownErrorPattern is the line a crashed Node or Python CLI names its error on.
var thrownErrorPattern = regexp.MustCompile(`(?m)^\s*(?:Uncaught )?(?:[A-Z][A-Za-z]*)?(?:Error|Exception): .+$`)

// stackFramePattern is a line of a stack trace.
var stackFramePattern = regexp.MustCompile(`(?m)^\s+at \S`)

// thrownErrorLine is the last such line of output that ends on a stack trace,
// or "" when output is not a crash.
func thrownErrorLine(output string) string {
	if !stackFramePattern.MatchString(output) {
		return ""
	}
	matches := thrownErrorPattern.FindAllString(output, -1)
	if len(matches) == 0 {
		return ""
	}
	return strings.TrimSpace(matches[len(matches)-1])
}

// BinaryVersion returns a short non-sensitive executable-metadata fingerprint
// for cache invalidation. It deliberately does not start the agent: statting
// the resolved executable keeps cache validation fast and side-effect free.
func BinaryVersion(ctx context.Context, binary string) string {
	if ctx.Err() != nil || strings.TrimSpace(binary) == "" {
		return ""
	}
	resolved, err := exec.LookPath(binary)
	if err != nil {
		return ""
	}
	if evaluated, evalErr := filepath.EvalSymlinks(resolved); evalErr == nil {
		resolved = evaluated
	}
	info, err := os.Stat(resolved)
	if err != nil || !info.Mode().IsRegular() {
		return ""
	}
	hash := sha256.New()
	_, _ = hash.Write([]byte(resolved))
	_, _ = hash.Write([]byte{0})
	_, _ = hash.Write([]byte(strconv.FormatInt(info.Size(), 10)))
	_, _ = hash.Write([]byte{0})
	_, _ = hash.Write([]byte(strconv.FormatInt(info.ModTime().UnixNano(), 10)))
	return fmt.Sprintf("%x", hash.Sum(nil)[:8])
}

// catalogSchemaVersions invalidates snapshots when an adapter's catalog format
// changes independently of its installed executable or configuration.
var catalogSchemaVersions = map[string]string{
	"memcode": "native-picker-v1",
	// Catalogs cached before resource-path IDs were labelled with the model's
	// name still show the whole path.
	"aider":       "path-labels-v1",
	"crush":       "path-labels-v1",
	"kilocode":    "path-labels-v1",
	"mimo-code":   "path-labels-v1",
	"opencode":    "acp-model-options-v2",
	"opencode-v2": "acp-model-options-v2",
	"agy":         "gemini-dir-v1",
	// Catalogs cached before Muse discovery used `muse acp` hold the old
	// hardcoded list.
	"muse": "acp-model-options-v1",
}

// CatalogFingerprint hashes every stable discovery input for an agent: the
// resolved executable plus the configuration and credentials its discovery
// reads. Only the digest is returned or persisted.
func CatalogFingerprint(ctx context.Context, agentID, binary, workingDir string, env map[string]string) string {
	binaryVersion := BinaryVersion(ctx, binary)
	if version := catalogSchemaVersions[agentID]; version != "" {
		binaryVersion += ";" + version
	}
	config := discoveryConfigInputs(ctx, agentID, workingDir, env)
	// Refresh pre-provider catalogs after upgrading and when observed credential
	// presence changes. The fingerprint includes names only, never key material.
	switch agentID {
	case "opencode", "opencode-v2", "pi", "omp", "kimchi", "prime-agent", "kimi", "auggie", "kiro", "codewhale", "kilocode", "crush", "mimo-code", "command-code":
		config += ";providers-v2=" + strings.Join(configuredProviders(ctx, agentID, env), ",") + providerCatalogFingerprint(agentID, env)
	case "aider":
		// Catalogs cached before Aider models carried their LiteLLM provider.
		config += ";providers-v1"
	}
	if config == "" {
		// Keep the executable-only fingerprint byte-identical to what earlier
		// daemons wrote, so upgrading does not invalidate every cached catalog.
		return binaryVersion
	}
	hash := sha256.New()
	_, _ = hash.Write([]byte(binaryVersion))
	_, _ = hash.Write([]byte{0})
	_, _ = hash.Write([]byte(config))
	return fmt.Sprintf("%x", hash.Sum(nil)[:8])
}

// discoveryConfigInputs returns the configuration an agent's discovery consults,
// or "" when the catalog depends on the binary alone.
func discoveryConfigInputs(ctx context.Context, agentID, workingDir string, env map[string]string) string {
	if agentID == "tau" {
		return "config=" + fingerprintConfigPaths(tauConfigPaths(env))
	}
	if agentID == "open-interpreter" {
		// The native catalog follows the selected provider and account. Include
		// a version marker to invalidate older binary-only manual catalogs.
		// Generated providers are listed only when their key is present, so
		// key presence (never the value) is part of the fingerprint.
		providers := "providers=" + openInterpreterKeyedProviders(env)
		root, err := nativeconfig.Resolve(env, "INTERPRETER_HOME", ".openinterpreter")
		if err != nil {
			return "native-debug-models-v2:" + providers
		}
		// The system layer can select the provider when the user layer names
		// none, and any layer can name a model_catalog_json file.
		layers := []string{openInterpreterSystemConfig(), filepath.Join(root, "config.toml")}
		configs := append(append([]string{}, layers...), openInterpreterProjectConfigs(workingDir, openInterpreterRootMarkers(layers))...)
		// model_catalog_json replaces the native catalog, so the file it names
		// is a discovery input even when no config file changes.
		catalogs := openInterpreterModelCatalogFiles(configs, env)
		paths := make([]string, 0, len(configs)+1+len(catalogs))
		paths = append(paths, configs...)
		paths = append(paths, filepath.Join(root, "auth.json"))
		paths = append(paths, catalogs...)
		return "native-debug-models-v2:" + providers + ":" + root + ":" + fingerprintConfigPaths(paths) + fileStatSignature(catalogs)
	}
	if agentID == "unreal-agent" {
		provider, selected := unrealConfiguredModel(env)
		return "provider=" + provider + ";model=" + selected
	}
	if agentID == "claude-code" {
		return "config=" + claudeCodeDiscoveryFingerprint(ctx, workingDir, env)
	}
	if agentID == "codex" {
		// A custom endpoint replaces Codex's catalog with the endpoint's own
		// list, so the endpoint, its key and its default model name the catalog.
		if endpoint := codexEndpointFingerprint(env); endpoint != "" {
			return endpoint
		}
	}
	if agentID == "agy" {
		if home := agyConfiguredGeminiHome(env); home != "" {
			return "gemini_dir=" + filepath.Clean(home)
		}
		return ""
	}
	if agentID == "docker-agent" {
		return "config=" + dockerAgentDiscoveryFingerprint(env)
	}
	if agentID == "muse" {
		// `muse acp` lists the signed-in account's models.
		return "auth=" + museAuthFingerprint(env)
	}
	if agentID == "deepseek-harness" {
		// Not routed through configDiscoveryFingerprint: the profile is what the
		// ACP session reads, not a catalog AO parses itself, so the harness has
		// no config discovery source to declare.
		return "config=" + fingerprintConfigPaths(modelConfigPaths(agentID, workingDir, env))
	}
	if agentID == "minimax-code" {
		// The native command reports the profile's configured models, so the
		// profile config is a discovery input even though AO does not parse it.
		return "config=" + fingerprintConfigPaths(modelConfigPaths(agentID, workingDir, env))
	}
	if config := configDiscoveryFingerprint(agentID, workingDir, env); config != "" {
		if agentID == "stakpak" {
			// The profile, not only the file, picks the model the catalog offers.
			config += ";profile=" + stakpakProfile(env)
		}
		return "config=" + config
	}
	// The listed models come from the binary, but which one is the default comes
	// from the agent's settings, so a changed default must invalidate the cached
	// catalog. Nothing configured keeps the binary-only fingerprint unchanged.
	if configured := configuredDefaultModel(agentID, workingDir, env); configured != "" {
		return "default=" + configured
	}
	return ""
}

func agyConfiguredGeminiHome(env map[string]string) string {
	if dir, ok := env[agy.GeminiHomeEnv]; ok {
		return strings.TrimSpace(dir)
	}
	return strings.TrimSpace(os.Getenv(agy.GeminiHomeEnv))
}

func agyModelArgs(env map[string]string) []string {
	if home := agyConfiguredGeminiHome(env); home != "" {
		return []string{agy.GeminiDirFlag(home), "models"}
	}
	return []string{"models"}
}

// dockerAgentDiscoveryFingerprint covers what selects Docker Agent's models:
// the user's config file when one is selected, otherwise which provider keys
// AO's generated default can use. It hashes key names only, never values.
func dockerAgentDiscoveryFingerprint(env map[string]string) string {
	config, ok := env[dockeragent.ConfigEnv]
	if !ok {
		config = os.Getenv(dockeragent.ConfigEnv)
	}
	if config = strings.TrimSpace(config); config != "" {
		return "file:" + config + ":" + fingerprintConfigPaths([]string{config})
	}
	names := make([]string, 0, 4)
	for _, m := range dockeragent.DefaultModels(env) {
		names = append(names, m.Provider+"/"+m.Name)
	}
	return "default:" + strings.Join(names, ",")
}

func claudeCodeDiscoveryFingerprint(ctx context.Context, workingDir string, env map[string]string) string {
	settings := agentcreds.ResolveClaudeSettings(ctx, workingDir, env, agentcreds.ResolveOptions{})
	hash := sha256.New()
	_, _ = hash.Write([]byte("model\x00" + settings.Model + "\x00"))
	if added := strings.TrimSpace(env[harnessendpoint.ClaudeModelListEnv]); added != "" {
		_, _ = hash.Write([]byte("endpoint-models\x00" + added + "\x00"))
	}
	keys := make([]string, 0, len(settings.Env))
	for key := range settings.Env {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	for _, key := range keys {
		_, _ = hash.Write([]byte(key + "\x00" + settings.Env[key] + "\x00"))
	}
	if raw, err := readModelConfig(settings.Env["GOOGLE_APPLICATION_CREDENTIALS"]); err == nil {
		_, _ = hash.Write(raw)
	}
	return fmt.Sprintf("%x", hash.Sum(nil)[:8])
}

func catalog(agentID, source string, entryMode ports.CustomModelEntryMode, at time.Time, models ...ports.AgentModelInfo) ports.AgentModelCatalog {
	return ports.AgentModelCatalog{
		AgentID:          agentID,
		SelectionMode:    ports.ModelSelectionCatalog,
		Models:           models,
		CustomModelEntry: entryMode,
		AllowCustom:      entryMode == ports.CustomModelEntryDirect,
		Source:           source,
		FetchedAt:        at,
	}
}

func model(id, label string, isDefault bool) ports.AgentModelInfo {
	return ports.AgentModelInfo{ID: id, Label: label, IsDefault: isDefault}
}

func withEfforts(info ports.AgentModelInfo, defaultEffort string, efforts ...string) ports.AgentModelInfo {
	info.Efforts = efforts
	info.DefaultEffort = defaultEffort
	return info
}

// These harnesses' native selector is provider/model. Restrict this parsing to
// commands with that contract: a slash in other catalogs can be a model namespace.
func parseProviderIDLines(output []byte) ([]ports.AgentModelInfo, error) {
	models := parseIDLines(output)
	for i := range models {
		splitProviderID(&models[i])
	}
	return models, nil
}

// accountModelPathPattern matches the resource name Fireworks uses as a model
// ID, accounts/<account>/models/<model>.
var accountModelPathPattern = regexp.MustCompile(`^accounts/([^/]+)/models/([^/]+)$`)

// sharedModelAccount is the account Fireworks publishes its public models under.
const sharedModelAccount = "fireworks"

// splitProviderID labels a provider/model selector with its provider and the
// name after the first slash, reporting whether the ID had both parts. A
// resource path is labelled with its model's name, and another account's
// deployment as account/model so it does not read as the public one. Any other
// nested name (a router's vendor/model) is kept whole, as the vendor is part of
// it. So is a public path to a model literally named "default", because
// normalize reads that label as the default-model marker.
func splitProviderID(item *ports.AgentModelInfo) bool {
	provider, name, ok := strings.Cut(item.ID, "/")
	if !ok || provider == "" || name == "" {
		return false
	}
	if match := accountModelPathPattern.FindStringSubmatch(name); len(match) == 3 {
		switch account, model := match[1], match[2]; {
		case account != sharedModelAccount:
			name = account + "/" + model
		case !strings.EqualFold(model, "default"):
			name = model
		}
	}
	item.Provider, item.Label = provider, name
	return true
}

// Bedrock's own model IDs, which LiteLLM lists without a provider prefix:
// vendor.model, optionally behind a cross-region inference prefix.
var bedrockModelIDPattern = regexp.MustCompile(`^(?:(?:us|eu|apac|au|jp|ca|global|us-gov)\.)?(?:ai21|amazon|anthropic|cohere|deepseek|meta|minimax|mistral|moonshot|nvidia|openai|qwen|twelvelabs|writer)\.[a-z0-9]`)

// Aider lists LiteLLM model names, whose prefix before the first slash is the
// LiteLLM provider. Bare names name no provider, except Bedrock's vendor.model
// IDs; the rest stay unassigned rather than guessed from the model name.
func parseAiderModels(output []byte) ([]ports.AgentModelInfo, error) {
	models, _ := parseProviderIDLines(output)
	for i := range models {
		if models[i].Provider == "" && bedrockModelIDPattern.MatchString(models[i].ID) {
			models[i].Provider = "bedrock"
		}
	}
	return models, nil
}

func parseIDLines(output []byte) []ports.AgentModelInfo {
	text := ansiPattern.ReplaceAllString(string(output), "")
	var models []ports.AgentModelInfo
	for _, line := range strings.Split(text, "\n") {
		line = strings.TrimSpace(strings.TrimLeft(line, "•*-✓>│├└ "))
		if line == "" {
			continue
		}
		fields := strings.Fields(line)
		if len(fields) != 1 || !looksLikeModelID(fields[0]) {
			continue
		}
		id := strings.Trim(fields[0], "`\"'[](),:")
		models = append(models, ports.AgentModelInfo{ID: id, Label: id})
	}
	return normalize(models)
}

func parseMiMoModels(output []byte) ([]ports.AgentModelInfo, error) {
	text := ansiPattern.ReplaceAllString(string(output), "")
	var models []ports.AgentModelInfo
	for _, line := range strings.Split(text, "\n") {
		id, _, found := strings.Cut(strings.TrimSpace(line), " — ")
		item := ports.AgentModelInfo{ID: id}
		if !found || !looksLikeModelID(id) || !splitProviderID(&item) {
			continue
		}
		models = append(models, item)
	}
	return normalize(models), nil
}

func parseAgyModels(output []byte) ([]ports.AgentModelInfo, error) {
	text := ansiPattern.ReplaceAllString(string(output), "")
	var models []ports.AgentModelInfo
	for _, rawLine := range strings.Split(text, "\n") {
		line := strings.TrimSpace(rawLine)
		fields := strings.Fields(line)
		if len(fields) < 2 {
			continue
		}
		id := strings.Trim(fields[0], "`\"'[](),:")
		if !looksLikeModelID(id) || !strings.ContainsAny(id, "-./:_") {
			continue
		}
		label := strings.TrimSpace(strings.TrimPrefix(line, fields[0]))
		if label == "" {
			label = id
		}
		models = append(models, ports.AgentModelInfo{ID: id, Label: label})
	}
	return normalize(models), nil
}

// parseCommandCodeModels parses `cmd --list-models`, whose rows look like
//
//	deepseek/deepseek-v4-pro    hybrid-attention long-context reasoning
//	deepseek/deepseek-v4-flash  fast hybrid-attention reasoning (default)
//
// The trailing text is a description, not a display name. parseAgyModels reads
// everything after the id as the label, which is right for Agy's format but
// wrong here: the Command Code picker then offered "balances intelligence and
// cost" and "600B sparse-MoE agentic coding with 1M context" as if they were
// models the user could select.
//
// Command Code's `--list-models` publishes no friendly name, so the id is the
// only label that cannot misdescribe a model — and it is exactly the value
// `--model` accepts. Chat mode is unaffected: its ACP catalog carries real
// names ("Claude Sonnet 5.5") alongside descriptions.
func parseCommandCodeModels(output []byte) ([]ports.AgentModelInfo, error) {
	text := ansiPattern.ReplaceAllString(string(output), "")
	var models []ports.AgentModelInfo
	var sectionProvider string
	for _, rawLine := range strings.Split(text, "\n") {
		line := strings.TrimSpace(rawLine)
		// These are provider headings in the native table, not model-name guesses.
		switch line {
		case "Anthropic":
			sectionProvider = "anthropic"
			continue
		case "OpenAI":
			sectionProvider = "openai"
			continue
		case "Open Source":
			sectionProvider = ""
			continue
		}
		if strings.HasPrefix(line, "Pass the full id") || strings.HasPrefix(line, "Docs:") {
			break
		}
		fields := strings.Fields(line)
		if len(fields) == 0 {
			continue
		}
		id := strings.Trim(fields[0], "`\"'[](),:")
		// Native model IDs contain a separator; headings do not.
		// This also rejects the banner and the section headings ("Available
		// models", "Open Source", "Anthropic"), which would otherwise parse as
		// one-word ids.
		if !looksLikeModelID(id) || !strings.ContainsAny(id, "-./:_") {
			// An unrecognized section must not inherit the preceding provider.
			if len(fields) == 1 {
				sectionProvider = ""
			}
			continue
		}
		provider := sectionProvider
		if prefix, name, ok := strings.Cut(id, "/"); ok && prefix != "" && name != "" {
			provider = prefix
		}
		models = append(models, ports.AgentModelInfo{
			ID:       id,
			Label:    id,
			Provider: provider,
			// normalize() strips a trailing "(default)" from Label, but the
			// label is the id here, so the marker has to be read from the row.
			IsDefault: strings.Contains(strings.ToLower(line), "(default)"),
		})
	}
	return normalize(models), nil
}

func parseGrokModels(output []byte) ([]ports.AgentModelInfo, error) {
	return parseSectionModels(string(output), "Available models:", "")
}

func parseCursorModels(output []byte) ([]ports.AgentModelInfo, error) {
	return parseSectionModels(string(output), "Available models", "Tip:")
}

func parseCopilotConfigModels(output []byte) ([]ports.AgentModelInfo, error) {
	text := ansiPattern.ReplaceAllString(string(output), "")
	inModels := false
	var models []ports.AgentModelInfo
	for _, rawLine := range strings.Split(text, "\n") {
		line := strings.TrimSpace(rawLine)
		if !inModels {
			if strings.HasPrefix(line, "`model`:") {
				inModels = true
			}
			continue
		}
		if strings.HasPrefix(line, "`contextTier`:") {
			break
		}
		if !strings.HasPrefix(line, "-") {
			continue
		}
		id := strings.TrimSpace(strings.TrimPrefix(line, "-"))
		id = strings.Trim(id, "`\"'")
		if looksLikeModelID(id) {
			models = append(models, ports.AgentModelInfo{ID: id, Label: id})
		}
	}
	return normalize(models), nil
}

func parseDroidHelpModels(output []byte) ([]ports.AgentModelInfo, error) {
	text := ansiPattern.ReplaceAllString(string(output), "")
	inModels := false
	var models []ports.AgentModelInfo
	for _, rawLine := range strings.Split(text, "\n") {
		line := strings.TrimSpace(rawLine)
		if !inModels {
			if line == "Available Models:" {
				inModels = true
			}
			continue
		}
		if line == "" {
			if len(models) > 0 {
				break
			}
			continue
		}
		fields := strings.Fields(line)
		if len(fields) < 2 || !looksLikeModelID(fields[0]) {
			break
		}
		id := fields[0]
		label := strings.TrimSpace(strings.TrimPrefix(line, id))
		isDefault := strings.HasSuffix(strings.ToLower(label), "(default)")
		if isDefault {
			label = strings.TrimSpace(label[:len(label)-len("(default)")])
		}
		models = append(models, ports.AgentModelInfo{ID: id, Label: label, IsDefault: isDefault})
	}
	return normalize(models), nil
}

func parseSectionModels(output, startMarker, stopMarker string) ([]ports.AgentModelInfo, error) {
	output = ansiPattern.ReplaceAllString(output, "")
	inModels := false
	var models []ports.AgentModelInfo
	for _, rawLine := range strings.Split(output, "\n") {
		line := strings.TrimSpace(rawLine)
		if !inModels {
			if line == startMarker {
				inModels = true
			}
			continue
		}
		if stopMarker != "" && strings.HasPrefix(line, stopMarker) {
			break
		}
		line = strings.TrimSpace(strings.TrimLeft(line, "•*-✓>│├└ "))
		fields := strings.Fields(line)
		if len(fields) == 0 || !looksLikeModelID(fields[0]) {
			continue
		}
		id := strings.Trim(fields[0], "`\"'[](),:")
		label := id
		if before, after, ok := strings.Cut(line, " - "); ok && strings.TrimSpace(before) == id {
			label = strings.TrimSpace(after)
			if suffix, _, found := strings.Cut(label, " ("); found {
				label = strings.TrimSpace(suffix)
			}
		}
		models = append(models, ports.AgentModelInfo{
			ID:        id,
			Label:     label,
			IsDefault: strings.Contains(strings.ToLower(line), "(default)"),
		})
	}
	return normalize(models), nil
}

func parsePiModels(output []byte) ([]ports.AgentModelInfo, error) {
	contextColumn := -1
	output = []byte(ansiPattern.ReplaceAllString(string(output), ""))
	var models []ports.AgentModelInfo
	for _, line := range strings.Split(string(output), "\n") {
		fields := strings.Fields(line)
		if len(fields) >= 2 && strings.EqualFold(fields[0], "provider") {
			contextColumn = -1
			for i, field := range fields {
				if strings.EqualFold(field, "context") {
					contextColumn = i
				}
			}
			continue
		}
		if len(fields) < 2 {
			continue
		}
		provider := strings.TrimSpace(fields[0])
		modelID := strings.TrimSpace(fields[1])
		// Kimchi prefixes notices with a bracketed tag ("[model-roles]
		// Warning: ..."); they are not table rows.
		if strings.HasPrefix(provider, "[") || !looksLikeModelID(provider) || !looksLikeModelID(modelID) {
			continue
		}
		id := provider + "/" + modelID
		item := ports.AgentModelInfo{ID: id, Label: modelID, Provider: provider}
		if contextColumn >= 0 && contextColumn < len(fields) {
			item.ContextWindow = catalogTokenCount(fields[contextColumn])
		}
		models = append(models, item)
	}
	return normalize(models), nil
}

func parseFXModels(output []byte) ([]ports.AgentModelInfo, error) {
	var response struct {
		IDs []string `json:"ids"`
	}
	if err := json.Unmarshal(output, &response); err != nil {
		return nil, err
	}
	models := make([]ports.AgentModelInfo, 0, len(response.IDs))
	for _, id := range response.IDs {
		if id == "" {
			continue
		}
		models = append(models, ports.AgentModelInfo{ID: id, Label: id})
	}
	return models, nil
}

func looksLikeModelID(value string) bool {
	value = strings.Trim(value, "`\"'[](),:")
	if value == "" {
		return false
	}
	for _, r := range value {
		switch {
		case r >= 'a' && r <= 'z':
		case r >= 'A' && r <= 'Z':
		case r >= '0' && r <= '9':
		case strings.ContainsRune("./:_-@+", r):
		default:
			return false
		}
	}
	switch strings.ToLower(value) {
	case "model", "models", "provider":
		return false
	default:
		return true
	}
}

// parseOpenInterpreterModels reads the effective catalog from `interpreter
// debug models`. The bundled-only variant does not reflect the logged-in
// provider. Model messages may contain large instructions, so decode only the
// picker fields from top-level models and never propagate those messages.
func parseOpenInterpreterModels(output []byte) ([]ports.AgentModelInfo, error) {
	var catalog struct {
		Models []struct {
			Slug                  string `json:"slug"`
			DisplayName           string `json:"display_name"`
			Visibility            string `json:"visibility"`
			DefaultReasoningLevel string `json:"default_reasoning_level"`
			SupportedLevels       []struct {
				Effort string `json:"effort"`
			} `json:"supported_reasoning_levels"`
		} `json:"models"`
	}
	if err := json.Unmarshal(output, &catalog); err != nil {
		return nil, err
	}
	models := make([]ports.AgentModelInfo, 0, len(catalog.Models))
	for _, item := range catalog.Models {
		if item.Visibility != "list" || strings.TrimSpace(item.Slug) == "" {
			continue
		}
		model := ports.AgentModelInfo{
			ID:            item.Slug,
			Label:         item.DisplayName,
			DefaultEffort: item.DefaultReasoningLevel,
		}
		for _, level := range item.SupportedLevels {
			if level.Effort != "" {
				model.Efforts = append(model.Efforts, level.Effort)
			}
		}
		models = append(models, model)
	}
	return models, nil
}

// openInterpreterProviderModels lists the models of each generated provider
// whose key the session would receive. `debug models` reports only the active
// provider, so a saved DeepSeek key would otherwise offer no DeepSeek model.
// IDs carry the provider so launch can select it; a provider that fails to
// list is left out rather than failing the active provider's catalog.
func openInterpreterProviderModels(ctx context.Context, binary, workingDir string, env map[string]string) []ports.AgentModelInfo {
	var models []ports.AgentModelInfo
	for _, provider := range openinterpreter.GeneratedProviders {
		if !provider.Usable() || !openInterpreterHasKey(env, provider.EnvKey) {
			continue
		}
		runCtx, cancel := context.WithTimeout(ctx, commandTimeout)
		output, err := modelCommand(runCtx, binary, []string{"debug", "models", "-c", "model_provider=" + strconv.Quote(provider.ID)}, workingDir, env).Output()
		cancel()
		if err != nil {
			continue
		}
		listed, err := parseOpenInterpreterModels(output)
		if err != nil {
			continue
		}
		for _, model := range listed {
			label := model.Label
			if label == "" {
				label = model.ID
			}
			model.Label = label + " (" + provider.Label + ")"
			model.ID = openinterpreter.ProviderModelID(provider.ID, model.ID)
			model.Provider = provider.ID
			models = append(models, model)
		}
	}
	return models
}

// pinOpenInterpreterOpenAIModels gives the default OpenAI provider's models an
// explicit provider. Without it, a provider chosen later inside Open
// Interpreter (`/model`, which writes model_provider to the user config) would
// receive an AO-selected GPT model it does not serve. Models of any other
// configured provider keep following the native configuration.
func pinOpenInterpreterOpenAIModels(models []ports.AgentModelInfo, env map[string]string) []ports.AgentModelInfo {
	root, err := nativeconfig.Resolve(env, "INTERPRETER_HOME", ".openinterpreter")
	if err != nil {
		return models
	}
	if provider, ok := openinterpreter.ConfiguredProvider(root); !ok || provider != openinterpreter.OpenAIProvider {
		return models
	}
	for i := range models {
		models[i].ID = openinterpreter.ProviderModelID(openinterpreter.OpenAIProvider, models[i].ID)
		models[i].Provider = openinterpreter.OpenAIProvider
	}
	return models
}

// openInterpreterHasKey reports whether the session environment carries name:
// env overrides the daemon environment, and an empty override withholds it.
func openInterpreterHasKey(env map[string]string, name string) bool {
	value, set := env[name]
	if !set {
		value = os.Getenv(name)
	}
	return strings.TrimSpace(value) != ""
}

func openInterpreterKeyedProviders(env map[string]string) string {
	var ids []string
	for _, provider := range openinterpreter.GeneratedProviders {
		if provider.Usable() && openInterpreterHasKey(env, provider.EnvKey) {
			ids = append(ids, provider.ID)
		}
	}
	return strings.Join(ids, ",")
}

func parseJSONModels(output []byte) ([]ports.AgentModelInfo, error) {
	var root any
	if err := json.Unmarshal(output, &root); err != nil {
		return nil, err
	}
	var models []ports.AgentModelInfo
	var walk func(any, string)
	walk = func(value any, inheritedProvider string) {
		switch node := value.(type) {
		case []any:
			for _, item := range node {
				walk(item, inheritedProvider)
			}
		case map[string]any:
			provider := firstString(node, "provider", "providerId", "provider_id")
			if provider == "" {
				provider = inheritedProvider
			}
			if _, container := node["models"]; container && provider == "" {
				provider = firstString(node, "id")
			}
			id := firstString(node, "selector", "modelId", "model_id", "model_uid", "slug", "model")
			if id == "" {
				if _, isProviderContainer := node["models"]; !isProviderContainer {
					id = firstString(node, "id")
				}
			}
			if id != "" {
				label := firstString(node, "displayName", "display_name", "model_name", "label", "name")
				if label == "" {
					label = id
				}
				models = append(models, ports.AgentModelInfo{
					ID:            id,
					Label:         label,
					Provider:      provider,
					IsDefault:     firstBool(node, "isDefault", "is_default", "default"),
					ContextWindow: catalogContextWindow(node),
					Inputs:        catalogInputs(node),
				})
			}
			for key, child := range node {
				if key == "models" {
					if modelMap, ok := child.(map[string]any); ok {
						for alias, item := range modelMap {
							if modelNode, ok := item.(map[string]any); ok && strings.TrimSpace(alias) != "" && looksLikeModelAliasRecord(modelNode) {
								modelProvider := firstString(modelNode, "provider", "providerId", "provider_id")
								if modelProvider == "" {
									modelProvider = provider
								}
								label := firstString(modelNode, "displayName", "display_name", "model_name", "label", "name")
								if label == "" {
									label = alias
								}
								models = append(models, ports.AgentModelInfo{
									ID:            strings.TrimSpace(alias),
									Label:         label,
									Provider:      modelProvider,
									IsDefault:     firstBool(modelNode, "isDefault", "is_default", "default"),
									ContextWindow: catalogContextWindow(modelNode),
									Inputs:        catalogInputs(modelNode),
								})
								continue
							}
							walk(item, provider)
						}
						continue
					}
				}
				walk(child, provider)
			}
		}
	}
	walk(root, "")
	return normalize(models), nil
}

func looksLikeModelAliasRecord(node map[string]any) bool {
	if _, isModelContainer := node["models"]; isModelContainer {
		return false
	}
	return firstString(node,
		"modelId", "model_id", "model_uid", "slug", "model",
		"provider", "providerId", "provider_id",
	) != ""
}

func firstString(node map[string]any, keys ...string) string {
	for _, key := range keys {
		if value, ok := node[key].(string); ok && strings.TrimSpace(value) != "" {
			return strings.TrimSpace(value)
		}
	}
	return ""
}

func firstBool(node map[string]any, keys ...string) bool {
	for _, key := range keys {
		if value, ok := node[key].(bool); ok {
			return value
		}
	}
	return false
}

func normalize(models []ports.AgentModelInfo) []ports.AgentModelInfo {
	return normalizeModels(models, true)
}

func normalizeModels(models []ports.AgentModelInfo, inferDefaults bool) []ports.AgentModelInfo {
	byID := make(map[string]ports.AgentModelInfo, len(models))
	for _, item := range models {
		item.ID = strings.TrimSpace(item.ID)
		if item.ID == "" {
			continue
		}
		if strings.TrimSpace(item.Label) == "" {
			item.Label = item.ID
		}
		if inferDefaults && strings.HasSuffix(strings.ToLower(item.Label), " (default)") {
			item.Label = strings.TrimSpace(item.Label[:len(item.Label)-len(" (default)")])
			item.IsDefault = true
		} else if inferDefaults && (strings.EqualFold(item.Label, "default") || strings.EqualFold(item.Label, "default (recommended)")) {
			item.Label = item.ID
			item.IsDefault = true
		}
		if previous, ok := byID[item.ID]; ok {
			if previous.Label == previous.ID && item.Label != item.ID {
				previous.Label = item.Label
			}
			if previous.Provider == "" {
				previous.Provider = item.Provider
			}
			if previous.ContextWindow == 0 {
				previous.ContextWindow = item.ContextWindow
			}
			if len(previous.Inputs) == 0 {
				previous.Inputs = item.Inputs
			}
			if len(previous.Efforts) == 0 {
				previous.Efforts = item.Efforts
			}
			previous.IsDefault = previous.IsDefault || item.IsDefault
			byID[item.ID] = previous
			continue
		}
		byID[item.ID] = item
	}
	out := make([]ports.AgentModelInfo, 0, len(byID))
	for _, item := range byID {
		out = append(out, item)
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].IsDefault != out[j].IsDefault {
			return out[i].IsDefault
		}
		left, right := strings.ToLower(out[i].Label), strings.ToLower(out[j].Label)
		if left != right {
			return left < right
		}
		return out[i].ID < out[j].ID
	})
	return out
}

// parseTauModels consumes the released provider/model TSV, retaining exact
// provider-qualified selection even when multiple providers expose one model.
func parseTauModels(output []byte) ([]ports.AgentModelInfo, error) {
	var models []ports.AgentModelInfo
	for _, provider := range tau.ParseProviders(output) {
		for _, id := range provider.Models {
			models = append(models, ports.AgentModelInfo{ID: provider.Name + "/" + id, Label: id, Provider: provider.Name, IsDefault: provider.Default && id == provider.DefaultModel})
		}
	}
	if len(models) == 0 {
		return nil, errors.Errorf("tau providers returned no configured models")
	}
	return models, nil
}

func tauConfigPaths(env map[string]string) []string {
	home := envValue(env, "TAU_HOME")
	if home == "" {
		homeKey := "HOME"
		if runtime.GOOS == "windows" {
			homeKey = "USERPROFILE"
		}
		userHome := envValue(env, homeKey)
		if userHome == "" {
			userHome, _ = os.UserHomeDir()
		}
		home = filepath.Join(userHome, ".tau")
	}
	return []string{filepath.Join(home, "providers.json"), filepath.Join(home, "catalog.toml"), filepath.Join(home, "models-store.json"), filepath.Join(home, "codex-models-store.json")}
}

// parseOpenJarvisModels reads the cloud engine's rows from `jarvis model list`.
// Rows from local engines (Ollama, NIM, vLLM...) need a model server and are
// left out.
func parseOpenJarvisModels(output []byte) ([]ports.AgentModelInfo, error) {
	text := ansiPattern.ReplaceAllString(string(output), "")
	var models []ports.AgentModelInfo
	seen := map[string]bool{}
	for _, line := range strings.Split(text, "\n") {
		cells := strings.Split(line, "│")
		if len(cells) < 4 || strings.TrimSpace(cells[1]) != "cloud" {
			continue
		}
		id := strings.TrimSpace(cells[2])
		// OpenJarvis 1.0.4 still lists MiniMax M2.x, which MiniMax now rejects
		// with "no longer available (2069)" even though /v1/models lists it.
		if id == "" || strings.HasSuffix(id, "…") || seen[id] || strings.HasPrefix(strings.ToLower(id), "minimax-m2") {
			continue
		}
		seen[id] = true
		models = append(models, ports.AgentModelInfo{ID: id, Label: id})
	}
	return models, nil
}
