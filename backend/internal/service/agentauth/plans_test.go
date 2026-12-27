package agentauth

import (
	"context"
	"encoding/json"
	"errors"
	"reflect"
	"strings"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
)

func TestPlansMatchAuthenticationMatrix(t *testing.T) {
	t.Parallel()

	cases := []struct {
		id, title, executable, guidance, docs, terminalInput string
		action                                               Action
		argv                                                 []string
	}{
		{"mastra-code", "Log in to Mastra Code", "mastracode", "Choose an OAuth account or Add an API key in Mastra's native provider chooser. After adding a key, open Mastra Code in build mode and use /model or /setup in the same AO profile to select a build model.", "https://github.com/mastra-ai/mastra/tree/8a0fd46222d8737e4c369291a3efa59e632aadbd/mastracode", "", ActionLogin, []string{"mastracode", "login"}},
		{"docker-agent", "Set up Docker Agent", "docker-agent", "Native model setup: connect Anthropic, OpenAI or Google and Docker Agent saves the key in its own env file, which Orchestrator's default configuration uses. To use your own YAML, set AO_DOCKER_AGENT_CONFIG to its absolute path. Authorization is checked by the provider on a live turn.", "https://docs.docker.com/ai/docker-agent/getting-started/quickstart/", "", ActionSetup, []string{"docker-agent", "setup"}},
		{"strands", "Set up Strands", "strands", "Configure providers and models in native Strands setup. Keys entered there last only for that terminal; configure persistent provider credentials for future AO sessions.", "https://github.com/strands-agents/harness-sdk/tree/e519d67021b9c009e56e9309edcd94ab87e7156e/strands-cli", "", ActionSetup, []string{"strands", "--setup"}},
		{"claude-code", "Log in to Claude Code", "claude", "Choose Claude subscription, Anthropic Console, SSO, or setup token", "https://code.claude.com/docs/en/installation", "", ActionLogin, []string{"claude", "auth", "login"}},
		{"codex", "Log in to Codex", "codex", "Choose ChatGPT, device code, API key, or access token", "https://github.com/openai/codex", "", ActionLogin, []string{"codex", "login"}},
		{"cursor", "Log in to Cursor", "cursor-agent", "Native browser flow", "https://docs.cursor.com/en/cli/installation", "", ActionLogin, []string{"cursor-agent", "login"}},
		{"opencode", "Log in to OpenCode", "opencode", "Native provider chooser", "https://github.com/anomalyco/opencode", "", ActionLogin, []string{"opencode", "auth", "login"}},
		{"opencode-v2", "Log in to OpenCode 2", "opencode", "Native provider chooser", "https://opencode.ai/v2/docs", "", ActionLogin, []string{"opencode", "auth", "login", "--standalone"}},
		{"mimo-code", "Log in to MiMo Code", "mimo", "Native provider chooser", "https://mimo.mi.com/docs/en-US/tokenplan/integration/mimo-code", "", ActionLogin, []string{"mimo", "auth", "login"}},
		{"minimax-code", "Log in to MiniMax Code", "mcode", "Select Open login after MiniMax Code finishes starting", "https://agent.minimax.io/docs/cli/quick-start", "/login\r", ActionLogin, []string{"mcode"}},
		{"memcode", "Set up memcode", "memcode", "Choose a provider subscription, API key, or native endpoint in Memcode's interactive setup", "https://memcode.ai/docs/code/authentication", "", ActionSetup, []string{"memcode", "auth"}},
		{"aider", "Set up Aider", "", "Configure provider credentials using Aider's documented environment or configuration-file options", "https://aider.chat/docs/config/api-keys.html", "", ActionSetup, nil},
		{"copilot", "Log in to GitHub Copilot", "copilot", "Copilot opens its account picker automatically", "https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/install-copilot-cli", "", ActionLogin, []string{"copilot"}},
		{"grok", "Log in to Grok", "grok", "Native login; device-auth remains available inside the CLI", "https://docs.x.ai/build/overview", "", ActionLogin, []string{"grok", "login"}},
		{"kimi", "Log in to Kimi", "kimi", "Kimi opens its login picker automatically", "https://moonshotai.github.io/kimi-code/en/", "", ActionLogin, []string{"kimi"}},
		{"pi", "Log in to Pi", "pi", "Pi opens its login picker automatically", "https://github.com/earendil-works/pi", "", ActionLogin, []string{"pi"}},
		{"tau", "Log in to Tau", "tau", "Tau opens its login picker automatically", "https://twotimespi.dev/guides/providers-and-models/", "", ActionLogin, []string{"tau"}},
		{"amp", "Log in to Amp", "amp", "Native browser flow", "https://ampcode.com/manual", "", ActionLogin, []string{"amp", "login"}},
		{"auggie", "Log in to Auggie", "auggie", "Native browser flow", "https://docs.augmentcode.com/cli/overview", "", ActionLogin, []string{"auggie", "auth", "login", "--headless"}},
		{"droid", "Log in to Droid", "droid", "Select Open login after Droid finishes starting", "https://docs.factory.ai/droid-cli/cli-reference", "/login\r", ActionLogin, []string{"droid"}},
		{"crush", "Log in to Crush", "crush", "Native Charm Hyper login flow; GitHub Copilot remains available as a platform option", "https://github.com/charmbracelet/crush", "", ActionLogin, []string{"crush", "login"}},
		{"cline", "Log in to Cline", "cline", "Native authentication flow", "https://github.com/cline/cline", "", ActionLogin, []string{"cline", "auth"}},
		{"goose", "Set up Goose", "goose", "Native provider configuration; Orchestrator forwards terminal input without persisting or logging the raw input, while Goose controls credential storage", "https://block.github.io/goose/index.html", "", ActionSetup, []string{"goose", "configure"}},
		{"gemini", "Set up Gemini CLI", "gemini", "Gemini opens its authentication picker automatically; if /auth remains in the editor, press Enter once command completion appears", "https://geminicli.com/docs/get-started/authentication/", "", ActionSetup, []string{"gemini"}},
		{"qwen", "Set up Qwen", "qwen", "Select Open setup after Qwen finishes starting to configure a model provider", "https://qwenlm.github.io/qwen-code-docs/en/users/configuration/auth/", "i\x7f/auth\r", ActionSetup, []string{"qwen"}},
		{"continue", "Set up Continue", "cn", "Native CLI onboarding flow", "https://docs.continue.dev/cli/quickstart", "", ActionSetup, []string{"cn"}},
		{"devin", "Log in to Devin", "devin", "Native browser flow; manual-token flow remains available from the CLI", "https://docs.devin.ai/get-started/devin-intro", "", ActionLogin, []string{"devin", "auth", "login"}},
		{"kiro", "Log in to Kiro", "kiro-cli", "Native browser flow; device flow remains a CLI option", "https://kiro.dev/docs/getting-started/installation/", "", ActionLogin, []string{"kiro-cli", "login"}},
		{"kilocode", "Log in to Kilo Code", "kilo", "Native browser flow", "https://kilo.ai/docs/code-with-ai/platforms/cli", "", ActionLogin, []string{"kilo", "auth", "login"}},
		{"vibe", "Set up Vibe", "vibe", "Native provider setup; Orchestrator forwards terminal input without persisting or logging the raw input, while Vibe controls credential storage", "https://github.com/mistralai/mistral-vibe", "", ActionSetup, []string{"vibe", "--setup"}},
		{"muse", "Log in to Muse", "muse", "Native login flow", "https://ai.meta.com/llama/", "", ActionLogin, []string{"muse", "login"}},
		{"agy", "Log in to Agy", "agy", "Choose Google account or Google Cloud project", "https://github.com/google-antigravity/antigravity-cli", "", ActionLogin, []string{"agy"}},
		{"autohand", "Log in to Autohand", "autohand", "Native Autohand account sign-in", "https://docs.autohand.ai/working-with-autohand-code/cli-reference", "", ActionLogin, []string{"autohand", "login"}},
		{"kimchi", "Log in to Kimchi", "kimchi", "Kimchi opens the authentication method picker in the PTY", "https://docs.kimchi.dev/docs/service-keys", "", ActionLogin, []string{"kimchi"}},
		{"prime-agent", "Log in to Prime Agent", "prime-agent", "Select Open login after Prime Agent finishes starting", "https://github.com/PrimeIntellect-ai/prime-agent/blob/main/packages/coding-agent/docs/quickstart.md", "/login\r", ActionLogin, []string{"prime-agent"}},
		{"omp", "Log in to OMP", "omp", "Sign in to a provider in OMP's setup wizard, then finish or skip the remaining setup steps", "https://github.com/can1357/oh-my-pi", "", ActionLogin, []string{"omp", "setup"}},
		{"codewhale", "Set up Codewhale", "codewhale", "Save a provider key in Codewhale's native credential store", "https://codewhale.net/en/docs/auth", "", ActionSetup, []string{"codewhale", "auth", "set", "--provider", "deepseek"}},
		{"fx", "Log in to fx", "fx", "Select Vercel, Codex, or Grok in fx's native login flow", "https://fx.sh/docs", "", ActionLogin, []string{"fx", "login"}},
		{"unreal-agent", "View Unreal Agent documentation", "", "Configure an OpenAI, OpenRouter, Fireworks, Codex, or Ollama provider for Orchestrator's built-in Unreal Agent", "https://github.com/Untrivial-ai/agent-orchestrator/blob/main/docs/harnesses/unreal-agent.md", "", ActionSetup, nil},
		{"deepseek-harness", "Set up DeepSeek", "dsh", "Opens DeepSeek's Models page to store an API key and pick a model route; leave it running until the key is saved", "https://github.com/deepseek-ai/deepseek-harness", "", ActionSetup, []string{"dsh", "--profile", "web"}},
		{"openhands", "Set up OpenHands", "openhands", "Native first-run LLM settings; Orchestrator forwards terminal input without persisting or logging the raw input, while OpenHands stores settings in ~/.openhands", "https://docs.openhands.dev/openhands/usage/cli/quick-start", "", ActionSetup, []string{"openhands"}},
		{"command-code", "Log in to Command Code", "command-code", "Native login flow; choose Command Code account or paste an API key in the terminal", "https://commandcode.ai/docs/quickstart", "", ActionLogin, []string{"command-code", "login"}},
		{"hermes", "Set up Hermes Agent", "hermes", "Native provider setup: choose a provider, then paste an API key or finish its OAuth flow", "https://hermes-agent.nousresearch.com/docs", "", ActionSetup, []string{"hermes", "model"}},
		{"stakpak", "Log in to Stakpak", "stakpak", "Native provider login: create a Stakpak API key in the browser, or paste an Anthropic, OpenAI or Gemini key", "https://github.com/stakpak/agent#authentication", "", ActionLogin, []string{"stakpak", "auth", "login"}},
		{"open-interpreter", "Log in to Open Interpreter", "interpreter", "Native sign-in for the built-in OpenAI provider; other providers use a saved API key", "https://www.openinterpreter.com/docs/terminal/install", "", ActionLogin, []string{"interpreter", "login"}},
		{"perplexity", "Log in to Perplexity", "perplexity", "Native Perplexity account sign-in; approve the code shown in the terminal in your browser", "https://github.com/perplexityai/perplexity", "", ActionLogin, []string{"perplexity", "login"}},
		{"freebuff", "Log in to Freebuff", "freebuff", "Native browser sign-in; the login URL is also printed for copying", "https://freebuff.com", "", ActionLogin, []string{"freebuff", "login"}},
	}

	svc := New(foundExecutables(cases), nil)
	plans := svc.Plans(context.Background())
	if len(plans) != len(cases) {
		t.Fatalf("Plans() returned %d plans, want %d", len(plans), len(cases))
	}
	seen := make(map[string]bool, len(plans))
	for i, want := range cases {
		got := plans[i]
		wantLaunchMode := LaunchTerminal
		switch want.id {
		// Aider and Unreal Agent configure providers through files and environment,
		// with no command to drive. DeepSeek Harness has no login subcommand either,
		// but its web profile serves the Models page that writes the credential, so
		// its setup is a terminal plan.
		case "aider", "unreal-agent":
			wantLaunchMode = LaunchDocumentation
		}
		if seen[got.AgentID] {
			t.Fatalf("Plans() returned duplicate id %q", got.AgentID)
		}
		seen[got.AgentID] = true
		if got.AgentID != want.id || got.Action != want.action || got.LaunchMode != wantLaunchMode || !got.Available || got.Guidance != want.guidance || got.DocumentationURL != want.docs {
			t.Fatalf("plan %d = %#v, want id=%q action=%q available=true guidance=%q docs=%q", i, got, want.id, want.action, want.guidance, want.docs)
		}
		wantCommand := append([]string(nil), want.argv...)
		if len(wantCommand) > 0 {
			wantCommand[0] = "/test/bin/" + want.executable
		}
		if got.title != want.title || got.DisplayCommand != strings.Join(want.argv, " ") || !reflect.DeepEqual(got.command, wantCommand) || got.terminalInput != want.terminalInput {
			t.Fatalf("plan %q terminal = title %q display %q argv %#v, want title %q display %q argv %#v", want.id, got.title, got.DisplayCommand, got.command, want.title, strings.Join(want.argv, " "), wantCommand)
		}
		data, err := json.Marshal(got)
		if err != nil {
			t.Fatal(err)
		}
		if strings.Contains(string(data), `"command":`) || strings.Contains(string(data), `"terminalInput":`) || strings.Contains(string(data), `"initialInput":`) {
			t.Fatalf("plan %q serialized trusted command data: %s", want.id, data)
		}
	}
	if want := []string{"auggie", "auth", "logout"}; !reflect.DeepEqual(logoutCommand("auggie"), want) {
		t.Fatalf("logoutCommand(auggie) = %#v, want %#v", logoutCommand("auggie"), want)
	}
	if want := []string{"openhands", "logout"}; !reflect.DeepEqual(logoutCommand("openhands"), want) {
		t.Fatalf("logoutCommand(openhands) = %#v, want %#v", logoutCommand("openhands"), want)
	}
}
func TestUnknownPlanReturnsStableTargetError(t *testing.T) {
	t.Parallel()

	_, err := New(foundExecutables(nil), nil).Plan(context.Background(), "not-a-harness")
	var targetErr *apierr.Error
	if !errors.As(err, &targetErr) || targetErr.Kind != apierr.KindInvalid || targetErr.Code != "AGENT_AUTH_TARGET_UNKNOWN" {
		t.Fatalf("Plan() error = %v, want AGENT_AUTH_TARGET_UNKNOWN", err)
	}
}

// TestCommandCodeLoginNeverLaunchesBareCmd pins the cross-platform login
// command: on native Windows `cmd` is the system shell rather than Command
// Code, so the auth plan must use the portable `command-code` binary name,
// which resolves on every OS the adapter supports.
func TestCommandCodeLoginNeverLaunchesBareCmd(t *testing.T) {
	t.Parallel()

	finder := executableFinderFunc(func(name string) (string, error) {
		if name == "command-code" {
			return "/test/bin/command-code", nil
		}
		return "", errors.New("not found")
	})
	plan, err := New(finder, nil).Plan(context.Background(), "command-code")
	if err != nil {
		t.Fatal(err)
	}
	if len(plan.command) == 0 {
		t.Fatal("command-code login plan has no command")
	}
	if plan.command[0] == "cmd" || strings.HasPrefix(plan.DisplayCommand, "cmd ") {
		t.Fatalf("command-code login launches %q, want the portable command-code binary (bare cmd is the Windows system shell)", plan.DisplayCommand)
	}
	if want := []string{"/test/bin/command-code", "login"}; !reflect.DeepEqual(plan.command, want) {
		t.Fatalf("command-code login command = %#v, want %#v", plan.command, want)
	}
}

func TestPlanMissingExecutableIsUnavailable(t *testing.T) {
	t.Parallel()

	plan, err := New(foundExecutables(nil), nil).Plan(context.Background(), "codex")
	if err != nil {
		t.Fatal(err)
	}
	if plan.Available || plan.Reason == "" {
		t.Fatalf("Plan(codex) = %#v, want unavailable plan with useful reason", plan)
	}
}

func foundExecutables(cases []struct {
	id, title, executable, guidance, docs, terminalInput string
	action                                               Action
	argv                                                 []string
}) ExecutableFinder {
	found := map[string]string{}
	for _, tc := range cases {
		if tc.executable != "" {
			found[tc.executable] = "/test/bin/" + tc.executable
		}
	}
	return executableFinderFunc(func(name string) (string, error) {
		path, ok := found[name]
		if !ok {
			return "", errors.New("not found")
		}
		return path, nil
	})
}

// Agy words its authorization code prompt differently across screens and
// versions; every wording in Agy 1.5.30 must open the code box, whatever its
// case, and its help text must not.
func TestAgyCodePromptMatchesEveryWording(t *testing.T) {
	t.Parallel()
	plan := agyLoginPlan()
	for _, screen := range []string{
		"If you aren't automatically redirected, paste the authorization code below:",
		"Paste the authorization code below:",
		"Or, paste the authorization code here and press Enter:",
		"Then paste the authorization code, or the full URL of the page you land on, and press Enter:",
		"Paste the authorization code (or full callback URL) and press Enter:",
		"Then paste the authorization code from the page:",
		"Enter the authorization code:",
	} {
		if !showsCodePrompt(plan, "https://accounts.google.com/o/oauth2/auth?x\n"+screen+"\n") {
			t.Errorf("showsCodePrompt(%q) = false, want true", screen)
		}
	}
	for _, screen := range []string{
		"--no-browser  Print the sign-in URL and paste the authorization code instead of opening a browser",
		"Select login method:\n> 1. Continue with Google\n",
	} {
		if showsCodePrompt(plan, screen) {
			t.Errorf("showsCodePrompt(%q) = true, want false", screen)
		}
	}
}

// Agy's Google sign-in steps cover three menus. Each menu must start at its
// own step, and a menu that lists both Google Cloud and enterprise SSO must
// not be taken for Agy 1.5.30's.
func TestAgyGoogleStepsStartAtTheirMenu(t *testing.T) {
	t.Parallel()
	steps := agyLoginPlan().guidedMethods[agyGoogleMethod]
	for _, tc := range []struct {
		name   string
		screen string
		want   string
	}{
		{"1.5.30", "Select login method:\n > 1. Continue with Google\n   2. Use enterprise SSO\n", agyEnterpriseSSO},
		{"1.5", "Select login method:\n> 1. Continue with Google Cloud\n  2. Other sign-in options\n", agyOtherSignIn},
		{"before 1.5", "Select login method:\n> 1. Google OAuth\n  2. Use a Google Cloud project\n", agyGoogleOAuth},
		{"Cloud and SSO", "Select login method:\n> 1. Continue with Google Cloud\n  2. Use enterprise SSO\n  3. Other sign-in options\n", agyOtherSignIn},
	} {
		skip := laterStepShowing(steps, tc.screen)
		if got := steps[skip]; got.readyText != tc.want || !got.shows(tc.screen) {
			t.Errorf("%s: first step = %q, want %q", tc.name, got.readyText, tc.want)
		}
	}
	// A required step stops the skip, as the sign-out's /logout does.
	if skip := laterStepShowing([]guidedStep{{readyText: "a", optional: true}, {readyText: "b"}, {readyText: "c"}}, "c"); skip != 0 {
		t.Errorf("skip past a required step = %d, want 0", skip)
	}
}
