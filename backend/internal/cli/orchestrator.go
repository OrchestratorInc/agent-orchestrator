package cli

import (
	"context"
	"fmt"
	"net/url"
	"os"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/spf13/cobra"
	"github.com/spf13/pflag"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
)

type orchestratorListOptions struct {
	json bool
}

type orchestratorListOutput struct {
	Data []sessionListEntry `json:"data"`
}

func newOrchestratorCommand(ctx *commandContext) *cobra.Command {
	cmd := &cobra.Command{
		Use:   "orchestrator",
		Short: "Manage orchestrators",
		Long: "Manage orchestrators. ls lists orchestrator sessions; the other commands are the Orchestrator V2\n" +
			"names for `ao project` config commands and call the same daemon routes. An orchestrator's ID is its\n" +
			"project ID, so `ao project ...` and `--project` keep working.",
	}
	cmd.AddCommand(newOrchestratorListCommand(ctx))
	cmd.AddCommand(newConfigGetCommand(ctx, "orchestrator", "Fetch one orchestrator's config"))
	cmd.AddCommand(newConfigSetCommand(ctx, "orchestrator", "Set an orchestrator's config",
		"Update an orchestrator's config (rules, agents, done reports, silent workers, pause, ...).\n"+
			"Same flags as `ao project set-config`.\n\n"+setConfigFlagsHelp("orchestrator")))
	cmd.AddCommand(newOrchestratorPauseCommand(ctx, true), newOrchestratorPauseCommand(ctx, false))
	cmd.AddCommand(newOrchestratorObjectiveRulesCommand(ctx))
	cmd.AddCommand(newOrchestratorSuggestObjectiveCommand(ctx))
	cmd.AddCommand(newRoutineCommandFor(ctx, "ao orchestrator routine", "orchestrator", "Wake an orchestrator on a schedule",
		"A routine wakes the orchestrator on a 5-field cron schedule in its --timezone (default: this machine's),\n"+
			"at most once every 15 minutes. Every run happens unless --only-if-changed skips runs when nothing changed."))
	return cmd
}

// newOrchestratorPauseCommand builds `pause <id>` / `unpause <id>`: shorthand
// for `set-config <id> --paused true|false`.
func newOrchestratorPauseCommand(ctx *commandContext, paused bool) *cobra.Command {
	var asJSON bool
	use, short, done := "pause", "Hold every wake except the user's messages until unpaused", "paused"
	if !paused {
		use, short, done = "unpause", "Resume wakes and deliver what was held while paused", "unpaused"
	}
	cmd := &cobra.Command{
		Use:   use + " <id>",
		Short: short,
		Args:  configIDArg("orchestrator"),
		RunE: func(cmd *cobra.Command, args []string) error {
			id := strings.TrimSpace(args[0])
			res, err := ctx.editProjectConfig(cmd.Context(), id, func(cfg *projectConfig) error {
				cfg.Paused = paused
				return nil
			})
			if err != nil {
				return err
			}
			if asJSON {
				return writeJSON(cmd.OutOrStdout(), res)
			}
			_, err = fmt.Fprintf(cmd.OutOrStdout(), "%s orchestrator %s\n", done, res.Project.ID)
			return err
		},
	}
	ctx.bindJSON(cmd, &asJSON)
	return cmd
}

type setObjectiveRulesRequest struct {
	ObjectiveRules *string `json:"objectiveRules,omitempty"`
	MorningBrief   *bool   `json:"morningBrief,omitempty"`
	PRWatch        *bool   `json:"prWatch,omitempty"`
	PRWatchLimit   *int    `json:"prWatchLimit,omitempty"`
}

func newOrchestratorObjectiveRulesCommand(ctx *commandContext) *cobra.Command {
	var asJSON bool
	var rules, prWatch, prWatchLimit, morningBrief string
	cmd := &cobra.Command{
		Use:   "set-objective-rules <id> [--rules <text>] [--pr-watch on|off] [--pr-watch-limit <n>|all] [--morning-brief on|off]",
		Short: "Replace the rules an orchestrator follows for its objective",
		Long: "Replace the rules an orchestrator follows for its objective. Pass the whole text; an empty one clears\n" +
			"them, and the orchestrator then writes its own. The user's own rules (--orchestrator-rules) are separate\n" +
			"and win over these. --pr-watch on attaches the PR watch tool; only an objective that needs it should have it.\n" +
			"--pr-watch-limit sets how many PRs it may watch at once (default 5); raise it only when the user asks, all is the most.",
		Args: configIDArg("orchestrator"),
		RunE: func(cmd *cobra.Command, args []string) error {
			id := strings.TrimSpace(args[0])
			var req setObjectiveRulesRequest
			if cmd.Flags().Changed("rules") {
				req.ObjectiveRules = &rules
			}
			if cmd.Flags().Changed("pr-watch") {
				if prWatch != "on" && prWatch != "off" {
					return usageError{errors.New("usage: --pr-watch must be on or off")}
				}
				on := prWatch == "on"
				req.PRWatch = &on
			}
			if cmd.Flags().Changed("pr-watch-limit") {
				limit, err := parsePRWatchLimit(prWatchLimit)
				if err != nil {
					return usageError{err}
				}
				req.PRWatchLimit = &limit
			}
			if cmd.Flags().Changed("morning-brief") {
				if morningBrief != "on" && morningBrief != "off" {
					return usageError{errors.New("usage: --morning-brief must be on or off")}
				}
				on := morningBrief == "on"
				req.MorningBrief = &on
			}
			if req == (setObjectiveRulesRequest{}) {
				return usageError{errors.New("usage: set --rules, --pr-watch, --pr-watch-limit or --morning-brief; an empty --rules clears the rules")}
			}
			var res projectResult
			if err := ctx.patchJSON(cmd.Context(), "projects/"+url.PathEscape(id)+"/identity", req, &res); err != nil {
				return err
			}
			if asJSON {
				return writeJSON(cmd.OutOrStdout(), res)
			}
			_, err := fmt.Fprintf(cmd.OutOrStdout(), "saved the objective rules of orchestrator %s\n", id)
			return err
		},
	}
	cmd.Flags().StringVar(&rules, "rules", "", "The whole new rules text; an empty string clears them")
	cmd.Flags().StringVar(&morningBrief, "morning-brief", "", "on adds a daily 9 am brief, off removes the objective brief")
	cmd.Flags().StringVar(&prWatch, "pr-watch", "", "on attaches the PR watch tool, off removes it")
	cmd.Flags().StringVar(&prWatchLimit, "pr-watch-limit", "", fmt.Sprintf("How many PRs it may watch at once, 1 to %d, or all for %d", domain.MaxWatchedPRs, domain.MaxWatchedPRs))
	ctx.bindJSON(cmd, &asJSON)
	return cmd
}

// suggestObjectiveRequest mirrors the daemon's SuggestObjectiveRequest.
type suggestObjectiveRequest struct {
	Objective string `json:"objective"`
	PRWatch   bool   `json:"prWatch,omitempty"`
}

func newOrchestratorSuggestObjectiveCommand(ctx *commandContext) *cobra.Command {
	var asJSON bool
	var req suggestObjectiveRequest
	cmd := &cobra.Command{
		Use:   "suggest-objective --objective <text> [--pr-watch]",
		Short: "Ask the user whether to make this your objective",
		Long: "Ask the user, in a card in your chat, whether to make this your objective. It is saved, with a daily check,\n" +
			"only if they say yes or write their own there. For an orchestrator whose project moved to V2 without an objective, once.",
		Args: noArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			sessionID := strings.TrimSpace(os.Getenv("AO_SESSION_ID"))
			if sessionID == "" {
				return usageError{errors.New("usage: ao orchestrator suggest-objective must run inside the orchestrator's session (AO_SESSION_ID is not set)")}
			}
			if req.Objective = strings.TrimSpace(req.Objective); req.Objective == "" {
				return usageError{errors.New("usage: --objective is required")}
			}
			if err := ctx.postJSON(cmd.Context(), "sessions/"+url.PathEscape(sessionID)+"/conversation/objective-suggestion", req, nil); err != nil {
				return err
			}
			if asJSON {
				return writeJSON(cmd.OutOrStdout(), map[string]string{"status": "asked", "objective": req.Objective})
			}
			_, err := fmt.Fprintln(cmd.OutOrStdout(), "The user sees the question in your chat. Carry on with your work; do not ask it again. Their answer comes as their message.")
			return err
		},
	}
	cmd.Flags().StringVar(&req.Objective, "objective", "", "The objective, one short sentence in the user's terms")
	cmd.Flags().BoolVar(&req.PRWatch, "pr-watch", false, "Offer to watch pull requests for it")
	ctx.bindJSON(cmd, &asJSON)
	return cmd
}

// aliasOrchestratorFlag makes --orchestrator an alias of a command's --project
// flag: in Orchestrator V2 an orchestrator's ID is its project ID. It keeps any
// normalization the flag set already has.
func aliasOrchestratorFlag(f *pflag.FlagSet) {
	prev := f.GetNormalizeFunc()
	f.SetNormalizeFunc(func(fs *pflag.FlagSet, name string) pflag.NormalizedName {
		if name == "orchestrator" {
			name = "project"
		}
		return prev(fs, name)
	})
}

func newOrchestratorListCommand(ctx *commandContext) *cobra.Command {
	var opts orchestratorListOptions
	cmd := &cobra.Command{
		Use:     "ls",
		Aliases: []string{"list"},
		Short:   "List orchestrator sessions",
		Args:    noArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			return ctx.listOrchestrators(cmd.Context(), cmd, opts)
		},
	}
	ctx.bindJSON(cmd, &opts.json)
	return cmd
}

func (c *commandContext) listOrchestrators(ctx context.Context, cmd *cobra.Command, opts orchestratorListOptions) error {
	var res sessionListResponse
	if err := c.getJSON(ctx, "orchestrators", &res); err != nil {
		return err
	}
	orchestrators := filterAndSortOrchestrators(res.Sessions)
	if opts.json {
		return writeJSON(cmd.OutOrStdout(), orchestratorListOutput{Data: sessionListEntries(orchestrators, nil)})
	}
	return writeOrchestratorList(cmd, orchestrators)
}

func filterAndSortOrchestrators(sessions []sessionDTO) []sessionDTO {
	out := make([]sessionDTO, 0, len(sessions))
	for _, sess := range sessions {
		if sess.Kind != "orchestrator" {
			continue
		}
		out = append(out, sess)
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].ProjectID != out[j].ProjectID {
			return out[i].ProjectID < out[j].ProjectID
		}
		return out[i].ID < out[j].ID
	})
	return out
}

func writeOrchestratorList(cmd *cobra.Command, sessions []sessionDTO) error {
	out := cmd.OutOrStdout()
	if len(sessions) == 0 {
		_, err := fmt.Fprintln(out, "(no orchestrators)")
		return err
	}
	currentProject := ""
	for _, sess := range sessions {
		if sess.ProjectID != currentProject {
			if currentProject != "" {
				if _, err := fmt.Fprintln(out); err != nil {
					return err
				}
			}
			currentProject = sess.ProjectID
			if _, err := fmt.Fprintf(out, "%s:\n", currentProject); err != nil {
				return err
			}
		}
		if _, err := fmt.Fprintf(out, "  %s", sess.ID); err != nil {
			return err
		}
		parts := orchestratorLineParts(sess)
		if len(parts) > 0 {
			if _, err := fmt.Fprintf(out, "  %s", strings.Join(parts, "  ")); err != nil {
				return err
			}
		}
		if _, err := fmt.Fprintln(out); err != nil {
			return err
		}
	}
	return nil
}

func orchestratorLineParts(sess sessionDTO) []string {
	parts := []string{}
	if !sess.Activity.LastActivityAt.IsZero() {
		parts = append(parts, "("+formatSessionAge(time.Since(sess.Activity.LastActivityAt))+")")
	}
	if sess.Status != "" {
		parts = append(parts, "["+sess.Status+"]")
	}
	if sess.IsTerminated {
		parts = append(parts, "terminated")
	}
	return parts
}

// parsePRWatchLimit reads --pr-watch-limit: a number of PRs, or all for the most this computer allows.
func parsePRWatchLimit(v string) (int, error) {
	v = strings.TrimSpace(v)
	if strings.EqualFold(v, "all") {
		return domain.MaxWatchedPRs, nil
	}
	n, err := strconv.Atoi(v)
	if err != nil || n < 1 || n > domain.MaxWatchedPRs {
		return 0, errors.Errorf("usage: --pr-watch-limit must be a number from 1 to %d, or all", domain.MaxWatchedPRs)
	}
	return n, nil
}
