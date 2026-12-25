package domain

// AgentHarness identifies which agent CLI/runtime a session drives.
type AgentHarness string

// Supported agent harnesses.
const (
	HarnessClaudeCode      AgentHarness = "claude-code"
	HarnessCodex           AgentHarness = "codex"
	HarnessAider           AgentHarness = "aider"
	HarnessOpenCode        AgentHarness = "opencode"
	HarnessOpenCodeV2      AgentHarness = "opencode-v2"
	HarnessGrok            AgentHarness = "grok"
	HarnessDroid           AgentHarness = "droid"
	HarnessAmp             AgentHarness = "amp"
	HarnessAgy             AgentHarness = "agy"
	HarnessCrush           AgentHarness = "crush"
	HarnessCursor          AgentHarness = "cursor"
	HarnessQwen            AgentHarness = "qwen"
	HarnessGemini          AgentHarness = "gemini"
	HarnessCopilot         AgentHarness = "copilot"
	HarnessGoose           AgentHarness = "goose"
	HarnessAuggie          AgentHarness = "auggie"
	HarnessContinue        AgentHarness = "continue"
	HarnessDevin           AgentHarness = "devin"
	HarnessCline           AgentHarness = "cline"
	HarnessKimi            AgentHarness = "kimi"
	HarnessMuse            AgentHarness = "muse"
	HarnessKiro            AgentHarness = "kiro"
	HarnessKilocode        AgentHarness = "kilocode"
	HarnessVibe            AgentHarness = "vibe"
	HarnessPi              AgentHarness = "pi"
	HarnessKimchi          AgentHarness = "kimchi"
	HarnessPrimeAgent      AgentHarness = "prime-agent"
	HarnessAutohand        AgentHarness = "autohand"
	HarnessOMP             AgentHarness = "omp"
	HarnessFX              AgentHarness = "fx"
	HarnessUnreal          AgentHarness = "unreal-agent"
	HarnessCodewhale       AgentHarness = "codewhale"
	HarnessMiMoCode        AgentHarness = "mimo-code"
	HarnessMiniMaxCode     AgentHarness = "minimax-code"
	HarnessMemcode         AgentHarness = "memcode"
	HarnessDeepSeek        AgentHarness = "deepseek-harness"
	HarnessOpenHands       AgentHarness = "openhands"
	HarnessCommandCode     AgentHarness = "command-code"
	HarnessMastraCode      AgentHarness = "mastra-code"
	HarnessDockerAgent     AgentHarness = "docker-agent"
	HarnessHermes          AgentHarness = "hermes"
	HarnessStakpak         AgentHarness = "stakpak"
	HarnessOpenInterpreter AgentHarness = "open-interpreter"
	HarnessTau             AgentHarness = "tau"
	HarnessPerplexity      AgentHarness = "perplexity"
	HarnessFreebuff        AgentHarness = "freebuff"
	// HarnessFake is retained for existing test fixtures and historical session
	// rows, but is not user-selectable.
	HarnessFake AgentHarness = "fake"
)

// AllHarnesses lists every supported harness. It is the canonical set used to
// validate user-supplied harness names (e.g. per-project role overrides).
var AllHarnesses = []AgentHarness{
	HarnessClaudeCode, HarnessCodex, HarnessAider, HarnessOpenCode, HarnessOpenCodeV2, HarnessGrok,
	HarnessDroid, HarnessAmp, HarnessAgy, HarnessCrush, HarnessCursor, HarnessQwen, HarnessGemini,
	HarnessCopilot, HarnessGoose, HarnessAuggie, HarnessContinue, HarnessDevin,
	HarnessCline, HarnessKimi, HarnessMuse, HarnessKiro, HarnessKilocode, HarnessVibe, HarnessPi,
	HarnessKimchi, HarnessPrimeAgent, HarnessAutohand,
	HarnessOMP, HarnessFX, HarnessUnreal, HarnessCodewhale, HarnessMiMoCode, HarnessMiniMaxCode, HarnessDeepSeek, HarnessOpenHands,
	HarnessCommandCode, HarnessMastraCode, HarnessDockerAgent, HarnessMemcode, HarnessHermes, HarnessStakpak, HarnessOpenInterpreter, HarnessTau, HarnessPerplexity, HarnessFreebuff,
}

// ChatOnly reports whether h has no terminal interface, so every session on it
// runs in Chat.
func (h AgentHarness) ChatOnly() bool {
	return h == HarnessUnreal || h == HarnessDockerAgent
}

// OtherOpenCode is the other OpenCode version's harness, or "" for any other agent.
func OtherOpenCode(h AgentHarness) AgentHarness {
	switch h {
	case HarnessOpenCode:
		return HarnessOpenCodeV2
	case HarnessOpenCodeV2:
		return HarnessOpenCode
	}
	return ""
}

// SameAgent reports whether a and b are one agent to the user, who sees both OpenCode versions as OpenCode.
func SameAgent(a, b AgentHarness) bool {
	return a == b || (b != "" && OtherOpenCode(a) == b)
}

// ListedAgentLabel names h in a list of agents, or reports false where the other OpenCode version stands for it.
func ListedAgentLabel(h AgentHarness, label string, installed map[AgentHarness]bool) (string, bool) {
	v1, v2 := installed[HarnessOpenCode], installed[HarnessOpenCodeV2]
	switch {
	case h == HarnessOpenCode && v1 && v2:
		return "OpenCode 1", true
	case h == HarnessOpenCode:
		return "OpenCode", v1
	case h == HarnessOpenCodeV2:
		return "OpenCode", v2 || !v1
	}
	return label, true
}

// BuiltInOn reports whether AO's build for goos contains h, so there is no
// separate CLI to install.
func (h AgentHarness) BuiltInOn(goos string) bool {
	return h == HarnessUnreal && (goos == "darwin" || goos == "linux")
}

// IsKnown reports whether h is one of the supported harnesses.
func (h AgentHarness) IsKnown() bool {
	for _, k := range AllHarnesses {
		if h == k {
			return true
		}
	}
	return false
}
