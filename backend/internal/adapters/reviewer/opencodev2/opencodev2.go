// Package opencodev2 adapts the OpenCode 2 worker for read-only code reviews.
package opencodev2

import (
	"context"
	"encoding/json"
	"fmt"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	workeragent "github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/opencodev2"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/reviewer/agentrestore"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

const configContentPrefix = "OPENCODE_CONFIG_CONTENT="

// Reviewer is the OpenCode 2 code-review adapter.
type Reviewer struct {
	agent ports.Agent
}

// New builds the OpenCode 2 reviewer adapter.
func New() *Reviewer {
	return &Reviewer{agent: workeragent.New()}
}

var _ ports.Reviewer = (*Reviewer)(nil)
var _ ports.ReviewerCanceller = (*Reviewer)(nil)
var _ ports.ReviewerRestorer = (*Reviewer)(nil)
var _ ports.ReviewerPromptReadinessProvider = (*Reviewer)(nil)

// reviewerReadinessTimeout bounds the wait for the reviewer agent. A busy
// machine can take tens of seconds to start OpenCode 2; the launcher caps the
// wait below the caller's deadline, and the hints' RequireReady fails the
// review instead of typing the task when it expires.
const reviewerReadinessTimeout = 2 * time.Minute

// Harness identifies this reviewer in the reviewer registry.
func (r *Reviewer) Harness() domain.ReviewerHarness {
	return domain.ReviewerOpenCodeV2
}

// InvalidateBinaryResolution forgets the worker plugin's cached executable, so
// the next review runs the release an install just switched to.
func (r *Reviewer) InvalidateBinaryResolution() {
	if invalidator, ok := r.agent.(ports.AgentBinaryResolutionInvalidator); ok {
		invalidator.InvalidateBinaryResolution()
	}
}

// ReviewCommand launches OpenCode 2 with a final agent-level permission list.
// Accept-edits only forces the worker adapter to materialize its selected AO
// agent when a direct caller supplies no system prompt; the edit allow is
// replaced before the command can be launched.
//
// The task is delivered as InitialMessage, not --prompt. OpenCode 2 submits a
// --prompt as soon as its TUI starts, which can be before the inline config
// has loaded; the session then runs on OpenCode's default agent and model,
// silently dropping the configured reviewer model and this read-only policy.
// The launcher instead waits for ReviewPromptReadinessHints' agent marker.
func (r *Reviewer) ReviewCommand(ctx context.Context, inv ports.ReviewInvocation) (ports.ReviewCommandSpec, error) {
	argv, err := r.agent.GetLaunchCommand(ctx, ports.LaunchConfig{
		Config:           inv.Config,
		SessionID:        inv.ReviewerID,
		WorkspacePath:    inv.WorkspacePath,
		SystemPrompt:     inv.SystemPrompt,
		SystemPromptFile: inv.SystemPromptFile,
		Permissions:      ports.PermissionModeAcceptEdits,
		Env:              inv.ProjectEnv,
	})
	if err != nil {
		return ports.ReviewCommandSpec{}, err
	}
	argv, content, err := applyReviewerPolicy(argv, inv.TaskPromptRoot)
	if err != nil {
		return ports.ReviewCommandSpec{}, err
	}
	env, err := reviewerEnv(content, inv.ProjectEnv)
	if err != nil {
		return ports.ReviewCommandSpec{}, err
	}
	return ports.ReviewCommandSpec{
		Argv:           argv,
		Env:            env,
		InitialMessage: inv.Prompt,
	}, nil
}

// ReviewPromptReadinessHints holds the task until the TUI shows AO's reviewer
// agent, which proves the inline config — agent, model, and permissions — is
// active for the session the task creates.
func (r *Reviewer) ReviewPromptReadinessHints(ctx context.Context) (ports.PromptReadinessHints, error) {
	if err := ctx.Err(); err != nil {
		return ports.PromptReadinessHints{}, err
	}
	return ports.PromptReadinessHints{
		InitialDelay:        500 * time.Millisecond,
		MatchRenderedScreen: matchReviewerFooter,
		BlockingPatterns:    []string{workeragent.NoProviderSelected},
		PollInterval:        250 * time.Millisecond,
		Timeout:             reviewerReadinessTimeout,
		Lines:               200,
		// The marker is the only evidence the inline config loaded. Without
		// it the task could start on OpenCode's default agent, with neither
		// the configured model nor the reviewer's deny-all permissions, in
		// the worker's workspace, so the review fails instead.
		RequireReady: true,
		// The marker sits in the TUI footer, which never ends with a newline,
		// so only the rendered screen shows it.
		RenderedScreen: true,
	}, nil
}

// The centered OpenCode home can show multiple status segments before its
// version (MCP, plugin failures, and extension text). Only accept text ahead
// of the version on a marked status row, not an unrelated version suffix.
var reviewerHomeVersionFooter = regexp.MustCompile(`^(?:⊙[ \t]+[^\r\n]+[ \t]+)?v?\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$`)

// At 44–63 columns OpenCode 2.4.1 drops the version and command hints.
// Without the version, require the exact shape of the built-in counters.
const (
	reviewerHomeMCPCount    = `⊙[ \t]+\d+[ \t]+MCP(?:[ \t]+failed)?`
	reviewerHomePluginCount = `⊙[ \t]+\d+[ \t]+plugins?[ \t]+failed`
)

var reviewerHomeCompactFooter = regexp.MustCompile(`^(?:` + reviewerHomeMCPCount + `(?:[ \t]+` + reviewerHomePluginCount + `)?|` + reviewerHomePluginCount + `)$`)

func matchReviewerHomeFooter(row string) bool {
	row = strings.TrimSpace(row)
	return reviewerHomeVersionFooter.MatchString(row) || reviewerHomeCompactFooter.MatchString(row)
}

// matchReviewerFooter recognizes the actual prompt metadata row, which sits
// immediately above the bottom edge of the prompt box. A previous turn's
// label is not proof that its agent is still selected. Look only at the
// last prompt box in the current viewport; the fresh home screen centers it.
func matchReviewerFooter(reviewerID, screen string) bool {
	agent := workeragent.SessionAgentLabel(reviewerID)
	lines := strings.Split(strings.TrimRight(screen, " \t\r\n"), "\n")
	for i := len(lines) - 1; i > 0; i-- {
		edge := strings.TrimLeft(lines[i], " \t")
		if !strings.HasPrefix(edge, "╹▀") {
			continue
		}
		if i < len(lines)-8 && !matchReviewerHomeFooter(lines[len(lines)-1]) {
			return false
		}
		row := strings.TrimLeft(lines[i-1], " \t")
		if len(lines[i])-len(edge) != len(lines[i-1])-len(row) {
			return false
		}
		body, ok := strings.CutPrefix(row, "┃")
		if !ok {
			return false
		}
		name, model, ok := strings.Cut(strings.TrimSpace(body), "·")
		return ok && strings.TrimSpace(name) == agent && strings.TrimSpace(model) != ""
	}
	return false
}

// ReviewMessage returns the centrally-authored task for an existing pane.
func (r *Reviewer) ReviewMessage(_ context.Context, inv ports.ReviewInvocation) (string, error) {
	return inv.Prompt, nil
}

// ReviewRestoreCommand resumes the native conversation and reapplies the same
// final agent-level policy used for a fresh reviewer. A pending run's task is
// delivered after readiness, as in ReviewCommand, never as --prompt.
func (r *Reviewer) ReviewRestoreCommand(ctx context.Context, inv ports.ReviewInvocation) (ports.ReviewCommandSpec, bool, error) {
	restoreInv := inv
	restoreInv.Prompt = ""
	cmd, ok, err := agentrestore.Command(ctx, r.agent, restoreInv, agentrestore.Options{Permissions: ports.PermissionModeAcceptEdits})
	if err != nil || !ok {
		return cmd, ok, err
	}
	if strings.TrimSpace(inv.RunID) != "" {
		cmd.InitialMessage = inv.Prompt
	}
	var content string
	cmd.Argv, content, err = applyReviewerPolicy(cmd.Argv, inv.TaskPromptRoot)
	if err != nil {
		return ports.ReviewCommandSpec{}, false, err
	}
	cmd.Env, err = reviewerEnv(content, inv.ProjectEnv)
	if err != nil {
		return ports.ReviewCommandSpec{}, false, err
	}
	return cmd, true, nil
}

// reviewerEnv selects the reviewer agent and turns OpenCode's release
// highlights off, as the worker does when AO types its task: after an OpenCode
// update the first TUI opens a "What's new" dialog that hides the agent marker
// and swallows the typed task. A restored reviewer also gets the setting,
// because its task is typed too.
func reviewerEnv(configContent string, projectEnv map[string]string) (map[string]string, error) {
	cliContent, err := workeragent.CLIConfigContent(projectEnv)
	if err != nil {
		return nil, err
	}
	return map[string]string{
		"OPENCODE_CONFIG_CONTENT": configContent,
		workeragent.CLIConfigEnv:  cliContent,
	}, nil
}

// ReviewCancel stops the active OpenCode turn while preserving its pane.
func (r *Reviewer) ReviewCancel(context.Context) (ports.ReviewCancelSpec, error) {
	return ports.ReviewCancelSpec{
		Mode:       ports.ReviewCancelInput,
		Inputs:     []string{"\x1b", "\x1b"},
		InputDelay: 150 * time.Millisecond,
	}, nil
}

type permissionRule struct {
	Action   string `json:"action"`
	Resource string `json:"resource"`
	Effect   string `json:"effect"`
}

func applyReviewerPolicy(argv []string, taskPromptRoot string) ([]string, string, error) {
	contentIndex := -1
	for i, arg := range argv {
		if strings.HasPrefix(arg, configContentPrefix) {
			contentIndex = i
			break
		}
	}
	if contentIndex < 0 {
		return nil, "", fmt.Errorf("opencode-v2 reviewer: worker command has no inline config")
	}

	config := map[string]json.RawMessage{}
	if err := json.Unmarshal([]byte(strings.TrimPrefix(argv[contentIndex], configContentPrefix)), &config); err != nil || config == nil {
		return nil, "", fmt.Errorf("opencode-v2 reviewer: worker inline config must be a JSON object")
	}
	var defaultAgent string
	if err := json.Unmarshal(config["default_agent"], &defaultAgent); err != nil || strings.TrimSpace(defaultAgent) == "" {
		return nil, "", fmt.Errorf("opencode-v2 reviewer: worker inline config has no default agent")
	}
	agents := map[string]json.RawMessage{}
	if err := json.Unmarshal(config["agents"], &agents); err != nil || agents == nil {
		return nil, "", fmt.Errorf("opencode-v2 reviewer: worker inline config agents must be an object")
	}
	agent := map[string]any{}
	if err := json.Unmarshal(agents[defaultAgent], &agent); err != nil || agent == nil {
		return nil, "", fmt.Errorf("opencode-v2 reviewer: default agent %q must be an object", defaultAgent)
	}
	agent["permissions"] = reviewerPermissions(taskPromptRoot)

	var err error
	agents[defaultAgent], err = json.Marshal(agent)
	if err != nil {
		return nil, "", fmt.Errorf("opencode-v2 reviewer: encode default agent: %w", err)
	}
	config["agents"], err = json.Marshal(agents)
	if err != nil {
		return nil, "", fmt.Errorf("opencode-v2 reviewer: encode agents: %w", err)
	}
	data, err := json.Marshal(config)
	if err != nil {
		return nil, "", fmt.Errorf("opencode-v2 reviewer: encode inline config: %w", err)
	}
	content := string(data)
	argv[contentIndex] = configContentPrefix + content
	return argv, content, nil
}

// OpenCode 2 resolves ordered rules by the last match. The catch-all therefore
// comes first, followed only by the inspection and reporting exceptions AO's
// reviewer task requires. Because these rules belong to the selected agent,
// they are evaluated after caller/project global rules and cannot inherit a
// saved broad approval from that agent's existing config.
func reviewerPermissions(taskPromptRoot string) []permissionRule {
	rules := []permissionRule{
		{Action: "*", Resource: "*", Effect: "deny"},
		{Action: "read", Resource: "*", Effect: "allow"},
		{Action: "glob", Resource: "*", Effect: "allow"},
		{Action: "grep", Resource: "*", Effect: "allow"},
	}
	if taskPromptRoot != "" {
		rules = append(rules, permissionRule{
			Action:   "external_directory",
			Resource: filepath.ToSlash(filepath.Join(taskPromptRoot, "**")),
			Effect:   "allow",
		})
	}
	// OpenCode 2's shell scanner checks each command node separately (a pipeline
	// is split, and a redirected command's resource includes its redirect), so
	// every rule below matches a single command, never a whole pipeline.
	for _, resource := range []string{
		"gh api repos/*",
		"git cat-file *",
		"git diff *",
		"git log *",
		"git ls-tree *",
		"git merge-base *",
		"git rev-list *",
		"git rev-parse *",
		"git show *",
		"git status *",
		"ao review submit --session * --run * --verdict * --body -",
		"ao review post-github",
		"base64 --decode",
		"base64 -D",
		"printf '%s' '*'",
	} {
		rules = append(rules, permissionRule{Action: "shell", Resource: resource, Effect: "allow"})
	}
	// Later rules win, so the mutating shapes below override the broad allows
	// above. The fixed post-github command validates the endpoint and passes
	// it directly to gh, so the shell only needs read access through gh api.
	// Options are denied, then the read-only output options are allowed again
	// after the endpoint; every rule after them still applies.
	for _, resource := range []string{"gh api -*", "gh api * -*"} {
		rules = append(rules, permissionRule{Action: "shell", Resource: resource, Effect: "deny"})
	}
	for _, resource := range []string{"gh api repos/* --jq *", "gh api repos/* -q *", "gh api repos/* --paginate"} {
		rules = append(rules, permissionRule{Action: "shell", Resource: resource, Effect: "allow"})
	}
	for _, resource := range []string{
		// Every other gh api short option, which also covers clusters such
		// as -iXPOST, and the long options that write, add headers, or
		// change the host. Matching can be case-sensitive, so the uppercase
		// short options have their own rules.
		"gh api * -F*", "gh api * -H*", "gh api * -X*",
		"gh api * -f*", "gh api * -h*", "gh api * -i*", "gh api * -p*", "gh api * -t*", "gh api * -x*",
		"gh api * --cache*", "gh api * --field*", "gh api * --header*", "gh api * --hostname*",
		"gh api * --input*", "gh api * --method*", "gh api * --raw-field*", "gh api * --verbose*",
		// Quoting, escapes, and expansions could spell an option the rules
		// above do not see. OpenCode reads a backslash as "/", so a slash
		// after an option, or a word starting with "/-", is an escape.
		"gh api *\"*", "gh api *'*", "gh api *$*", "gh api *{*", "gh api *\t*", "gh api *\n*",
		"gh api * -*/*", "gh api * -[*", "gh api * /-*",
		// No git argument starts with an escaped hyphen, but the shell would
		// pass one on as an option such as --output.
		"git * /-*", "git *\t/-*",
		"gh api *>*",
		"git *>*",
		"ao review submit *>*",
		"gh api *<*",
		"git *<*",
		"ao review submit *<*",
		"gh api *|*",
		"git *|*",
		"ao review submit *|*",
		"gh api *;*",
		"git *;*",
		"ao review submit *;*",
		"gh api *&*",
		"git *&*",
		"ao review submit *&*",
		"gh api *`*",
		"git *`*",
		"ao review submit *`*",
		"gh api *$(*",
		"git *$(*",
		"ao review submit *$(*",
		"git diff *--output*",
		"git log *--output*",
		"git show *--output*",
		// rev-list parses diff options too, so --output would open and
		// truncate a file. Git does not accept an abbreviation of it, but
		// quotes, escapes, and expansions could spell it. A backslash escape
		// reads as "/" between its letters in any argument position, so any
		// command with those letters in order after a hyphen is denied; a ref
		// whose name contains them needs its commit id instead.
		"git rev-list *-*o*u*t*p*u*t*",
		"git rev-list *\"*", "git rev-list *'*", "git rev-list *$*", "git rev-list *{*",
		"git rev-list *[*",
		// cat-file's --textconv and --filters run the repository's configured
		// conversion commands, and git also accepts any unambiguous prefix of
		// them, so every long option is denied; -p, -t, -s, and -e remain.
		// Quotes, escapes, and expansions could build a long option the
		// shell would pass on, so they are denied too.
		"git cat-file *--*",
		"git cat-file *\"*", "git cat-file *'*", "git cat-file *$*", "git cat-file *{*",
		"git cat-file *[*", "git cat-file *-/*",
	} {
		rules = append(rules, permissionRule{Action: "shell", Resource: resource, Effect: "deny"})
	}
	for _, resource := range []string{
		"ao review submit *--reviews*",
		// Reviewer payloads are base64, so shell syntax is never needed
		// anywhere in the printf resource.
		"printf *>*", "printf *<*", "printf *|*", "printf *;*", "printf *&*",
		"printf *$*", "printf *`*", "printf *\n*",
	} {
		rules = append(rules, permissionRule{Action: "shell", Resource: resource, Effect: "deny"})
	}
	return rules
}
