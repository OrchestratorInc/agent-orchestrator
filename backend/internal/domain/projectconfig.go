package domain

import (
	"fmt"
	"path/filepath"
	"reflect"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

// ProjectConfig is the typed per-project configuration — the SQLite twin of the
// legacy agent-orchestrator.yaml `projects.<id>` block. It is persisted as one
// JSON blob per project and resolved at spawn. Each field is typed and
// validated; there is no free-form map.
//
// Only fields with a live consumer are modeled: DefaultBranch, Env, Symlinks,
// PostCreate, AgentConfig, prompt rules, and the role overrides are consumed at
// spawn; SessionPrefix feeds the display prefix. Settings whose consumers do not
// yet exist (tracker/SCM per-project config) are intentionally absent and land in
// focused follow-up PRs alongside the code that reads them.
type ProjectConfig struct {
	// CanonicalRepoURL explicitly trusts one upstream repository for PR claims.
	// Numeric PR references use this repository when set; checkout/push stays on origin.
	CanonicalRepoURL string `json:"canonicalRepoURL,omitempty"`
	// DefaultBranch is the base branch new session worktrees are created from.
	// Empty and DefaultBranchAuto both mean infer each repository's Git default.
	DefaultBranch string `json:"defaultBranch,omitempty"`
	// SessionPrefix overrides the displayed session-id prefix.
	SessionPrefix string `json:"sessionPrefix,omitempty"`

	// Env are extra environment variables forwarded into worker session
	// runtimes. The AO_ namespace is reserved for AO-owned variables.
	Env map[string]string `json:"env,omitempty"`
	// Symlinks are repo-relative paths symlinked into each session workspace.
	Symlinks []string `json:"symlinks,omitempty"`
	// PostCreate are shell commands run in the workspace after it is created,
	// each for at most its own time limit (ParseTimedScriptCommand) or
	// DefaultScriptStepTimeoutMinutes.
	PostCreate []string `json:"postCreate,omitempty"`
	// PreRemove are shell commands run before an AO-managed Git worktree is
	// permanently removed, each within its own time limit when it sets one.
	PreRemove []string `json:"preRemove,omitempty"`

	// AgentRules are project-specific standing instructions for worker sessions.
	AgentRules string `json:"agentRules,omitempty"`
	// AgentRulesFile is a repo-relative Markdown/text file whose contents are
	// appended to AgentRules for worker sessions.
	AgentRulesFile string `json:"agentRulesFile,omitempty"`
	// OrchestratorRules are project-specific standing instructions for
	// orchestrator sessions.
	OrchestratorRules string `json:"orchestratorRules,omitempty"`
	// OrchestratorRulesFile is a repo-relative Markdown/text file whose contents
	// are appended to OrchestratorRules for orchestrator sessions.
	OrchestratorRulesFile string `json:"orchestratorRulesFile,omitempty"`

	// AgentConfig is the default agent config for the project.
	AgentConfig AgentConfig `json:"agentConfig,omitempty"`
	// Worker and Orchestrator are role-specific harness/agent-config overrides.
	Worker       RoleOverride `json:"worker,omitempty"`
	Orchestrator RoleOverride `json:"orchestrator,omitempty"`

	// Reviewers names the agent(s) that review a worker's PR when a review is
	// triggered. It is configured independently of the Worker override; an empty
	// list falls back to claude-code (see ResolveReviewerHarness).
	Reviewers []ReviewerConfig `json:"reviewers,omitempty"`
	// TrackerIntake controls issue-driven worker spawning. It is opt-in and
	// read-only toward the tracker in v1: matching issues spawn sessions, but the
	// tracker is not commented on or transitioned.
	TrackerIntake TrackerIntakeConfig `json:"trackerIntake,omitempty"`

	// ContainerReap controls whether AO reaps a worker session's ao.session-
	// labeled Docker containers on terminal state / kill. Enabled by default;
	// set Disabled to opt a project out entirely. Per-container sparing uses
	// the ao.spare=true label instead (see dockerreap.SpareLabel) so the
	// opt-out travels with the container at `docker run` time rather than
	// drifting out of sync with a project-config list.
	ContainerReap ContainerReapConfig `json:"containerReap,omitempty"`

	// AutoReview controls whether new worker sessions spawned for this project
	// have automatic PR review enabled by default. The default (false) leaves
	// sessions with auto-review off; enabling it copies the setting into each
	// new session at spawn time. Users can still override the per-session toggle
	// after spawn.
	AutoReview bool `json:"autoReview,omitempty"`

	// TerminateOnPRMerge controls whether new worker sessions spawned for this project
	// have PR-merge auto-termination enabled by default. Nil falls back to the
	// user/global default. Users can still override the per-session toggle after spawn.
	TerminateOnPRMerge *bool `json:"terminateOnPrMerge,omitempty"`

	// AutoInjectCI controls whether new sessions spawned for this project start
	// with failing CI checks and merge conflicts sent to their agent to fix.
	// Nil keeps the default (on). Users can still change the per-session toggle
	// after spawn.
	AutoInjectCI *bool `json:"autoInjectCI,omitempty"`

	// AutoInjectReview controls whether new sessions spawned for this project
	// start with PR review comments sent to their agent to fix. Nil keeps the
	// default (on). Users can still change the per-session toggle after spawn.
	AutoInjectReview *bool `json:"autoInjectReview,omitempty"`

	// WorkersRequestReview changes what worker sessions are told about AO's
	// native reviewer. When set, a worker requests an AO review of its own PR
	// (`ao review trigger`) once the PR is pushed and verified, and again after
	// each fix it pushes. When unset (the default), workers are still taught
	// the feature but check with the user or orchestrator before using it.
	// Read at spawn, when the worker prompt is built.
	WorkersRequestReview bool `json:"workersRequestReview,omitempty"`

	// BrowserTemporary opens every session's desktop browser in a Temporary,
	// signed-out profile that is cleared when the session ends, instead of the
	// user's persistent default profile. A profile the user picks for one
	// session still wins. Read by the desktop app when a session's browser opens.
	BrowserTemporary bool `json:"browserTemporary,omitempty"`

	// Attribution turns off parts of Orchestrator's credit on this project's
	// commits and PRs. It only matters while the Orchestrator attribution beta
	// (Settings, Advanced) is on; then every part is on unless disabled here.
	// Read at spawn.
	Attribution AttributionConfig `json:"attribution,omitempty"`

	// WorkerHosts is the pool of account machines this project's workers run
	// on. Empty keeps every worker on this machine. When set, `ao spawn` puts
	// each new worker on the least busy reachable host in the pool, so one
	// orchestrator spreads its workers across machines. The CLI reads it: only
	// the CLI holds the account sign-in that reaches other machines.
	WorkerHosts []ProjectWorkerHost `json:"workerHosts,omitempty"`
}

// WorkerHostLocal names this machine in a project's worker host pool.
const WorkerHostLocal = "local"

// MaxProjectWorkerHosts bounds the pool, which `ao spawn` probes host by host.
const MaxProjectWorkerHosts = 16

// MaxWorkerHostWorkers bounds a host's maxWorkers.
const MaxWorkerHostWorkers = 256

// maxWorkerHostNameLen bounds a host name or id.
const maxWorkerHostNameLen = 128

// ProjectWorkerHost is one machine in a project's worker host pool.
type ProjectWorkerHost struct {
	// Host is an account machine's name or id from `ao hosts`, or "local"
	// for this machine.
	Host string `json:"host"`
	// Project is the project's id on that machine. Empty means the same id
	// as here.
	Project string `json:"project,omitempty"`
	// MaxWorkers caps the live worker sessions the host runs, counted across
	// all of its projects. Zero means no cap.
	MaxWorkers int `json:"maxWorkers,omitempty"`
}

// IsLocal reports whether the entry names this machine.
func (h ProjectWorkerHost) IsLocal() bool {
	return strings.EqualFold(h.Host, WorkerHostLocal)
}

func validateWorkerHosts(hosts []ProjectWorkerHost) error {
	if len(hosts) > MaxProjectWorkerHosts {
		return errors.Errorf("workerHosts: at most %d hosts", MaxProjectWorkerHosts)
	}
	seen := make(map[string]bool, len(hosts))
	for i, h := range hosts {
		field := fmt.Sprintf("workerHosts[%d]", i)
		switch {
		case strings.TrimSpace(h.Host) == "":
			return errors.Errorf("%s.host: required", field)
		case strings.TrimSpace(h.Host) != h.Host:
			return errors.Errorf("%s.host: must not have leading or trailing whitespace", field)
		case len(h.Host) > maxWorkerHostNameLen:
			return errors.Errorf("%s.host: at most %d characters", field, maxWorkerHostNameLen)
		case strings.EqualFold(h.Host, "cloud"):
			return errors.Errorf("%s.host: Orchestrator Cloud is not a worker host; use `ao task start --host cloud`", field)
		case strings.ContainsFunc(h.Host, func(r rune) bool { return r < ' ' || r == 0x7f }):
			return errors.Errorf("%s.host: must not contain control characters", field)
		}
		folded := strings.ToLower(h.Host)
		if seen[folded] {
			return errors.Errorf("%s.host: %q is listed twice", field, h.Host)
		}
		seen[folded] = true
		if h.IsLocal() && h.Project != "" {
			return errors.Errorf("%s.project: must be empty for local, which is this project", field)
		}
		if err := validateNoWhitespaceField(field+".project", h.Project); err != nil {
			return err
		}
		if err := validateNameComponent(field+".project", h.Project); err != nil {
			return err
		}
		if h.MaxWorkers < 0 || h.MaxWorkers > MaxWorkerHostWorkers {
			return errors.Errorf("%s.maxWorkers: must be between 0 (no cap) and %d", field, MaxWorkerHostWorkers)
		}
	}
	return nil
}

// AttributionConfig is the per-project opt-out for Orchestrator attribution.
// Opt-out fields keep the zero value meaning "on", so existing projects get
// the default without a migration.
type AttributionConfig struct {
	// DisableCommitTrailer stops the Co-authored-by: orchestrator-inc[bot] trailer on
	// commits made in this project's session worktrees.
	DisableCommitTrailer bool `json:"disableCommitTrailer,omitempty"`
	// DisablePRFooter stops the "Generated by Orchestrator" line at the end of
	// PR bodies that agents write.
	DisablePRFooter bool `json:"disablePRFooter,omitempty"`
}

// ContainerReapConfig is the project-level opt-out for #2652's Docker
// container reaping on session terminal state.
type ContainerReapConfig struct {
	// Disabled turns off container reaping for every session in this project.
	// Per-container sparing (ao.spare=true) is unaffected either way.
	Disabled bool `json:"disabled,omitempty"`
}

// ReviewerConfig names one reviewer agent by harness. The harness is drawn from
// the reviewer vocabulary (ReviewerHarness), which is distinct from the worker
// AgentHarness set.
type ReviewerConfig struct {
	Harness     ReviewerHarness `json:"harness"`
	AgentConfig AgentConfig     `json:"agentConfig,omitempty"`
}

// FallbackReviewerHarness is the reviewer used when a project configures none
// and the worker's harness is not itself a supported reviewer.
const FallbackReviewerHarness = ReviewerClaudeCode

// ResolveReviewerHarness picks the reviewer harness for a worker. A configured
// reviewer wins. Otherwise only the original, unattended-safe reviewer set is
// inherited from the worker. Every other reviewer requires explicit selection,
// so adding an experimental adapter never silently changes an existing project.
func (c ProjectConfig) ResolveReviewerHarness(worker AgentHarness) ReviewerHarness {
	if len(c.Reviewers) > 0 {
		return c.Reviewers[0].Harness
	}
	switch worker {
	case HarnessClaudeCode:
		return ReviewerClaudeCode
	case HarnessCodex:
		return ReviewerCodex
	case HarnessOpenCode:
		return ReviewerOpenCode
	case HarnessMuse:
		return ReviewerMuse
	case HarnessKimchi:
		return ReviewerKimchi
	}
	return FallbackReviewerHarness
}

// DefaultWorkerReviewer is the reviewer a project gets when it configures no
// reviewer: the project's default worker agent, with that worker's model and
// effort. It returns an empty harness when the project pins no worker agent,
// or when that agent has no unattended-safe reviewer (see
// ResolveReviewerHarness), so callers keep their existing fallback.
//
// Only model and effort carry over. Permissions and mode are worker settings;
// a reviewer's sandbox is owned by its adapter and must never inherit a
// worker's bypass permissions.
func (c ProjectConfig) DefaultWorkerReviewer() (ReviewerHarness, AgentConfig) {
	worker := c.Worker.Harness
	if worker == "" {
		return "", AgentConfig{}
	}
	harness := c.ResolveReviewerHarness(worker)
	if string(harness) != string(worker) {
		return "", AgentConfig{}
	}
	config := AgentConfig{Model: c.AgentConfig.Model, Effort: c.AgentConfig.Effort}
	if c.Worker.AgentConfig.Model != "" {
		config.Model = c.Worker.AgentConfig.Model
	}
	if c.Worker.AgentConfig.Effort != "" {
		config.Effort = c.Worker.AgentConfig.Effort
	}
	return harness, config
}

// RoleOverride overrides the harness and/or agent config for a session role.
type RoleOverride struct {
	Harness     AgentHarness `json:"agent,omitempty"`
	AgentConfig AgentConfig  `json:"agentConfig,omitempty"`
}

const (
	// DefaultBranchAuto tells callers to infer the Git default branch for each
	// repository instead of naming one branch for the whole project.
	DefaultBranchAuto = "auto"
	// DefaultBranchName is the branch AO selects when it creates a repository.
	// Automatic resolution never uses it as a guess for existing repositories.
	DefaultBranchName = "main"
)

// DefaultProjectConfig returns the config a project has when it sets nothing:
// automatic per-repository branch resolution. Every other field defaults to
// its zero value (no env/symlinks/post-create, agent + role defaults).
func DefaultProjectConfig() ProjectConfig {
	return ProjectConfig{
		DefaultBranch: DefaultBranchAuto,
	}
}

// WithDefaults overlays DefaultProjectConfig onto c, filling only fields the
// project left unset. A set field is always preserved.
func (c ProjectConfig) WithDefaults() ProjectConfig {
	def := DefaultProjectConfig()
	if c.DefaultBranch == "" {
		c.DefaultBranch = def.DefaultBranch
	}
	c.TrackerIntake = c.TrackerIntake.WithDefaults()
	return c
}

// WorktreeBaseBranch translates project configuration into the workspace
// interface. An empty value tells the workspace adapter to resolve a remote
// HEAD independently for the repository it is materializing.
func (c ProjectConfig) WorktreeBaseBranch() string {
	branch := c.WithDefaults().DefaultBranch
	if branch == DefaultBranchAuto {
		return ""
	}
	return branch
}

// IsZero reports whether the config carries no settings, so storage can persist
// SQL NULL and resolution can skip an empty config.
func (c ProjectConfig) IsZero() bool {
	return reflect.DeepEqual(c, ProjectConfig{})
}

// Validate rejects values outside the typed vocabulary so a bad config is
// refused when it is set (CLI/API) rather than surfacing at spawn.
func (c ProjectConfig) Validate() error {
	if c.CanonicalRepoURL != "" {
		if err := c.ValidateCanonicalRepository(c.CanonicalRepoURL); err != nil {
			return err
		}
	}
	if err := c.AgentConfig.Validate(); err != nil {
		return err
	}
	if err := validateNameComponent("sessionPrefix", c.SessionPrefix); err != nil {
		return err
	}
	seenEnv := make(map[string]bool, len(c.Env))
	for key, value := range c.Env {
		if !validEnvName(key) || strings.ContainsRune(value, '\x00') {
			return errors.Errorf("env %q: invalid variable name or value", key)
		}
		folded := strings.ToUpper(key)
		if strings.HasPrefix(folded, "AO_") {
			return errors.Errorf("env %q: AO_ prefix is reserved", key)
		}
		if seenEnv[folded] {
			return errors.Errorf("env %q: duplicate variable name", key)
		}
		seenEnv[folded] = true
	}
	for role, ro := range map[string]RoleOverride{"worker": c.Worker, "orchestrator": c.Orchestrator} {
		if ro.Harness != "" && !ro.Harness.IsKnown() {
			return errors.Errorf("%s.agent: unknown harness %q", role, ro.Harness)
		}
		if err := ro.AgentConfig.Validate(); err != nil {
			return errors.Errorf("%s.%w", role, err)
		}
	}
	for _, s := range c.Symlinks {
		if err := validateRepoRelative(s); err != nil {
			return errors.Errorf("symlink %q: %w", s, err)
		}
	}
	if err := validateScriptSteps("postCreate", c.PostCreate); err != nil {
		return err
	}
	if err := validateScriptSteps("preRemove", c.PreRemove); err != nil {
		return err
	}
	if err := validateRepoRelative(c.AgentRulesFile); err != nil {
		return errors.Errorf("agentRulesFile %q: %w", c.AgentRulesFile, err)
	}
	if err := validateRepoRelative(c.OrchestratorRulesFile); err != nil {
		return errors.Errorf("orchestratorRulesFile %q: %w", c.OrchestratorRulesFile, err)
	}
	for i, rv := range c.Reviewers {
		if !rv.Harness.IsKnown() {
			return errors.Errorf("reviewers[%d].harness: unknown harness %q", i, rv.Harness)
		}
		if err := rv.AgentConfig.Validate(); err != nil {
			return errors.Errorf("reviewers[%d].agentConfig: %w", i, err)
		}
	}
	if err := c.TrackerIntake.Validate(); err != nil {
		return err
	}
	return validateWorkerHosts(c.WorkerHosts)
}

func validEnvName(name string) bool {
	if name == "" {
		return false
	}
	for i, r := range name {
		if r == '_' || r >= 'A' && r <= 'Z' || r >= 'a' && r <= 'z' || i > 0 && r >= '0' && r <= '9' {
			continue
		}
		return false
	}
	return true
}

func validateNoWhitespaceField(name, value string) error {
	if value == "" {
		return nil
	}
	if strings.TrimSpace(value) != value {
		return errors.Errorf("%s: must not have leading or trailing whitespace", name)
	}
	return nil
}

func validateNameComponent(name, value string) error {
	trimmed := strings.TrimSpace(value)
	if trimmed == "" {
		return nil
	}
	if strings.ContainsAny(trimmed, `/\`) || trimmed == "." || trimmed == ".." {
		return errors.Errorf("%s: must not contain path separators or traversal components", name)
	}
	return nil
}

// validateRepoRelative refuses paths that would let a project config escape
// its repo root: absolute paths and any ".." segment (before or after Clean).
// The same guard runs at spawn time as defense-in-depth, but enforcing it here
// rejects bad config when it is set rather than at every later spawn.
func validateRepoRelative(p string) error {
	trimmed := strings.TrimSpace(p)
	if trimmed == "" {
		return nil
	}
	if filepath.IsAbs(trimmed) || strings.HasPrefix(trimmed, "/") || strings.HasPrefix(trimmed, `\`) {
		return errors.Errorf("path must be repo-relative and must not escape the project root")
	}
	clean := filepath.Clean(trimmed)
	if clean == "." || clean == ".." || strings.HasPrefix(clean, ".."+string(filepath.Separator)) {
		return errors.Errorf("path must be repo-relative and must not escape the project root")
	}
	for _, seg := range strings.Split(filepath.ToSlash(clean), "/") {
		if seg == ".." {
			return errors.Errorf("path must be repo-relative and must not escape the project root")
		}
	}
	return nil
}
