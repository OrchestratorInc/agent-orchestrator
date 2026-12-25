package systeminstall

import (
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/openinterpreter"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

type installCapabilitiesStub struct {
	prefix            string
	prefixErr         error
	nodeVersion       string
	npmVersion        string
	homebrewPrefix    string
	homebrewErr       error
	homebrewInstalled bool
	writable          bool
	calls             *int
	probe             func(context.Context) error
}

func (s installCapabilitiesStub) Probe(ctx context.Context) (ports.InstallCapabilities, error) {
	if s.calls != nil {
		(*s.calls)++
	}
	if s.probe != nil {
		if err := s.probe(ctx); err != nil {
			return ports.InstallCapabilities{}, err
		}
	}
	nodeVersion := s.nodeVersion
	if nodeVersion == "" {
		nodeVersion = "v22.19.0"
	}
	npmVersion := s.npmVersion
	if npmVersion == "" {
		npmVersion = "10.0.0"
	}
	homebrewPrefix := s.homebrewPrefix
	if s.homebrewPrefix == "" && s.homebrewErr == nil {
		homebrewPrefix = "/opt/homebrew"
	}
	formulae := map[string]bool{}
	casks := map[string]bool{}
	if s.homebrewInstalled {
		formulae["codex"] = true
		casks["codex"] = true
	}
	return ports.InstallCapabilities{
		NPM: ports.NPMInstallCapabilities{
			NodeVersion: nodeVersion, NPMVersion: npmVersion,
			GlobalPrefix: s.prefix, PrefixWritable: s.writable, Err: s.prefixErr,
		},
		Homebrew: ports.HomebrewInstallCapabilities{
			Prefix: homebrewPrefix, PrefixWritable: s.writable,
			Formulae: formulae, Casks: casks, Err: s.homebrewErr,
		},
	}, nil
}

func TestOpenCodeV2NPMPlanUsesPrivatePrefixWhenGlobalPrefixIsReadOnly(t *testing.T) {
	s := newTestService("darwin", "npm")
	s.installCapabilities = installCapabilitiesStub{prefix: "/usr/local", writable: false}
	privatePrefix := s.privateNPMPrefixes[TargetOpencodeV2]
	var probed string
	s.pathWritable = pathWritableProbeFunc(func(_ context.Context, path string) (bool, error) {
		probed = path
		return true, nil
	})
	plan := s.planNPM(TargetOpencodeV2, "@opencode/cli")
	if plan.Unsupported {
		t.Fatalf("plan = %+v, want private install available", plan)
	}
	if probed != privatePrefix || plan.ExpectedDestination != filepath.Join(privatePrefix, "bin") {
		t.Fatalf("private prefix probe/destination = (%q, %q), want %q", probed, plan.ExpectedDestination, privatePrefix)
	}
	if !slices.Contains(plan.Command, privatePrefix) {
		t.Fatalf("command = %v, want private prefix %q", plan.Command, privatePrefix)
	}
}

func TestAgentPlansSnapshotsCapabilitiesOnce(t *testing.T) {
	calls := 0
	s := newTestService("darwin", "npm", "brew")
	s.installCapabilities = installCapabilitiesStub{prefix: "/Users/test/.npm", writable: true, calls: &calls}
	if _, err := s.AgentPlans(context.Background()); err != nil {
		t.Fatal(err)
	}
	if calls != 1 {
		t.Fatalf("capability probes = %d, want one snapshot for the request", calls)
	}
}

func TestAgentPlansCancelsCapabilitySnapshotWithRequest(t *testing.T) {
	started := make(chan struct{})
	s := newTestService("darwin", "npm", "brew")
	s.installCapabilities = installCapabilitiesStub{probe: func(ctx context.Context) error {
		close(started)
		<-ctx.Done()
		return ctx.Err()
	}}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() {
		_, err := s.AgentPlans(ctx)
		done <- err
	}()
	<-started
	cancel()
	if err := <-done; !errors.Is(err, context.Canceled) {
		t.Fatalf("AgentPlans error = %v, want context canceled", err)
	}
}

func TestAgentPlansCoverEveryHarnessOnce(t *testing.T) {
	s := newTestService("darwin", "npm", "brew", "curl", "bash", "sh", "bun", "uv", "python3")
	plans, err := s.AgentPlans(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if len(plans) != len(domain.AllHarnesses) {
		t.Fatalf("got %d plans, want %d", len(plans), len(domain.AllHarnesses))
	}
	seen := make(map[string]bool, len(plans))
	for _, plan := range plans {
		if seen[plan.AgentID] {
			t.Fatalf("duplicate plan for %q", plan.AgentID)
		}
		seen[plan.AgentID] = true
		if plan.DocumentationURL == "" {
			t.Fatalf("plan %q has no documentation URL", plan.AgentID)
		}
		if plan.Available && (!plan.Automatic || plan.Command == "" || plan.Method == "") {
			t.Fatalf("available plan %q is incomplete: %+v", plan.AgentID, plan)
		}
	}
	for _, harness := range domain.AllHarnesses {
		if !seen[string(harness)] {
			t.Fatalf("missing plan for %q", harness)
		}
	}
}

func TestOpenCodeV2RecipesNeverReplaceV1(t *testing.T) {
	for _, tc := range []struct {
		goos string
		want map[string]string
	}{
		{goos: "darwin", want: map[string]string{
			"homebrew":           "brew install anomalyco/tap/opencode-v2; brew unlink opencode-v2",
			"npm":                "npm install -g --prefix",
			"official-installer": "https://opencode.ai/v2/install> --no-modify-path",
		}},
		{goos: "linux", want: map[string]string{
			"npm":                "npm install -g --prefix",
			"official-installer": "https://opencode.ai/v2/install> --no-modify-path",
		}},
		{goos: "windows", want: map[string]string{
			"npm": "npm install -g --prefix",
		}},
	} {
		t.Run(tc.goos, func(t *testing.T) {
			s := newTestService(tc.goos, "brew", "npm", "bash")
			s.installCapabilities = installCapabilitiesStub{prefix: "/Users/test/.npm", homebrewPrefix: t.TempDir(), writable: true}
			plans, err := s.AgentPlans(context.Background())
			if err != nil {
				t.Fatal(err)
			}
			var got AgentPlan
			for _, plan := range plans {
				if plan.AgentID == "opencode-v2" {
					got = plan
					break
				}
			}
			if got.AgentID == "" {
				t.Fatal("OpenCode 2 install plan is missing")
			}
			if got.DocumentationURL != "https://opencode.ai/v2/docs" {
				t.Fatalf("OpenCode 2 plan metadata = %+v", got)
			}
			if len(got.Methods) != len(tc.want) {
				t.Fatalf("OpenCode 2 methods = %+v, want %d official choices", got.Methods, len(tc.want))
			}
			for _, method := range got.Methods {
				want, ok := tc.want[method.ID]
				if !ok {
					t.Fatalf("unexpected OpenCode 2 method %+v", method)
				}
				if !strings.Contains(method.Command, want) {
					t.Errorf("%s command = %q, want %q", method.ID, method.Command, want)
				}
				if method.Notice != "" {
					t.Errorf("%s notice = %q, want none: no method replaces OpenCode 1", method.ID, method.Notice)
				}
				if method.ID == "npm" && !strings.Contains(method.Command, "opencode-v2-home") {
					t.Errorf("npm method must install into the private prefix: %+v", method)
				}
			}
		})
	}
}

func TestOpenCodeV2OfficialInstallerRunsWithPrivateHome(t *testing.T) {
	s := newTestService("darwin", "bash")
	planner, err := s.newRequestPlanner(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	var plan Plan
	for _, candidate := range planner.agentMethodPlans(TargetOpencodeV2, AgentOperationInstall) {
		if candidate.Method == "official-installer" {
			plan = candidate
		}
	}
	if plan.Unsupported || plan.Script == nil {
		t.Fatalf("official installer plan = %+v, want an available script", plan)
	}
	wantHome := "HOME=" + s.privateInstallerHomes[TargetOpencodeV2]
	if !slices.Contains(plan.Script.Env, wantHome) || !slices.Contains(plan.Script.Args, "--no-modify-path") {
		t.Fatalf("installer env/args = %v / %v, want %q and --no-modify-path", plan.Script.Env, plan.Script.Args, wantHome)
	}

	s.privateInstallerHomes = nil
	planner, err = s.newRequestPlanner(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	for _, candidate := range planner.agentMethodPlans(TargetOpencodeV2, AgentOperationInstall) {
		if candidate.Method == "official-installer" && (!candidate.Unsupported || candidate.Script != nil) {
			t.Fatalf("installer without a private home = %+v, want unsupported rather than the default location", candidate)
		}
	}
}

func TestOpenCodeV2HomebrewUnlinksItselfAndRestoresLinkedV1(t *testing.T) {
	for _, operation := range []AgentOperation{AgentOperationInstall, AgentOperationUpdate} {
		t.Run(string(operation), func(t *testing.T) {
			prefix := t.TempDir()
			linked := filepath.Join(prefix, "var", "homebrew", "linked")
			if err := os.MkdirAll(linked, 0o755); err != nil {
				t.Fatal(err)
			}
			// Homebrew's marker is a symlink; any entry counts, and a plain file
			// needs no symlink privilege on Windows runners.
			if err := os.WriteFile(filepath.Join(linked, "opencode"), nil, 0o644); err != nil {
				t.Fatal(err)
			}
			s := newTestService("darwin", "brew")
			s.installCapabilities = installCapabilitiesStub{prefix: "/Users/test/.npm", homebrewPrefix: prefix, writable: true}
			planner, err := s.newRequestPlanner(context.Background())
			if err != nil {
				t.Fatal(err)
			}
			var plan Plan
			for _, candidate := range planner.agentMethodPlans(TargetOpencodeV2, operation) {
				if candidate.Method == "homebrew" {
					plan = candidate
				}
			}
			if plan.Unsupported {
				t.Fatalf("homebrew plan = %+v, want available", plan)
			}
			if plan.homebrewV1Prefix != prefix {
				t.Fatalf("Homebrew prefix = %q, want %q", plan.homebrewV1Prefix, prefix)
			}
			plan = plan.withLinkedOpenCodeV1()
			if len(plan.Prepare) == 0 || strings.Join(plan.Prepare[len(plan.Prepare)-1], " ") != "brew unlink opencode" {
				t.Fatalf("Prepare = %v, want OpenCode 1 unlinked last", plan.Prepare)
			}
			wantCleanup := [][]string{{"brew", "unlink", "opencode-v2"}, {"brew", "link", "opencode"}}
			if !slices.EqualFunc(plan.Cleanup, wantCleanup, slices.Equal[[]string]) {
				t.Fatalf("Cleanup = %v, want %v", plan.Cleanup, wantCleanup)
			}
			if !slices.Equal(plan.alsoChanges, []Target{TargetOpencode}) {
				t.Fatalf("alsoChanges = %v, want OpenCode 1 held while unlinked", plan.alsoChanges)
			}
		})
	}
}

func TestPlanCleanupRunsAfterFailedCommand(t *testing.T) {
	s := newTestService("darwin")
	var ran []string
	s.installCommands = installCommandRunnerFunc(func(_ context.Context, command ports.InstallCommand, _, _ io.Writer) error {
		ran = append(ran, strings.Join(command.Argv, " "))
		if command.Argv[1] == "install" {
			return errors.New("conflict")
		}
		return nil
	})
	plan := Plan{
		Target: TargetOpencodeV2, Method: "homebrew",
		Prepare: [][]string{{"brew", "unlink", "opencode"}},
		Command: []string{"brew", "install", "anomalyco/tap/opencode-v2"},
		Cleanup: [][]string{{"brew", "unlink", "opencode-v2"}, {"brew", "link", "opencode"}},
	}
	job := &Job{Target: TargetOpencodeV2, Method: "homebrew", Status: StatusInstalling}
	s.runAgentOperation(context.Background(), plan, AgentOperationInstall, job, nil)
	want := []string{"brew unlink opencode", "brew install anomalyco/tap/opencode-v2", "brew unlink opencode-v2", "brew link opencode"}
	if !slices.Equal(ran, want) {
		t.Fatalf("ran %v, want %v", ran, want)
	}
	if job.Status != StatusFailed || !strings.Contains(job.Error, "conflict") {
		t.Fatalf("job = %+v, want the install's own failure", job)
	}
}

func TestAgentPlanSelectsAvailableFallback(t *testing.T) {
	tests := []struct {
		name        string
		goos        string
		target      Target
		found       []string
		wantMethod  string
		wantCommand string
	}{
		{"claude brew", "darwin", TargetClaudeCode, []string{"brew"}, "homebrew", "brew install --cask claude-code"},
		{"codex npm", "linux", TargetCodex, []string{"npm"}, "npm", "npm install -g @openai/codex"},
		{"copilot winget", "windows", TargetCopilot, []string{"winget", "npm"}, "winget", "winget install -e --id GitHub.Copilot --source winget --silent --accept-package-agreements --accept-source-agreements --disable-interactivity"},
		{"vibe pipx", "linux", TargetVibe, []string{"pipx"}, "pipx", "pipx install mistral-vibe"},
		{"openhands uv", "windows", TargetOpenHands, []string{"uv"}, "uv", "uv tool install openhands"},
		{"docker agent brew", "darwin", TargetDockerAgent, []string{"brew"}, "homebrew", "brew install docker-agent"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			plan := newTestService(tt.goos, tt.found...).planAgent(tt.target)
			if plan.Unsupported || plan.Method != tt.wantMethod || strings.Join(plan.Command, " ") != tt.wantCommand {
				t.Fatalf("plan = %+v, want method %q command %q", plan, tt.wantMethod, tt.wantCommand)
			}
		})
	}
}

func TestWindowsWingetAgentOperationsStayNoninteractive(t *testing.T) {
	tests := []struct {
		target Target
		id     string
	}{
		{TargetOpencode, "SST.opencode"},
		{TargetCopilot, "GitHub.Copilot"},
	}
	for _, tt := range tests {
		for _, operation := range []AgentOperation{AgentOperationInstall, AgentOperationReinstall, AgentOperationUpdate} {
			t.Run(string(tt.target)+"/"+string(operation), func(t *testing.T) {
				s := newTestService("windows", "winget")
				plan := s.planWinget(tt.target, tt.id)
				plan = requestPlanner{Service: s}.planForOperation(plan, operation)
				verb := "install"
				if operation == AgentOperationUpdate {
					verb = "upgrade"
				}
				want := []string{"winget", verb, "-e", "--id", tt.id, "--source", "winget", "--silent", "--accept-package-agreements", "--accept-source-agreements", "--disable-interactivity"}
				if operation == AgentOperationReinstall {
					want = append(want, "--force")
				}
				if !slices.Equal(plan.Command, want) {
					t.Fatalf("command = %v, want %v", plan.Command, want)
				}
			})
		}
	}
}

func TestDockerAgentWindowsPlanStatesPlatformRestriction(t *testing.T) {
	plan := newTestService("windows", "winget", "npm").planAgent(TargetDockerAgent)
	if !plan.Unsupported || plan.Method != "manual" || len(plan.Command) != 0 ||
		!strings.Contains(plan.Reason, "macOS and Linux only") {
		t.Fatalf("Windows Docker Agent plan = %+v, want an unsupported manual plan naming the platform limit", plan)
	}
}

func TestGeminiMacInstallUsesSupportedNPMRelease(t *testing.T) {
	s := newTestService("darwin", "brew", "npm")
	s.installCapabilities = installCapabilitiesStub{prefix: "/Users/test/.npm", writable: true}
	planner, err := s.newRequestPlanner(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	plans := planner.agentMethodPlans(TargetGemini, AgentOperationInstall)
	if len(plans) != 1 || plans[0].Method != "npm" || plans[0].Unsupported ||
		strings.Join(plans[0].Command, " ") != "npm install -g @google/gemini-cli@latest" {
		t.Fatalf("Gemini install plans = %+v, want supported npm release only", plans)
	}
	if _, err := planner.resolveAgentMethod(TargetGemini, "homebrew", AgentOperationInstall); err == nil {
		t.Fatal("Homebrew method should not be offered while its Gemini CLI formula is below the required version")
	}
}

func TestOfficialInstallerPlansAreAutomaticAndServerOwned(t *testing.T) {
	tests := []struct {
		goos        string
		target      Target
		found       []string
		wantURL     string
		wantProgram string
	}{
		{"darwin", TargetCursor, []string{"bash"}, "https://cursor.com/install", "bash"},
		{"windows", TargetCursor, []string{"pwsh.exe"}, "https://cursor.com/install?win32=true", "pwsh.exe"},
		{"linux", TargetAider, []string{"sh"}, "https://aider.chat/install.sh", "sh"},
		{"linux", TargetGrok, []string{"bash"}, "https://x.ai/cli/install.sh", "bash"},
		{"linux", TargetKimi, []string{"bash"}, "https://code.kimi.com/kimi-code/install.sh", "bash"},
		{"darwin", TargetGoose, []string{"bash"}, "https://github.com/aaif-goose/goose/releases/download/stable/download_cli.sh", "bash"},
		{"linux", TargetGoose, []string{"bash"}, "https://github.com/aaif-goose/goose/releases/download/stable/download_cli.sh", "bash"},
		{"windows", TargetGoose, []string{"pwsh.exe"}, "https://raw.githubusercontent.com/aaif-goose/goose/main/download_cli.ps1", "pwsh.exe"},
		{"linux", TargetDevin, []string{"bash"}, "https://cli.devin.ai/install.sh", "bash"},
		{"windows", TargetKiro, []string{"powershell.exe"}, "https://cli.kiro.dev/install.ps1", "powershell.exe"},
		{"linux", TargetMuse, []string{"bash"}, "https://dev.meta.ai/install.sh", "bash"},
		{"windows", TargetAgy, []string{"pwsh"}, "https://antigravity.google/cli/install.ps1", "pwsh"},
		{"linux", TargetKimchi, []string{"sh"}, "https://github.com/getkimchi/kimchi/releases/latest/download/install.sh", "sh"},
		{"linux", TargetPrimeAgent, []string{"sh"}, "https://app.primeintellect.ai/prime-agent/install.sh", "sh"},
		{"darwin", TargetMiniMaxCode, []string{"bash"}, "https://filecdn.minimax.chat/public/install.sh", "bash"},
		{"linux", TargetMiniMaxCode, []string{"bash"}, "https://filecdn.minimax.chat/public/install.sh", "bash"},
		{"windows", TargetMiniMaxCode, []string{"powershell.exe"}, "https://filecdn.minimax.chat/public/install.ps1", "powershell.exe"},
	}
	for _, tt := range tests {
		t.Run(string(tt.target)+"/"+tt.goos, func(t *testing.T) {
			plan := newTestService(tt.goos, tt.found...).planAgent(tt.target)
			if plan.Unsupported || plan.Method != "official-installer" || plan.Script == nil {
				t.Fatalf("plan = %+v", plan)
			}
			if plan.Script.URL != tt.wantURL || plan.Script.Interpreter[0] != "/usr/bin/"+tt.wantProgram {
				t.Fatalf("script = %+v", plan.Script)
			}
			if len(plan.Command) != 0 {
				t.Fatalf("remote plan exposed executable argv: %v", plan.Command)
			}
		})
	}
}

func TestOpenInterpreterInstallerPinsInspectedRelease(t *testing.T) {
	if openInterpreterInstallRelease != openinterpreter.InspectedRelease {
		t.Fatalf("installer release %q differs from adapter release %q", openInterpreterInstallRelease, openinterpreter.InspectedRelease)
	}
	for _, tc := range []struct {
		goos, shell, url string
	}{
		{"darwin", "sh", "https://www.openinterpreter.com/install"},
		{"linux", "sh", "https://www.openinterpreter.com/install"},
		{"windows", "pwsh.exe", "https://www.openinterpreter.com/install.ps1"},
	} {
		t.Run(tc.goos, func(t *testing.T) {
			plan := newTestService(tc.goos, tc.shell).planAgent(TargetOpenInterpreter)
			if plan.Unsupported || plan.Method != "official-installer" || plan.Script == nil || plan.Script.URL != tc.url {
				t.Fatalf("install plan = %+v", plan)
			}
			want := "OPEN_INTERPRETER_RELEASE=" + openinterpreter.InspectedRelease
			if !slices.Equal(plan.Script.Env, []string{want}) {
				t.Fatalf("installer env = %v, want %q", plan.Script.Env, want)
			}
		})
	}
}

func TestAgentInstallPlansNeverUseShellEvaluationOrSudo(t *testing.T) {
	found := []string{"brew", "npm", "pnpm", "bun", "uv", "pipx", "winget", "bash", "sh", "pwsh.exe", "powershell.exe"}
	for _, goos := range []string{"darwin", "linux", "windows"} {
		s := newTestService(goos, found...)
		planner, err := s.newRequestPlanner(context.Background())
		if err != nil {
			t.Fatal(err)
		}
		for _, target := range agentTargets {
			for _, plan := range planner.agentMethodPlans(target, AgentOperationInstall) {
				argv := append([]string(nil), plan.Command...)
				if plan.Script != nil {
					argv = append(argv, plan.Script.Interpreter...)
				}
				for _, arg := range argv {
					if arg == "sudo" || arg == "-c" || arg == "-Command" || strings.Contains(arg, "|") {
						t.Fatalf("%s/%s/%s contains shell-evaluated argument %q: %+v", goos, target, plan.Method, arg, plan)
					}
				}
			}
		}
	}
}

func TestOfficialInstallersRejectUnsupportedOperatingSystems(t *testing.T) {
	for _, target := range []Target{TargetCodex, TargetCursor, TargetKiro, TargetKimchi, TargetGoose, TargetDevin, TargetMuse, TargetPrimeAgent} {
		plan := newTestService("freebsd", "sh", "bash", "pwsh").planAgent(target)
		if !plan.Unsupported || plan.Script != nil {
			t.Fatalf("%s plan = %+v, want manual unsupported plan", target, plan)
		}
	}
}

func TestGooseWindowsUsesPowerShellInstallerCommand(t *testing.T) {
	plan := newTestService("windows", "pwsh.exe").planAgent(TargetGoose)
	if plan.Unsupported || plan.Method != "official-installer" || plan.Script == nil {
		t.Fatalf("Goose Windows plan = %+v, want available official installer", plan)
	}
	if plan.Script.URL != "https://raw.githubusercontent.com/aaif-goose/goose/main/download_cli.ps1" {
		t.Fatalf("Goose Windows installer URL = %q", plan.Script.URL)
	}
	wantInterpreter := "/usr/bin/pwsh.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File"
	if got := strings.Join(plan.Script.Interpreter, " "); got != wantInterpreter {
		t.Fatalf("Goose Windows installer interpreter = %q, want %q", got, wantInterpreter)
	}
	if !slices.Equal(plan.Script.Env, []string{"CONFIGURE=false"}) {
		t.Fatalf("Goose Windows installer env = %v, want CONFIGURE=false", plan.Script.Env)
	}
}

func TestGooseInstallersDisableInteractiveConfigure(t *testing.T) {
	for _, tc := range []struct {
		goos, shell string
	}{
		{"darwin", "bash"},
		{"linux", "bash"},
		{"windows", "pwsh.exe"},
	} {
		t.Run(tc.goos, func(t *testing.T) {
			plan := newTestService(tc.goos, tc.shell).planAgent(TargetGoose)
			if plan.Unsupported || plan.Method != "official-installer" || plan.Script == nil {
				t.Fatalf("Goose %s plan = %+v, want available official installer", tc.goos, plan)
			}
			if !slices.Equal(plan.Script.Env, []string{"CONFIGURE=false"}) {
				t.Fatalf("Goose %s installer env = %v, want CONFIGURE=false", tc.goos, plan.Script.Env)
			}
		})
	}
}

func TestHermesPrefersHomebrewAndFallsBackToOfficialInstaller(t *testing.T) {
	for _, tc := range []struct {
		goos, shell, url string
		args             []string
	}{
		{"darwin", "bash", "https://hermes-agent.nousresearch.com/install.sh", []string{"--non-interactive"}},
		{"linux", "bash", "https://hermes-agent.nousresearch.com/install.sh", []string{"--non-interactive"}},
		{"windows", "powershell.exe", "https://hermes-agent.nousresearch.com/install.ps1", []string{"-NonInteractive"}},
	} {
		t.Run(tc.goos+" without Homebrew", func(t *testing.T) {
			plan := newTestService(tc.goos, tc.shell).planAgent(TargetHermes)
			if plan.Unsupported || plan.Method != "official-installer" || plan.Script == nil {
				t.Fatalf("Hermes plan = %+v, want available official installer", plan)
			}
			if plan.Script.URL != tc.url || !slices.Equal(plan.Script.Args, tc.args) {
				t.Fatalf("Hermes installer = %s %v, want %s %v", plan.Script.URL, plan.Script.Args, tc.url, tc.args)
			}
			if !strings.HasSuffix(displayCommand(plan), strings.Join(tc.args, " ")) {
				t.Fatalf("display omits installer arguments: %q", displayCommand(plan))
			}
		})
	}
	// The official installer clones GitHub, so Homebrew's release bottle wins.
	s := newTestService("darwin", "brew", "bash")
	s.installCapabilities = installCapabilitiesStub{homebrewPrefix: "/opt/homebrew", writable: true}
	plan := s.planAgent(TargetHermes)
	if plan.Unsupported || plan.Method != "homebrew" || plan.Package != "hermes-agent" {
		t.Fatalf("Hermes plan with Homebrew = %+v, want homebrew hermes-agent", plan)
	}
}

func TestOfficialInstallerIsPreferredOverPackageManagers(t *testing.T) {
	s := newTestService("darwin", "brew", "npm", "sh")
	s.installCapabilities = installCapabilitiesStub{
		prefix: "/Users/test/.npm", homebrewPrefix: "/opt/homebrew", writable: true,
	}
	plans, err := s.AgentPlans(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	for _, plan := range plans {
		if plan.AgentID != string(TargetCodex) {
			continue
		}
		if plan.Method != "official-installer" {
			t.Fatalf("recommended method = %q, want official-installer", plan.Method)
		}
		if len(plan.Methods) != 3 {
			t.Fatalf("methods = %+v", plan.Methods)
		}
		want := []string{"homebrew", "npm", "official-installer"}
		for i, method := range plan.Methods {
			if method.ID != want[i] || method.Recommended != (i == 2) {
				t.Fatalf("method[%d] = %+v", i, method)
			}
		}
		return
	}
	t.Fatal("codex plan not found")
}

func TestVibeRequiresIsolatedToolInstaller(t *testing.T) {
	for _, found := range [][]string{{"python3"}, {"python"}, {}} {
		plan := newTestService("linux", found...).planAgent(TargetVibe)
		if !plan.Unsupported || plan.Method != "pipx" {
			t.Errorf("found %v: plan = %+v, want unavailable isolated-tool plan", found, plan)
		}
	}
}

func TestVibeReinstallUsesPackageManagerReinstallCommands(t *testing.T) {
	s := newTestService("darwin", "uv", "pipx")
	planner, err := s.newRequestPlanner(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	plans := planner.agentMethodPlans(TargetVibe, AgentOperationReinstall)
	want := map[string]string{
		"uv":   "uv tool install mistral-vibe --force --reinstall",
		"pipx": "pipx install --force mistral-vibe",
	}
	for _, plan := range plans {
		if got := strings.Join(plan.Command, " "); got != want[plan.Method] {
			t.Errorf("%s reinstall command = %q, want %q", plan.Method, got, want[plan.Method])
		}
	}
}

func TestHomebrewReinstallRepairsThroughInstallWhenPackageIsNotOwned(t *testing.T) {
	for _, tt := range []struct {
		name      string
		installed bool
		want      string
	}{
		{name: "package absent", want: "brew install --cask codex"},
		{name: "package present", installed: true, want: "brew reinstall --cask codex"},
	} {
		t.Run(tt.name, func(t *testing.T) {
			s := newTestService("darwin", "brew")
			s.installCapabilities = installCapabilitiesStub{homebrewInstalled: tt.installed, writable: true}
			planner, err := s.newRequestPlanner(context.Background())
			if err != nil {
				t.Fatal(err)
			}
			plan, err := planner.resolveAgentMethod(TargetCodex, "homebrew", AgentOperationReinstall)
			if err != nil {
				t.Fatal(err)
			}
			if got := strings.Join(plan.Command, " "); got != tt.want {
				t.Fatalf("Homebrew repair command = %q, want %q", got, tt.want)
			}
		})
	}
}

func TestKiroReinstallIsUnavailableWithoutVerifiedHeadlessRecipe(t *testing.T) {
	s := newTestService("windows", "powershell.exe", "kiro-cli")
	planner, err := s.newRequestPlanner(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	plans := planner.agentMethodPlans(TargetKiro, AgentOperationReinstall)
	if len(plans) != 1 {
		t.Fatalf("Kiro reinstall plans = %d, want 1", len(plans))
	}
	plan := plans[0]
	if !plan.Unsupported || len(plan.Command) != 0 || plan.Script != nil {
		t.Fatalf("Kiro reinstall plan = %+v, want instructions-only", plan)
	}
	if !strings.Contains(plan.Reason, "verified headless reinstall") {
		t.Fatalf("Kiro reinstall reason = %q", plan.Reason)
	}
	_, err = planner.resolveAgentMethod(TargetKiro, "official-installer", AgentOperationReinstall)
	if !errors.Is(err, ErrInstallMethod) {
		t.Fatalf("Kiro reinstall error = %v, want ErrInstallMethod", err)
	}
}

func TestKiroMacOSInstallRequiresInteractiveVendorFlow(t *testing.T) {
	plan := newTestService("darwin", "bash").planAgent(TargetKiro)
	if !plan.Unsupported || plan.Method != "manual" || plan.Script != nil || len(plan.Command) != 0 {
		t.Fatalf("Kiro macOS plan = %+v, want manual interactive installation", plan)
	}
	if !strings.Contains(plan.Reason, "must be run interactively") || plan.DocsURL == "" {
		t.Fatalf("Kiro macOS guidance = %+v, want interactive reason and documentation", plan)
	}
}

func TestPiOfficialInstallerRequiresHeadlessNodePrerequisites(t *testing.T) {
	for _, tt := range []struct {
		name        string
		nodeVersion string
		npmVersion  string
		wantReason  string
	}{
		{name: "missing node", nodeVersion: "missing", npmVersion: "10.8.0", wantReason: "Node.js 22.19+"},
		{name: "old node", nodeVersion: "v22.18.0", npmVersion: "10.8.0", wantReason: "Node.js 22.19+"},
		{name: "missing npm", nodeVersion: "v22.19.0", npmVersion: "missing", wantReason: "npm"},
	} {
		t.Run(tt.name, func(t *testing.T) {
			s := newTestService("darwin", "sh")
			s.installCapabilities = installCapabilitiesStub{
				prefix: "/Users/test/.npm", writable: true,
				nodeVersion: tt.nodeVersion, npmVersion: tt.npmVersion,
			}
			planner, err := s.newRequestPlanner(context.Background())
			if err != nil {
				t.Fatal(err)
			}
			plan, err := planner.resolveAgentMethod(TargetPi, "official-installer", AgentOperationInstall)
			if !errors.Is(err, ErrInstallMethod) || !strings.Contains(err.Error(), tt.wantReason) {
				t.Fatalf("Pi official installer error = %v, want unavailable reason containing %q (plan=%+v)", err, tt.wantReason, plan)
			}
		})
	}
}

func TestNPMPlanUsesTargetSpecificNodeFloors(t *testing.T) {
	for _, tt := range []struct {
		name        string
		target      Target
		nodeVersion string
		wantAllowed bool
		wantReason  string
	}{
		{name: "codex accepts node 16", target: TargetCodex, nodeVersion: "v16.0.0", wantAllowed: true},
		{name: "auggie accepts node 20", target: TargetAuggie, nodeVersion: "v20.0.0", wantAllowed: true},
		{name: "auggie rejects node 18", target: TargetAuggie, nodeVersion: "v18.20.0", wantReason: "Node.js 20+"},
		{name: "claude rejects node 20", target: TargetClaudeCode, nodeVersion: "v20.19.0", wantReason: "Node.js 22+"},
		{name: "strands rejects node 20", target: TargetStrands, nodeVersion: "v20.19.0", wantReason: "Node.js 22+"},
		{name: "pi rejects node 22.18", target: TargetPi, nodeVersion: "v22.18.0", wantReason: "Node.js 22.19+"},
	} {
		t.Run(tt.name, func(t *testing.T) {
			s := newTestService("darwin", "npm")
			s.installCapabilities = installCapabilitiesStub{
				prefix: "/Users/test/.npm", writable: true,
				nodeVersion: tt.nodeVersion, npmVersion: "9.0.0",
			}
			plan := s.planNPM(tt.target, "package")
			if tt.wantAllowed && plan.Unsupported {
				t.Fatalf("plan = %+v, want available", plan)
			}
			if !tt.wantAllowed && (!plan.Unsupported || !strings.Contains(plan.Reason, tt.wantReason)) {
				t.Fatalf("plan = %+v, want unavailable reason containing %q", plan, tt.wantReason)
			}
		})
	}
}

func TestNPMPlanRequiresWritableGlobalPrefix(t *testing.T) {
	tests := []struct {
		name       string
		caps       installCapabilitiesStub
		wantReason string
	}{
		{name: "prefix lookup fails", caps: installCapabilitiesStub{prefixErr: errors.New("npm failed")}, wantReason: "could not be inspected"},
		{name: "prefix not writable", caps: installCapabilitiesStub{prefix: "/usr/local", writable: false}, wantReason: "not writable"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			s := newTestService("darwin", "npm")
			s.installCapabilities = tt.caps
			plan := s.planNPM(TargetCodex, "@openai/codex")
			if !plan.Unsupported || !strings.Contains(plan.Reason, tt.wantReason) {
				t.Fatalf("plan = %+v, want unavailable reason containing %q", plan, tt.wantReason)
			}
		})
	}

	s := newTestService("darwin", "npm")
	s.installCapabilities = installCapabilitiesStub{prefix: "/Users/test/.npm", writable: true}
	plan := s.planNPM(TargetCodex, "@openai/codex")
	if plan.Unsupported || plan.ExpectedDestination != "/Users/test/.npm/bin" {
		t.Fatalf("plan = %+v, want writable npm destination", plan)
	}
}

func TestNPMPlanRequiresParseableNodeAndNPMVersions(t *testing.T) {
	tests := []struct {
		name        string
		nodeVersion string
		npmVersion  string
		wantReason  string
	}{
		{name: "unparseable node", nodeVersion: "unknown", npmVersion: "10.8.0", wantReason: "could not be validated"},
		{name: "unparseable npm", nodeVersion: "v22.19.0", npmVersion: "unknown", wantReason: "could not be validated"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			s := newTestService("darwin", "npm")
			s.installCapabilities = installCapabilitiesStub{
				prefix: "/Users/test/.npm", writable: true,
				nodeVersion: tt.nodeVersion, npmVersion: tt.npmVersion,
			}
			plan := s.planNPM(TargetCodex, "@openai/codex")
			if !plan.Unsupported || !strings.Contains(plan.Reason, tt.wantReason) {
				t.Fatalf("plan = %+v, want unavailable reason containing %q", plan, tt.wantReason)
			}
		})
	}
}

func TestHomebrewPlanRequiresWritablePrefix(t *testing.T) {
	s := newTestService("darwin", "brew")
	s.installCapabilities = installCapabilitiesStub{homebrewPrefix: "/opt/homebrew", writable: false}
	plan := s.planBrew(TargetCodex, "codex")
	if !plan.Unsupported || !strings.Contains(plan.Reason, "not writable") {
		t.Fatalf("plan = %+v, want unavailable Homebrew writability reason", plan)
	}
}

func TestHomebrewPlanReinstallsAnExistingPackage(t *testing.T) {
	s := newTestService("darwin", "brew")
	s.installCapabilities = installCapabilitiesStub{homebrewPrefix: "/opt/homebrew", homebrewInstalled: true, writable: true}
	plan := s.planBrewCask(TargetCodex, "codex")
	if got := strings.Join(plan.Command, " "); got != "brew reinstall --cask codex" {
		t.Fatalf("command = %q, want an actual cask reinstall", got)
	}
}

func TestHomebrewPlanFailsClosedWhenInstalledPackageProbeFails(t *testing.T) {
	s := newTestService("darwin", "brew")
	s.installCapabilities = installCapabilitiesStub{
		homebrewPrefix: "/opt/homebrew", homebrewErr: errors.New("brew list timed out"), writable: true,
	}
	plan := s.planBrewCask(TargetCodex, "codex")
	if !plan.Unsupported || !strings.Contains(plan.Reason, "could not be inspected") {
		t.Fatalf("plan = %+v, want failed-closed Homebrew inspection error", plan)
	}
}

func TestKimchiUsesOnlyDocumentedInstallMethods(t *testing.T) {
	s := newTestService("darwin", "brew", "npm", "sh")
	s.installCapabilities = installCapabilitiesStub{homebrewPrefix: "/opt/homebrew", writable: true}
	plans, err := s.AgentPlans(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	for _, agent := range plans {
		if agent.AgentID != string(TargetKimchi) {
			continue
		}
		if agent.DocumentationURL != "https://docs.kimchi.dev/docs/coding-getting-started" {
			t.Fatalf("documentation URL = %q", agent.DocumentationURL)
		}
		if agent.Method != "official-installer" || agent.Command != "/usr/bin/sh <downloaded from https://github.com/getkimchi/kimchi/releases/latest/download/install.sh>" {
			t.Fatalf("recommended Kimchi plan = %+v", agent)
		}
		for _, method := range agent.Methods {
			if method.ID == "npm" || strings.Contains(method.Command, "@kimchi-dev/cli") {
				t.Fatalf("invalid Kimchi npm method remains: %+v", method)
			}
		}
		if len(agent.Methods) != 2 || agent.Methods[1].ID != "official-installer" || !agent.Methods[1].Available {
			t.Fatalf("Kimchi official installer missing: %+v", agent.Methods)
		}
		return
	}
	t.Fatal("Kimchi plan not found")
}

func TestAgentPlansExposeEveryViableServerOwnedMethod(t *testing.T) {
	s := newTestService("darwin", "brew", "npm")
	s.installCapabilities = installCapabilitiesStub{prefix: "/Users/test/.npm", writable: true}
	plans, err := s.AgentPlans(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	var codex AgentPlan
	for _, plan := range plans {
		if plan.AgentID == string(TargetCodex) {
			codex = plan
			break
		}
	}
	if len(codex.Methods) != 3 {
		t.Fatalf("codex methods = %+v, want homebrew, npm, and official installer", codex.Methods)
	}
	if codex.Methods[0].ID != "homebrew" || !codex.Methods[0].Recommended || !codex.Methods[0].Available {
		t.Fatalf("first method = %+v, want recommended viable homebrew", codex.Methods[0])
	}
	if codex.Methods[1].ID != "npm" || codex.Methods[1].Recommended || !codex.Methods[1].Available {
		t.Fatalf("second method = %+v, want alternate viable npm", codex.Methods[1])
	}
	if codex.Methods[2].ID != "official-installer" || codex.Methods[2].Recommended || codex.Methods[2].Available {
		t.Fatalf("third method = %+v, want unavailable official installer without sh", codex.Methods[2])
	}
	if strings.Contains(codex.Methods[0].Command, "curl") || strings.Contains(codex.Methods[1].Command, "curl") {
		t.Fatalf("codex methods include remote script execution: %+v", codex.Methods)
	}
}

func TestResolveAgentMethodRejectsUnknownOrUnavailableMethod(t *testing.T) {
	s := newTestService("darwin", "brew")
	if _, err := s.resolveAgentMethod(TargetCodex, "npm"); err == nil || !strings.Contains(err.Error(), "not available") {
		t.Fatalf("resolve npm error = %v, want unavailable", err)
	}
	if _, err := s.resolveAgentMethod(TargetCodex, "made-up"); err == nil || !strings.Contains(err.Error(), "unknown install method") {
		t.Fatalf("resolve made-up error = %v, want unknown method", err)
	}
	plan, err := s.resolveAgentMethod(TargetCodex, "homebrew")
	if err != nil || plan.Method != "homebrew" {
		t.Fatalf("resolve homebrew = %+v, %v", plan, err)
	}
}

func TestAgentTargetsAreValidButPrerequisitesAreNotHarnessRows(t *testing.T) {
	for _, target := range agentTargets {
		if !Valid(target) || !IsAgentTarget(target) {
			t.Fatalf("agent target %q is not accepted by both allowlists", target)
		}
	}
	for _, target := range []Target{TargetTmux, TargetGH, TargetClaude} {
		if !Valid(target) || IsAgentTarget(target) {
			t.Fatalf("prerequisite target %q was classified incorrectly", target)
		}
	}
}

func TestCodewhaleInstallPlanIsManualOnly(t *testing.T) {
	plan := newTestService("darwin", "brew", "npm", "sh").planAgent(TargetCodewhale)
	if !plan.Unsupported || plan.Method != "manual" || len(plan.Command) != 0 || plan.Script != nil {
		t.Fatalf("Codewhale plan = %+v, want command-free manual plan", plan)
	}
	if plan.DocsURL != "https://github.com/Hmbown/Codewhale" {
		t.Fatalf("Codewhale documentation URL = %q", plan.DocsURL)
	}
	if !strings.Contains(plan.Reason, "does not automatically install Codewhale") {
		t.Fatalf("Codewhale reason = %q", plan.Reason)
	}
}

func TestStrandsKeepsPinnedInstallSeparateFromReleasePackage(t *testing.T) {
	s := newTestService("linux", "npm")
	planner, err := s.newRequestPlanner(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	checkPin := func(stage string) {
		t.Helper()
		for _, operation := range []AgentOperation{AgentOperationInstall, AgentOperationReinstall} {
			plans := planner.agentMethodPlans(TargetStrands, operation)
			if len(plans) != 1 {
				t.Fatalf("%s: %s plans = %+v", stage, operation, plans)
			}
			plan := plans[0]
			if plan.Unsupported || plan.Package != "@strands-agents/cli" || !slices.Contains(plan.Command, "@strands-agents/cli@0.2.0") {
				t.Fatalf("%s: %s plan lost package identity or release pin: %+v", stage, operation, plan)
			}
			if (operation == AgentOperationReinstall) != slices.Contains(plan.Command, "--force") {
				t.Fatalf("%s: %s reinstall flag = %v", stage, operation, plan.Command)
			}
		}
	}
	checkPin("before an advisory")
	binary := writeFileAt(t, filepath.Join(t.TempDir(), "lib", "node_modules", "@strands-agents", "cli", "bin", "strands.js"), "")
	source := planner.agentMethodPlans(TargetStrands, AgentOperationInstall)[0]
	s.refreshDerivedOwner(context.Background(), planner, TargetStrands, binary, &source)
	if _, ok := s.derivedOwnerFor(TargetStrands); !ok {
		t.Fatal("the advisory did not record npm as the owner")
	}
	checkPin("after an advisory")
	plans := planner.agentMethodPlans(TargetStrands, AgentOperationUpdate)
	if len(plans) != 1 || !plans[0].Unsupported || len(plans[0].Command) != 0 || plans[0].Script != nil {
		t.Fatalf("unqualified Strands update was offered: %+v", plans)
	}
}

func TestTauInstallUsesLatestRelease(t *testing.T) {
	s := newTestService("darwin", "uv")
	plan := s.planAgent(TargetTau)
	if plan.Unsupported || plan.Method != "uv" || strings.Join(plan.Command, " ") != "uv tool install --python >=3.12 tau-ai" {
		t.Fatalf("Tau plan = %+v", plan)
	}
	planner, err := s.newRequestPlanner(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	reinstalls := planner.agentMethodPlans(TargetTau, AgentOperationReinstall)
	if len(reinstalls) != 1 || reinstalls[0].Unsupported || strings.Join(reinstalls[0].Command, " ") != "uv tool install --python >=3.12 tau-ai --force --reinstall" {
		t.Fatalf("Tau reinstall plans = %+v", reinstalls)
	}
	s.setDerivedOwner(TargetTau, &derivedOwner{method: "uv", pkg: "tau-ai"})
	derivedInstall := planner.agentMethodPlans(TargetTau, AgentOperationInstall)
	if len(derivedInstall) != 1 || derivedInstall[0].Package != "tau-ai" || strings.Join(derivedInstall[0].Command, " ") != "uv tool install --python >=3.12 tau-ai" {
		t.Fatalf("Tau derived install plans = %+v", derivedInstall)
	}
	derivedReinstall := planner.agentMethodPlans(TargetTau, AgentOperationReinstall)
	if len(derivedReinstall) != 1 || derivedReinstall[0].Package != "tau-ai" || strings.Join(derivedReinstall[0].Command, " ") != "uv tool install --python >=3.12 tau-ai --force --reinstall" {
		t.Fatalf("Tau derived reinstall plans = %+v", derivedReinstall)
	}
}
