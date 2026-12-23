package domain

import (
	"strings"
	"testing"

	"gopkg.in/yaml.v3"
)

func TestAgentConfigValidateForHarness(t *testing.T) {
	tests := []struct {
		name    string
		harness string
		mode    string
		wantErr bool
	}{
		{"empty mode always valid", "amp", "", false},
		{"amp accepts its effort levels", "amp", "ultra", false},
		{"amp rejects zcode modes", "amp", "yolo", true},
		{"zcode accepts its permission modes", "zcode", "guarded", false},
		{"zcode rejects amp modes", "zcode", "medium", true},
		{"harness without own set keeps union", "claude-code", "ultra", false},
		{"unknown harness keeps union", "", "yolo", false},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			cfg := AgentConfig{Mode: tt.mode}
			err := cfg.ValidateForHarness(tt.harness)
			if (err != nil) != tt.wantErr {
				t.Fatalf("ValidateForHarness(%q).Mode=%q err = %v, wantErr %v", tt.harness, tt.mode, err, tt.wantErr)
			}
		})
	}
}

func TestProjectConfigValidate(t *testing.T) {
	tests := []struct {
		name    string
		cfg     ProjectConfig
		wantErr bool
	}{
		{"empty ok", ProjectConfig{}, false},
		{"done reports log", ProjectConfig{DoneReports: DoneReportsLog}, false},
		{"done reports wake", ProjectConfig{DoneReports: DoneReportsWake}, false},
		{"unknown done reports mode", ProjectConfig{DoneReports: "sometimes"}, true},
		{"silent workers off", ProjectConfig{SilentWorkers: SilentWorkersOff}, false},
		{"unknown silent workers mode", ProjectConfig{SilentWorkers: "loud"}, true},
		{"good agent config", ProjectConfig{AgentConfig: AgentConfig{Model: "m", Permissions: PermissionModeAuto}}, false},
		{"good agent mode", ProjectConfig{AgentConfig: AgentConfig{Mode: "ultra"}}, false},
		{"bad agent mode", ProjectConfig{AgentConfig: AgentConfig{Mode: "turbo"}}, true},
		{"bad permission", ProjectConfig{AgentConfig: AgentConfig{Permissions: "yolo"}}, true},
		{"good session prefix", ProjectConfig{SessionPrefix: "ao"}, false},
		{"session prefix with slash", ProjectConfig{SessionPrefix: "ao/project"}, true},
		{"session prefix with backslash", ProjectConfig{SessionPrefix: `ao\project`}, true},
		{"session prefix traversal component", ProjectConfig{SessionPrefix: ".."}, true},
		{"valid env", ProjectConfig{Env: map[string]string{"API_KEY": "a=b\nsecond line"}}, false},
		{"AO-owned env name", ProjectConfig{Env: map[string]string{"AO_SESSION_ID": "spoof"}}, true},
		{"case-folded AO-owned env name", ProjectConfig{Env: map[string]string{"ao_worktree_path": "spoof"}}, true},
		{"invalid env name", ProjectConfig{Env: map[string]string{"BAD KEY": "secret"}}, true},
		{"invalid env value", ProjectConfig{Env: map[string]string{"KEY": "bad\x00value"}}, true},
		{"case-folded duplicate env", ProjectConfig{Env: map[string]string{"KEY": "first", "key": "second"}}, true},
		{"good role override", ProjectConfig{Worker: RoleOverride{Harness: HarnessCodex}}, false},
		{"unknown role harness", ProjectConfig{Orchestrator: RoleOverride{Harness: "nope"}}, true},
		{"bad role agent config", ProjectConfig{Worker: RoleOverride{AgentConfig: AgentConfig{Permissions: "nope"}}}, true},
		{"amp worker override with amp mode", ProjectConfig{Worker: RoleOverride{Harness: HarnessAmp, AgentConfig: AgentConfig{Mode: "ultra"}}}, false},
		{"amp worker override with zcode mode", ProjectConfig{Worker: RoleOverride{Harness: HarnessAmp, AgentConfig: AgentConfig{Mode: "yolo"}}}, true},
		{"zcode worker override with zcode mode", ProjectConfig{Worker: RoleOverride{Harness: HarnessZCode, AgentConfig: AgentConfig{Mode: "yolo"}}}, false},
		{"zcode worker override with amp mode", ProjectConfig{Worker: RoleOverride{Harness: HarnessZCode, AgentConfig: AgentConfig{Mode: "low"}}}, true},
		{"good symlinks", ProjectConfig{Symlinks: []string{".env", "configs/dev.toml"}}, false},
		{"symlink absolute path", ProjectConfig{Symlinks: []string{"/etc/passwd"}}, true},
		{"symlink parent escape", ProjectConfig{Symlinks: []string{"../escape"}}, true},
		{"symlink embedded parent", ProjectConfig{Symlinks: []string{"a/../../b"}}, true},
		{"symlink bare ..", ProjectConfig{Symlinks: []string{".."}}, true},
		{"good prompt rules", ProjectConfig{AgentRules: "Run tests.", AgentRulesFile: "docs/agent-rules.md", OrchestratorRules: "Delegate work.", OrchestratorRulesFile: "docs/orchestrator-rules.md", ReviewerRules: "Flag missing tests.", ReviewerRulesFile: "docs/reviewer-rules.md"}, false},
		{"agent rules file absolute path", ProjectConfig{AgentRulesFile: "/etc/passwd"}, true},
		{"agent rules file parent escape", ProjectConfig{AgentRulesFile: "../rules.md"}, true},
		{"agent rules file cleans to dot", ProjectConfig{AgentRulesFile: "docs/.."}, true},
		{"agent rules file bare dot", ProjectConfig{AgentRulesFile: "."}, true},
		{"orchestrator rules file absolute path", ProjectConfig{OrchestratorRulesFile: "/etc/passwd"}, true},
		{"orchestrator rules file parent escape", ProjectConfig{OrchestratorRulesFile: "../rules.md"}, true},
		{"reviewer rules too large", ProjectConfig{ReviewerRules: strings.Repeat("a", MaxProjectRulesBytes+1)}, true},
		{"reviewer rules file parent escape", ProjectConfig{ReviewerRulesFile: "../rules.md"}, true},
		{"good reviewers", ProjectConfig{Reviewers: []ReviewerConfig{{Harness: ReviewerClaudeCode}}}, false},
		{"good codex reviewer", ProjectConfig{Reviewers: []ReviewerConfig{{Harness: ReviewerCodex}}}, false},
		{"good copilot reviewer", ProjectConfig{Reviewers: []ReviewerConfig{{Harness: ReviewerCopilot}}}, false},
		{"good cursor reviewer", ProjectConfig{Reviewers: []ReviewerConfig{{Harness: ReviewerCursor}}}, false},
		{"good Kilo Code reviewer", ProjectConfig{Reviewers: []ReviewerConfig{{Harness: ReviewerKiloCode}}}, false},
		{"good kimchi reviewer", ProjectConfig{Reviewers: []ReviewerConfig{{Harness: ReviewerKimchi}}}, false},
		{"good opencode reviewer", ProjectConfig{Reviewers: []ReviewerConfig{{Harness: ReviewerOpenCode}}}, false},
		{"good kiro reviewer", ProjectConfig{Reviewers: []ReviewerConfig{{Harness: ReviewerKiro}}}, false},
		{"good pi reviewer", ProjectConfig{Reviewers: []ReviewerConfig{{Harness: ReviewerPi}}}, false},
		{"good experimental agy reviewer", ProjectConfig{Reviewers: []ReviewerConfig{{Harness: ReviewerAgy}}}, false},
		{"unsupported continue reviewer", ProjectConfig{Reviewers: []ReviewerConfig{{Harness: "continue"}}}, true},
		{"unsupported goose reviewer", ProjectConfig{Reviewers: []ReviewerConfig{{Harness: "goose"}}}, true},
		{"unsupported vibe reviewer", ProjectConfig{Reviewers: []ReviewerConfig{{Harness: "vibe"}}}, true},
		{"good experimental Devin reviewer", ProjectConfig{Reviewers: []ReviewerConfig{{Harness: ReviewerDevin}}}, false},
		{"good experimental Droid reviewer", ProjectConfig{Reviewers: []ReviewerConfig{{Harness: ReviewerDroid}}}, false},
		{"good experimental Kimi reviewer", ProjectConfig{Reviewers: []ReviewerConfig{{Harness: ReviewerKimi}}}, false},
		{"good Muse reviewer", ProjectConfig{Reviewers: []ReviewerConfig{{Harness: ReviewerMuse}}}, false},
		{"unknown reviewer harness", ProjectConfig{Reviewers: []ReviewerConfig{{Harness: "nope"}}}, true},
		{"good interactive Amp reviewer", ProjectConfig{Reviewers: []ReviewerConfig{{Harness: ReviewerAmp}}}, false},
		{"good interactive Aider reviewer", ProjectConfig{Reviewers: []ReviewerConfig{{Harness: ReviewerAider}}}, false},
		{"good experimental Grok reviewer", ProjectConfig{Reviewers: []ReviewerConfig{{Harness: ReviewerGrok}}}, false},
		{"good experimental Crush reviewer", ProjectConfig{Reviewers: []ReviewerConfig{{Harness: ReviewerCrush}}}, false},
		{"good experimental Auggie reviewer", ProjectConfig{Reviewers: []ReviewerConfig{{Harness: ReviewerAuggie}}}, false},
		{"good experimental Cline reviewer", ProjectConfig{Reviewers: []ReviewerConfig{{Harness: ReviewerCline}}}, false},
		{"good experimental Autohand reviewer", ProjectConfig{Reviewers: []ReviewerConfig{{Harness: ReviewerAutohand}}}, false},
		{"empty reviewer harness", ProjectConfig{Reviewers: []ReviewerConfig{{Harness: ""}}}, true},
		{"tracker intake assignee rule", ProjectConfig{TrackerIntake: TrackerIntakeConfig{Enabled: true, Assignee: "alice"}}, false},
		{"tracker intake explicit github", ProjectConfig{TrackerIntake: TrackerIntakeConfig{Enabled: true, Provider: TrackerProviderGitHub, Assignee: "alice"}}, false},
		{"tracker intake no rule", ProjectConfig{TrackerIntake: TrackerIntakeConfig{Enabled: true}}, true},
		{"tracker intake unknown provider", ProjectConfig{TrackerIntake: TrackerIntakeConfig{Enabled: true, Provider: "linear", Assignee: "alice"}}, true},
		{"tracker intake repo with whitespace", ProjectConfig{TrackerIntake: TrackerIntakeConfig{Enabled: true, Repo: " acme/demo", Assignee: "alice"}}, true},
		{"tracker intake assignee with whitespace", ProjectConfig{TrackerIntake: TrackerIntakeConfig{Enabled: true, Assignee: " alice"}}, true},
		{"tracker intake label rule", ProjectConfig{TrackerIntake: TrackerIntakeConfig{Enabled: true, Assignee: "*", Label: "good first issue"}}, false},
		{"tracker intake label with whitespace", ProjectConfig{TrackerIntake: TrackerIntakeConfig{Enabled: true, Assignee: "*", Label: "ready "}}, true},
		{"auto review enabled", ProjectConfig{AutoReview: true}, false},
		{"auto review disabled", ProjectConfig{AutoReview: false}, false},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if err := tt.cfg.Validate(); (err != nil) != tt.wantErr {
				t.Fatalf("Validate() err = %v, wantErr = %v", err, tt.wantErr)
			}
		})
	}
}

func TestDefaultProjectConfig(t *testing.T) {
	def := DefaultProjectConfig()

	// The one documented non-empty default.
	if def.DefaultBranch != DefaultBranchAuto {
		t.Fatalf("default DefaultBranch = %q, want %q", def.DefaultBranch, DefaultBranchAuto)
	}

	// Every other field defaults to its zero value: clearing the documented
	// default must leave the config completely empty.
	def.DefaultBranch = ""
	if !def.IsZero() {
		t.Fatalf("default config has unexpected non-zero fields: %#v", def)
	}
}

func TestProjectConfigWithDefaults(t *testing.T) {
	// An unset config gets the documented defaults.
	got := (ProjectConfig{}).WithDefaults()
	if got.DefaultBranch != DefaultBranchAuto {
		t.Fatalf("WithDefaults = %#v, want branch=%s", got, DefaultBranchAuto)
	}

	// Set fields are preserved, not overwritten.
	got = (ProjectConfig{
		DefaultBranch: "develop",
		AgentConfig:   AgentConfig{Model: "m"},
	}).WithDefaults()
	if got.DefaultBranch != "develop" {
		t.Fatalf("WithDefaults overwrote set fields: %#v", got)
	}
	if got.AgentConfig.Model != "m" {
		t.Fatalf("WithDefaults dropped a set field: %#v", got.AgentConfig)
	}
	if got.WorktreeBaseBranch() != "develop" {
		t.Fatalf("WorktreeBaseBranch = %q, want develop", got.WorktreeBaseBranch())
	}
	if got := (ProjectConfig{}).WorktreeBaseBranch(); got != "" {
		t.Fatalf("automatic WorktreeBaseBranch = %q, want empty for adapter inference", got)
	}
	if got := (ProjectConfig{DefaultBranch: DefaultBranchAuto}).WorktreeBaseBranch(); got != "" {
		t.Fatalf("explicit auto WorktreeBaseBranch = %q, want empty for adapter inference", got)
	}

	got = (ProjectConfig{TrackerIntake: TrackerIntakeConfig{Enabled: true, Assignee: "alice"}}).WithDefaults()
	if got.TrackerIntake.Provider != "" {
		t.Fatalf("TrackerIntake.Provider = %q, want empty (inferred at use time)", got.TrackerIntake.Provider)
	}

	got = (ProjectConfig{}).WithDefaults()
	if got.TrackerIntake.Provider != "" {
		t.Fatalf("disabled TrackerIntake.Provider = %q, want empty", got.TrackerIntake.Provider)
	}
}

func TestInferTrackerProvider(t *testing.T) {
	tests := []struct {
		name    string
		repoURL string
		want    TrackerProvider
	}{
		{"empty", "", TrackerProviderGitHub},
		{"https github", "https://github.com/acme/demo.git", TrackerProviderGitHub},
		{"ssh github", "git@github.com:acme/demo.git", TrackerProviderGitHub},
		{"ghe host", "https://ghe.corp.ghe.io/acme/demo.git", TrackerProviderGitHub},
		{"github with port", "https://github.com:443/org/repo.git", TrackerProviderGitHub},
		{"ssh github with port", "ssh://git@github.com:2222/org/repo.git", TrackerProviderGitHub},
		{"https gitlab.com", "https://gitlab.com/group/repo.git", TrackerProviderGitLab},
		{"ssh gitlab.com", "git@gitlab.com:group/repo.git", TrackerProviderGitLab},
		{"self-managed gitlab", "https://gitlab.internal/group/repo.git", TrackerProviderGitLab},
		{"ssh self-managed", "git@gitlab.internal:group/repo.git", TrackerProviderGitLab},
		{"self-managed with port", "https://gitlab.local:8443/group/repo.git", TrackerProviderGitLab},
		{"non-gitlab custom host", "https://dev.company.com/group/repo.git", TrackerProviderGitLab},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got := InferTrackerProvider(tt.repoURL)
			if got != tt.want {
				t.Errorf("InferTrackerProvider(%q) = %q, want %q", tt.repoURL, got, tt.want)
			}
		})
	}
}

func TestResolveReviewerHarness(t *testing.T) {
	// A configured reviewer always wins, regardless of the worker harness.
	cfg := ProjectConfig{Reviewers: []ReviewerConfig{{Harness: ReviewerClaudeCode}}}
	if got := cfg.ResolveReviewerHarness(HarnessAider); got != ReviewerClaudeCode {
		t.Fatalf("configured reviewer = %q, want claude-code", got)
	}

	// No reviewer configured: preserve automatic inheritance only for the
	// original unattended-safe reviewer set.
	if got := (ProjectConfig{}).ResolveReviewerHarness(HarnessClaudeCode); got != ReviewerClaudeCode {
		t.Fatalf("claude-code worker = %q, want reviewer claude-code", got)
	}
	if got := (ProjectConfig{}).ResolveReviewerHarness(HarnessCodex); got != ReviewerCodex {
		t.Fatalf("codex worker = %q, want reviewer codex", got)
	}
	if got := (ProjectConfig{}).ResolveReviewerHarness(HarnessOpenCode); got != ReviewerOpenCode {
		t.Fatalf("opencode worker = %q, want reviewer opencode", got)
	}
	if got := (ProjectConfig{}).ResolveReviewerHarness(HarnessMuse); got != ReviewerMuse {
		t.Fatalf("muse worker = %q, want reviewer muse", got)
	}
	if got := (ProjectConfig{}).ResolveReviewerHarness(HarnessKimchi); got != ReviewerKimchi {
		t.Fatalf("kimchi worker = %q, want reviewer kimchi", got)
	}

	// A worker harness that is not itself a reviewer (e.g. crush, aider) falls
	// back to claude-code.
	if got := (ProjectConfig{}).ResolveReviewerHarness(HarnessCrush); got != FallbackReviewerHarness {
		t.Fatalf("crush worker = %q, want %q", got, FallbackReviewerHarness)
	}
	for _, worker := range []AgentHarness{
		HarnessCopilot, HarnessCursor, HarnessKilocode, HarnessKiro, HarnessPi,
		HarnessAider, HarnessAmp, HarnessQwen, HarnessAgy, HarnessContinue,
		HarnessGoose, HarnessVibe, HarnessDevin, HarnessDroid, HarnessKimi,
		HarnessGrok, HarnessCrush, HarnessAuggie, HarnessCline, HarnessAutohand,
	} {
		if got := (ProjectConfig{}).ResolveReviewerHarness(worker); got != FallbackReviewerHarness {
			t.Errorf("%s worker = %q, want explicit-selection fallback %q", worker, got, FallbackReviewerHarness)
		}
	}
}

func TestProjectConfigIsZero(t *testing.T) {
	if !(ProjectConfig{}).IsZero() {
		t.Fatal("empty config should be zero")
	}
	if (ProjectConfig{DefaultBranch: "main"}).IsZero() {
		t.Fatal("populated config should not be zero")
	}
	if (ProjectConfig{Env: map[string]string{"A": "b"}}).IsZero() {
		t.Fatal("config with env should not be zero")
	}
	if (ProjectConfig{AutoReview: true}).IsZero() {
		t.Fatal("config with autoReview enabled should not be zero")
	}
	tTrue := true
	if (ProjectConfig{TerminateOnPRMerge: &tTrue}).IsZero() {
		t.Fatal("config with terminateOnPrMerge enabled should not be zero")
	}
}

func TestOrchestratorIdentityYAMLUsesStoredNames(t *testing.T) {
	on := true
	project := ProjectRecord{
		ID:            "shop",
		Path:          "/Users/someone/shop",
		DisplayName:   "shop-web",
		RepoOriginURL: "https://github.com/acme/shop-web",
		Kind:          ProjectKindWorkspace,
		RootManaged:   true,
		Config: ProjectConfig{
			Env:               map[string]string{"TOKEN": "secret-value", "API_URL": "https://x"},
			OrchestratorRules: "Treat checkout blockers as urgent.\nAsk before merging.",
			AgentRules:        "true",
			Identity:          &OrchestratorIdentity{Name: "Release Bot", Color: "violet", Objective: "Land the checkout PRs."},
			Orchestrator:      RoleOverride{Harness: "claude-code", AgentConfig: AgentConfig{Model: "opus"}},
			Worker:            RoleOverride{Harness: "codex"},
			AutoReview:        true,
			AutoInjectCI:      &on,
		},
	}
	repos := []WorkspaceRepoRecord{{
		Name: "shop-web", RelativePath: "shop-web", RepoOriginURL: "https://github.com/acme/shop-web",
		DefaultBranch: "main", SourcePath: "/elsewhere/shop-web", Origin: WorkspaceRepoOriginAdded,
		Setup: WorkspaceRepoSetup{Env: map[string]string{"DB": "pw"}, PostCreate: []string{"npm ci"}},
	}}

	out, err := OrchestratorIdentityYAML(project, repos)
	if err != nil {
		t.Fatal(err)
	}
	text := string(out)
	for _, leaked := range []string{"secret-value", "https://x", "pw", "/Users/someone", "/elsewhere", "root_managed", "registered_at"} {
		if strings.Contains(text, leaked) {
			t.Errorf("identity contains %q:\n%s", leaked, text)
		}
	}
	if !strings.Contains(text, "orchestratorRules: |-\n") {
		t.Errorf("multi-line rules should be a literal block:\n%s", text)
	}

	var got struct {
		Version           int      `yaml:"version"`
		ID                string   `yaml:"id"`
		DisplayName       string   `yaml:"display_name"`
		Kind              string   `yaml:"kind"`
		Env               []string `yaml:"env"`
		OrchestratorRules string   `yaml:"orchestratorRules"`
		AgentRules        string   `yaml:"agentRules"`
		Identity          struct {
			Name      string `yaml:"name"`
			Objective string `yaml:"objective"`
		} `yaml:"identity"`
		Orchestrator struct {
			Agent       string `yaml:"agent"`
			AgentConfig struct {
				Model string `yaml:"model"`
			} `yaml:"agentConfig"`
		} `yaml:"orchestrator"`
		AutoReview     bool   `yaml:"autoReview"`
		AutoInjectCI   *bool  `yaml:"autoInjectCI"`
		DoneReports    string `yaml:"doneReports"`
		SilentWorkers  string `yaml:"silentWorkers"`
		WorkspaceRepos []struct {
			Name          string `yaml:"name"`
			RelativePath  string `yaml:"relative_path"`
			DefaultBranch string `yaml:"default_branch"`
			Origin        string `yaml:"origin"`
			Setup         struct {
				Env        []string `yaml:"env"`
				PostCreate []string `yaml:"postCreate"`
			} `yaml:"setup"`
		} `yaml:"workspace_repos"`
	}
	if err := yaml.Unmarshal(out, &got); err != nil {
		t.Fatalf("identity is not valid YAML: %v\n%s", err, text)
	}
	if got.Version != OrchestratorIdentityVersion || got.ID != "shop" || got.DisplayName != "shop-web" || got.Kind != "workspace" {
		t.Errorf("header = %+v", got)
	}
	if strings.Join(got.Env, ",") != "API_URL,TOKEN" {
		t.Errorf("env = %v, want sorted names", got.Env)
	}
	if got.AgentRules != "true" {
		t.Errorf("agentRules = %q, want the string kept as a string", got.AgentRules)
	}
	if got.OrchestratorRules != project.Config.OrchestratorRules {
		t.Errorf("orchestratorRules = %q", got.OrchestratorRules)
	}
	if got.Identity.Name != "Release Bot" || got.Identity.Objective != "Land the checkout PRs." {
		t.Errorf("identity = %+v", got.Identity)
	}
	if got.Orchestrator.Agent != "claude-code" || got.Orchestrator.AgentConfig.Model != "opus" {
		t.Errorf("orchestrator = %+v", got.Orchestrator)
	}
	if !got.AutoReview || got.AutoInjectCI == nil || !*got.AutoInjectCI {
		t.Errorf("autoReview/autoInjectCI = %v/%v", got.AutoReview, got.AutoInjectCI)
	}
	if got.SilentWorkers != string(SilentWorkersLog) {
		t.Errorf("silentWorkers = %q, want the default written out", got.SilentWorkers)
	}
	if got.DoneReports != string(DoneReportsWake) {
		t.Errorf("doneReports = %q, want the default written out", got.DoneReports)
	}
	if len(got.WorkspaceRepos) != 1 {
		t.Fatalf("workspace_repos = %+v", got.WorkspaceRepos)
	}
	repo := got.WorkspaceRepos[0]
	if repo.Name != "shop-web" || repo.RelativePath != "shop-web" || repo.DefaultBranch != "main" || repo.Origin != "added" ||
		strings.Join(repo.Setup.Env, ",") != "DB" || strings.Join(repo.Setup.PostCreate, ",") != "npm ci" {
		t.Errorf("repo = %+v", repo)
	}
}

func TestOrchestratorIdentityYAMLIsStable(t *testing.T) {
	project := ProjectRecord{ID: "p", Config: ProjectConfig{Env: map[string]string{"B": "1", "A": "2", "C": "3"}}}
	first, err := OrchestratorIdentityYAML(project, nil)
	if err != nil {
		t.Fatal(err)
	}
	for range 20 {
		again, err := OrchestratorIdentityYAML(project, nil)
		if err != nil {
			t.Fatal(err)
		}
		if string(again) != string(first) {
			t.Fatalf("output changed between runs:\n%s\n---\n%s", first, again)
		}
	}
	if strings.Contains(string(first), "workspace_repos") {
		t.Errorf("no repos should leave workspace_repos out:\n%s", first)
	}
}

func TestOrchestratorIdentityYAMLRedactsRepoURLCredentials(t *testing.T) {
	project := ProjectRecord{
		ID: "shop", DisplayName: "Shop",
		RepoOriginURL: "https://user:main-secret@github.com/acme/shop.git?token=q-secret#frag",
	}
	repos := []WorkspaceRepoRecord{{
		Name: "web", RelativePath: "web",
		RepoOriginURL: "https://x-access-token:child-secret@github.com/acme/web.git",
	}}
	out, err := OrchestratorIdentityYAML(project, repos)
	if err != nil {
		t.Fatal(err)
	}
	text := string(out)
	for _, leaked := range []string{"main-secret", "child-secret", "q-secret", "x-access-token", "user:", "frag"} {
		if strings.Contains(text, leaked) {
			t.Errorf("identity contains %q:\n%s", leaked, text)
		}
	}
	for _, want := range []string{"https://github.com/acme/shop.git", "https://github.com/acme/web.git"} {
		if !strings.Contains(text, want) {
			t.Errorf("identity is missing %q:\n%s", want, text)
		}
	}
}

func TestRedactRepoURL(t *testing.T) {
	cases := map[string]string{
		"":                                       "",
		"https://github.com/acme/shop":           "https://github.com/acme/shop",
		"https://ghp_token@github.com/acme/shop": "https://github.com/acme/shop",
		"https://u:p@host/acme/shop.git?x=1#y":   "https://host/acme/shop.git",
		"ssh://git@github.com/acme/shop.git":     "ssh://git@github.com/acme/shop.git",
		"ssh://git:pw@github.com/acme/shop.git":  "ssh://github.com/acme/shop.git",
		"git@github.com:acme/shop.git":           "git@github.com:acme/shop.git",
		"https://host/%zz":                       "",
	}
	for in, want := range cases {
		if got := redactRepoURL(in); got != want {
			t.Errorf("redactRepoURL(%q) = %q, want %q", in, got, want)
		}
	}
}
