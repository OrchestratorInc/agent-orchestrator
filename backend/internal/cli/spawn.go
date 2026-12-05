package cli

import (
	"context"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/spf13/cobra"
	"github.com/spf13/pflag"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/sessionenv"
)

// maxDisplayNameLen caps the sidebar label set by `--name`. Mirrored by the
// daemon's spawn handler so a direct API call is held to the same limit.
const maxDisplayNameLen = 100

type spawnOptions struct {
	project         string
	standalone      bool
	harness         string
	kind            string
	mode            string
	branch          string
	baseBranch      string
	prompt          string
	issue           string
	name            string
	model           string
	output          string
	effort          string
	permission      string
	account         string
	claimPR         string
	noTakeover      bool
	review          bool
	skipAgentCheck  bool
	json            bool
	trackerProvider string
	// repos are a bot's repos the worker works in. The bot is the calling
	// session's; the daemon refuses repos that are not its own.
	repos []string
}

// spawnRequest mirrors the daemon's SpawnSessionRequest body for
// POST /api/v1/sessions. The CLI keeps its own copy so it need not import httpd.
type spawnRequest struct {
	ProjectID           string   `json:"projectId,omitempty"`
	IssueID             string   `json:"issueId,omitempty"`
	ParentSessionID     string   `json:"parentSessionId,omitempty"`
	Repos               []string `json:"repos,omitempty"`
	TrackerProvider     string   `json:"trackerProvider,omitempty"`
	Kind                string   `json:"kind,omitempty"`
	Mode                string   `json:"mode,omitempty"`
	Harness             string   `json:"harness,omitempty"`
	Branch              string   `json:"branch,omitempty"`
	BaseBranch          string   `json:"baseBranch,omitempty"`
	Prompt              string   `json:"prompt,omitempty"`
	Model               string   `json:"model,omitempty"`
	Effort              string   `json:"effort,omitempty"`
	EffortOverride      *bool    `json:"effortOverride,omitempty"`
	ApprovalMode        string   `json:"approvalMode,omitempty"`
	AccountID           string   `json:"accountId,omitempty"`
	RequestedOutput     string   `json:"requestedOutput,omitempty"`
	DisplayName         string   `json:"displayName"`
	DisplayNameExplicit bool     `json:"displayNameExplicit,omitempty"`
	TerminateOnPRMerge  *bool    `json:"terminateOnPrMerge,omitempty"`
	// Async publishes a Chat session as starting, with its prompt queued, before
	// the worktree and agent are up, as the desktop's new task does. The CLI
	// then waits for the start to settle so failures still reach the caller.
	Async bool `json:"async,omitempty"`
}

type spawnedSession struct {
	ID             string `json:"id"`
	Status         string `json:"status"`
	DisplayName    string `json:"displayName"`
	ProvisionState string `json:"provisionState,omitempty"`
	ProvisionError string `json:"provisionError,omitempty"`
	IsTerminated   bool   `json:"isTerminated,omitempty"`
}

type spawnResult struct {
	Session           spawnedSession `json:"session"`
	PromptBytes       int            `json:"promptBytes,omitempty"`
	SystemPromptBytes int            `json:"systemPromptBytes,omitempty"`
}

func newSpawnCommand(ctx *commandContext) *cobra.Command {
	var opts spawnOptions
	cmd := &cobra.Command{
		Use:   "spawn",
		Short: "Spawn an agent session",
		Long: "Spawn an agent session in a registered project, or a standalone worker with --standalone.\n\n" +
			"The session runs the chosen agent in a\n" +
			"fresh isolated workspace. Git projects use worktrees; standalone agents use an Orchestrator-managed plain directory.",
		Args: noArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			if opts.standalone && strings.TrimSpace(opts.project) != "" {
				return usageError{fmt.Errorf("--standalone and --project cannot be used together")}
			}
			if opts.noTakeover && opts.claimPR == "" {
				return usageError{fmt.Errorf("--no-takeover requires --claim-pr")}
			}
			if opts.review && opts.claimPR == "" {
				return usageError{fmt.Errorf("--review requires --claim-pr")}
			}
			if opts.review && opts.kind != "" && opts.kind != "worker" {
				return usageError{fmt.Errorf("--review sessions must be workers; --kind orchestrator is not supported with --review")}
			}
			name := strings.TrimSpace(opts.name)
			if name == "" {
				return usageError{fmt.Errorf("--name is required")}
			}
			if utf8.RuneCountInString(name) > maxDisplayNameLen {
				return usageError{fmt.Errorf("--name must be %d characters or fewer", maxDisplayNameLen)}
			}

			// Rejected here rather than forwarded, so a typo exits 2 as a usage
			// error instead of reaching the daemon as an unsupported mode.
			if opts.mode != "" && opts.mode != "chat" && opts.mode != "tui" {
				return usageError{fmt.Errorf(`--mode must be "chat" or "tui"`)}
			}
			if opts.kind != "" && opts.kind != "worker" && opts.kind != "orchestrator" {
				return usageError{fmt.Errorf(`--kind must be "worker" or "orchestrator"`)}
			}
			botWorker := len(opts.repos) > 0
			if botWorker {
				if err := checkBotSpawn(&opts); err != nil {
					return err
				}
			} else if botScratchSpawn(opts) {
				if err := checkBotScratchSpawn(&opts); err != nil {
					return err
				}
				botWorker = true
			}
			if opts.standalone {
				if opts.kind != "" && opts.kind != "worker" {
					return usageError{fmt.Errorf("standalone sessions must be workers")}
				}
				if strings.TrimSpace(opts.branch) != "" || strings.TrimSpace(opts.baseBranch) != "" || strings.TrimSpace(opts.issue) != "" || strings.TrimSpace(opts.claimPR) != "" {
					return usageError{fmt.Errorf("standalone sessions do not support --branch, --base, --issue, or --claim-pr")}
				}
				if strings.TrimSpace(opts.harness) == "" {
					return usageError{fmt.Errorf("--agent is required with --standalone")}
				}
				opts.kind = "worker"
			}
			if opts.kind == "" {
				opts.kind = "worker"
			}
			if opts.output != "" && opts.output != "artifact" {
				return usageError{fmt.Errorf(`--output must be "artifact"`)}
			}
			if opts.output != "" && opts.kind != "worker" {
				return usageError{fmt.Errorf("--output is supported for worker sessions only")}
			}

			tp := strings.TrimSpace(opts.trackerProvider)
			if tp == "" {
				tp = "github"
			}
			if tp != "github" && tp != "gitlab" {
				return usageError{fmt.Errorf(`--tracker-provider must be "github" or "gitlab"`)}
			}
			opts.trackerProvider = tp

			var project projectDetails
			var err error
			if !opts.standalone && !botWorker {
				project, err = ctx.resolveSpawnProject(cmd.Context(), opts.project)
				if err != nil {
					return err
				}
				opts.project = project.ID
			}

			role := opts.kind
			if opts.review && opts.kind == "worker" {
				role = "reviewer"
			}
			// The bot worker path keeps its own harness handling (checkBotSpawn
			// validates the explicit agent); reviewer routing, model/effort
			// inheritance and approval-mode pinning only apply to normal
			// project spawns.
			var reviewer *reviewerConfig
			reviewerHarnessMatches := false
			approvalMode := strings.TrimSpace(opts.permission)
			inheritedEffort := false
			if !botWorker {
				opts.harness = resolveSpawnHarness(opts.harness, role, project)
				if role == "reviewer" && project.Config != nil && len(project.Config.Reviewers) > 0 {
					reviewer = &project.Config.Reviewers[0]
				}
				if reviewer != nil {
					pinned := strings.TrimSpace(reviewer.Harness)
					// An empty pinned harness in the config must NOT match every harness
					// the caller passes; it means "whatever the resolver chose", which is
					// opts.harness after resolveSpawnHarness ran. Only treat it as a match
					// when the resolver already resolved the reviewer's own harness from the
					// config (i.e. no explicit --agent was passed that overrides the reviewer).
					if pinned == "" {
						// Empty config harness: match only when the caller did not force a
						// different agent (the resolved harness came from the reviewer config).
						explicit := strings.TrimSpace(opts.harness) // already resolved
						reviewerHarnessMatches = explicit == "" || explicit == resolveSpawnHarness("", "reviewer", project)
					} else {
						reviewerHarnessMatches = pinned == opts.harness
					}
				}
				// Only inherit reviewer model when role is reviewer and no explicit model
				if role == "reviewer" && reviewerHarnessMatches && opts.model == "" &&
					reviewer != nil && reviewer.AgentConfig != nil {
					opts.model = reviewer.AgentConfig.Model
				}
				// Only inherit reviewer effort when the model was inherited from the
				// reviewer too (or equals the reviewer's model). Reviewer effort is
				// tuned for the reviewer's model; attaching it to a caller-picked model
				// would fail the daemon's strict catalog check.
				reviewerModel := ""
				if reviewer != nil && reviewer.AgentConfig != nil {
					reviewerModel = reviewer.AgentConfig.Model
				}
				modelMatchesReviewer := opts.model == "" || opts.model == reviewerModel
				if role == "reviewer" && reviewerHarnessMatches && opts.effort == "" && modelMatchesReviewer &&
					reviewer != nil && reviewer.AgentConfig != nil {
					opts.effort = reviewer.AgentConfig.Effort
					inheritedEffort = opts.effort != ""
				}
				// A review spawn can run on a different agent than the worker. The
				// daemon merges the worker role's permissions into any worker-kind
				// session, so inherit the reviewer's own permission policy when it
				// has one and the harness matches the reviewer config, and otherwise
				// pin a non-escalating mode rather than let a worker's
				// bypass-permissions reach a rerouted reviewer agent.
				if role == "reviewer" && approvalMode == "" {
					switch {
					case reviewerHarnessMatches && reviewer != nil && reviewer.AgentConfig != nil && strings.TrimSpace(reviewer.AgentConfig.Permissions) != "":
						approvalMode = strings.TrimSpace(reviewer.AgentConfig.Permissions)
					case reviewerRunsOnDifferentAgent(project, opts.harness):
						approvalMode = string(domain.PermissionModeDefault)
					}
				}
			}

			if isScratchProject(project) {
				if strings.TrimSpace(opts.branch) != "" {
					return usageError{fmt.Errorf("scratch projects do not support --branch")}
				}
				if strings.TrimSpace(opts.baseBranch) != "" {
					return usageError{fmt.Errorf("scratch projects do not support --base")}
				}
				if strings.TrimSpace(opts.claimPR) != "" {
					return usageError{fmt.Errorf("scratch projects do not support --claim-pr")}
				}
			}

			if !opts.skipAgentCheck && opts.harness != "" {
				if err := ctx.preflightSpawnAgentAuth(cmd.Context(), cmd, opts.harness); err != nil {
					return err
				}
			}
			claimRef := ""
			if opts.claimPR != "" {
				claimRef, err = ctx.resolvePRRef(cmd.Context(), opts.claimPR, project)
				if err != nil {
					return err
				}
			}
			var effortOverride *bool
			if inheritedEffort {
				override := false
				effortOverride = &override
			} else if strings.TrimSpace(opts.effort) != "" {
				override := true
				effortOverride = &override
			}
			req := spawnRequest{
				ProjectID:           opts.project,
				IssueID:             opts.issue,
				ParentSessionID:     strings.TrimSpace(os.Getenv("AO_SESSION_ID")),
				Repos:               opts.repos,
				TrackerProvider:     opts.trackerProvider,
				Kind:                opts.kind,
				Harness:             opts.harness,
				Mode:                opts.mode,
				Branch:              opts.branch,
				BaseBranch:          strings.TrimSpace(opts.baseBranch),
				Prompt:              opts.prompt,
				Model:               strings.TrimSpace(opts.model),
				Effort:              strings.TrimSpace(opts.effort),
				EffortOverride:      effortOverride,
				ApprovalMode:        approvalMode,
				AccountID:           strings.TrimSpace(opts.account),
				RequestedOutput:     opts.output,
				DisplayName:         name,
				DisplayNameExplicit: true,
				Async:               !opts.standalone && !botWorker,
			}
			var res spawnResult
			if err := ctx.postSetupJSON(cmd.Context(), "sessions", req, &res); err != nil {
				return err
			}
			if strings.TrimSpace(res.Session.ID) == "" {
				return fmt.Errorf("daemon returned empty session id for spawn")
			}
			started, err := ctx.awaitSpawnStart(cmd.Context(), res.Session)
			if err != nil {
				return err
			}
			res.Session = started
			if opts.review {
				// A review claim turns every switch off before the claim, so the
				// claimed PR's CI failures, merge conflicts and review comments
				// never reach the agent and the native reviewer never starts on it.
				if err := ctx.setSessionReview(cmd.Context(), res.Session.ID, true); err != nil {
					if killErr := ctx.rollbackSpawnedSession(cmd.Context(), res.Session.ID); killErr != nil {
						return fmt.Errorf("failed to turn off automatic fixing: %w; rollback of session %s failed: %w", err, res.Session.ID, killErr)
					}
					return fmt.Errorf("failed to turn off automatic fixing: %w; rolled back session %s", err, res.Session.ID)
				}
			}
			claimed := ""
			var claim claimPRResponse
			if opts.claimPR != "" {
				if err := ctx.postJSON(cmd.Context(), "sessions/"+url.PathEscape(res.Session.ID)+"/pr/claim", claimPRRequest{PR: claimRef, AllowTakeover: !opts.noTakeover && !opts.review}, &claim); err != nil {
					if killErr := ctx.rollbackSpawnedSession(cmd.Context(), res.Session.ID); killErr != nil {
						return fmt.Errorf("failed to claim PR %s: %w; rollback of session %s failed: %w", opts.claimPR, err, res.Session.ID, killErr)
					}
					return fmt.Errorf("failed to claim PR %s: %w; rolled back session %s", opts.claimPR, err, res.Session.ID)
				}
				if len(claim.PRs) > 0 {
					claimed = claim.PRs[0].URL
				}
			}
			out := cmd.OutOrStdout()
			claimLabel := ""
			if claimed != "" {
				claimLabel = fmt.Sprintf(" (claimed %s)", claimed)
			}
			promptSize := ""
			if res.PromptBytes > 0 || res.SystemPromptBytes > 0 {
				promptSize = fmt.Sprintf(" [prompt %d B, system %d B]", res.PromptBytes, res.SystemPromptBytes)
			}
			displayName := res.Session.DisplayName
			if displayName == "" {
				displayName = name
			}
			if opts.json {
				res.Session.DisplayName = displayName
				return writeJSON(out, struct {
					spawnResult
					ClaimedPR     string `json:"claimedPr,omitempty"`
					BranchChanged bool   `json:"branchChanged,omitempty"`
				}{res, claimed, claim.BranchChanged})
			}
			if _, err := fmt.Fprintf(out, "spawned session %s %q (%s)%s%s\n", res.Session.ID, displayName, res.Session.Status, claimLabel, promptSize); err != nil {
				return err
			}
			if opts.claimPR != "" {
				return writeClaimPRCheckout(out, claim.BranchChanged)
			}
			return nil
		},
	}
	f := cmd.Flags()
	// --agent is an alias for --harness so the more intuitive `ao spawn --agent
	// droid` works identically; both resolve to the same harness flag.
	f.SetNormalizeFunc(func(_ *pflag.FlagSet, name string) pflag.NormalizedName {
		if name == "agent" {
			name = "harness"
		}
		return pflag.NormalizedName(name)
	})
	f.StringVar(&opts.project, "project", "", "Project id to spawn the session in (default: AO_PROJECT_ID or the current registered repo)")
	f.StringArrayVar(&opts.repos, "repo", nil, "Inside a bot's session: a bot repo the worker works in (repeat for work that spans repos). Without it, a bot with one repo uses that repo, a bot with several refuses, and a bot with no repos starts a scratch worker. The bot's agent is used unless --agent is given")
	f.BoolVar(&opts.standalone, "standalone", false, "Spawn a projectless worker in an Orchestrator-managed plain directory (requires --agent)")
	f.StringVar(&opts.harness, "harness", "", "Agent harness / --agent: claude-code, codex, aider, opencode, opencode-v2, grok, droid, amp, agy, crush, cursor, qwen, gemini, copilot, goose, auggie, continue, devin, cline, kimi, muse, kiro, kilocode, vibe, pi, kimchi, prime-agent, autohand, omp, fx, unreal-agent, codewhale, mimo-code, deepseek-harness, openhands, command-code, mastra-code, docker-agent, minimax-code, memcode, hermes, stakpak, open-interpreter, tau (default: project worker.agent; orchestrator spawns default to project orchestrator.agent; reviewer spawns default to project reviewer; when the project has none, the daemon selects a default agent)")
	f.StringVar(&opts.kind, "kind", "", "Session role: worker or orchestrator (default: worker)")
	f.StringVar(&opts.mode, "mode", "", "Initial session interface: chat (structured agent connection) or tui (the agent's native terminal). Omitted uses the daemon default; compatible sessions can switch later.")
	f.StringVar(&opts.branch, "branch", "", "Branch for git project sessions (default: orchestrator/<session-id>/root; unsupported for standalone or Scratch sessions)")
	f.StringVar(&opts.baseBranch, "base", "", "Start the session's branch from this branch, to stack on its pull request (default: the project's default branch); with --branch, that branch must be new")
	f.StringVar(&opts.prompt, "prompt", "", "Initial prompt for the agent")
	f.StringVar(&opts.model, "model", "", "Agent model override for this session only (e.g. sonnet, gpt-5.6-sol); overrides project/role config without changing it")
	f.StringVar(&opts.output, "output", "", "Deliverable for the session: artifact asks the agent to write a file in its artifact directory instead of opening a PR (default: ordinary task)")
	f.StringVar(&opts.account, "account", "", "Claude Code, Codex or Antigravity (agy) account id to start on, from ao account ls; empty uses the agent's default account")
	f.StringVar(&opts.effort, "effort", "", "Reasoning effort override for this session only (e.g. low, medium, high); empty defers to the agent/model default")
	f.StringVar(&opts.permission, "permission", "", "Permission mode for this session only: default, accept-edits, auto, or bypass-permissions; a same-project parent cannot exceed the project's role setting, and an orchestrator cannot exceed its own mode when the project sets none")
	f.StringVar(&opts.issue, "issue", "", "Issue id to associate with the session")
	f.StringVar(&opts.trackerProvider, "tracker-provider", "github", "Issue tracker provider: github or gitlab (default: github)")
	f.StringVar(&opts.name, "name", "", "Display name shown in the sidebar (required, max 100 characters)")
	f.StringVar(&opts.claimPR, "claim-pr", "", "Claim PR ownership metadata only for the spawned session; does not check out the PR branch")
	f.BoolVar(&opts.noTakeover, "no-takeover", false, "Refuse if another active session owns the claimed PR (requires --claim-pr)")
	f.BoolVar(&opts.review, "review", false, "Claim the PR to review it, not work on it: start with automatic CI and review-comment fixing and native auto-review off; implies --no-takeover (requires --claim-pr)")
	f.BoolVar(&opts.skipAgentCheck, "skip-agent-check", false, "Skip CLI readiness warnings (the daemon still validates launch readiness)")
	f.BoolVar(&opts.json, "json", false, "Output as JSON")
	return cmd
}

// spawnStartPollInterval paces the wait for a session started in the background.
var spawnStartPollInterval = 500 * time.Millisecond

// awaitSpawnStart waits until a session the daemon starts in the background is
// running or has failed. A failed start stays in AO with its reason and a Retry
// action, so the error names the session rather than removing it.
func (c *commandContext) awaitSpawnStart(ctx context.Context, sess spawnedSession) (spawnedSession, error) {
	for sess.ProvisionState == "provisioning" && !sess.IsTerminated {
		select {
		case <-ctx.Done():
			return sess, ctx.Err()
		case <-time.After(spawnStartPollInterval):
		}
		var res struct {
			Session spawnedSession `json:"session"`
		}
		if err := c.getJSON(ctx, "sessions/"+url.PathEscape(sess.ID), &res); err != nil {
			return sess, fmt.Errorf("session %s: wait for start: %w", sess.ID, err)
		}
		sess = res.Session
	}
	switch {
	case sess.IsTerminated:
		return sess, fmt.Errorf("session %s was archived before it started", sess.ID)
	case sess.ProvisionState == "failed":
		reason := strings.TrimSpace(sess.ProvisionError)
		if reason == "" {
			reason = "unknown error"
		}
		return sess, fmt.Errorf("session %s failed to start: %s (fix the cause, then retry with `ao session resume-agent %s`, or archive it with `ao session kill %s`)", sess.ID, reason, sess.ID, sess.ID)
	}
	return sess, nil
}

func (c *commandContext) fetchAgentInventory(ctx context.Context, refresh bool) (agentInventory, error) {
	if refresh {
		var inventory agentInventory
		if err := c.postJSON(ctx, "agents/refresh", struct{}{}, &inventory); err != nil {
			return agentInventory{}, err
		}
		return inventory, nil
	}
	readiness, err := c.ensureAgentReadiness(ctx, nil, "display")
	if err != nil {
		return agentInventory{}, err
	}
	return readinessInventory(readiness), nil
}

func (c *commandContext) resolveSpawnProject(ctx context.Context, explicit string) (projectDetails, error) {
	if id := strings.TrimSpace(explicit); id != "" {
		return c.fetchProjectDetails(ctx, id)
	}
	if id := strings.TrimSpace(os.Getenv("AO_PROJECT_ID")); id != "" {
		return c.fetchProjectDetails(ctx, id)
	}
	if sessionID := strings.TrimSpace(os.Getenv("AO_SESSION_ID")); sessionID != "" {
		project, err := c.resolveProjectFromSession(ctx, sessionID)
		if err != nil {
			return projectDetails{}, err
		}
		return project, nil
	}
	project, ok, err := c.resolveProjectFromCWD(ctx)
	if err != nil {
		return projectDetails{}, err
	}
	if ok {
		return project, nil
	}
	return projectDetails{}, usageError{fmt.Errorf("project could not be resolved; pass --project, use --standalone, or run `ao project add --path <repo-path> --worker-agent <agent>`")}
}

func (c *commandContext) resolveProjectFromSession(ctx context.Context, sessionID string) (projectDetails, error) {
	sess, err := c.fetchScopedSession(ctx, sessionID, "")
	if err != nil {
		return projectDetails{}, usageError{fmt.Errorf("project could not be resolved from AO_SESSION_ID %q; pass --project", sessionID)}
	}
	if strings.TrimSpace(sess.ProjectID) == "" {
		return projectDetails{}, usageError{fmt.Errorf("project could not be resolved from AO_SESSION_ID %q; pass --project", sessionID)}
	}
	return c.fetchProjectDetails(ctx, sess.ProjectID)
}

func (c *commandContext) resolveProjectFromCWD(ctx context.Context) (projectDetails, bool, error) {
	cwd, err := os.Getwd()
	if err != nil {
		return projectDetails{}, false, err
	}
	cwd, err = normalizeProjectMatchPath(cwd)
	if err != nil {
		return projectDetails{}, false, err
	}

	var list projectListResult
	if err := c.getJSON(ctx, "projects", &list); err != nil {
		return projectDetails{}, false, err
	}
	sort.Slice(list.Projects, func(i, j int) bool {
		return list.Projects[i].ID < list.Projects[j].ID
	})

	var best projectDetails
	bestLen := -1
	ambiguous := false
	for _, summary := range list.Projects {
		project, err := c.fetchProjectDetails(ctx, summary.ID)
		if err != nil {
			return projectDetails{}, false, err
		}
		if project.Path == "" {
			continue
		}
		projectPath, err := normalizeProjectMatchPath(project.Path)
		if err != nil {
			continue
		}
		if !pathContains(projectPath, cwd) {
			continue
		}
		pathLen := len(projectPath)
		switch {
		case pathLen > bestLen:
			best = project
			bestLen = pathLen
			ambiguous = false
		case pathLen == bestLen:
			ambiguous = true
		}
	}
	if bestLen == -1 {
		return projectDetails{}, false, nil
	}
	if ambiguous {
		return projectDetails{}, false, usageError{fmt.Errorf("current directory matches multiple registered projects; pass --project")}
	}
	return best, true, nil
}

func isScratchProject(project projectDetails) bool {
	return project.ID == "scratch" && project.Kind == "scratch"
}

func normalizeProjectMatchPath(path string) (string, error) {
	abs, err := filepath.Abs(path)
	if err != nil {
		return "", err
	}
	if realPath, err := filepath.EvalSymlinks(abs); err == nil {
		abs = realPath
	}
	return filepath.Clean(abs), nil
}

func pathContains(root, child string) bool {
	if root == child {
		return true
	}
	rel, err := filepath.Rel(root, child)
	if err != nil {
		return false
	}
	return rel != "." && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}

func resolveSpawnHarness(explicit, kind string, project projectDetails) string {
	if harness := strings.TrimSpace(explicit); harness != "" {
		return harness
	}
	if project.Config != nil {
		switch kind {
		case "orchestrator":
			if harness := strings.TrimSpace(project.Config.Orchestrator.Agent); harness != "" {
				return harness
			}
		case "reviewer":
			if len(project.Config.Reviewers) > 0 {
				if harness := strings.TrimSpace(project.Config.Reviewers[0].Harness); harness != "" {
					return harness
				}
			}
			// Mirror the daemon's reviewer rule: inherit only the unattended-safe
			// reviewer set from the worker, and otherwise fall back to the default
			// reviewer rather than the daemon's most-preferred (possibly
			// interactive) agent. An empty worker resolves to the fallback too.
			cfg := domain.ProjectConfig{}
			return string(cfg.ResolveReviewerHarness(domain.AgentHarness(strings.TrimSpace(project.Config.Worker.Agent))))
		default:
			if harness := strings.TrimSpace(project.Config.Worker.Agent); harness != "" {
				return harness
			}
		}
	}
	// The project names no agent for this role. The daemon gives the project
	// its most preferred agent for every empty role and spawns on it.
	return ""
}

// reviewerRunsOnDifferentAgent reports whether a review session launches on a
// harness other than the project's configured worker. When it does, the daemon
// would otherwise merge the worker role's permissions into the worker-kind
// review session.
//
// When worker.agent is empty (no pin), the daemon selects its preferred agent
// for the worker. We cannot know that choice at CLI time, so treat an empty
// worker as "different": the safe fallback is to pin the non-escalating default
// rather than risk inheriting an unrelated agent's bypass-permissions.
func reviewerRunsOnDifferentAgent(project projectDetails, harness string) bool {
	if project.Config == nil {
		return false
	}
	worker := strings.TrimSpace(project.Config.Worker.Agent)
	if worker == "" {
		// No configured worker agent: reviewer harness is unknown relative to
		// whatever the daemon will choose, so default to the safe side.
		return strings.TrimSpace(harness) != ""
	}
	return strings.TrimSpace(harness) != "" && worker != strings.TrimSpace(harness)
}

func (c *commandContext) preflightSpawnAgentAuth(ctx context.Context, cmd *cobra.Command, agentID string) error {
	readiness, err := c.ensureAgentReadiness(ctx, []string{agentID}, "launch")
	if err != nil {
		var apiErr apiResponseError
		if errors.As(err, &apiErr) && apiErr.ErrorBody.Code == "UNKNOWN_AGENT_ID" {
			return fmt.Errorf("agent %q is not supported by this daemon; pass a supported --agent or run `ao agent ls`", agentID)
		}
		return err
	}
	if len(readiness.Agents) != 1 {
		return fmt.Errorf("agent %q is not supported by this daemon; pass a supported --agent or run `ao agent ls`", agentID)
	}
	snapshot := readiness.Agents[0]
	if snapshot.Installation.State == "not_installed" {
		return fmt.Errorf("agent %q needs install; install the agent CLI before spawning", agentID)
	}
	if snapshot.Installation.State == "unknown" {
		_, err = fmt.Fprintf(cmd.ErrOrStderr(), "warning: agent %q installation status is unknown; continuing and letting spawn validate runtime readiness\n", agentID)
		return err
	}
	if snapshot.Authentication.State == "authorized" || snapshot.Authentication.State == "not_applicable" {
		return nil
	}
	if snapshot.Authentication.State == "unauthorized" {
		_, err = fmt.Fprintf(cmd.ErrOrStderr(), "warning: agent %q may need auth according to daemon readiness; continuing and letting spawn validate runtime readiness\n", agentID)
		return err
	}
	_, err = fmt.Fprintf(cmd.ErrOrStderr(), "warning: agent %q auth status is unknown; continuing and letting spawn validate runtime readiness\n", agentID)
	return err
}

func (c *commandContext) ensureAgentReadiness(ctx context.Context, agentIDs []string, purpose string) (agentReadinessResponse, error) {
	var result agentReadinessResponse
	request := ensureAgentReadinessRequest{AgentIDs: agentIDs, Purpose: purpose}
	if err := c.postJSON(ctx, "agents/readiness/ensure", request, &result); err != nil {
		return agentReadinessResponse{}, err
	}
	return result, nil
}

// rollbackSpawnedSession reverses a partial `spawn` whose out-of-band follow-up
// (PR claim) failed. It calls the daemon's `/rollback` endpoint, which deletes
// the seed-state row outright instead of marking it terminated — so the user
// does not see an orphan terminated session under `--include-terminated`. If
// spawn output has already landed (workspace + runtime), the daemon falls back
// to a Kill on the server side so teardown still happens.
func (c *commandContext) rollbackSpawnedSession(ctx context.Context, id string) error {
	var res rollbackSessionResponse
	return c.postJSON(ctx, "sessions/"+url.PathEscape(id)+"/rollback", struct{}{}, &res)
}

// rollbackSessionResponse mirrors the daemon's RollbackSessionResponse body.
type rollbackSessionResponse struct {
	OK        bool   `json:"ok"`
	SessionID string `json:"sessionId"`
	Deleted   bool   `json:"deleted,omitempty"`
	Killed    bool   `json:"killed,omitempty"`
}

// botScratchSpawn reports `ao spawn` without --repo inside a bot's session.
// The daemon picks the repos: a bot's only repo, a refusal naming them when
// it has several, or a scratch worker in a plain folder when it has none.
// --project and --standalone keep their usual meaning there.
func botScratchSpawn(opts spawnOptions) bool {
	return strings.TrimSpace(os.Getenv(sessionenv.EnvBotID)) != "" &&
		strings.TrimSpace(os.Getenv("AO_SESSION_ID")) != "" &&
		!opts.standalone && strings.TrimSpace(opts.project) == ""
}

// checkBotScratchSpawn refuses flags a scratch worker has no use for: it has
// no repo, so no branch, base, issue or PR.
func checkBotScratchSpawn(opts *spawnOptions) error {
	if opts.kind != "" && opts.kind != "worker" {
		return usageError{fmt.Errorf("a bot's session starts worker sessions only")}
	}
	if strings.TrimSpace(opts.branch) != "" || strings.TrimSpace(opts.baseBranch) != "" ||
		strings.TrimSpace(opts.issue) != "" || strings.TrimSpace(opts.claimPR) != "" {
		return usageError{fmt.Errorf("a scratch worker has no repo, so no --branch, --base, --issue or --claim-pr; name a bot repo with --repo")}
	}
	opts.kind = "worker"
	return nil
}

// checkBotSpawn validates `ao spawn --repo`: a worker a bot's session starts
// in some of the bot's repos. The daemon derives the bot from the calling
// session and checks the repos; the CLI only refuses flags that have no
// meaning for it.
func checkBotSpawn(opts *spawnOptions) error {
	names := make([]string, 0, len(opts.repos))
	for _, name := range opts.repos {
		if name = strings.TrimSpace(name); name != "" {
			names = append(names, name)
		}
	}
	if len(names) == 0 {
		return usageError{fmt.Errorf("--repo needs a repo name")}
	}
	if strings.TrimSpace(os.Getenv("AO_SESSION_ID")) == "" {
		return usageError{fmt.Errorf("--repo works only inside a bot's session (AO_SESSION_ID is not set)")}
	}
	if opts.standalone || strings.TrimSpace(opts.project) != "" {
		return usageError{fmt.Errorf("--repo cannot be used with --project or --standalone")}
	}
	if opts.kind != "" && opts.kind != "worker" {
		return usageError{fmt.Errorf("--repo starts worker sessions only")}
	}
	if strings.TrimSpace(opts.branch) != "" || strings.TrimSpace(opts.issue) != "" || strings.TrimSpace(opts.claimPR) != "" {
		return usageError{fmt.Errorf("--repo does not support --branch, --issue or --claim-pr")}
	}
	opts.repos = names
	opts.kind = "worker"
	return nil
}
