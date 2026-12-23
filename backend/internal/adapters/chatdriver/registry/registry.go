// Package registry resolves the Chat driver for a harness.
//
// Registration is the whole capability gate: a harness with no driver here cannot
// run in chat mode, and asking for one fails with ErrChatUnsupported rather than
// quietly producing a TUI session. Adding a harness to chat means adding it here,
// which keeps "which agents support chat" answerable by reading one file instead
// of inferring it from behavior.
package registry

import (
	"log/slog"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/agent/agy"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/agent/aider"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/agent/amp"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/agent/auggie"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/agent/claudecode"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/agent/cline"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/agent/codewhale"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/agent/codex"
	commandcodeagent "github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/agent/commandcode"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/agent/continueagent"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/agent/copilot"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/agent/crush"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/agent/cursor"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/agent/deepseekharness"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/agent/devin"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/agent/dockeragent"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/agent/droid"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/agent/fx"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/agent/gemini"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/agent/goose"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/agent/grok"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/agent/hermes"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/agent/kilocode"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/agent/kimchi"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/agent/kimi"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/agent/kiro"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/agent/mastracode"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/agent/memcode"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/agent/mimocode"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/agent/minimaxcode"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/agent/muse"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/agent/omp"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/agent/opencode"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/agent/opencodev2"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/agent/openhands"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/agent/openinterpreter"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/agent/perplexity"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/agent/pi"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/agent/primeagent"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/agent/qwen"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/agent/stakpak"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/agent/tau"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/agent/unrealagent"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/agent/vibe"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/chatdriver/agyacp"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/chatdriver/auggieacp"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/chatdriver/bridgeacp"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/chatdriver/claudeacp"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/chatdriver/clineacp"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/chatdriver/codexappserver"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/chatdriver/commandcodeacp"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/chatdriver/copilotacp"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/chatdriver/cursoracp"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/chatdriver/deepseekharnessacp"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/chatdriver/devinacp"
	dockeragentacp "github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/chatdriver/dockeragentacp"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/chatdriver/droidacp"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/chatdriver/fxacp"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/chatdriver/geminiacp"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/chatdriver/gooseacp"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/chatdriver/grokacp"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/chatdriver/hermesacp"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/chatdriver/kilocodeacp"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/chatdriver/kimchiacp"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/chatdriver/kimiacp"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/chatdriver/kiroacp"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/chatdriver/mimocodeacp"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/chatdriver/minimaxcodeacp"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/chatdriver/museacp"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/chatdriver/ompacp"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/chatdriver/opencodeacp"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/chatdriver/opencodev2acp"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/chatdriver/openhandsacp"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/chatdriver/openinterpreteracp"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/chatdriver/piacp"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/chatdriver/primeagentacp"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/chatdriver/qwenacp"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/chatdriver/stakpakacp"
	unrealchat "github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/chatdriver/unrealagent"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/chatdriver/vibeacp"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

// Registry maps a harness to its Chat driver.
type Registry struct {
	drivers map[domain.AgentHarness]ports.ChatDriver
	// plugins are the drivers' own agent plugins, each caching the executable
	// it resolved.
	plugins map[domain.AgentHarness]ports.AgentBinaryResolutionInvalidator
}

var _ ports.ChatDriverRegistry = (*Registry)(nil)

// New builds a registry from an explicit driver list. Tests use it to register a
// fake without touching the shipped set.
func New(drivers ...ports.ChatDriver) *Registry {
	byHarness := make(map[domain.AgentHarness]ports.ChatDriver, len(drivers))
	for _, driver := range drivers {
		if driver == nil {
			continue
		}
		byHarness[driver.Harness()] = driver
	}
	return &Registry{drivers: byHarness}
}

// Build returns the drivers the daemon ships.
//
// Codex uses its native app-server protocol. Claude Code uses AO's reusable ACP
// transport plus claude-agent-acp, pointed at the user's own Claude executable.
// Auggie, Cline, Cursor, Goose, Kilo Code, Kiro, OpenCode, Droid,
// Grok, Kimi, Kimchi, Pi, Qwen, Vibe, OMP, Command Code, DeepSeek Harness,
// Hermes, and GitHub Copilot expose ACP themselves, so AO launches the exact
// executable resolved by each existing agent plugin. No path scrapes terminal output or
// packages a second provider CLI.
// Unreal Agent is compiled into AO and runs behind the same detached host seam.
//
// Every other harness stays TUI-only until the same is true of it. The driver
// reuses the harness's existing agent plugin for binary resolution and auth, so
// registration adds no second answer to "is this agent installed and logged in".
func Build(log *slog.Logger, onClaudeAuthRejected func()) *Registry {
	r := New()
	r.plugins = make(map[domain.AgentHarness]ports.AgentBinaryResolutionInvalidator)
	add := func(driver ports.ChatDriver, plugin any) {
		r.drivers[driver.Harness()] = driver
		if invalidator, ok := plugin.(ports.AgentBinaryResolutionInvalidator); ok {
			r.plugins[driver.Harness()] = invalidator
		}
	}
	codexPlugin := codex.New()
	add(codexappserver.New(codexPlugin, log), codexPlugin)
	claudePlugin := claudecode.New()
	add(claudeacp.New(claudePlugin, log, onClaudeAuthRejected), claudePlugin)
	auggiePlugin := auggie.New()
	add(auggieacp.New(auggiePlugin, log), auggiePlugin)
	clinePlugin := cline.New()
	add(clineacp.New(clinePlugin, log), clinePlugin)
	goosePlugin := goose.New()
	add(gooseacp.New(goosePlugin, log), goosePlugin)
	kilocodePlugin := kilocode.New()
	add(kilocodeacp.New(kilocodePlugin, log), kilocodePlugin)
	kiroPlugin := kiro.New()
	add(kiroacp.New(kiroPlugin, log), kiroPlugin)
	vibePlugin := vibe.New()
	add(vibeacp.New(vibePlugin, log), vibePlugin)
	opencodePlugin := opencode.New()
	add(opencodeacp.New(opencodePlugin, log), opencodePlugin)
	opencodeV2Plugin := opencodev2.New()
	add(opencodev2acp.New(opencodeV2Plugin, log), opencodeV2Plugin)
	droidPlugin := droid.New()
	add(droidacp.New(droidPlugin, log), droidPlugin)
	grokPlugin := grok.New()
	add(grokacp.New(grokPlugin, log), grokPlugin)
	kimiPlugin := kimi.New()
	add(kimiacp.New(kimiPlugin, log), kimiPlugin)
	kimchiPlugin := kimchi.New()
	add(kimchiacp.New(kimchiPlugin, log), kimchiPlugin)
	piPlugin := pi.New()
	add(piacp.New(piPlugin, log), piPlugin)
	cursorPlugin := cursor.New()
	add(cursoracp.New(cursorPlugin, log), cursorPlugin)
	ompPlugin := omp.New()
	add(ompacp.New(ompPlugin, log), ompPlugin)
	qwenPlugin := qwen.New()
	add(qwenacp.New(qwenPlugin, log), qwenPlugin)
	unrealPlugin := unrealagent.New()
	add(unrealchat.New(unrealPlugin, log), unrealPlugin)
	deepseekPlugin := deepseekharness.New()
	add(deepseekharnessacp.New(deepseekPlugin, log), deepseekPlugin)
	commandCodePlugin := commandcodeagent.New()
	add(commandcodeacp.New(commandCodePlugin, log), commandCodePlugin)
	copilotPlugin := copilot.New()
	add(copilotacp.New(copilotPlugin, log), copilotPlugin)
	agyPlugin := agy.New()
	add(agyacp.New(agyPlugin, log), agyPlugin)
	dockerAgentPlugin := dockeragent.New()
	add(dockeragentacp.New(dockerAgentPlugin, log), dockerAgentPlugin)
	hermesPlugin := hermes.New()
	add(hermesacp.New(hermesPlugin, log), hermesPlugin)
	// First-party ACP servers, each verified to advertise session/load.
	geminiPlugin := gemini.New()
	add(geminiacp.New(geminiPlugin, log), geminiPlugin)
	minimaxcodePlugin := minimaxcode.New()
	add(minimaxcodeacp.New(minimaxcodePlugin, log), minimaxcodePlugin)
	mimocodePlugin := mimocode.New()
	add(mimocodeacp.New(mimocodePlugin, log), mimocodePlugin)
	devinPlugin := devin.New()
	add(devinacp.New(devinPlugin, log), devinPlugin)
	musePlugin := muse.New()
	add(museacp.New(musePlugin, log), musePlugin)
	fxPlugin := fx.New()
	add(fxacp.New(fxPlugin, log), fxPlugin)
	openinterpreterPlugin := openinterpreter.New()
	add(openinterpreteracp.New(openinterpreterPlugin, log), openinterpreterPlugin)
	stakpakPlugin := stakpak.New()
	add(stakpakacp.New(stakpakPlugin, log), stakpakPlugin)
	primeagentPlugin := primeagent.New()
	add(primeagentacp.New(primeagentPlugin, log), primeagentPlugin)
	openhandsPlugin := openhands.New()
	add(openhandsacp.New(openhandsPlugin, log), openhandsPlugin)
	// Headless CLIs with no ACP server run behind `ao chat-bridge`.
	aiderPlugin := aider.New()
	add(bridgeacp.New(bridgeRecipe(domain.HarnessAider), aiderPlugin, log), aiderPlugin)
	ampPlugin := amp.New()
	add(bridgeacp.New(bridgeRecipe(domain.HarnessAmp), ampPlugin, log), ampPlugin)
	crushPlugin := crush.New()
	add(bridgeacp.New(bridgeRecipe(domain.HarnessCrush), crushPlugin, log), crushPlugin)
	continueagentPlugin := continueagent.New()
	add(bridgeacp.New(bridgeRecipe(domain.HarnessContinue), continueagentPlugin, log), continueagentPlugin)
	memcodePlugin := memcode.New()
	add(bridgeacp.New(bridgeRecipe(domain.HarnessMemcode), memcodePlugin, log), memcodePlugin)
	codewhalePlugin := codewhale.New()
	add(bridgeacp.New(bridgeRecipe(domain.HarnessCodewhale), codewhalePlugin, log), codewhalePlugin)
	mastracodePlugin := mastracode.New()
	add(bridgeacp.New(bridgeRecipe(domain.HarnessMastraCode), mastracodePlugin, log), mastracodePlugin)
	tauPlugin := tau.New()
	add(bridgeacp.New(bridgeRecipe(domain.HarnessTau), tauPlugin, log), tauPlugin)
	perplexityPlugin := perplexity.New()
	add(bridgeacp.New(bridgeRecipe(domain.HarnessPerplexity), perplexityPlugin, log), perplexityPlugin)
	return r
}

// InvalidateBinaryResolution makes harness's driver resolve its executable
// again, after an install changed which one sessions should run.
func (r *Registry) InvalidateBinaryResolution(harness domain.AgentHarness) {
	if plugin, ok := r.plugins[harness]; ok {
		plugin.InvalidateBinaryResolution()
	}
}

// Driver returns the driver for a harness.
func (r *Registry) Driver(harness domain.AgentHarness) (ports.ChatDriver, error) {
	driver, ok := r.drivers[harness]
	if !ok {
		return nil, ports.ErrChatUnsupported
	}
	return driver, nil
}

// SupportsChat reports whether a harness has a driver at all, without probing the
// local install. Use it to decide whether Chat is even offerable; use Driver plus
// Probe to decide whether it will work right now.
func (r *Registry) SupportsChat(harness domain.AgentHarness) bool {
	_, ok := r.drivers[harness]
	return ok
}

// Harnesses lists the harnesses with a registered driver, for diagnostics and for
// telling a user which agents can run in chat mode.
func (r *Registry) Harnesses() []domain.AgentHarness {
	out := make([]domain.AgentHarness, 0, len(r.drivers))
	for harness := range r.drivers {
		out = append(out, harness)
	}
	return out
}

// bridgeRecipe panics on a missing recipe, which is a build defect.
func bridgeRecipe(harness domain.AgentHarness) bridgeacp.Recipe {
	recipe, err := bridgeacp.RecipeFor(harness)
	if err != nil {
		panic(err)
	}
	return recipe
}
