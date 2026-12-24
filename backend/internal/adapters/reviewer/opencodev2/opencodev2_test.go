package opencodev2_test

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/opencode"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/reviewer/opencodev2"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

type permissionRule struct {
	Action   string `json:"action"`
	Resource string `json:"resource"`
	Effect   string `json:"effect"`
}

func TestReviewCommandAppliesFinalReadOnlyAgentPermissions(t *testing.T) {
	binary, _ := fakeOpenCode(t, "2.0.0")
	projectConfig := filepath.Join(t.TempDir(), "opencode.json")
	projectOriginal := `{"permissions":[{"action":"*","resource":"*","effect":"allow"}]}`
	if err := os.WriteFile(projectConfig, []byte(projectOriginal), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("OPENCODE_CONFIG", projectConfig)
	t.Setenv("OPENCODE_CONFIG_CONTENT", `{"providers":{"local":{"name":"mine"}},"permissions":[{"action":"*","resource":"*","effect":"allow"}],"agents":{"user-agent":{"system":"keep"},"ao-review-w1":{"description":"keep this","permissions":[{"action":"*","resource":"*","effect":"allow"}]}}}`)
	promptRoot := filepath.Join(t.TempDir(), "prompts", "reviewer")

	reviewer := opencodev2.New()
	var _ ports.Reviewer = reviewer
	var _ ports.ReviewerCanceller = reviewer
	var _ ports.ReviewerRestorer = reviewer
	if reviewer.Harness() != domain.ReviewerOpenCodeV2 {
		t.Fatalf("Harness = %q, want %q", reviewer.Harness(), domain.ReviewerOpenCodeV2)
	}
	spec, err := reviewer.ReviewCommand(context.Background(), ports.ReviewInvocation{
		ReviewerID:     "review-w1",
		WorkspacePath:  "/worker",
		Prompt:         "Review this task.",
		SystemPrompt:   "Read only.",
		TaskPromptRoot: promptRoot,
		Config:         domain.AgentConfig{Model: " provider/model "},
	})
	if err != nil {
		t.Fatalf("ReviewCommand: %v", err)
	}
	if argv := dropDataHome(spec.Argv); len(argv) < 4 || argv[0] != "env" || argv[2] != binary {
		t.Fatalf("argv = %#v", spec.Argv)
	}
	if slicesContain(spec.Argv, "--auto") || slicesContain(spec.Argv, "--dangerously-skip-permissions") {
		t.Fatalf("reviewer used permissive CLI flag: %#v", spec.Argv)
	}
	// The task waits for the reviewer agent instead of racing OpenCode's config
	// load through --prompt.
	if argvHasPrompt(spec.Argv) || spec.InitialMessage != "Review this task." {
		t.Fatalf("task delivery = argv %#v, InitialMessage %q; want InitialMessage only", spec.Argv, spec.InitialMessage)
	}
	// A release-highlights dialog would cover the agent marker and swallow
	// the typed task.
	assertHighlightsOff(t, spec)

	content := inlineConfig(t, spec)
	var config struct {
		DefaultAgent string           `json:"default_agent"`
		Providers    map[string]any   `json:"providers"`
		Permissions  []permissionRule `json:"permissions"`
		Agents       map[string]struct {
			System, Mode, Model, Description string
			Permissions                      []permissionRule `json:"permissions"`
		} `json:"agents"`
	}
	if err := json.Unmarshal([]byte(content), &config); err != nil {
		t.Fatalf("decode inline config: %v", err)
	}
	agent := config.Agents["ao-review-w1"]
	if config.DefaultAgent != "ao-review-w1" || agent.System != "Read only." || agent.Mode != "primary" || agent.Model != "provider/model" || agent.Description != "keep this" {
		t.Fatalf("selected reviewer agent = %+v, default=%q", agent, config.DefaultAgent)
	}
	if permissionEffect(append(config.Permissions, agent.Permissions...), "edit", "src/main.go") != "deny" {
		t.Fatalf("edit remained allowed after caller and agent rules: global=%#v agent=%#v", config.Permissions, agent.Permissions)
	}
	// The shell sees no shell-special character, even when the review prose
	// quotes code with quotes, redirects, pipes, variables, and backticks:
	// the prompt has the reviewer write each as a JSON escape.
	escaped := jsonEscapeShellChars(`{"event":"COMMENT","body":"Use 'x' > 0 | y; $z & ` + "`w`" + ` < 1"}`)
	markdown := jsonEscapeShellChars(`"## Review\nUse 'x' > 0 | y; $z & ` + "`w`" + ` < 1"`)
	for _, command := range []string{
		"gh api repos/o/r/pulls/1",
		"gh api repos/o/r/pulls/1 --jq .base.sha",
		"gh api repos/o/r/pulls/1 -q .head.sha",
		"gh api repos/o/r/pulls/1/files --paginate",
		"gh api repos/o/r/pulls/1/files --paginate --jq .[].filename",
		"git diff HEAD^ HEAD",
		"git log",
		"git log --oneline",
		"git show HEAD",
		"git status",
		"git status --short",
		"git rev-parse HEAD",
		"git merge-base base head",
		"git show head:README.md",
		"git ls-tree -r --name-only head",
		"ao review post-github",
		"printf '%s' '" + escaped + "'",
		"printf '%s' '" + markdown + "'",
		"printf '%s' '{ \"reviews\": [] }'",
		"ao review submit --session ao-1 --run run-1 --verdict approved --body-json -",
		"ao review submit --session ao-1 --run run-1 --verdict changes_requested --review-id 42 --body-json -",
	} {
		if permissionEffect(agent.Permissions, "shell", command) != "allow" {
			t.Errorf("allowed shell command %q was denied", command)
		}
	}
	for _, command := range []string{"printf '%s' '{}' > README.md", "gh api --method POST repos/o/r/pulls/1/reviews --input - --jq '.id' > f", "gh api --method PUT repos/o/r/pulls/1/merge", "gh api -fbody=x repos/o/r/issues/1/comments", "gh api repos/o/r/issues/1/comments -Fbody=x", "gh api repos/o/r/pulls/1 --method=PUT", "gh api repos/o/r/pulls/1; gh pr merge 1", "gh api graphql", "gh api -XPUT repos/o/r/pulls/1/merge", "gh api repos/o/r/issues/1/comments -f body=x", "printf x | gh api --method PUT repos/o/r/pulls/1/merge --input -", "git diff --output=x.txt HEAD", "git show HEAD > README.md", "gh api repos/o/r/pulls/1 > README.md", "gh api repos/o/r/pulls/1 >README.md", "git diff HEAD >README.md", "git log | tee f", "git show HEAD; rm -rf x", "ao review submit --run r > f", "printf x | ao review submit --reviews - > f", "printf x | gh api --method POST repos/o/r/pulls/1/reviews --input - > f", "git show --output=x HEAD", "git push origin main", "rm -rf /", "gh pr merge 1", "ao session kill worker-1",
		"gh api --method POST repos/o/r/pulls/1/reviews --input -",
		"gh api --method POST repos/o/r/pulls/1/reviews --input - --jq '.id'",
		"ao review post-github --extra",
		"gh api --method POST repos/o/r/pulls/1 --preview sample/reviews --input - --jq '.id'",
		"gh api --method POST repos/o/r/pulls/1/extra/path/reviews --input - --jq '.id'",

		"ao review submit --run run-1",
		"ao review submit --session ao-1 --reviews -",
		"gh api --method POST repos/o/r/pulls/1/reviews --input - --jq '.id' <<'AO_REVIEW_EOF'\n{ \"event\": \"COMMENT\", \"body\": \"it's a > b; c | d & $(e) `f` < g\" }\nAO_REVIEW_EOF",
		"ao review submit --session ao-1 --run run-1 --verdict changes_requested --review-id 42 --body - <<'AO_REVIEW_EOF'\n## Review\nThe worker's check doesn't run; a > b.\nAO_REVIEW_EOF",

		"ao review submit --session ao-1 --run run-1 --verdict approved --body - > f <<'AO_REVIEW_EOF'\nok\nAO_REVIEW_EOF",
		"ao review submit --session ao-1 --run run-1 --verdict approved --body - < f <<'AO_REVIEW_EOF'\nok\nAO_REVIEW_EOF",
		"gh api --method POST repos/o/r/pulls/1/reviews --input - --jq '.id' >f <<'AO_REVIEW_EOF'\n{}\nAO_REVIEW_EOF",
		"gh api --method PUT repos/o/r/pulls/1/merge --input - <<'AO_REVIEW_EOF'\n{}\nAO_REVIEW_EOF",
		"ao review submit --session ao-1 --run run-1 --verdict approved --body - <<'AO_REVIEW_EOF'\nok\nAO_REVIEW_EOF\nmore text\nAO_REVIEW_EOF",
		"ao review submit --session ao-1 --body - <<EOF\nok\nEOF",
		"git log <<'AO_REVIEW_EOF'\nok\nAO_REVIEW_EOF",

		// Read options do not carry a write, header, host, or disguised option.
		"gh api repos/o/r/pulls/1/merge --jq .sha -X PUT",
		"gh api repos/o/r/pulls/1/merge --paginate -XPUT --jq .sha",
		"gh api repos/o/r/issues/1/comments --jq .id -f body=x",
		"gh api repos/o/r/issues/1/comments --jq .id -Fbody=x",
		"gh api repos/o/r/issues/1/comments -q .id -F body=x",
		"gh api repos/o/r/pulls/1/merge --jq .sha -XPOST",
		"gh api repos/o/r/pulls/1 --paginate -HX-HTTP-Method-Override:PUT",
		"gh api repos/o/r/issues/1/comments --jq .id --field body=x",
		"gh api repos/o/r/issues/1/comments --jq .id --raw-field body=x",
		"gh api repos/o/r/pulls/1/reviews --jq .id --input review.json",
		"gh api repos/o/r/pulls/1/merge --jq .sha --method=PUT",
		"gh api repos/o/r/pulls/1/merge --paginate -iXPUT",
		"gh api repos/o/r/pulls/1 --jq .sha -H 'X-HTTP-Method-Override: PUT'",
		"gh api repos/o/r/pulls/1 --jq .sha --hostname example.com",
		"gh api repos/o/r/pulls/1/merge --jq .sha \"-X\" PUT",
		"gh api repos/o/r/pulls/1/merge --jq .sha -'X' PUT",
		"gh api repos/o/r/pulls/1/merge --jq .sha -\\X PUT",
		"gh api repos/o/r/pulls/1/merge --jq .sha --meth\\od PUT",
		"gh api repos/o/r/pulls/1/merge --jq .sha $'-X' PUT",
		"gh api repos/o/r/pulls/1/merge --jq .sha {-X,PUT}",
		"gh api repos/o/r/pulls/1/merge --jq .sha -[X]PUT",
		"gh api repos/o/r/pulls/1/merge --jq .sha\t-X\tPUT",
		"gh api repos/o/r/pulls/1 --jq .sha > f",
		"gh api repos/o/r/pulls/1 --jq .sha 2>&1",
		"gh api repos/o/r/pulls/1 --preview x",
		"gh api 'repos/o/r/pulls/1'",
		"gh api /repos/o/r/pulls/1",
		"gh api --paginate repos/o/r/pulls/1/files",

		// Commands that are not listed, or listed ones with extra shell syntax.
		"gh pr view 1 --json baseRefOid",
		"git -C /tmp log",
		"git --no-pager log",
		"GIT_PAGER=cat git log",
		"git log 2>&1",
		"git log | head -5",
		"git rev-parse HEAD 2>&1",
		"git merge-base base head > f",
		"gh api repos/o/r/issues/1/comments \\-fbody=x",
		"gh api repos/o/r/issues/1 \\-XDELETE",
		"gh api repos/o/r/issues/1/comments --jq .id \\-fbody=x",
		"git rev-list \\-\\-output=README.md HEAD",
		"git rev-list HEAD\t\\-\\-output=README.md",
		"git log \\-\\-output=README.md",
		"git diff HEAD \\--output=README.md",
		// rev-list and cat-file are not listed in any form: an unquoted glob
		// could expand to --output or --textconv from a checkout file name.
		// Bodies are JSON with escapes, so neither base64 nor raw Markdown
		// on stdin is part of the policy.
		"base64 --decode",
		"base64 -D",
		"ao review submit --session ao-1 --run run-1 --verdict approved --body -",
		"git rev-list --count base..head",
		"git rev-list --left-right --count origin/main...feature/x",
		"git rev-list --out?ut=README.md HEAD",
		"git rev-list HEAD *",
		"git cat-file -p head:README.md",
		"git cat-file -p *",
		"git rev-list --output=README.md HEAD",
		"git rev-list --count --output README.md base..head",
		"git rev-list --out\"\"put=README.md HEAD",
		"git rev-list '--output=README.md' HEAD",
		"git rev-list --out\\put=README.md HEAD",
		"git rev-list \\--out\\put=README.md HEAD",
		"git rev-list -\\-out\\put=README.md HEAD",
		"git rev-list --\\o\\u\\t\\p\\u\\t=README.md HEAD",
		"git rev-list HEAD --outp\\ut README.md",
		"git rev-list $'--output=README.md' HEAD",
		"git rev-list {--output=README.md,HEAD}",
		"git rev-list --[o]utput=README.md HEAD",
		"git cat-file --textconv head:README.md",
		"git cat-file --filters head:README.md",
		"git cat-file --textc head:README.md",
		"git cat-file --fil head:README.md",
		"git cat-file --batch",
		"git cat-file --text\"\"conv head:README.md",
		"git cat-file -\"\"-textconv head:README.md",
		"git cat-file '--textconv' head:README.md",
		"git cat-file -\\-textconv head:README.md",
		"git cat-file $'--textconv' head:README.md",
		"git cat-file {--textconv,-p} head:README.md",
		"git cat-file [-]-textconv head:README.md",
		"git fetch origin",
		"git grep -O x",
		"git blame README.md",
	} {
		if permissionEffect(agent.Permissions, "shell", command) != "deny" {
			t.Errorf("unlisted shell command %q was allowed", command)
		}
	}
	if config.Providers["local"] == nil || config.Agents["user-agent"].System != "keep" || len(config.Permissions) != 1 || config.Permissions[0].Effect != "allow" {
		t.Fatalf("caller config was not preserved: %s", content)
	}
	data, err := os.ReadFile(projectConfig)
	if err != nil || string(data) != projectOriginal {
		t.Fatalf("project config changed: %q %v", data, err)
	}
}

func TestReviewRestoreCommandReappliesReadOnlyPolicy(t *testing.T) {
	binary, _ := fakeOpenCode(t, "2.0.0")
	t.Setenv("OPENCODE_CONFIG_CONTENT", `{"agents":{"ao-review-w1":{"permissions":[{"action":"edit","resource":"*","effect":"allow"}]}}}`)
	promptRoot := filepath.Join(t.TempDir(), "reviewer")

	spec, ok, err := opencodev2.New().ReviewRestoreCommand(context.Background(), ports.ReviewInvocation{
		ReviewerID:     "review-w1",
		AgentSessionID: "ses_native",
		RunID:          "run-1",
		Prompt:         "Resume review.",
		SystemPrompt:   "Read only.",
		TaskPromptRoot: promptRoot,
	})
	if err != nil || !ok {
		t.Fatalf("ReviewRestoreCommand = ok %v, err %v", ok, err)
	}
	if !spec.NativeResumed || spec.AgentSessionID != "ses_native" {
		t.Fatalf("restore metadata = %+v", spec)
	}
	wantTail := []string{binary, "--standalone", "--session", "ses_native"}
	if !reflect.DeepEqual(spec.Argv[len(spec.Argv)-len(wantTail):], wantTail) {
		t.Fatalf("restore argv = %#v, want tail %#v", spec.Argv, wantTail)
	}
	if argvHasPrompt(spec.Argv) || spec.InitialMessage != "Resume review." {
		t.Fatalf("restore task delivery = argv %#v, InitialMessage %q; want InitialMessage only", spec.Argv, spec.InitialMessage)
	}
	assertHighlightsOff(t, spec)
	var config struct {
		DefaultAgent string `json:"default_agent"`
		Agents       map[string]struct {
			Permissions []permissionRule `json:"permissions"`
		} `json:"agents"`
	}
	if err := json.Unmarshal([]byte(inlineConfig(t, spec)), &config); err != nil {
		t.Fatal(err)
	}
	rules := config.Agents[config.DefaultAgent].Permissions
	if permissionEffect(rules, "edit", "README.md") != "deny" || permissionEffect(rules, "read", "README.md") != "allow" {
		t.Fatalf("restore policy = %#v", rules)
	}
}

func TestWrongMajorRejectedBeforeLaunchOrRestore(t *testing.T) {
	_, logPath := fakeOpenCode(t, "1.18.33")
	reviewer := opencodev2.New()
	if _, err := reviewer.ReviewCommand(context.Background(), ports.ReviewInvocation{SystemPromptFile: filepath.Join(t.TempDir(), "missing.md")}); err == nil || !strings.Contains(err.Error(), "requires OpenCode 2") {
		t.Fatalf("launch error = %v, want wrong-major error", err)
	}
	if _, ok, err := reviewer.ReviewRestoreCommand(context.Background(), ports.ReviewInvocation{ReviewerID: "review-w1", AgentSessionID: "ses_1", SystemPromptFile: filepath.Join(t.TempDir(), "missing.md")}); err == nil || ok || !strings.Contains(err.Error(), "requires OpenCode 2") {
		t.Fatalf("restore = ok %v err %v, want wrong-major error", ok, err)
	}
	data, err := os.ReadFile(logPath)
	if err != nil {
		t.Fatal(err)
	}
	for _, invocation := range strings.FieldsFunc(strings.TrimSpace(string(data)), func(r rune) bool { return r == '\n' }) {
		if invocation != "--version" {
			t.Fatalf("wrong-major probe launched OpenCode: log=%q", data)
		}
	}
}

func TestIdleRestoreSendsNoTask(t *testing.T) {
	fakeOpenCode(t, "2.0.0")
	spec, ok, err := opencodev2.New().ReviewRestoreCommand(context.Background(), ports.ReviewInvocation{
		ReviewerID:     "review-w1",
		AgentSessionID: "ses_native",
		Prompt:         "Reviewer terminal restored; wait for the next task.",
		SystemPrompt:   "Read only.",
	})
	if err != nil || !ok {
		t.Fatalf("ReviewRestoreCommand = ok %v, err %v", ok, err)
	}
	if argvHasPrompt(spec.Argv) || spec.InitialMessage != "" {
		t.Fatalf("idle restore delivered a task: argv %#v, InitialMessage %q", spec.Argv, spec.InitialMessage)
	}
}

func TestReviewPromptReadinessWaitsForReviewerAgent(t *testing.T) {
	var provider ports.ReviewerPromptReadinessProvider = opencodev2.New()
	hints, err := provider.ReviewPromptReadinessHints(context.Background())
	if err != nil {
		t.Fatalf("ReviewPromptReadinessHints: %v", err)
	}
	// OpenCode 2 renders the selected agent ao-review-<worker> as
	// Ao-Review-<Worker> once the inline config is active.
	if hints.MatchRenderedScreen == nil || len(hints.Patterns) != 0 {
		t.Fatal("expected a structured footer matcher without a raw readiness marker")
	}
	if !hints.MatchRenderedScreen("review-w1", "  ┃  Ao-Review-W1 · Test model\n  ╹▀▀▀▀▀\n  commands") {
		t.Fatal("configured reviewer footer was not recognized")
	}
	// 2.4.1 places the composer in the middle of the home screen, with the
	// version on the bottom row, unlike a resumed conversation.
	centeredPrompt := "  ┃  Ao-Review-W1 · Test model\n  ╹▀▀▀▀▀" + strings.Repeat("\n", 18)
	centered := centeredPrompt + "  2.4.1"
	for _, tc := range []struct {
		name, bottomRow string
		want            bool
	}{
		{name: "version only", bottomRow: "  2.4.1", want: true},
		{name: "MCP connected", bottomRow: "  ⊙ 1 MCP /mcps                      2.4.1", want: true},
		{name: "MCP failed", bottomRow: "  ⊙ 1 MCP failed /mcps               2.4.1", want: true},
		{name: "wide failed plugins", bottomRow: "  ⊙ 2 plugins failed /plugins                      2.4.1", want: true},
		{name: "medium failed plugin without command", bottomRow: "  ⊙ 1 plugin failed                         2.4.1", want: true},
		{name: "MCP and plugins", bottomRow: "  ⊙ 1 MCP /mcps  ⊙ 2 plugins failed /plugins       2.4.1", want: true},
		{name: "MCP and extension status", bottomRow: "  ⊙ 1 MCP /mcps  index ready                        2.4.1", want: true},
		{name: "narrow MCP count only", bottomRow: "  ⊙ 1 MCP", want: true},
		{name: "narrow MCP and plugin counts", bottomRow: "  ⊙ 1 MCP failed  ⊙ 2 plugins failed", want: true},
		{name: "narrow failed plugin count", bottomRow: "  ⊙ 1 plugin failed", want: true},
		{name: "unrelated marker without version", bottomRow: "  ⊙ Settings"},
		{name: "unrelated version suffix", bottomRow: "  Settings                         2.4.1"},
		{name: "MCP status without version", bottomRow: "  ⊙ 1 MCP /mcps"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := hints.MatchRenderedScreen("review-w1", centeredPrompt+tc.bottomRow); got != tc.want {
				t.Fatalf("centered prompt with bottom row %q ready = %t, want %t", tc.bottomRow, got, tc.want)
			}
		})
	}
	if hints.MatchRenderedScreen("review-w1", centered+"\n  ┃  Build · Test model\n  ╹▀▀▀▀▀") {
		t.Fatal("older reviewer box hid the currently selected agent")
	}
	for _, box := range []string{
		"  ┃  Build · Test model\n  ╹▀▀▀▀▀",
		"  ┃  Ao-Review-W2 · Test model\n  ╹▀▀▀▀▀",
		"  ┃  Ao-Review-W1 ·\n  ╹▀▀▀▀▀",
	} {
		for _, bottomRow := range []string{"  ⊙ 1 MCP", "  ⊙ 2 plugins failed /plugins      2.4.1"} {
			if hints.MatchRenderedScreen("review-w1", box+strings.Repeat("\n", 18)+bottomRow) {
				t.Fatalf("status row %q made the wrong or incomplete prompt ready: %q", bottomRow, box)
			}
		}
	}
	if hints.MatchRenderedScreen("review-w1", centered+"\n  Settings") {
		t.Fatal("reviewer box above unrelated rendered UI was recognized")
	}
	if hints.Timeout < time.Minute || hints.PollInterval <= 0 || hints.Lines <= 0 {
		t.Fatalf("hints = %+v, want a bounded poll long enough for a slow OpenCode 2 start", hints)
	}
	// The marker is drawn in the footer, which raw completed-line output
	// never contains.
	if !hints.RenderedScreen {
		t.Fatalf("hints = %+v, want the rendered screen", hints)
	}
	// Before a provider loads, the footer can name the reviewer agent while
	// Enter opens the connect dialog, so that state holds the task.
	if !reflect.DeepEqual(hints.BlockingPatterns, []string{"No provider selected"}) {
		t.Fatalf("blocking patterns = %#v, want the no-provider footer", hints.BlockingPatterns)
	}
	// Without the marker the task could run on OpenCode's default agent, so
	// an expired wait fails the review instead of typing it.
	if !hints.RequireReady {
		t.Fatalf("hints = %+v, want RequireReady", hints)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := provider.ReviewPromptReadinessHints(ctx); err == nil {
		t.Fatal("ReviewPromptReadinessHints ignored a cancelled context")
	}
}

func TestReviewCommandKeepsUserTUISettings(t *testing.T) {
	fakeOpenCode(t, "2.0.0")
	t.Setenv("OPENCODE_CONFIG_CONTENT", "")
	t.Setenv("OPENCODE_CLI_CONFIG_CONTENT", `{"theme":"mine","highlights":true}`)
	spec, err := opencodev2.New().ReviewCommand(context.Background(), ports.ReviewInvocation{
		ReviewerID: "review-w1", WorkspacePath: "/worker", Prompt: "Review.", SystemPrompt: "Read only.",
	})
	if err != nil {
		t.Fatalf("ReviewCommand: %v", err)
	}
	var cli map[string]any
	if err := json.Unmarshal([]byte(spec.Env["OPENCODE_CLI_CONFIG_CONTENT"]), &cli); err != nil || cli["highlights"] != false || cli["theme"] != "mine" {
		t.Fatalf("OPENCODE_CLI_CONFIG_CONTENT = %q, want the user's theme kept and highlights off", spec.Env["OPENCODE_CLI_CONFIG_CONTENT"])
	}

	t.Setenv("OPENCODE_CLI_CONFIG_CONTENT", `[1]`)
	if _, err := opencodev2.New().ReviewCommand(context.Background(), ports.ReviewInvocation{
		ReviewerID: "review-w1", WorkspacePath: "/worker", Prompt: "Review.", SystemPrompt: "Read only.",
	}); err == nil {
		t.Fatal("ReviewCommand accepted a non-object OPENCODE_CLI_CONFIG_CONTENT")
	}
}

func TestReviewMessageAndCancellation(t *testing.T) {
	reviewer := opencodev2.New()
	message, err := reviewer.ReviewMessage(context.Background(), ports.ReviewInvocation{Prompt: "next review"})
	if err != nil || message != "next review" {
		t.Fatalf("ReviewMessage = %q, %v", message, err)
	}
	spec, err := reviewer.ReviewCancel(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if spec.Mode != ports.ReviewCancelInput || !reflect.DeepEqual(spec.Inputs, []string{"\x1b", "\x1b"}) || spec.InputDelay != 150*time.Millisecond {
		t.Fatalf("cancel spec = %+v", spec)
	}
}

func fakeOpenCode(t *testing.T, version string) (string, string) {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("POSIX executable fixture")
	}
	dir := t.TempDir()
	binary := filepath.Join(dir, "opencode")
	logPath := filepath.Join(dir, "invocations.log")
	script := "#!/bin/sh\nprintf '%s\\n' \"$*\" >> '" + logPath + "'\nif [ \"$1\" = --version ]; then printf '%s\\n' '" + version + "'; exit; fi\n"
	if err := os.WriteFile(binary, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir+string(os.PathListSeparator)+"/usr/bin:/bin")
	// Resolve only this fake: a real OpenCode on PATH or in a well-known
	// install location must not satisfy the version probe (#9601).
	t.Cleanup(opencode.SetBinaryCandidatesForTest(binary))
	return binary, logPath
}

func assertHighlightsOff(t *testing.T, spec ports.ReviewCommandSpec) {
	t.Helper()
	var cli map[string]any
	if err := json.Unmarshal([]byte(spec.Env["OPENCODE_CLI_CONFIG_CONTENT"]), &cli); err != nil || cli["highlights"] != false {
		t.Fatalf("OPENCODE_CLI_CONFIG_CONTENT = %q, want release highlights off", spec.Env["OPENCODE_CLI_CONFIG_CONTENT"])
	}
}

func inlineConfig(t *testing.T, spec ports.ReviewCommandSpec) string {
	t.Helper()
	const prefix = "OPENCODE_CONFIG_CONTENT="
	for _, arg := range spec.Argv {
		if strings.HasPrefix(arg, prefix) {
			content := strings.TrimPrefix(arg, prefix)
			if spec.Env[prefix[:len(prefix)-1]] != content {
				t.Fatalf("reviewer env and argv overlay differ: env=%q argv=%q", spec.Env[prefix[:len(prefix)-1]], content)
			}
			return content
		}
	}
	t.Fatalf("argv has no %s assignment: %#v", prefix, spec.Argv)
	return ""
}

func argvHasPrompt(argv []string) bool {
	for _, arg := range argv {
		if arg == "--prompt" || strings.HasPrefix(arg, "--prompt=") {
			return true
		}
	}
	return false
}

func slicesContain(values []string, want string) bool {
	for _, value := range values {
		if value == want {
			return true
		}
	}
	return false
}

// jsonEscapeShellChars writes each character the printf denies as its JSON
// unicode escape, as the OpenCode 2 review prompt instructs.
func jsonEscapeShellChars(s string) string {
	var b strings.Builder
	for _, r := range s {
		if strings.ContainsRune("'$`|;&<>", r) {
			fmt.Fprintf(&b, `\`+"u%04x", r)
			continue
		}
		b.WriteRune(r)
	}
	return b.String()
}

// permissionEffect returns the last matching rule's effect. OpenCode can match
// with or without case folding, so the policy must give the same effect both
// ways; a difference is reported as "case-dependent" and fails every check.
func permissionEffect(rules []permissionRule, action, resource string) string {
	folded := lastEffect(rules, action, resource, true)
	if exact := lastEffect(rules, action, resource, false); exact != folded {
		return "case-dependent"
	}
	return folded
}

func lastEffect(rules []permissionRule, action, resource string, foldCase bool) string {
	effect := ""
	for _, rule := range rules {
		if (rule.Action == "*" || rule.Action == action) && globMatches(rule.Resource, resource, foldCase) {
			effect = rule.Effect
		}
	}
	return effect
}

// globMatches follows OpenCode 2's documented wildcard matching: backslashes
// compare as "/", * and ? span any characters (including newlines), and a
// pattern ending in " *" also matches the bare command. foldCase selects
// case-insensitive matching.
func globMatches(pattern, value string, foldCase bool) bool {
	expr := regexp.QuoteMeta(strings.ReplaceAll(pattern, `\`, "/"))
	expr = strings.ReplaceAll(expr, `\*`, ".*")
	expr = strings.ReplaceAll(expr, `\?`, ".")
	if trimmed, ok := strings.CutSuffix(expr, " .*"); ok {
		expr = trimmed + "( .*)?"
	}
	flags := "(?s)"
	if foldCase {
		flags = "(?si)"
	}
	return regexp.MustCompile(flags + "^" + expr + "$").MatchString(strings.ReplaceAll(value, `\`, "/"))
}

// dropDataHome drops the worker's data-home and TUI-settings assignments,
// leaving the config overlay and the OpenCode command.
func dropDataHome(argv []string) []string {
	out := make([]string, 0, len(argv))
	for _, arg := range argv {
		if !strings.HasPrefix(arg, "XDG_DATA_HOME=") && !strings.HasPrefix(arg, "OPENCODE_CLI_CONFIG_CONTENT=") && arg != "OPENCODE_DB=opencode.db" {
			out = append(out, arg)
		}
	}
	return out
}
