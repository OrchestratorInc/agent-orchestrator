package modelcatalog

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"runtime"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

func TestModelCommandUsesProjectWorkingDirectory(t *testing.T) {
	cmd := modelCommand(context.Background(), "agent", []string{"models"}, "/work/project", map[string]string{"OPENCODE_CONFIG": "/project/opencode.json"})
	if cmd.Dir != "/work/project" {
		t.Fatalf("Dir = %q, want /work/project", cmd.Dir)
	}
	if cmd.WaitDelay != 5*time.Second {
		t.Fatalf("WaitDelay = %s, want 5s", cmd.WaitDelay)
	}
	if !environmentContains(cmd.Env, "OPENCODE_CONFIG=/project/opencode.json") {
		t.Fatalf("Env does not contain project override: %#v", cmd.Env)
	}
}

func TestModelCommandKeepsInterruptGraceShort(t *testing.T) {
	cmd := commandSpecs["minimax-code"].command(context.Background(), "agent", "/work/project", nil)
	if cmd.WaitDelay != 2*time.Second {
		t.Fatalf("interrupt grace = %s, want 2s", cmd.WaitDelay)
	}
}

// OpenCode 2.0.14 exits 0 with no output the first time `models` runs in a
// folder, so every new project started with a failed, empty catalog.
func TestOpenCodeV2RetriesEmptyFirstRunInNewFolder(t *testing.T) {
	binary := filepath.Join(t.TempDir(), "opencode2")
	script := "#!/bin/sh\nif [ ! -f seen ]; then : > seen; exit 0; fi\nprintf 'anthropic/claude-opus-5-5\\n'\n"
	if err := os.WriteFile(binary, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	env := map[string]string{"HOME": t.TempDir(), "XDG_CACHE_HOME": t.TempDir(), "XDG_CONFIG_HOME": t.TempDir()}
	catalog, err := discoverCommandCatalog(context.Background(), "opencode-v2", binary, t.TempDir(), env, true)
	if err != nil {
		t.Fatal(err)
	}
	if len(catalog.Models) != 1 || catalog.Models[0].ID != "anthropic/claude-opus-5-5" {
		t.Fatalf("models = %#v, want the second run's list", catalog.Models)
	}
}

func TestNormalizeShowsConcreteNameForDefaultCatalogModel(t *testing.T) {
	got := normalize([]ports.AgentModelInfo{
		{ID: "opus", Label: "Opus (default)"},
		{ID: "sonnet", Label: "Default (recommended)"},
	})
	if len(got) != 2 || got[0].ID != "opus" || got[0].Label != "Opus" || !got[0].IsDefault ||
		got[1].ID != "sonnet" || got[1].Label != "sonnet" || !got[1].IsDefault {
		t.Fatalf("normalized models = %#v", got)
	}
}

// Verbatim shape of `cmd --list-models` from Command Code v1.74.0, including the
// banner, section headings, and the `(default)` marker.
const commandCodeListModelsFixture = `Available models  ·  85 models

Open Source

deepseek/deepseek-v4-pro               hybrid-attention long-context reasoning
deepseek/deepseek-v4-flash             fast hybrid-attention reasoning (default)
minimaxai/minimax-m3                   600B sparse-MoE agentic coding with 1M context
inclusionai/ling-3.1-flash:free        FREE hybrid-reasoning MoE for coding & tool-using agents

Stealth

stealth/space-bunny-alpha              FREE stealth model with 1M context

Anthropic

claude-sonnet-5-5                      best combo of speed & intelligence (recommended)
`

func TestParseCommandCodeModelsUsesIDAsLabel(t *testing.T) {
	got, err := parseCommandCodeModels([]byte(commandCodeListModelsFixture))
	if err != nil {
		t.Fatalf("parseCommandCodeModels: %v", err)
	}
	byID := make(map[string]string, len(got))
	for _, m := range got {
		byID[m.ID] = m.Label
	}
	for id, wantLabel := range map[string]string{
		"deepseek/deepseek-v4-pro":        "deepseek/deepseek-v4-pro",
		"minimaxai/minimax-m3":            "minimaxai/minimax-m3",
		"stealth/space-bunny-alpha":       "stealth/space-bunny-alpha",
		"inclusionai/ling-3.1-flash:free": "inclusionai/ling-3.1-flash:free",
		"claude-sonnet-5-5":               "claude-sonnet-5-5",
	} {
		label, ok := byID[id]
		if !ok {
			t.Errorf("missing model %q; parsed %v", id, byID)
			continue
		}
		if label != wantLabel {
			t.Errorf("model %q label = %q, want the id", id, label)
		}
	}
}

// The regression this fixes: the picker offered "balances intelligence and
// cost" and similar descriptions as selectable models.
func TestParseCommandCodeModelsNeverUsesDescriptionAsLabel(t *testing.T) {
	got, err := parseCommandCodeModels([]byte(commandCodeListModelsFixture))
	if err != nil {
		t.Fatalf("parseCommandCodeModels: %v", err)
	}
	descriptions := []string{
		"hybrid-attention long-context reasoning",
		"fast hybrid-attention reasoning",
		"600B sparse-MoE agentic coding with 1M context",
		"best combo of speed & intelligence (recommended)",
		"FREE stealth model with 1M context",
	}
	for _, m := range got {
		for _, description := range descriptions {
			if m.Label == description {
				t.Errorf("model %q uses its description as the label", m.ID)
			}
		}
	}
}

func TestParseCommandCodeModelsReadsDefaultMarker(t *testing.T) {
	got, err := parseCommandCodeModels([]byte(commandCodeListModelsFixture))
	if err != nil {
		t.Fatalf("parseCommandCodeModels: %v", err)
	}
	var defaults []string
	for _, m := range got {
		if m.IsDefault {
			defaults = append(defaults, m.ID)
		}
	}
	if len(defaults) != 1 || defaults[0] != "deepseek/deepseek-v4-flash" {
		t.Fatalf("default models = %v, want [deepseek/deepseek-v4-flash]", defaults)
	}
}

// The banner and section headings must not become selectable models.
func TestParseCommandCodeModelsSkipsBannerAndSections(t *testing.T) {
	got, err := parseCommandCodeModels([]byte(commandCodeListModelsFixture))
	if err != nil {
		t.Fatalf("parseCommandCodeModels: %v", err)
	}
	if len(got) != 6 {
		t.Fatalf("parsed %d models, want 6: %#v", len(got), got)
	}
	for _, m := range got {
		switch m.ID {
		case "Available", "models", "Open", "Source", "Stealth", "Anthropic":
			t.Errorf("banner or section heading parsed as a model: %#v", m)
		}
	}
}

func TestParseCommandCodeModelsEmptyOutput(t *testing.T) {
	got, err := parseCommandCodeModels([]byte("Available models  ·  0 models\n"))
	if err != nil {
		t.Fatalf("parseCommandCodeModels: %v", err)
	}
	if len(got) != 0 {
		t.Fatalf("got %#v, want no models", got)
	}
}

func environmentContains(env []string, wanted string) bool {
	for _, item := range env {
		if item == wanted {
			return true
		}
	}
	return false
}

func TestCommandDiscoveryTimeoutAllowsSlowModelRegistries(t *testing.T) {
	if commandTimeout < 20*time.Second {
		t.Fatalf("commandTimeout = %s, want at least 20s", commandTimeout)
	}
}

func TestModelDiscoveryErrorExplainsTimeout(t *testing.T) {
	deadlineCtx, deadlineCancel := context.WithDeadline(context.Background(), time.Now().Add(-time.Second))
	defer deadlineCancel()
	err := modelDiscoveryError(deadlineCtx, "kilocode", errors.New("signal: killed"), nil)
	if !strings.Contains(err.Error(), "kilocode model discovery timed out after 20s") {
		t.Fatalf("error = %q, want clear timeout", err)
	}
}

func TestModelDiscoveryErrorExplainsWaitDelay(t *testing.T) {
	for _, cause := range []error{exec.ErrWaitDelay, fmt.Errorf("command wrapper: %w", exec.ErrWaitDelay)} {
		err := modelDiscoveryError(context.Background(), "agy", cause, []byte("\x1b[33mCLI diagnostic\x1b[0m\n"))
		for _, want := range []string{"agy", "background process", "Retry model refresh"} {
			if !strings.Contains(err.Error(), want) {
				t.Errorf("error = %q, want %q", err, want)
			}
		}
		if strings.Contains(err.Error(), exec.ErrWaitDelay.Error()) {
			t.Errorf("error = %q, want raw Go sentinel hidden", err)
		}
		if !errors.Is(err, exec.ErrWaitDelay) || !errors.Is(err, cause) {
			t.Errorf("error = %v, want original cause preserved", err)
		}
		if diagnostic := errors.Unwrap(err); diagnostic == nil || !strings.Contains(diagnostic.Error(), "CLI diagnostic") {
			t.Errorf("unwrapped error = %v, want command output retained for diagnostics", diagnostic)
		}
	}
}

func TestModelDiscoveryContextErrorsTakePrecedenceOverWaitDelay(t *testing.T) {
	deadlineCtx, deadlineCancel := context.WithDeadline(context.Background(), time.Now().Add(-time.Second))
	defer deadlineCancel()
	canceledCtx, cancel := context.WithCancel(context.Background())
	cancel()
	for _, tc := range []struct {
		ctx  context.Context
		want string
	}{
		{deadlineCtx, "agy model discovery timed out after 20s"},
		{canceledCtx, "agy model discovery canceled"},
	} {
		err := modelDiscoveryError(tc.ctx, "agy", exec.ErrWaitDelay, nil)
		if !strings.Contains(err.Error(), tc.want) {
			t.Errorf("error = %q, want %q", err, tc.want)
		}
		if tc.ctx == canceledCtx && !errors.Is(err, context.Canceled) {
			t.Errorf("error = %v, want cancellation identity preserved", err)
		}
	}
}

func TestDiscoverWaitsForShortLivedDescendant(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("fixture requires a POSIX shell")
	}
	dir := t.TempDir()
	binary := filepath.Join(dir, "fake-agy")
	// The child outlives the old 2s drain wait but exits within the new 5s wait.
	script := "#!/bin/sh\nsleep 3 &\nprintf 'gemini-3.7-flash-high  Gemini 3.7 Flash (High)\\n'\nexit 0\n"
	if err := os.WriteFile(binary, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	catalog, err := (Discoverer{}).Discover(context.Background(), ports.AgentModelDiscoveryRequest{
		AgentID: "agy", Binary: binary, WorkingDir: dir,
	})
	if err != nil {
		t.Fatalf("Discover: %v", err)
	}
	if len(catalog.Models) != 1 || catalog.Models[0].ID != "gemini-3.7-flash-high" {
		t.Fatalf("models = %#v, want the discovered model", catalog.Models)
	}
}

func TestDiscoverExplainsPipeHoldingDescendant(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("fixture requires a POSIX shell")
	}
	dir := t.TempDir()
	binary := filepath.Join(dir, "fake-agy")
	// Keep the pipe open beyond WaitDelay, then explicitly clean up the child.
	script := "#!/bin/sh\nsleep 30 &\nprintf '%s' \"$!\" > child.pid\nexit 0\n"
	if err := os.WriteFile(binary, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		data, err := os.ReadFile(filepath.Join(dir, "child.pid"))
		if err != nil {
			return
		}
		pid, err := strconv.Atoi(string(data))
		if err != nil || pid <= 0 {
			return
		}
		if child, err := os.FindProcess(pid); err == nil {
			_ = child.Kill()
		}
	})
	_, err := (Discoverer{}).Discover(context.Background(), ports.AgentModelDiscoveryRequest{
		AgentID: "agy", Binary: binary, WorkingDir: dir,
	})
	if !errors.Is(err, exec.ErrWaitDelay) {
		t.Fatalf("Discover error = %v, want preserved WaitDelay diagnostic", err)
	}
	if !strings.Contains(err.Error(), "Retry model refresh") || strings.Contains(err.Error(), exec.ErrWaitDelay.Error()) {
		t.Fatalf("Discover error = %q, want actionable warning without Go sentinel", err)
	}
}

func TestModelDiscoveryErrorSurfacesCommandOutput(t *testing.T) {
	// A live-exit failure must carry the CLI's own stderr so an "exit status 1"
	// is diagnosable; ANSI is stripped and whitespace collapsed to one line.
	err := modelDiscoveryError(context.Background(), "opencode", errors.New("exit status 1"),
		[]byte("\x1b[31mError:\x1b[0m Configuration is invalid at\n  /x/opencode.json: bad file reference\n"))
	msg := err.Error()
	if !strings.Contains(msg, "opencode model discovery: exit status 1") {
		t.Fatalf("error = %q, want wrapped exit status", err)
	}
	if !strings.Contains(msg, "Configuration is invalid at /x/opencode.json: bad file reference") {
		t.Fatalf("error = %q, want single-line command output", err)
	}
	if strings.Contains(msg, "\x1b[") {
		t.Fatalf("error = %q, want ANSI stripped", err)
	}
}

func TestOpenCodeCredentialPresenceUnlocksProvider(t *testing.T) {
	base := map[string]string{"EXISTING": "1"}
	got := withOpenCodeCredentialPresence(base, "anthropic_api_key")
	if got["ANTHROPIC_API_KEY"] != modelDiscoveryPresenceValue {
		t.Fatalf("ANTHROPIC_API_KEY = %q, want presence placeholder", got["ANTHROPIC_API_KEY"])
	}
	if got["EXISTING"] != "1" {
		t.Fatalf("existing env not preserved: %v", got)
	}
	// The caller's map must not be mutated (it may be reused/cached).
	if _, leaked := base["ANTHROPIC_API_KEY"]; leaked {
		t.Fatalf("input env was mutated: %v", base)
	}
}

func TestOpenCodeCredentialPresenceUnknownTypeIsNoop(t *testing.T) {
	base := map[string]string{"EXISTING": "1"}
	got := withOpenCodeCredentialPresence(base, "not_a_provider")
	if len(got) != 1 || got["EXISTING"] != "1" {
		t.Fatalf("unknown credential type must be a no-op, got %v", got)
	}
}

func TestModelDiscoveryErrorTailBounded(t *testing.T) {
	err := modelDiscoveryError(context.Background(), "opencode", errors.New("exit status 1"),
		[]byte(strings.Repeat("x", discoveryErrorDetailMax*3)))
	// The detail is the wrapped error plus a bounded, ellipsis-prefixed tail.
	if detail := discoveryErrorDetail([]byte(strings.Repeat("x", discoveryErrorDetailMax*3))); len([]rune(detail)) != discoveryErrorDetailMax+1 {
		t.Fatalf("detail rune length = %d, want %d", len([]rune(detail)), discoveryErrorDetailMax+1)
	}
	if !strings.Contains(err.Error(), "…") {
		t.Fatalf("error = %q, want truncation ellipsis", err)
	}
}

func TestKiroDiscoveryRunsOnlyAfterAConfirmedSignIn(t *testing.T) {
	const missingBinary = "ao-test-missing-kiro-cli"
	type outcome int
	const (
		// ranModelCommand: the model command ran (and failed on the missing binary).
		ranModelCommand outcome = iota
		// skippedSignedOut: a clear signed-out answer skipped discovery.
		skippedSignedOut
		// failedCheck: an inconclusive check is an ordinary, retried failure.
		failedCheck
		// canceled: the caller's context ended during the check.
		canceled
	)
	for _, tc := range []struct {
		name      string
		output    string
		err       error
		block     bool
		cancel    bool
		env       map[string]string
		want      outcome
		wantProbe bool
	}{
		{name: "signed out", output: `{"error":"Not logged in"}`, err: errors.New("exit status 1"), want: skippedSignedOut, wantProbe: true},
		{name: "signed out with clean exit", output: "You are not logged in", want: skippedSignedOut, wantProbe: true},
		{name: "unrecognized output with failed exit", output: "something went wrong", err: errors.New("exit status 2"), want: failedCheck, wantProbe: true},
		{name: "probe could not run", err: errors.New("exec: permission denied"), want: failedCheck, wantProbe: true},
		{name: "probe timed out", block: true, want: failedCheck, wantProbe: true},
		{name: "caller canceled", block: true, cancel: true, want: canceled, wantProbe: true},
		{name: "signed in", output: "Logged in with Google", want: ranModelCommand, wantProbe: true},
		{name: "unrecognized output with clean exit", output: `{"accountType":"BuilderId","email":"dev@example.com"}`, want: ranModelCommand, wantProbe: true},
		{name: "api key", env: map[string]string{"KIRO_API_KEY": "secret"}, want: ranModelCommand},
	} {
		t.Run(tc.name, func(t *testing.T) {
			previousProbe, previousTimeout := signInProbe, signInCheckTimeout
			t.Cleanup(func() { signInProbe, signInCheckTimeout = previousProbe, previousTimeout })
			signInCheckTimeout = 20 * time.Millisecond
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			probed := false
			signInProbe = func(probeCtx context.Context, binary string, args []string, _ string, _ map[string]string) ([]byte, error) {
				probed = true
				if binary != missingBinary || !reflect.DeepEqual(args, []string{"whoami", "--format", "json"}) {
					t.Fatalf("probe = %s %q, want the discovery binary running whoami --format json", binary, args)
				}
				if tc.cancel {
					cancel()
				}
				if tc.block {
					<-probeCtx.Done()
					return nil, probeCtx.Err()
				}
				return []byte(tc.output), tc.err
			}

			_, err := (Discoverer{}).Discover(ctx, ports.AgentModelDiscoveryRequest{AgentID: "kiro", Binary: missingBinary, Env: tc.env})
			if err == nil {
				t.Fatal("Discover succeeded against a missing binary")
			}
			if probed != tc.wantProbe {
				t.Fatalf("probed = %t, want %t", probed, tc.wantProbe)
			}
			skipped := errors.Is(err, ports.ErrAgentModelDiscoverySignInRequired)
			checkFailed := strings.Contains(err.Error(), "kiro sign-in check")
			switch tc.want {
			case ranModelCommand:
				if skipped || checkFailed {
					t.Fatalf("Discover error = %v, want the model command to run", err)
				}
			case skippedSignedOut:
				if !skipped {
					t.Fatalf("Discover error = %v, want a sign-in skip", err)
				}
			case failedCheck:
				if skipped || !checkFailed || errors.Is(err, context.Canceled) {
					t.Fatalf("Discover error = %v, want an ordinary sign-in check failure", err)
				}
			case canceled:
				if skipped || !errors.Is(err, context.Canceled) {
					t.Fatalf("Discover error = %v, want the cancellation", err)
				}
			}
		})
	}
}

func TestDiscoveryWithoutASignInCheckNeverProbes(t *testing.T) {
	previous := signInProbe
	t.Cleanup(func() { signInProbe = previous })
	signInProbe = func(context.Context, string, []string, string, map[string]string) ([]byte, error) {
		t.Fatal("sign-in probe ran for a harness without a sign-in check")
		return nil, nil
	}
	for agentID, spec := range commandSpecs {
		if spec.signIn != nil {
			continue
		}
		if _, err := (Discoverer{}).Discover(context.Background(), ports.AgentModelDiscoveryRequest{AgentID: agentID, Binary: "ao-test-missing-binary"}); errors.Is(err, ports.ErrAgentModelDiscoverySignInRequired) {
			t.Fatalf("%s discovery was skipped for sign-in", agentID)
		}
	}
}

func TestOpenCodeDiscoveryUsesStableModelsCommandForEachMajor(t *testing.T) {
	// Must be the bare `models` subcommand. `--pure` is a global flag some
	// opencode builds reject ("Unrecognized flag: --pure"), which would empty the
	// picker; the stable contract for both verified majors is `opencode models`
	// with no rejectable flag.
	for _, agentID := range []string{"opencode", "opencode-v2"} {
		spec, ok := commandSpecs[agentID]
		if !ok {
			t.Errorf("%s has no discovery command", agentID)
			continue
		}
		if len(spec.args) != 1 || spec.args[0] != "models" {
			t.Errorf("%s discovery args = %q, want [models]", agentID, spec.args)
		}
		models, err := spec.parser([]byte("anthropic/claude-sonnet-4-6\nopenai/gpt-5.4\n"))
		if err != nil || len(models) != 2 || models[0].ID != "anthropic/claude-sonnet-4-6" || models[1].ID != "openai/gpt-5.4" {
			t.Errorf("%s parsed models = %#v, %v", agentID, models, err)
		}
		base := Base(agentID)
		if !base.AllowCustom || base.CustomModelEntry != ports.CustomModelEntryDirect {
			t.Errorf("%s custom model policy = (%v, %q), want direct", agentID, base.AllowCustom, base.CustomModelEntry)
		}
	}
}

func TestMiMoCodeDiscoveryUsesNativeModelsCommand(t *testing.T) {
	spec, ok := commandSpecs["mimo-code"]
	if !ok {
		t.Fatal("mimo-code has no discovery command")
	}
	if !reflect.DeepEqual(spec.args, []string{"models"}) {
		t.Fatalf("mimo-code discovery args = %q, want [models]", spec.args)
	}
	base := Base("mimo-code")
	if !base.AllowCustom || base.CustomModelEntry != ports.CustomModelEntryDirect {
		t.Fatalf("mimo-code custom model policy = (%v, %q), want direct", base.AllowCustom, base.CustomModelEntry)
	}
}

func TestOpenInterpreterDiscoveryUsesEffectiveNativeCatalog(t *testing.T) {
	spec, ok := commandSpecs["open-interpreter"]
	if !ok || !reflect.DeepEqual(spec.args, []string{"debug", "models"}) {
		t.Fatalf("open-interpreter discovery = %#v, want debug models without --bundled", spec)
	}
	base := Base("open-interpreter")
	if base.SelectionMode != ports.ModelSelectionCatalog || !base.AllowCustom {
		t.Fatalf("open-interpreter picker policy = %#v", base)
	}
	if fallback := Manual("open-interpreter"); fallback.SelectionMode != ports.ModelSelectionText || !fallback.AllowCustom {
		t.Fatalf("open-interpreter fallback = %#v", fallback)
	}
}

func TestParseOpenInterpreterModelsKeepsVisibleModelsAndEfforts(t *testing.T) {
	output := []byte(`{"models":[
		{"slug":"gpt-6-sol","display_name":"GPT-6 Sol","visibility":"list","default_reasoning_level":"medium","supported_reasoning_levels":[{"effort":"low"},{"effort":"medium"}],"model_messages":{"instructions_template":"do not use this as a model"}},
		{"slug":"codex-auto-review","display_name":"Auto Review","visibility":"hide"},
		{"slug":"custom/provider-model","display_name":"","visibility":"list"}
	]}`)
	got, err := parseOpenInterpreterModels(output)
	if err != nil {
		t.Fatal(err)
	}
	want := []ports.AgentModelInfo{
		{ID: "gpt-6-sol", Label: "GPT-6 Sol", Efforts: []string{"low", "medium"}, DefaultEffort: "medium"},
		{ID: "custom/provider-model"},
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("models = %#v, want %#v", got, want)
	}
	if _, err := parseOpenInterpreterModels([]byte("not json")); err == nil {
		t.Fatal("malformed catalog accepted")
	}
}

func TestOpenInterpreterCatalogFingerprintTracksNativeAccount(t *testing.T) {
	root := t.TempDir()
	env := map[string]string{"INTERPRETER_HOME": root}
	request := ports.AgentModelDiscoveryRequest{AgentID: "open-interpreter", Env: env}
	first := (Discoverer{}).CatalogFingerprint(context.Background(), request)
	if err := os.WriteFile(filepath.Join(root, "auth.json"), []byte(`{"account":"one"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	second := (Discoverer{}).CatalogFingerprint(context.Background(), request)
	if first == second {
		t.Fatal("native login did not invalidate the catalog")
	}
	if err := os.WriteFile(filepath.Join(root, "auth.json"), []byte(`{"account":"two"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if second == (Discoverer{}).CatalogFingerprint(context.Background(), request) {
		t.Fatal("account change did not invalidate the catalog")
	}
}

// model_catalog_json replaces the native catalog, so editing only the file it
// names must invalidate. A relative path resolves against its config file's
// directory; a project layer may name an absolute path.
func TestOpenInterpreterCatalogFingerprintTracksReferencedModelCatalog(t *testing.T) {
	root := t.TempDir()
	workspace := t.TempDir()
	external := filepath.Join(t.TempDir(), "project-models.json")
	write := func(path, content string) {
		t.Helper()
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	write(filepath.Join(root, "config.toml"), `model_catalog_json = "models.json"`+"\n")
	write(filepath.Join(root, "models.json"), `{"models":[{"slug":"one"}]}`)
	write(filepath.Join(workspace, ".openinterpreter", "config.toml"), "model_catalog_json = "+strconv.Quote(external)+"\n")
	write(external, `{"models":[{"slug":"project-one"}]}`)
	request := ports.AgentModelDiscoveryRequest{AgentID: "open-interpreter", WorkingDir: workspace, Env: map[string]string{"INTERPRETER_HOME": root}}
	fingerprint := func() string { return (Discoverer{}).CatalogFingerprint(context.Background(), request) }

	before := fingerprint()
	write(filepath.Join(root, "models.json"), `{"models":[{"slug":"two"}]}`)
	afterUser := fingerprint()
	if afterUser == before {
		t.Fatal("editing the user-referenced model catalog did not invalidate the catalog")
	}
	write(external, `{"models":[{"slug":"project-two"}]}`)
	if fingerprint() == afterUser {
		t.Fatal("editing the project-referenced model catalog did not invalidate the catalog")
	}
}

// Native discovery reads project layers from the working directory up to the
// project root and expands "~/" in model_catalog_json against the home
// directory, so both must reach the fingerprint.
func TestOpenInterpreterCatalogFingerprintTracksAncestorLayerAndHomePath(t *testing.T) {
	root := t.TempDir()
	repo := t.TempDir()
	home := t.TempDir()
	workingDir := filepath.Join(repo, "src", "pkg")
	for _, dir := range []string{filepath.Join(repo, ".git"), workingDir, filepath.Join(repo, ".openinterpreter")} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	write := func(path, content string) {
		t.Helper()
		if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	write(filepath.Join(repo, ".git", "HEAD"), "ref: refs/heads/main\n")
	write(filepath.Join(repo, ".openinterpreter", "config.toml"), `model_catalog_json = "~/home-models.json"`+"\n")
	write(filepath.Join(home, "home-models.json"), `{"models":[{"slug":"one"}]}`)
	request := ports.AgentModelDiscoveryRequest{AgentID: "open-interpreter", WorkingDir: workingDir, Env: map[string]string{
		"INTERPRETER_HOME": root, "HOME": home, "USERPROFILE": home,
	}}
	fingerprint := func() string { return (Discoverer{}).CatalogFingerprint(context.Background(), request) }

	before := fingerprint()
	write(filepath.Join(home, "home-models.json"), `{"models":[{"slug":"two"}]}`)
	if fingerprint() == before {
		t.Fatal("editing a home-relative catalog named by an ancestor project layer did not invalidate the catalog")
	}
}

// project_root_markers in the user layer replaces the default ".git", so an
// ancestor holding a configured marker supplies a project layer, and an empty
// list limits discovery to the working directory.
func TestOpenInterpreterCatalogFingerprintUsesConfiguredRootMarkers(t *testing.T) {
	root := t.TempDir()
	repo := t.TempDir()
	workingDir := filepath.Join(repo, "src")
	for _, dir := range []string{workingDir, filepath.Join(repo, ".openinterpreter")} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	write := func(path, content string) {
		t.Helper()
		if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	previous := openInterpreterSystemConfig
	openInterpreterSystemConfig = func() string { return filepath.Join(t.TempDir(), "absent.toml") }
	t.Cleanup(func() { openInterpreterSystemConfig = previous })
	write(filepath.Join(repo, ".project"), "")
	write(filepath.Join(repo, ".openinterpreter", "config.toml"), `model_catalog_json = "models.json"`+"\n")
	write(filepath.Join(repo, ".openinterpreter", "models.json"), `{"models":[{"slug":"one"}]}`)
	request := ports.AgentModelDiscoveryRequest{AgentID: "open-interpreter", WorkingDir: workingDir, Env: map[string]string{"INTERPRETER_HOME": root}}
	fingerprint := func() string { return (Discoverer{}).CatalogFingerprint(context.Background(), request) }

	write(filepath.Join(root, "config.toml"), `project_root_markers = [".project"]`+"\n")
	before := fingerprint()
	write(filepath.Join(repo, ".openinterpreter", "models.json"), `{"models":[{"slug":"two"}]}`)
	if fingerprint() == before {
		t.Fatal("a catalog named by the configured-marker root's layer did not invalidate the catalog")
	}
	if got := openInterpreterProjectConfigs(workingDir, []string{}); len(got) != 1 || got[0] != filepath.Join(workingDir, ".openinterpreter", "config.toml") {
		t.Fatalf("empty root markers = %v; want only the working directory layer", got)
	}
}

// The system layer selects the provider when the user layer names none and can
// name a model_catalog_json file, so both are discovery inputs.
func TestOpenInterpreterCatalogFingerprintTracksSystemLayer(t *testing.T) {
	root := t.TempDir()
	systemDir := t.TempDir()
	system := filepath.Join(systemDir, "config.toml")
	previous := openInterpreterSystemConfig
	openInterpreterSystemConfig = func() string { return system }
	t.Cleanup(func() { openInterpreterSystemConfig = previous })
	write := func(path, content string) {
		t.Helper()
		if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	write(system, `model_provider = "anthropic"`+"\n")
	request := ports.AgentModelDiscoveryRequest{AgentID: "open-interpreter", Env: map[string]string{"INTERPRETER_HOME": root}}
	fingerprint := func() string { return (Discoverer{}).CatalogFingerprint(context.Background(), request) }

	anthropic := fingerprint()
	write(system, `model_provider = "openai"`+"\n"+`model_catalog_json = "models.json"`+"\n")
	write(filepath.Join(systemDir, "models.json"), `{"models":[{"slug":"one"}]}`)
	withCatalog := fingerprint()
	if withCatalog == anthropic {
		t.Fatal("changing the system provider did not invalidate the catalog")
	}
	write(filepath.Join(systemDir, "models.json"), `{"models":[{"slug":"two"}]}`)
	if fingerprint() == withCatalog {
		t.Fatal("editing the catalog named by the system layer did not invalidate the catalog")
	}
}

func TestParseMiMoModelsAcceptsInlineDetails(t *testing.T) {
	got, err := parseMiMoModels([]byte("mimo/mimo-auto — window 1M, compacts at 900K\nxiaomi/mimo-v2.5 — window 1.05M\n"))
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 2 || got[0].ID != "mimo/mimo-auto" || got[1].ID != "xiaomi/mimo-v2.5" || got[0].Provider != "mimo" || got[1].Provider != "xiaomi" {
		t.Fatalf("models = %#v", got)
	}
}

func TestAiderUsesDocumentedDiscoveryCommand(t *testing.T) {
	spec := commandSpecs["aider"]
	want := []string{"--no-check-update", "--no-git", "--no-gitignore", "--no-analytics", "--list-models", "."}
	if strings.Join(spec.args, "\x00") != strings.Join(want, "\x00") {
		t.Fatalf("aider discovery args = %q, want %q", spec.args, want)
	}
}

func TestCodewhaleResolvedModelMarksCatalogDefault(t *testing.T) {
	models := []ports.AgentModelInfo{
		{ID: "deepseek-chat", Label: "DeepSeek Chat"},
		{ID: "deepseek-flash", Label: "DeepSeek Flash"},
	}
	got := applyCodewhaleResolvedModel(models, []byte(
		"requested: deepseek-flash\nresolved: deepseek-flash\nprovider: deepseek\nused_fallback: false\n"))
	if len(got) != 2 {
		t.Fatalf("models len = %d, want 2", len(got))
	}
	if !got[1].IsDefault || got[0].IsDefault {
		t.Fatalf("default flags = [%v, %v], want [false, true]", got[0].IsDefault, got[1].IsDefault)
	}
}

func TestCodewhaleResolvedModelOutsideCatalogIsAppended(t *testing.T) {
	models := []ports.AgentModelInfo{{ID: "deepseek-chat", Label: "DeepSeek Chat"}}
	got := applyCodewhaleResolvedModel(models, []byte(
		"requested: deepseek-v4-pro\nresolved: deepseek-v4-pro\nprovider: deepseek\n"))
	if len(got) != 2 {
		t.Fatalf("models len = %d, want the resolved model appended", len(got))
	}
	appended := got[1]
	if appended.ID != "deepseek-v4-pro" || !appended.IsDefault || appended.Provider != "deepseek" {
		t.Fatalf("appended entry = %+v, want deepseek-v4-pro default from deepseek", appended)
	}
	if got[0].IsDefault {
		t.Fatal("the unmatched catalog entry must not be marked default")
	}
}

func TestCodewhaleResolveFailureLeavesCatalogUnchanged(t *testing.T) {
	models := []ports.AgentModelInfo{{ID: "deepseek-chat", Label: "DeepSeek Chat"}}
	for name, output := range map[string][]byte{
		"empty":       nil,
		"unparseable": []byte("provider: deepseek\nmodel: none\n"),
	} {
		t.Run(name, func(t *testing.T) {
			got := applyCodewhaleResolvedModel(models, output)
			if len(got) != 1 || got[0].IsDefault {
				t.Fatalf("catalog changed on %s: %+v", name, got)
			}
		})
	}
}

func TestOMPAndHelpBackedAgentsUseDocumentedDiscoveryCommands(t *testing.T) {
	tests := []struct {
		agent string
		want  []string
	}{
		{agent: "omp", want: []string{"models", "--json"}},
		{agent: "codewhale", want: []string{"models", "--json"}},
		{agent: "droid", want: []string{"exec", "--help"}},
		{agent: "crush", want: []string{"models"}},
		{agent: "fx", want: []string{"models", "--json"}},
		{agent: "command-code", want: []string{"--list-models"}},
	}
	for _, tc := range tests {
		t.Run(tc.agent, func(t *testing.T) {
			spec, ok := commandSpecs[tc.agent]
			if !ok {
				t.Fatalf("%s has no discovery command", tc.agent)
			}
			if !reflect.DeepEqual(spec.args, tc.want) {
				t.Fatalf("%s discovery args = %q, want %q", tc.agent, spec.args, tc.want)
			}
			if spec.parser == nil {
				t.Fatalf("%s discovery parser is nil", tc.agent)
			}
		})
	}
}

func TestParseFXModelsUsesOnlyIDsAndPreservesThem(t *testing.T) {
	got, err := parseFXModels([]byte(`{
		"ids": ["anthropic/claude-sonnet-4-6", "openai/gpt-5.6-sol-high"],
		"models": [{"id": "must-not-be-used"}]
	}`))
	if err != nil {
		t.Fatal(err)
	}
	want := []ports.AgentModelInfo{
		{ID: "anthropic/claude-sonnet-4-6", Label: "anthropic/claude-sonnet-4-6"},
		{ID: "openai/gpt-5.6-sol-high", Label: "openai/gpt-5.6-sol-high"},
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("models = %#v, want %#v", got, want)
	}
}

func TestParseFXModelsPreservesEveryNonEmptyIDExactly(t *testing.T) {
	got, err := parseFXModels([]byte(`{"ids":["  padded/model  ","","   ","plain"]}`))
	if err != nil {
		t.Fatal(err)
	}
	want := []ports.AgentModelInfo{
		{ID: "  padded/model  ", Label: "  padded/model  "},
		{ID: "   ", Label: "   "},
		{ID: "plain", Label: "plain"},
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("models = %#v, want exact non-empty IDs %#v", got, want)
	}
}

func TestParseFXModelsRejectsMalformedJSON(t *testing.T) {
	if _, err := parseFXModels([]byte(`{"ids":`)); err == nil {
		t.Fatal("parseFXModels error = nil, want malformed JSON error")
	}
}

func TestBaseClassifiesStaticTextAndModeAgents(t *testing.T) {
	tests := []struct {
		agent string
		mode  ports.ModelSelectionMode
		count int
	}{
		{agent: "claude-code", mode: ports.ModelSelectionCatalog},
		{agent: "codex", mode: ports.ModelSelectionCatalog},
		{agent: "amp", mode: ports.ModelSelectionModeList, count: 4},
		{agent: "muse", mode: ports.ModelSelectionCatalog},
		{agent: "aider", mode: ports.ModelSelectionCatalog},
		{agent: "autohand", mode: ports.ModelSelectionCatalog},
		{agent: "kimchi", mode: ports.ModelSelectionCatalog},
		{agent: "prime-agent", mode: ports.ModelSelectionCatalog},
		{agent: "qwen", mode: ports.ModelSelectionCatalog},
		{agent: "copilot", mode: ports.ModelSelectionCatalog},
		{agent: "droid", mode: ports.ModelSelectionCatalog},
		{agent: "continue", mode: ports.ModelSelectionCatalog},
		{agent: "crush", mode: ports.ModelSelectionCatalog},
		{agent: "omp", mode: ports.ModelSelectionCatalog},
	}
	for _, tc := range tests {
		t.Run(tc.agent, func(t *testing.T) {
			got := Base(tc.agent)
			if got.SelectionMode != tc.mode || len(got.Models) != tc.count {
				t.Fatalf("Base(%q) = %#v", tc.agent, got)
			}
		})
	}
}

// Muse's models are account-scoped and change between releases (Ember and
// Wonder replaced the Spark line), so they come from `muse acp` session/new.
func TestMuseDiscoveryUsesACPModelOptions(t *testing.T) {
	discoverer := Discoverer{ACPOptions: map[string]ACPOptionListFunc{"muse": func(context.Context, ports.AgentModelDiscoveryRequest) ([]ports.ChatConfigOption, error) {
		return []ports.ChatConfigOption{
			{
				ID: "mode", Name: "Mode", Category: "mode", Type: ports.ChatConfigOptionSelect,
				Choices: []ports.ChatConfigOptionChoice{{Value: "allowAll", Name: "Allow all"}},
			},
			{
				ID: "model", Name: "Model", Category: "model", Type: ports.ChatConfigOptionSelect,
				Current: ports.ChatConfigOptionValue{Select: "muse-ember-1.1"},
				Choices: []ports.ChatConfigOptionChoice{
					{Value: "muse-wonder-1.0", Name: "muse-wonder-1.0"},
					{Value: "muse-ember-1.1", Name: "muse-ember-1.1"},
					{Value: "muse-spark-1.3", Name: "muse-spark-1.3"},
				},
			},
		}, nil
	}}}
	got, err := discoverer.Discover(context.Background(), ports.AgentModelDiscoveryRequest{AgentID: "muse", Binary: "muse"})
	if err != nil {
		t.Fatal(err)
	}
	want := []ports.AgentModelInfo{
		{ID: "muse-ember-1.1", Label: "muse-ember-1.1", IsDefault: true},
		{ID: "muse-spark-1.3", Label: "muse-spark-1.3"},
		{ID: "muse-wonder-1.0", Label: "muse-wonder-1.0"},
	}
	if !reflect.DeepEqual(got.Models, want) || got.Source != "acp" {
		t.Fatalf("catalog = %#v, want models %#v from ACP", got, want)
	}
	if got.CustomModelEntry != ports.CustomModelEntryDirect || !got.AllowCustom {
		t.Fatalf("customModelEntry = %q, allowCustom = %v; want direct entry kept for models the account does not list", got.CustomModelEntry, got.AllowCustom)
	}
}

func TestCopilotDiscoveryOffersOnlyWhatTheSessionOffers(t *testing.T) {
	home := t.TempDir()
	env := map[string]string{"COPILOT_HOME": home, "COPILOT_MODEL": ""}
	discover := func(options ...ports.ChatConfigOption) (ports.AgentModelCatalog, error) {
		return Discoverer{ACPOptions: map[string]ACPOptionListFunc{"copilot": func(context.Context, ports.AgentModelDiscoveryRequest) ([]ports.ChatConfigOption, error) {
			return options, nil
		}}}.Discover(context.Background(), ports.AgentModelDiscoveryRequest{AgentID: "copilot", Binary: "/missing/copilot", WorkingDir: t.TempDir(), Env: env})
	}
	allowAll := ports.ChatConfigOption{ID: "allow_all", Category: "permissions", Type: ports.ChatConfigOptionSelect}
	model := ports.ChatConfigOption{
		ID: "model", Category: "model", Type: ports.ChatConfigOptionSelect,
		Current: ports.ChatConfigOptionValue{Select: "claude-sonnet-5.5"},
		Choices: []ports.ChatConfigOptionChoice{{Value: "auto", Name: "Auto"}, {Value: "claude-sonnet-5.5", Name: "Claude Sonnet 5.5"}},
	}

	if got, err := discover(allowAll); err != nil || got.Models == nil || len(got.Models) != 0 {
		t.Fatalf("session without a model option: models = %#v, err = %v; want an empty list and no error", got.Models, err)
	}

	for _, tc := range []struct{ configured, wantDefault string }{
		{"", "claude-sonnet-5.5"},
		{"auto", "auto"},
		{"claude-opus-5.5", "claude-sonnet-5.5"},
	} {
		settings, err := json.Marshal(map[string]string{"model": tc.configured})
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(home, "settings.json"), settings, 0o600); err != nil {
			t.Fatal(err)
		}
		got, err := discover(allowAll, model)
		if err != nil {
			t.Fatal(err)
		}
		if len(got.Models) != 2 || got.Models[0].ID != tc.wantDefault || !got.Models[0].IsDefault || got.Models[1].IsDefault {
			t.Fatalf("configured %q: models = %#v, want the two offered models with default %q", tc.configured, got.Models, tc.wantDefault)
		}
	}
}

func TestCatalogFingerprintTracksTheCopilotLogin(t *testing.T) {
	home := t.TempDir()
	env := map[string]string{"COPILOT_HOME": home}
	for _, name := range []string{"COPILOT_GITHUB_TOKEN", "GH_TOKEN", "GITHUB_TOKEN", "COPILOT_PROVIDER_BASE_URL", "COPILOT_MODEL"} {
		t.Setenv(name, "")
	}
	ghDir := t.TempDir()
	t.Setenv("GH_CONFIG_DIR", ghDir)
	workDir := t.TempDir()
	fingerprint := func(config string) string {
		t.Helper()
		if err := os.WriteFile(filepath.Join(home, "config.json"), []byte(config), 0o600); err != nil {
			t.Fatal(err)
		}
		return CatalogFingerprint(context.Background(), "copilot", "", workDir, env)
	}
	first := fingerprint("// managed\n" + `{"lastLoggedInUser":{"login":"a"},"loggedInUsers":[{"login":"a"},{"login":"b"}]}`)
	if got := fingerprint(`{"lastLoggedInUser":{"login":"a"},"loggedInUsers":[{"login":"a"},{"login":"b"}],"firstLaunchAt":"x"}`); got != first {
		t.Fatal("an unrelated Copilot config change invalidated the catalog")
	}
	second := fingerprint(`{"lastLoggedInUser":{"login":"b"},"loggedInUsers":[{"login":"a"},{"login":"b"}]}`)
	if second == first {
		t.Fatal("switching Copilot accounts did not change the catalog fingerprint")
	}
	if err := os.WriteFile(filepath.Join(ghDir, "hosts.yml"), []byte("github.com:\n    user: a\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	ghLogin := CatalogFingerprint(context.Background(), "copilot", "", workDir, env)
	if ghLogin == second {
		t.Fatal("switching the GitHub CLI login did not change the catalog fingerprint")
	}
	env["GH_TOKEN"] = "token"
	if got := CatalogFingerprint(context.Background(), "copilot", "", workDir, env); got == ghLogin {
		t.Fatal("setting GH_TOKEN did not change the catalog fingerprint")
	}
}

func TestMemcodeReturnsNativePickerLabelsWithoutStartingAgent(t *testing.T) {
	got, err := (Discoverer{}).Discover(context.Background(), ports.AgentModelDiscoveryRequest{
		AgentID: "memcode",
		Binary:  "/missing/memcode",
	})
	if err != nil {
		t.Fatal(err)
	}
	if got.Source != "official-catalog" || got.AllowCustom || len(got.Models) != 16 {
		t.Fatalf("memcode catalog = %#v", got)
	}
	byID := map[string]string{}
	for _, model := range got.Models {
		byID[model.ID] = model.Label
	}
	for id, label := range map[string]string{"opus": "Opus 5.5", "sonnet": "Sonnet 5", "glm-5p3-flash": "GLM-5.3 Flash"} {
		if byID[id] != label {
			t.Fatalf("memcode catalog model %q = %q, want %q", id, byID[id], label)
		}
	}
}

func TestFreebuffReturnsPickerModelsWithEffortLaddersWithoutStartingAgent(t *testing.T) {
	got, err := (Discoverer{}).Discover(context.Background(), ports.AgentModelDiscoveryRequest{
		AgentID: "freebuff",
		Binary:  "/missing/freebuff",
	})
	if err != nil {
		t.Fatal(err)
	}
	if got.Source != "official-catalog" || got.AllowCustom || len(got.Models) != 12 {
		t.Fatalf("freebuff catalog = %#v", got)
	}
	if got.Models[0].ID != "mimo/mimo-v2.5" || !got.Models[0].IsDefault || len(got.Models[0].Efforts) != 0 {
		t.Fatalf("freebuff default model = %#v", got.Models[0])
	}
	for _, model := range got.Models {
		if model.ID != "deepseek/deepseek-v4-flash" {
			continue
		}
		if !reflect.DeepEqual(model.Efforts, []string{"low", "high", "max"}) || model.DefaultEffort != "high" {
			t.Fatalf("deepseek efforts = %#v", model)
		}
		return
	}
	t.Fatal("freebuff catalog lacks DeepSeek V4.1 Flash")
}

func TestUnrealCatalogShowsEffectiveModelAndAllowsOverride(t *testing.T) {
	t.Setenv("UNREAL_HARNESS_LLM_PROVIDER", "openai-codex")
	t.Setenv("UNREAL_HARNESS_LLM_MODEL", "gpt-6-sol")
	request := ports.AgentModelDiscoveryRequest{AgentID: "unreal-agent"}
	got, err := (Discoverer{}).Discover(context.Background(), request)
	if err != nil {
		t.Fatal(err)
	}
	if !got.AllowCustom || got.CustomModelEntry != ports.CustomModelEntryDirect ||
		len(got.Models) != 1 || got.Models[0].ID != "gpt-6-sol" || !got.Models[0].IsDefault {
		t.Fatalf("Unreal catalog = %#v", got)
	}
	before := (Discoverer{}).CatalogFingerprint(context.Background(), request)
	request.Env = map[string]string{"UNREAL_HARNESS_LLM_MODEL": "custom-model"}
	got, err = (Discoverer{}).Discover(context.Background(), request)
	if err != nil {
		t.Fatal(err)
	}
	if len(got.Models) != 1 || got.Models[0].ID != "custom-model" || !got.Models[0].IsDefault {
		t.Fatalf("project override catalog = %#v", got)
	}
	if before == (Discoverer{}).CatalogFingerprint(context.Background(), request) {
		t.Fatal("Unreal model override did not invalidate catalog")
	}
}

func TestClaudeWithoutDiscoveryDoesNotInventModels(t *testing.T) {
	request := claudeRequest(t)
	request.Binary = "/missing/claude"
	request.Env["ANTHROPIC_MODEL"] = "claude-opus-4-5-20251101"
	got, err := (Discoverer{}).Discover(context.Background(), request)
	if err == nil {
		t.Fatal("missing provider discovery was reported as success")
	}
	if len(got.Models) != 0 || !got.AllowCustom {
		t.Fatalf("catalog = %#v, want no invented choices with manual entry allowed", got)
	}
}

func TestCustomModelEntryPolicy(t *testing.T) {
	tests := []struct {
		agent         string
		wantEntryMode string
		wantSelection ports.ModelSelectionMode
	}{
		{agent: "claude-code", wantEntryMode: "direct", wantSelection: ports.ModelSelectionCatalog},
		{agent: "codex", wantEntryMode: "direct", wantSelection: ports.ModelSelectionCatalog},
		{agent: "opencode", wantEntryMode: "direct", wantSelection: ports.ModelSelectionCatalog},
		{agent: "grok", wantEntryMode: "direct", wantSelection: ports.ModelSelectionCatalog},
		{agent: "cursor", wantEntryMode: "direct", wantSelection: ports.ModelSelectionCatalog},
		{agent: "qwen", wantEntryMode: "direct", wantSelection: ports.ModelSelectionCatalog},
		{agent: "copilot", wantEntryMode: "none", wantSelection: ports.ModelSelectionCatalog},
		{agent: "kimi", wantEntryMode: "direct", wantSelection: ports.ModelSelectionCatalog},
		{agent: "muse", wantEntryMode: "direct", wantSelection: ports.ModelSelectionCatalog},
		{agent: "droid", wantEntryMode: "none", wantSelection: ports.ModelSelectionCatalog},
		{agent: "amp", wantEntryMode: "none", wantSelection: ports.ModelSelectionModeList},
		{agent: "agy", wantEntryMode: "none", wantSelection: ports.ModelSelectionCatalog},
		{agent: "crush", wantEntryMode: "none", wantSelection: ports.ModelSelectionCatalog},
		{agent: "aider", wantEntryMode: "direct", wantSelection: ports.ModelSelectionCatalog},
		{agent: "goose", wantEntryMode: "direct", wantSelection: ports.ModelSelectionCatalog},
		{agent: "auggie", wantEntryMode: "none", wantSelection: ports.ModelSelectionCatalog},
		{agent: "continue", wantEntryMode: "configured", wantSelection: ports.ModelSelectionCatalog},
		{agent: "devin", wantEntryMode: "direct", wantSelection: ports.ModelSelectionCatalog},
		{agent: "omp", wantEntryMode: "none", wantSelection: ports.ModelSelectionCatalog},
		{agent: "cline", wantEntryMode: "configured", wantSelection: ports.ModelSelectionCatalog},
		{agent: "kiro", wantEntryMode: "none", wantSelection: ports.ModelSelectionCatalog},
		{agent: "kilocode", wantEntryMode: "configured", wantSelection: ports.ModelSelectionCatalog},
		{agent: "vibe", wantEntryMode: "configured", wantSelection: ports.ModelSelectionCatalog},
		{agent: "pi", wantEntryMode: "configured", wantSelection: ports.ModelSelectionCatalog},
		{agent: "kimchi", wantEntryMode: "configured", wantSelection: ports.ModelSelectionCatalog},
		{agent: "prime-agent", wantEntryMode: "configured", wantSelection: ports.ModelSelectionCatalog},
		{agent: "autohand", wantEntryMode: "direct", wantSelection: ports.ModelSelectionCatalog},
		{agent: "fx", wantEntryMode: "direct", wantSelection: ports.ModelSelectionCatalog},
		{agent: "hermes", wantEntryMode: "direct", wantSelection: ports.ModelSelectionCatalog},
	}

	for _, tc := range tests {
		t.Run(tc.agent, func(t *testing.T) {
			got := Base(tc.agent)
			encoded, err := json.Marshal(got)
			if err != nil {
				t.Fatal(err)
			}
			var wire map[string]any
			if err := json.Unmarshal(encoded, &wire); err != nil {
				t.Fatal(err)
			}
			if wire["customModelEntry"] != tc.wantEntryMode {
				t.Fatalf("Base(%q) customModelEntry = %#v, want %q", tc.agent, wire["customModelEntry"], tc.wantEntryMode)
			}
			if got.AllowCustom != (tc.wantEntryMode == "direct") {
				t.Fatalf("Base(%q) allowCustom = %v, want %v", tc.agent, got.AllowCustom, tc.wantEntryMode == "direct")
			}
			if got.SelectionMode != tc.wantSelection {
				t.Fatalf("Base(%q) selectionMode = %q, want %q", tc.agent, got.SelectionMode, tc.wantSelection)
			}
		})
	}
}

func TestPrimeAgentDiscoveryUsesDocumentedModelCommand(t *testing.T) {
	spec := commandSpecs["prime-agent"]
	want := []string{"model", "list"}
	if !reflect.DeepEqual(spec.args, want) {
		t.Fatalf("prime-agent discovery args = %q, want %q", spec.args, want)
	}
	if spec.parser == nil {
		t.Fatal("prime-agent parser is nil")
	}
}

func TestParsePrimeAgentModelsBuildsProviderQualifiedIDs(t *testing.T) {
	got, err := parsePiModels([]byte(`provider   model                 context  max-out  thinking  images
anthropic  claude-opus-4-8       200K     64K      yes       yes
openai     gpt-5.6-sol           400K     128K     yes       yes
`))
	if err != nil {
		t.Fatal(err)
	}
	want := []ports.AgentModelInfo{
		{ID: "anthropic/claude-opus-4-8", Label: "claude-opus-4-8", Provider: "anthropic", ContextWindow: 200_000},
		{ID: "openai/gpt-5.6-sol", Label: "gpt-5.6-sol", Provider: "openai", ContextWindow: 400_000},
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("models = %#v, want %#v", got, want)
	}
}

func TestBaseDynamicCatalogsContainNoAOOwnedModelIDs(t *testing.T) {
	for _, agentID := range []string{"claude-code", "codex"} {
		t.Run(agentID, func(t *testing.T) {
			got := Base(agentID)
			if got.SelectionMode != ports.ModelSelectionCatalog || !got.AllowCustom || got.Source != "cli" {
				t.Fatalf("Base(%q) = %#v", agentID, got)
			}
			if len(got.Models) != 0 {
				t.Fatalf("Base(%q) models = %#v, want no AO-owned model IDs", agentID, got.Models)
			}
		})
	}
}

func TestCodexDiscoveryUsesStructuredProviderCatalog(t *testing.T) {
	discoverer := Discoverer{CodexModels: func(context.Context, ports.AgentModelDiscoveryRequest) ([]ports.ChatModel, error) {
		return []ports.ChatModel{
			{ID: "gpt-current", DisplayName: "GPT Current", Default: true},
			{ID: "gpt-other", DisplayName: "GPT Other"},
		}, nil
	}}
	got, err := discoverer.Discover(context.Background(), ports.AgentModelDiscoveryRequest{AgentID: "codex", Binary: "/bin/codex"})
	if err != nil {
		t.Fatal(err)
	}
	want := []ports.AgentModelInfo{
		{ID: "gpt-current", Label: "GPT Current", IsDefault: true},
		{ID: "gpt-other", Label: "GPT Other"},
	}
	if !reflect.DeepEqual(got.Models, want) || got.Source != "cli" {
		t.Fatalf("catalog = %#v, want models %#v", got, want)
	}
}

func TestCodexDiscoveryListsNewestModelsFirst(t *testing.T) {
	discoverer := Discoverer{CodexModels: func(context.Context, ports.AgentModelDiscoveryRequest) ([]ports.ChatModel, error) {
		return []ports.ChatModel{
			{ID: "gpt-5.2", DisplayName: "GPT-5.2", Default: true},
			{ID: "legacy", DisplayName: "Legacy"},
			{ID: "sol-5", DisplayName: "Sol 5"},
			{ID: "sol-6-astra", DisplayName: "Sol 6 Astra"},
			{ID: "gpt-5.10", DisplayName: "GPT-5.10"},
			{ID: "sol-6", DisplayName: "Sol 6"},
		}, nil
	}}
	got, err := discoverer.Discover(context.Background(), ports.AgentModelDiscoveryRequest{AgentID: "codex", Binary: "/bin/codex"})
	if err != nil {
		t.Fatal(err)
	}
	var ids []string
	for _, item := range got.Models {
		ids = append(ids, item.ID)
	}
	want := []string{"sol-6", "sol-6-astra", "gpt-5.10", "gpt-5.2", "sol-5", "legacy"}
	if !reflect.DeepEqual(ids, want) {
		t.Fatalf("model order = %v, want %v", ids, want)
	}
}

func TestClineDiscoveryUsesACPModelOptions(t *testing.T) {
	discoverer := Discoverer{ACPOptions: map[string]ACPOptionListFunc{"cline": func(context.Context, ports.AgentModelDiscoveryRequest) ([]ports.ChatConfigOption, error) {
		return []ports.ChatConfigOption{
			{
				ID: "model", Name: "Model", Category: "model", Type: ports.ChatConfigOptionSelect,
				Current: ports.ChatConfigOptionValue{Select: "anthropic/claude-sonnet-4-6"},
				Choices: []ports.ChatConfigOptionChoice{
					{Value: "anthropic/claude-sonnet-4-6", Name: "Claude Sonnet 4.6", Group: "anthropic", GroupName: "Anthropic"},
					{Value: "openai/gpt-5.4", Name: "GPT-5.4", Group: "openai", GroupName: "OpenAI"},
				},
			},
			{ID: "mode", Name: "Mode", Category: "mode", Type: ports.ChatConfigOptionSelect},
		}, nil
	}}}
	got, err := discoverer.Discover(context.Background(), ports.AgentModelDiscoveryRequest{AgentID: "cline", Binary: "/bin/cline"})
	if err != nil {
		t.Fatal(err)
	}
	// ACP groups name the model vendors; the shared catalog identifies Cline
	// as the serving connection while preserving native IDs and the default.
	want := []ports.AgentModelInfo{
		{ID: "anthropic/claude-sonnet-4-6", Label: "Claude Sonnet 4.6", Provider: "cline", IsDefault: true},
		{ID: "openai/gpt-5.4", Label: "GPT-5.4", Provider: "cline"},
	}
	if !reflect.DeepEqual(got.Models, want) || got.Source != "acp" {
		t.Fatalf("catalog = %#v, want models %#v from ACP", got, want)
	}
}

func TestDevinDiscoveryUsesACPModelOptions(t *testing.T) {
	discoverer := Discoverer{ACPOptions: map[string]ACPOptionListFunc{"devin": func(context.Context, ports.AgentModelDiscoveryRequest) ([]ports.ChatConfigOption, error) {
		return []ports.ChatConfigOption{
			{
				ID: "permissionMode", Name: "Permission Mode", Type: ports.ChatConfigOptionSelect,
				Choices: []ports.ChatConfigOptionChoice{{Value: "accept-edits", Name: "Code"}},
			},
			{
				ID: "model", Name: "Model", Category: "model", Type: ports.ChatConfigOptionSelect,
				Current: ports.ChatConfigOptionValue{Select: "swe-1-6-slow"},
				Choices: []ports.ChatConfigOptionChoice{
					{Value: "swe-1-6-slow", Name: "SWE-1.6 Slow"},
					{Value: "claude-sonnet-4-6", Name: "Claude Sonnet 4.6"},
				},
			},
		}, nil
	}}}
	got, err := discoverer.Discover(context.Background(), ports.AgentModelDiscoveryRequest{AgentID: "devin", Binary: "devin"})
	if err != nil {
		t.Fatal(err)
	}
	want := []ports.AgentModelInfo{
		{ID: "swe-1-6-slow", Label: "SWE-1.6 Slow", IsDefault: true},
		{ID: "claude-sonnet-4-6", Label: "Claude Sonnet 4.6"},
	}
	if !reflect.DeepEqual(got.Models, want) || got.Source != "acp" {
		t.Fatalf("catalog = %#v, want models %#v from ACP", got, want)
	}
	if got.SelectionMode != ports.ModelSelectionCatalog || got.CustomModelEntry != ports.CustomModelEntryDirect {
		t.Fatalf("selectionMode = %q, customModelEntry = %q; want a catalog that still accepts direct entry", got.SelectionMode, got.CustomModelEntry)
	}
}

// TestACPOptionCatalogKeepsTheSelectedModelsEfforts guards the OpenCode 2 task
// setup: session/new advertises the effort levels of the current model beside
// the model list, and dropping them hides the reasoning control until the chat
// has started.
func TestACPOptionCatalogKeepsTheSelectedModelsEfforts(t *testing.T) {
	list := func(context.Context, ports.AgentModelDiscoveryRequest) ([]ports.ChatConfigOption, error) {
		return []ports.ChatConfigOption{
			{
				ID: "model", Name: "Model", Category: "model", Type: ports.ChatConfigOptionSelect,
				Current: ports.ChatConfigOptionValue{Select: "anthropic/claude-sonnet-4-6"},
				Choices: []ports.ChatConfigOptionChoice{
					{Value: "anthropic/claude-sonnet-4-6", Name: "Claude Sonnet 4.6", Group: "anthropic"},
					{Value: "openai/gpt-5.4", Name: "GPT-5.4", Group: "openai"},
				},
			},
			{
				ID: "effort", Name: "Effort", Category: "thought_level", Type: ports.ChatConfigOptionSelect,
				Current: ports.ChatConfigOptionValue{Select: "high"},
				Choices: []ports.ChatConfigOptionChoice{
					{Value: "default", Name: "Default"},
					{Value: "low", Name: "Low"},
					{Value: "low", Name: "Low (duplicate)"},
					{Value: "high", Name: "High"},
				},
			},
		}, nil
	}
	got, err := discoverACPOptionCatalog(context.Background(), ports.AgentModelDiscoveryRequest{AgentID: "opencode-v2"}, list)
	if err != nil {
		t.Fatal(err)
	}
	want := []ports.AgentModelInfo{
		{ID: "anthropic/claude-sonnet-4-6", Label: "Claude Sonnet 4.6", Provider: "anthropic", IsDefault: true, Efforts: []string{"low", "high"}, DefaultEffort: "high"},
		{ID: "openai/gpt-5.4", Label: "GPT-5.4", Provider: "openai"},
	}
	if !reflect.DeepEqual(got.Models, want) {
		t.Fatalf("models = %#v, want %#v", got.Models, want)
	}
}

func TestProbeModelEffortsReadsTheSelectedNonDefaultModelsLevels(t *testing.T) {
	var probed string
	discoverer := Discoverer{ACPModelEffortProbes: map[string]ACPModelEffortProbeFunc{
		"opencode-v2": func(_ context.Context, request ports.AgentModelDiscoveryRequest) ([]ports.ChatConfigOption, error) {
			probed = request.Model
			return []ports.ChatConfigOption{
				{
					ID: "model", Name: "Model", Category: "model", Type: ports.ChatConfigOptionSelect,
					Current: ports.ChatConfigOptionValue{Select: "opencode-go/deepseek-v4.1-flash"},
					Choices: []ports.ChatConfigOptionChoice{
						{Value: "opencode-go/muse-ember-1.1", Name: "Muse Ember 1.1"},
						{Value: "opencode-go/deepseek-v4.1-flash", Name: "DeepSeek V4.1 Flash"},
					},
				},
				{
					ID: "effort", Name: "Effort", Category: "thought_level", Type: ports.ChatConfigOptionSelect,
					Current: ports.ChatConfigOptionValue{Select: "high"},
					Choices: []ports.ChatConfigOptionChoice{
						{Value: "default", Name: "Default"},
						{Value: "low", Name: "Low"},
						{Value: "high", Name: "High"},
						{Value: "max", Name: "Max"},
					},
				},
			}, nil
		},
	}}
	got, err := discoverer.ProbeModelEfforts(context.Background(), ports.AgentModelDiscoveryRequest{
		AgentID: "opencode-v2", Model: "opencode-go/deepseek-v4.1-flash",
	})
	if err != nil {
		t.Fatal(err)
	}
	if probed != "opencode-go/deepseek-v4.1-flash" {
		t.Fatalf("probed model = %q, want the selected non-default model", probed)
	}
	if !reflect.DeepEqual(got.Efforts, []string{"low", "high", "max"}) || got.DefaultEffort != "high" {
		t.Fatalf("efforts = %v, default = %q; want [low high max] and high", got.Efforts, got.DefaultEffort)
	}
}

func TestProbeModelEffortsUnavailableForUnsupportedHarness(t *testing.T) {
	discoverer := Discoverer{}
	for _, request := range []ports.AgentModelDiscoveryRequest{
		{AgentID: "codex", Model: "gpt-5"},
		{AgentID: "opencode-v2", Model: "opencode-go/deepseek-v4.1-flash", CredentialType: "anthropic_api_key"},
	} {
		_, err := discoverer.ProbeModelEfforts(context.Background(), request)
		if !errors.Is(err, ports.ErrModelEffortProbeUnavailable) {
			t.Fatalf("%s effort probe error = %v, want ErrModelEffortProbeUnavailable", request.AgentID, err)
		}
	}
}

// Only harnesses whose ACP driver sends Effort may advertise levels. Docker
// Agent rejects any effort and Hermes, Cline and Devin drop it, so a picker
// there would offer a choice the launch refuses or ignores.
func TestACPOptionCatalogAdvertisesEffortsOnlyWhereTheyApply(t *testing.T) {
	list := func(context.Context, ports.AgentModelDiscoveryRequest) ([]ports.ChatConfigOption, error) {
		return []ports.ChatConfigOption{
			{
				ID: "model", Name: "Model", Category: "model", Type: ports.ChatConfigOptionSelect,
				Current: ports.ChatConfigOptionValue{Select: "selected-model"},
				Choices: []ports.ChatConfigOptionChoice{{Value: "selected-model", Name: "Selected"}},
			},
			{
				ID: "effort", Name: "Effort", Category: "thought_level", Type: ports.ChatConfigOptionSelect,
				Current: ports.ChatConfigOptionValue{Select: "high"},
				Choices: []ports.ChatConfigOptionChoice{{Value: "low"}, {Value: "high"}},
			},
		}, nil
	}
	for _, tc := range []struct {
		agentID    string
		advertised bool
	}{
		{agentID: "opencode", advertised: true},
		{agentID: "opencode-v2", advertised: true},
		{agentID: "docker-agent"},
		{agentID: "devin"},
		{agentID: "hermes"},
		{agentID: "cline"},
	} {
		t.Run(tc.agentID, func(t *testing.T) {
			got, err := discoverACPOptionCatalog(context.Background(), ports.AgentModelDiscoveryRequest{AgentID: tc.agentID}, list)
			if err != nil {
				t.Fatal(err)
			}
			for _, model := range got.Models {
				if advertised := len(model.Efforts) > 0 || model.DefaultEffort != ""; advertised != tc.advertised {
					t.Fatalf("model %q efforts = %v, default = %q; advertised = %t, want %t",
						model.ID, model.Efforts, model.DefaultEffort, advertised, tc.advertised)
				}
			}
		})
	}
}

// A fresh OpenCode session reports its effort as "default", the provider's own
// choice rather than a level. The levels stay offered and DefaultEffort stays
// empty, so AO's fallback policy picks the level the picker shows.
func TestACPOptionCatalogKeepsLevelsWhenTheCurrentEffortIsDefault(t *testing.T) {
	list := func(context.Context, ports.AgentModelDiscoveryRequest) ([]ports.ChatConfigOption, error) {
		return []ports.ChatConfigOption{
			{
				ID: "model", Name: "Model", Category: "model", Type: ports.ChatConfigOptionSelect,
				Current: ports.ChatConfigOptionValue{Select: "anthropic/claude-sonnet-4-6"},
				Choices: []ports.ChatConfigOptionChoice{{Value: "anthropic/claude-sonnet-4-6", Name: "Claude Sonnet 4.6"}},
			},
			{
				ID: "effort", Name: "Effort", Category: "thought_level", Type: ports.ChatConfigOptionSelect,
				Current: ports.ChatConfigOptionValue{Select: "default"},
				Choices: []ports.ChatConfigOptionChoice{
					{Value: "default", Name: "Default"},
					{Value: "low", Name: "Low"},
					{Value: "high", Name: "High"},
				},
			},
		}, nil
	}
	got, err := discoverACPOptionCatalog(context.Background(), ports.AgentModelDiscoveryRequest{AgentID: "opencode"}, list)
	if err != nil {
		t.Fatal(err)
	}
	want := []ports.AgentModelInfo{
		{ID: "anthropic/claude-sonnet-4-6", Label: "Claude Sonnet 4.6", Provider: "anthropic", IsDefault: true, Efforts: []string{"low", "high"}},
	}
	if !reflect.DeepEqual(got.Models, want) {
		t.Fatalf("models = %#v, want %#v", got.Models, want)
	}
}

// A session advertises one effort option for the selected model. A second one
// must not append its choices or replace the default.
func TestACPOptionCatalogReadsOnlyTheFirstEffortOption(t *testing.T) {
	list := func(context.Context, ports.AgentModelDiscoveryRequest) ([]ports.ChatConfigOption, error) {
		return []ports.ChatConfigOption{
			{
				ID: "model", Name: "Model", Category: "model", Type: ports.ChatConfigOptionSelect,
				Current: ports.ChatConfigOptionValue{Select: "anthropic/claude-sonnet-4-6"},
				Choices: []ports.ChatConfigOptionChoice{{Value: "anthropic/claude-sonnet-4-6", Name: "Claude Sonnet 4.6"}},
			},
			{
				ID: "effort", Name: "Effort", Category: "thought_level", Type: ports.ChatConfigOptionSelect,
				Current: ports.ChatConfigOptionValue{Select: "high"},
				Choices: []ports.ChatConfigOptionChoice{{Value: "low"}, {Value: "high"}},
			},
			{
				ID: "second-effort", Name: "Other effort", Category: "thought_level", Type: ports.ChatConfigOptionSelect,
				Current: ports.ChatConfigOptionValue{Select: "max"},
				Choices: []ports.ChatConfigOptionChoice{{Value: "max"}},
			},
		}, nil
	}
	got, err := discoverACPOptionCatalog(context.Background(), ports.AgentModelDiscoveryRequest{AgentID: "opencode-v2"}, list)
	if err != nil {
		t.Fatal(err)
	}
	if len(got.Models) != 1 {
		t.Fatalf("models = %#v, want one", got.Models)
	}
	if model := got.Models[0]; !reflect.DeepEqual(model.Efforts, []string{"low", "high"}) || model.DefaultEffort != "high" {
		t.Fatalf("efforts = %v, default = %q; want [low high] and high", model.Efforts, model.DefaultEffort)
	}
}

func TestParseIDLinesAcceptsOnlyWholeModelIDs(t *testing.T) {
	got := parseIDLines([]byte("\x1b[32mModels\x1b[0m\nanthropic/claude-sonnet\nopenai/gpt-5.4\nTip: use --model <id>\nopenai/gpt-5.4 duplicate\n"))
	if len(got) != 2 || got[0].ID != "anthropic/claude-sonnet" || got[1].ID != "openai/gpt-5.4" {
		t.Fatalf("models = %#v", got)
	}
}

func TestParseAgyModelsUsesFirstColumnAsModelID(t *testing.T) {
	got, err := parseAgyModels([]byte(`gemini-3.7-flash-high  Gemini 3.7 Flash (High)
claude-sonnet-4-6  Claude Sonnet 4.6 (Thinking)
gpt-oss-120b-medium  GPT-OSS 120B (Medium)
`))
	if err != nil {
		t.Fatal(err)
	}
	want := []ports.AgentModelInfo{
		{ID: "claude-sonnet-4-6", Label: "Claude Sonnet 4.6 (Thinking)"},
		{ID: "gemini-3.7-flash-high", Label: "Gemini 3.7 Flash (High)"},
		{ID: "gpt-oss-120b-medium", Label: "GPT-OSS 120B (Medium)"},
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("models = %#v, want %#v", got, want)
	}
}

func TestDiscoverAgyModelsPassesGeminiDirFlag(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("fixture requires a POSIX shell")
	}
	dir := t.TempDir()
	binary := filepath.Join(dir, "fake-agy")
	script := `#!/bin/sh
if [ "$1" = "--gemini_dir=/accounts/pro" ] && [ "$2" = "models" ]; then
  printf 'gemini-4-neon-high  Gemini 4 Neon (High)\n'
  printf 'gemini-4-carbon-high  Gemini 4 Carbon (High)\n'
  printf 'gemini-pro-orchestrator-neon  Orchestrator (Neon)\n'
  exit 0
fi
if [ "$1" = "models" ]; then
  printf 'gemini-4-hydrogen-high  Gemini 4 Hydrogen (High)\n'
  exit 0
fi
echo "unexpected args: $*" >&2
exit 2
`
	if err := os.WriteFile(binary, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}

	t.Setenv("GEMINI_HOME", "/accounts/pro")
	fromProcessEnv, err := (Discoverer{}).Discover(context.Background(), ports.AgentModelDiscoveryRequest{
		AgentID: "agy", Binary: binary, WorkingDir: dir,
	})
	if err != nil {
		t.Fatalf("Discover with process GEMINI_HOME: %v", err)
	}
	if len(fromProcessEnv.Models) != 3 {
		t.Fatalf("process GEMINI_HOME models = %#v, want 3 models", fromProcessEnv.Models)
	}

	t.Setenv("GEMINI_HOME", "")
	fromRequestEnv, err := (Discoverer{}).Discover(context.Background(), ports.AgentModelDiscoveryRequest{
		AgentID: "agy", Binary: binary, WorkingDir: dir, Env: map[string]string{"GEMINI_HOME": "/accounts/pro"},
	})
	if err != nil {
		t.Fatalf("Discover with request GEMINI_HOME: %v", err)
	}
	if len(fromRequestEnv.Models) != 3 {
		t.Fatalf("request GEMINI_HOME models = %#v, want 3 models", fromRequestEnv.Models)
	}

	t.Setenv("GEMINI_HOME", "/accounts/pro")
	clearedEnv, err := (Discoverer{}).Discover(context.Background(), ports.AgentModelDiscoveryRequest{
		AgentID: "agy", Binary: binary, WorkingDir: dir, Env: map[string]string{"GEMINI_HOME": ""},
	})
	if err != nil {
		t.Fatalf("Discover with cleared GEMINI_HOME: %v", err)
	}
	if len(clearedEnv.Models) != 1 || clearedEnv.Models[0].ID != "gemini-4-hydrogen-high" {
		t.Fatalf("cleared GEMINI_HOME models = %#v, want default single model", clearedEnv.Models)
	}

	fpDefault := CatalogFingerprint(context.Background(), "agy", binary, dir, map[string]string{"GEMINI_HOME": ""})
	fpPro := CatalogFingerprint(context.Background(), "agy", binary, dir, map[string]string{"GEMINI_HOME": "/accounts/pro"})
	fpOther := CatalogFingerprint(context.Background(), "agy", binary, dir, map[string]string{"GEMINI_HOME": "/accounts/other"})
	if fpDefault == fpPro || fpPro == fpOther || fpDefault == fpOther {
		t.Fatalf("fingerprints did not distinguish GEMINI_HOME: default=%q pro=%q other=%q", fpDefault, fpPro, fpOther)
	}
}

// Command Code's `--list-models` prints `<id>  <description>`, where the
// trailing text is marketing copy rather than a display name. This replaced an
// earlier fixture that assumed `anthropic/claude-opus-4-1  Claude Opus 4.1`;
// the real v1.74.0 output emits bare ids and descriptions, which is why the
// picker was offering "balances intelligence and cost" as a model.
func TestCommandCodeCatalogParsesTabularModelList(t *testing.T) {
	got, err := commandSpecs["command-code"].parser([]byte(`Available models  ·  3 models

Anthropic

claude-sonnet-5-5   best combo of speed & intelligence (recommended)
claude-opus-5-5    most intelligent Opus for agents and coding

OpenAI

gpt-6.1-sol        near-Astra performance for complex work at a lower cost

Pass the full id, or just the short name after the last "/":
cmd --model openai/gpt-5.4

Docs:  https://commandcode.ai/docs/models
`))
	if err != nil {
		t.Fatal(err)
	}
	want := []ports.AgentModelInfo{
		{ID: "claude-opus-5-5", Label: "claude-opus-5-5", Provider: "anthropic"},
		{ID: "claude-sonnet-5-5", Label: "claude-sonnet-5-5", Provider: "anthropic"},
		{ID: "gpt-6.1-sol", Label: "gpt-6.1-sol", Provider: "openai"},
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("models = %#v, want %#v", got, want)
	}
}

func TestParseGrokModelsIgnoresAuthAndDefaultStatus(t *testing.T) {
	got, err := parseGrokModels([]byte(`You are not authenticated.

Default model: grok-4.5

Available models:
  * grok-4.5 (default)
`))
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 1 || got[0].ID != "grok-4.5" || !got[0].IsDefault {
		t.Fatalf("models = %#v", got)
	}
}

func TestParseCursorModelsStopsBeforeTip(t *testing.T) {
	got, err := parseCursorModels([]byte(`Available models

auto - Auto (default)
gpt-5.6-sol-high - GPT-5.6 Sol 1M High

Tip: use --model <id> to switch.
`))
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 2 || got[0].ID != "auto" || got[0].Label != "Auto" || !got[0].IsDefault {
		t.Fatalf("models = %#v", got)
	}
	if got[1].ID != "gpt-5.6-sol-high" || got[1].Label != "GPT-5.6 Sol 1M High" {
		t.Fatalf("models = %#v", got)
	}
}

func TestKimchiDiscoveryUsesListModelsFlag(t *testing.T) {
	spec := commandSpecs["kimchi"]
	if len(spec.args) != 1 || spec.args[0] != "--list-models" {
		t.Fatalf("kimchi discovery args = %q, want [--list-models]", spec.args)
	}
	if spec.parser == nil {
		t.Fatalf("kimchi parser is nil")
	}
}

func TestParseKimchiModelsBuildsProviderQualifiedIDs(t *testing.T) {
	got, err := parsePiModels([]byte(`provider              model                 context  max-out  thinking  images
kimchi-dev            deepseek-v4-flash     1.0M     1.0M     yes       no
kimchi-dev            glm-5.2-fp8           1.0M     1.0M     yes       no
kimchi-dev/anthropic  claude-sonnet-5       1M       128K     yes       yes
kimchi-dev/anthropic  claude-opus-4-8       1M       128K     yes       yes
`))
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 4 {
		t.Fatalf("models = %#v, want 4", got)
	}
	want := map[string]bool{
		"kimchi-dev/deepseek-v4-flash":         true,
		"kimchi-dev/glm-5.2-fp8":               true,
		"kimchi-dev/anthropic/claude-sonnet-5": true,
		"kimchi-dev/anthropic/claude-opus-4-8": true,
	}
	for _, m := range got {
		delete(want, m.ID)
		if m.Provider == "" {
			t.Fatalf("model %q has empty Provider", m.ID)
		}
	}
	if len(want) != 0 {
		t.Fatalf("models = %#v, missing %#v", got, want)
	}
}

func TestParsePiModelsBuildsProviderQualifiedIDs(t *testing.T) {
	got, err := parsePiModels([]byte(`provider   model                       context  max-out  thinking  images
anthropic  claude-sonnet-4-6           1M       64K      yes       yes
openai     gpt-5.5                     272K     128K     yes       yes
`))
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 2 || got[0].ID != "anthropic/claude-sonnet-4-6" || got[1].ID != "openai/gpt-5.5" {
		t.Fatalf("models = %#v", got)
	}
}

func TestParsePiModelsSkipsKimchiNotices(t *testing.T) {
	got, err := parsePiModels([]byte(`[model-roles] Warning: explorer model "kimchi-dev/deepseek-v4-flash" is not available.
provider    model                context  max-out  thinking  images
kimchi-dev  deepseek-v4.1-flash  1.0M     512K     yes       yes
`))
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 1 || got[0].ID != "kimchi-dev/deepseek-v4.1-flash" {
		t.Fatalf("models = %#v", got)
	}
}

func TestParseJSONModelsFindsNestedModels(t *testing.T) {
	got, err := parseJSONModels([]byte(`{"providers":[{"id":"anthropic","models":[{"modelId":"claude-sonnet","displayName":"Claude Sonnet","isDefault":true}]}]}`))
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 1 {
		t.Fatalf("models = %#v", got)
	}
	var found bool
	for _, model := range got {
		if model.ID == "claude-sonnet" && model.Label == "Claude Sonnet" && model.IsDefault {
			found = true
		}
	}
	if !found {
		t.Fatalf("models = %#v, want nested claude-sonnet", got)
	}
}

func TestParseOMPModelsUsesSelectorAsLaunchID(t *testing.T) {
	got, err := parseJSONModels([]byte(`{"models":[{"provider":"anthropic","id":"claude-opus-5","selector":"anthropic/claude-opus-5","name":"Claude Opus 5"}]}`))
	if err != nil {
		t.Fatal(err)
	}
	want := []ports.AgentModelInfo{{ID: "anthropic/claude-opus-5", Label: "Claude Opus 5", Provider: "anthropic"}}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("models = %#v, want %#v", got, want)
	}
}

func TestParseDroidHelpModels(t *testing.T) {
	got, err := parseDroidHelpModels([]byte("Available Models:\n  auto                    Auto Model\n  claude-opus-5           Opus 5 (default)\n  gpt-5.6-sol             GPT-5.6 Sol\n\nTool Controls:\n  --list-tools            List tools\n"))
	if err != nil {
		t.Fatal(err)
	}
	want := []ports.AgentModelInfo{
		{ID: "claude-opus-5", Label: "Opus 5", IsDefault: true},
		{ID: "auto", Label: "Auto Model"},
		{ID: "gpt-5.6-sol", Label: "GPT-5.6 Sol"},
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("models = %#v, want %#v", got, want)
	}
}

func TestParseJSONModelsUsesModelMapKeysAsSelectableIDs(t *testing.T) {
	got, err := parseJSONModels([]byte(`{
		"models": {
			"kimi-code/kimi-for-coding": {
				"provider": "managed:kimi-code",
				"model": "kimi-for-coding",
				"displayName": "K2.7 Coding"
			}
		}
	}`))
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 1 || got[0].ID != "kimi-code/kimi-for-coding" || got[0].Label != "K2.7 Coding" || got[0].Provider != "managed:kimi-code" {
		t.Fatalf("models = %#v, want provider-qualified Kimi config alias", got)
	}
}

func TestParseJSONModelsWalksGroupedModelsMaps(t *testing.T) {
	got, err := parseJSONModels([]byte(`{
		"models": {
			"available": [{"modelId": "claude-sonnet", "displayName": "Claude Sonnet"}]
		}
	}`))
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 1 || got[0].ID != "claude-sonnet" || got[0].Label != "Claude Sonnet" {
		t.Fatalf("models = %#v, want recursively discovered claude-sonnet", got)
	}
}

func TestParseJSONModelsWalksProviderGroupsWithNestedModels(t *testing.T) {
	got, err := parseJSONModels([]byte(`{
		"models": {
			"anthropic": {
				"provider": "anthropic",
				"models": [{"modelId": "claude-sonnet", "displayName": "Claude Sonnet"}]
			}
		}
	}`))
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 1 || got[0].ID != "claude-sonnet" || got[0].Label != "Claude Sonnet" {
		t.Fatalf("models = %#v, want nested claude-sonnet without provider-group alias", got)
	}
}

func TestParseJSONModelsSupportsKiroAndDevinFields(t *testing.T) {
	got, err := parseJSONModels([]byte(`{
		"models": [{"model_name": "Auto", "model_id": "auto"}],
		"families": [{
			"slug": "claude-opus-5",
			"family_label": "Claude Opus 5",
			"variants": [{"model_uid": "claude-opus-5-high", "label": "Claude Opus 5 High"}]
		}]
	}`))
	if err != nil {
		t.Fatal(err)
	}
	want := map[string]bool{
		"auto":               true,
		"claude-opus-5":      true,
		"claude-opus-5-high": true,
	}
	for _, item := range got {
		delete(want, item.ID)
	}
	if len(want) != 0 {
		t.Fatalf("models = %#v, missing %#v", got, want)
	}
}

func writeClaudeSettings(t *testing.T, dir, model string) {
	t.Helper()
	settingsDir := filepath.Join(dir, ".claude")
	if err := os.MkdirAll(settingsDir, 0o755); err != nil {
		t.Fatal(err)
	}
	body := "{}"
	if model != "" {
		body = `{"model": "` + model + `"}`
	}
	if err := os.WriteFile(filepath.Join(settingsDir, "settings.json"), []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
}

func TestCatalogFingerprintTracksTheConfiguredClaudeCodeModel(t *testing.T) {
	claudeRequest(t)
	t.Setenv("ANTHROPIC_MODEL", "")
	dir := t.TempDir()
	writeClaudeSettings(t, dir, "opus")

	first := CatalogFingerprint(context.Background(), "claude-code", "", dir, nil)
	if first == "" {
		t.Fatal("fingerprint is empty for a configured model")
	}
	writeClaudeSettings(t, dir, "haiku")
	second := CatalogFingerprint(context.Background(), "claude-code", "", dir, nil)
	if second == first {
		t.Fatalf("fingerprint unchanged (%q) after the configured model changed", second)
	}
}

func TestCatalogFingerprintTracksClaudeProviderInputs(t *testing.T) {
	claudeRequest(t)
	dir := t.TempDir()
	writeClaudeSettings(t, dir, "opus")
	base := map[string]string{
		"CLAUDE_CODE_USE_BEDROCK":     "1",
		"ANTHROPIC_BASE_URL":          "https://gateway.example",
		"AWS_REGION":                  "us-east-1",
		"ANTHROPIC_VERTEX_PROJECT_ID": "project-a",
		"ANTHROPIC_FOUNDRY_RESOURCE":  "resource-a",
		"ANTHROPIC_API_KEY":           "secret-a",
	}
	first := CatalogFingerprint(context.Background(), "claude-code", "", dir, base)
	if strings.Contains(first, "secret-a") {
		t.Fatal("catalog fingerprint exposed a raw credential")
	}
	changes := map[string]string{
		"CLAUDE_CODE_USE_BEDROCK":     "",
		"CLAUDE_CODE_USE_FOUNDRY":     "1",
		"ANTHROPIC_BASE_URL":          "https://other.example",
		"AWS_REGION":                  "eu-west-1",
		"ANTHROPIC_VERTEX_PROJECT_ID": "project-b",
		"ANTHROPIC_FOUNDRY_RESOURCE":  "resource-b",
		"ANTHROPIC_API_KEY":           "secret-b",
	}
	for key, value := range changes {
		t.Run(key, func(t *testing.T) {
			changed := make(map[string]string, len(base))
			for name, current := range base {
				changed[name] = current
			}
			changed[key] = value
			if got := CatalogFingerprint(context.Background(), "claude-code", "", dir, changed); got == first {
				t.Fatalf("fingerprint unchanged after %s changed", key)
			}
		})
	}
}

func TestClaudeCatalogFingerprintIncludesProviderIdentity(t *testing.T) {
	request := claudeRequest(t)
	identity := "firstParty\x00account-a"
	discoverer := Discoverer{ClaudeFingerprint: func(context.Context, ports.AgentModelDiscoveryRequest) string {
		return identity
	}}
	first := discoverer.CatalogFingerprint(context.Background(), request)
	identity = "firstParty\x00account-b"
	if got := discoverer.CatalogFingerprint(context.Background(), request); got == first {
		t.Fatal("fingerprint unchanged after provider account identity changed")
	}
	identity = "gateway\x00account-b"
	if got := discoverer.CatalogFingerprint(context.Background(), request); got == first {
		t.Fatal("fingerprint unchanged after CLI provider changed")
	}
}

func TestCatalogFingerprintTracksClaudeProviderSettings(t *testing.T) {
	claudeRequest(t)
	dir := t.TempDir()
	settingsPath := filepath.Join(dir, ".claude", "settings.json")
	writeClaudeSettings(t, dir, "opus")
	if err := os.WriteFile(settingsPath, []byte(`{"model":"opus","env":{"ANTHROPIC_BASE_URL":"https://gateway-a.example"}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	first := CatalogFingerprint(context.Background(), "claude-code", "", dir, nil)
	if err := os.WriteFile(settingsPath, []byte(`{"model":"opus","env":{"ANTHROPIC_BASE_URL":"https://gateway-b.example"}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if got := CatalogFingerprint(context.Background(), "claude-code", "", dir, nil); got == first {
		t.Fatal("fingerprint unchanged after Claude provider settings changed")
	}
}

func TestClaudeCatalogDefaultUsesResolvedSettingsEnvironment(t *testing.T) {
	request := claudeRequest(t)
	configDir := t.TempDir()
	request.Env["CLAUDE_CONFIG_DIR"] = configDir
	if err := os.WriteFile(filepath.Join(configDir, "settings.json"), []byte(`{"model":"top-level-model","env":{"ANTHROPIC_MODEL":"kimi-k2"}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("ANTHROPIC_MODEL", "daemon-model")
	catalog, err := discoverClaudeCatalog(context.Background(), request, func(context.Context, ports.AgentModelDiscoveryRequest) ([]ports.AgentModelInfo, error) {
		return []ports.AgentModelInfo{{ID: "kimi-k2", Label: "Kimi K2"}}, nil
	})
	if err != nil {
		t.Fatal(err)
	}
	for _, item := range catalog.Models {
		if item.IsDefault {
			if item.ID != "kimi-k2" {
				t.Fatalf("default = %q, want settings env model", item.ID)
			}
			return
		}
	}
	t.Fatal("configured gateway model is not the default")
}

func TestClaudeCatalogFingerprintUsesOnlyResolvedSettings(t *testing.T) {
	request := claudeRequest(t)
	configDir := t.TempDir()
	request.Env["CLAUDE_CONFIG_DIR"] = configDir
	request.Env["ANTHROPIC_API_KEY"] = "explicit-key"
	path := filepath.Join(configDir, "settings.json")
	write := func(body string) {
		t.Helper()
		if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	fingerprint := func() string { return (Discoverer{}).CatalogFingerprint(context.Background(), request) }
	write(`{"env":{"ANTHROPIC_API_KEY":"shadowed-key-a","SECRET":"unrelated-a","ANTHROPIC_DEFAULT_OPUS_MODEL":"glm-4"}}`)
	first := fingerprint()
	write(`{"env":{"ANTHROPIC_API_KEY":"shadowed-key-b","SECRET":"unrelated-b","ANTHROPIC_DEFAULT_OPUS_MODEL":"glm-4"}}`)
	if got := fingerprint(); got != first {
		t.Fatal("shadowed or unapproved settings changed the fingerprint")
	}
	write(`{"env":{"ANTHROPIC_API_KEY":"shadowed-key-b","SECRET":"unrelated-b","ANTHROPIC_DEFAULT_OPUS_MODEL":"glm-5"}}`)
	if got := fingerprint(); got == first {
		t.Fatal("effective configured alias did not change the fingerprint")
	}
}

func TestCatalogFingerprintKeepsTheExecutableOnlyValueForConfiglessAgents(t *testing.T) {
	dir := t.TempDir()
	writeClaudeSettings(t, dir, "opus")
	// codex reads no configuration, so its fingerprint must stay byte-identical
	// to the executable fingerprint earlier daemons cached under.
	got := CatalogFingerprint(context.Background(), "codex", "codex", dir, nil)
	if want := BinaryVersion(context.Background(), "codex"); got != want {
		t.Fatalf("fingerprint = %q, want the executable fingerprint %q", got, want)
	}
}

func TestTauCatalogFingerprintTracksProjectHome(t *testing.T) {
	// An inherited TAU_HOME would override both HOME values below.
	t.Setenv("TAU_HOME", "")
	homeA := t.TempDir()
	homeB := t.TempDir()
	for home, provider := range map[string]string{homeA: "provider-a", homeB: "provider-b"} {
		tauHome := filepath.Join(home, ".tau")
		if err := os.MkdirAll(tauHome, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(tauHome, "providers.json"), []byte(provider), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	env := func(home string) map[string]string {
		return map[string]string{"HOME": home, "USERPROFILE": home}
	}

	first := CatalogFingerprint(context.Background(), "tau", "", "", env(homeA))
	if second := CatalogFingerprint(context.Background(), "tau", "", "", env(homeB)); second == first {
		t.Fatalf("fingerprint unchanged (%q) across project home overrides", second)
	}
}

// TestACPOnlyHarnessReportsDiscoveryFailure guards the difference between the
// ACP harnesses. Cline keeps configured provider selections, so an ACP
// failure falls back to those. DeepSeek Harness and Devin have no second
// source, and the generic path answers with an empty catalog and no error —
// which the caller stores as a successful discovery, parking the picker until
// the next calendar day and skipping the retry ladder. The error has to
// survive instead.
func TestACPOnlyHarnessReportsDiscoveryFailure(t *testing.T) {
	boom := errors.New("workspace path must be absolute")
	for _, agentID := range []string{"copilot", "deepseek-harness", "devin", "muse"} {
		t.Run(agentID, func(t *testing.T) {
			discoverer := Discoverer{ACPOptions: map[string]ACPOptionListFunc{
				agentID: func(context.Context, ports.AgentModelDiscoveryRequest) ([]ports.ChatConfigOption, error) {
					return nil, boom
				},
			}}
			_, err := discoverer.Discover(context.Background(), ports.AgentModelDiscoveryRequest{
				AgentID: agentID, Binary: "/bin/agent",
			})
			if err == nil {
				t.Fatal("an ACP-only harness swallowed its discovery failure; the caller will cache an empty catalog as success")
			}
			if !errors.Is(err, boom) {
				t.Fatalf("err = %v, want it to wrap %v", err, boom)
			}
		})
	}
}

// TestCatalogFingerprintTracksTheDeepSeekProfile pins the invalidation the ACP
// catalog depends on: the models come from a live `dsh --profile acp` session,
// so a profile edit — a model route changed in the web setup flow — must not
// leave the day's cached choices in place.
func TestCatalogFingerprintTracksTheDeepSeekProfile(t *testing.T) {
	home := t.TempDir()
	profile := filepath.Join(home, "profiles", "acp")
	if err := os.MkdirAll(profile, 0o755); err != nil {
		t.Fatal(err)
	}
	manifest := filepath.Join(profile, "cordis.patch.yml")
	if err := os.WriteFile(manifest, []byte("llm:\n  route: deepseek-v4-flash\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	env := map[string]string{"DSH_HOME": home}

	first := CatalogFingerprint(context.Background(), "deepseek-harness", "", "", env)
	if first == "" {
		t.Fatal("fingerprint is empty for a present profile")
	}
	if err := os.WriteFile(manifest, []byte("llm:\n  route: deepseek-v4-pro\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if second := CatalogFingerprint(context.Background(), "deepseek-harness", "", "", env); second == first {
		t.Fatalf("fingerprint unchanged (%q) after the profile's model route changed", second)
	}
}

func TestParseAiderModelsGroupsByLiteLLMProvider(t *testing.T) {
	got, err := parseAiderModels([]byte("Models which match \".\":\n- openrouter/anthropic/claude-3.5-sonnet\n- gemini/gemini-2.5-pro\n- anthropic.claude-3-5-haiku-20241022-v1:0\n- us.amazon.nova-pro-v1:0\n- gpt-4o\n"))
	if err != nil {
		t.Fatal(err)
	}
	want := map[string][2]string{
		"openrouter/anthropic/claude-3.5-sonnet":   {"openrouter", "anthropic/claude-3.5-sonnet"},
		"gemini/gemini-2.5-pro":                    {"gemini", "gemini-2.5-pro"},
		"anthropic.claude-3-5-haiku-20241022-v1:0": {"bedrock", "anthropic.claude-3-5-haiku-20241022-v1:0"},
		"us.amazon.nova-pro-v1:0":                  {"bedrock", "us.amazon.nova-pro-v1:0"},
		"gpt-4o":                                   {"", "gpt-4o"},
	}
	if len(got) != len(want) {
		t.Fatalf("models = %+v", got)
	}
	for _, model := range got {
		expected, ok := want[model.ID]
		if !ok || model.Provider != expected[0] || model.Label != expected[1] {
			t.Fatalf("model %q = provider %q label %q, want %v", model.ID, model.Provider, model.Label, expected)
		}
	}
}

func TestMemcodeCatalogFingerprintInvalidatesFormerEmptyCatalog(t *testing.T) {
	got := CatalogFingerprint(context.Background(), "memcode", "", "", nil)
	if got == BinaryVersion(context.Background(), "") {
		t.Fatal("Memcode catalog fingerprint matches the old executable-only cache key")
	}
}

func TestModelDiscoveryErrorNamesACrashedCLIsError(t *testing.T) {
	// As cursor-agent prints a missing module.
	output := "node:internal/modules/cjs/loader:1228\n  throw err;\n  ^\n\nError: Cannot find module 'tree-sitter'\n" +
		"Require stack:\n- /opt/cursor-agent/index.js\n    at Module._resolveFilename (node:internal/modules/cjs/loader:1225:15)\n" +
		"    at Module.require (node:internal/modules/cjs/loader:1311:19)\n"
	if detail := discoveryErrorDetail([]byte(output)); detail != "Error: Cannot find module 'tree-sitter'" {
		t.Fatalf("detail = %q, want the error line", detail)
	}
}

// Fireworks model IDs are resource names. A model of the shared "fireworks"
// account is labelled with its own name; another account's deployment keeps the
// account, so it does not read as the shared one. The ID, which selects the
// model, is unchanged. Other nested names carry a vendor that is part of the
// name, so they stay as they are.
func TestParseProviderIDLinesLabelsAccountModelResourcePaths(t *testing.T) {
	t.Parallel()
	models, err := parseProviderIDLines([]byte(strings.Join([]string{
		"fireworks/accounts/fireworks/models/deepseek-v4-pro",
		"fireworks/accounts/myteam/models/deepseek-v4-pro",
		"openrouter/anthropic/claude-sonnet",
		"openai/gpt-5",
	}, "\n")))
	if err != nil {
		t.Fatalf("parseProviderIDLines() error = %v", err)
	}
	got := map[string]string{}
	for _, model := range models {
		got[model.ID] = model.Provider + " | " + model.Label
	}
	want := map[string]string{
		"fireworks/accounts/fireworks/models/deepseek-v4-pro": "fireworks | deepseek-v4-pro",
		"fireworks/accounts/myteam/models/deepseek-v4-pro":    "fireworks | myteam/deepseek-v4-pro",
		"openrouter/anthropic/claude-sonnet":                  "openrouter | anthropic/claude-sonnet",
		"openai/gpt-5":                                        "openai | gpt-5",
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("labels = %v, want %v", got, want)
	}
}

// A cached catalog keeps its old labels until its fingerprint changes, so every
// agent whose list goes through splitProviderID needs a schema version.
func TestResourcePathLabelsInvalidateCachedCatalogs(t *testing.T) {
	t.Parallel()
	for _, agentID := range []string{"aider", "crush", "kilocode", "mimo-code", "opencode", "opencode-v2"} {
		if catalogSchemaVersions[agentID] == "" {
			t.Errorf("%s has no catalog schema version; cached labels would never refresh", agentID)
		}
	}
}

// normalize reads a label of "default" as the default-model marker. A resource
// path whose model happens to be named "default" is a real model, so it keeps
// its path as the label and is not marked as the default.
func TestResourcePathModelNamedDefaultIsNotTheDefaultMarker(t *testing.T) {
	t.Parallel()
	models, err := parseMiMoModels([]byte("fireworks/accounts/fireworks/models/default — Custom deployment"))
	if err != nil {
		t.Fatalf("parseMiMoModels() error = %v", err)
	}
	if len(models) != 1 {
		t.Fatalf("models = %+v, want one", models)
	}
	if got := models[0]; got.Label != "accounts/fireworks/models/default" || got.IsDefault {
		t.Fatalf("model = %+v, want the path as its label and not the default", got)
	}
}

func writeFakeModelCLI(t *testing.T, name, stdout, stderr string, exitCode int) string {
	t.Helper()
	dir := t.TempDir()
	var stdoutPath, stderrPath string
	if stdout != "" {
		stdoutPath = filepath.Join(dir, "stdout.txt")
		if err := os.WriteFile(stdoutPath, []byte(stdout), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if stderr != "" {
		stderrPath = filepath.Join(dir, "stderr.txt")
		if err := os.WriteFile(stderrPath, []byte(stderr), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if runtime.GOOS == "windows" {
		binary := filepath.Join(dir, name+".cmd")
		var b strings.Builder
		b.WriteString("@echo off\r\n")
		if stdoutPath != "" {
			fmt.Fprintf(&b, "type \"%s\"\r\n", stdoutPath)
		}
		if stderrPath != "" {
			fmt.Fprintf(&b, "type \"%s\" 1>&2\r\n", stderrPath)
		}
		fmt.Fprintf(&b, "exit /b %d\r\n", exitCode)
		if err := os.WriteFile(binary, []byte(b.String()), 0o700); err != nil {
			t.Fatal(err)
		}
		return binary
	}
	binary := filepath.Join(dir, name)
	var b strings.Builder
	b.WriteString("#!/bin/sh\n")
	if stdoutPath != "" {
		fmt.Fprintf(&b, "cat %q\n", stdoutPath)
	}
	if stderrPath != "" {
		fmt.Fprintf(&b, "cat %q >&2\n", stderrPath)
	}
	fmt.Fprintf(&b, "exit %d\n", exitCode)
	if err := os.WriteFile(binary, []byte(b.String()), 0o755); err != nil {
		t.Fatal(err)
	}
	return binary
}

func TestDiscoverCommandCatalogIgnoresStderrWarnings(t *testing.T) {
	t.Parallel()
	binary := writeFakeModelCLI(
		t,
		"fake-omp",
		`{"models":[{"provider":"deepseek","id":"deepseek-v4-flash","selector":"deepseek/deepseek-v4-flash","name":"DeepSeek V4.1 Flash"}]}`,
		"Warning: qoder model discovery failed (unavailable): missing token\n",
		0,
	)
	home := t.TempDir()
	catalog, err := discoverCommandCatalog(context.Background(), "omp", binary, t.TempDir(), map[string]string{"HOME": home, "USERPROFILE": home}, false)
	if err != nil {
		t.Fatalf("discoverCommandCatalog() error = %v", err)
	}
	if len(catalog.Models) != 1 || catalog.Models[0].ID != "deepseek/deepseek-v4-flash" || catalog.Models[0].Provider != "deepseek" {
		t.Fatalf("models = %#v, want deepseek/deepseek-v4-flash with provider deepseek", catalog.Models)
	}
}

func TestDiscoverCommandCatalogPreservesStderrOnFailure(t *testing.T) {
	t.Parallel()
	binary := writeFakeModelCLI(
		t,
		"fake-omp-fail",
		`{"partial":true}`,
		"Error: provider configuration is invalid\n",
		1,
	)
	_, err := discoverCommandCatalog(context.Background(), "omp", binary, t.TempDir(), nil, false)
	if err == nil {
		t.Fatal("discoverCommandCatalog() error = nil, want failure")
	}
	if !strings.Contains(err.Error(), "Error: provider configuration is invalid") {
		t.Fatalf("error = %q, want preserved stderr diagnostic", err.Error())
	}
}

func TestDiscoverCommandCatalogRetriesEmptyStdoutDespiteStderrWarning(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	marker := filepath.Join(dir, "seen")
	stderrPath := filepath.Join(dir, "stderr.txt")
	if err := os.WriteFile(stderrPath, []byte("Warning: initializing cache\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	var binary string
	if runtime.GOOS == "windows" {
		binary = filepath.Join(dir, "fake-opencode2.cmd")
		script := fmt.Sprintf(
			"@echo off\r\nif not exist \"%s\" (\r\n  type nul > \"%s\"\r\n  type \"%s\" 1>&2\r\n  exit /b 0\r\n)\r\necho anthropic/claude-opus-5-5\r\n",
			marker, marker, stderrPath,
		)
		if err := os.WriteFile(binary, []byte(script), 0o700); err != nil {
			t.Fatal(err)
		}
	} else {
		binary = filepath.Join(dir, "fake-opencode2")
		script := fmt.Sprintf(
			"#!/bin/sh\nif [ ! -f %q ]; then : > %q; cat %q >&2; exit 0; fi\nprintf 'anthropic/claude-opus-5-5\\n'\n",
			marker, marker, stderrPath,
		)
		if err := os.WriteFile(binary, []byte(script), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	home := t.TempDir()
	env := map[string]string{"HOME": home, "USERPROFILE": home, "XDG_CACHE_HOME": t.TempDir(), "XDG_CONFIG_HOME": t.TempDir()}
	catalog, err := discoverCommandCatalog(context.Background(), "opencode-v2", binary, t.TempDir(), env, false)
	if err != nil {
		t.Fatalf("discoverCommandCatalog() error = %v", err)
	}
	if len(catalog.Models) != 1 || catalog.Models[0].ID != "anthropic/claude-opus-5-5" {
		t.Fatalf("models = %#v, want anthropic/claude-opus-5-5", catalog.Models)
	}
}

func TestDiscoverFXCatalogIgnoresStderrWarnings(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	statusPath := filepath.Join(dir, "status.json")
	modelsPath := filepath.Join(dir, "models.json")
	stderrPath := filepath.Join(dir, "stderr.txt")
	if err := os.WriteFile(statusPath, []byte(`{"connected_providers":["codex"]}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(modelsPath, []byte(`{"ids":["shared-model"]}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(stderrPath, []byte("Warning: slow provider\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	var binary string
	if runtime.GOOS == "windows" {
		binary = filepath.Join(dir, "fake-fx.cmd")
		script := fmt.Sprintf(
			"@echo off\r\ntype \"%s\" 1>&2\r\nif \"%%~1\"==\"status\" (\r\n  type \"%s\"\r\n  exit /b 0\r\n)\r\ntype \"%s\"\r\n",
			stderrPath, statusPath, modelsPath,
		)
		if err := os.WriteFile(binary, []byte(script), 0o700); err != nil {
			t.Fatal(err)
		}
	} else {
		binary = filepath.Join(dir, "fake-fx")
		script := fmt.Sprintf(
			"#!/bin/sh\ncat %q >&2\nif [ \"$1\" = \"status\" ]; then cat %q; else cat %q; fi\n",
			stderrPath, statusPath, modelsPath,
		)
		if err := os.WriteFile(binary, []byte(script), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	home := t.TempDir()
	catalog, err := (Discoverer{}).Discover(context.Background(), ports.AgentModelDiscoveryRequest{
		AgentID: "fx", Binary: binary, Env: map[string]string{"HOME": home, "USERPROFILE": home},
	})
	if err != nil {
		t.Fatalf("Discover() error = %v", err)
	}
	if !reflect.DeepEqual(catalog.ConfiguredProviders, []string{"codex"}) {
		t.Fatalf("configured providers = %#v, want [codex]", catalog.ConfiguredProviders)
	}
	if len(catalog.Models) != 3 {
		t.Fatalf("models = %#v, want 3 connection-qualified models", catalog.Models)
	}
}
