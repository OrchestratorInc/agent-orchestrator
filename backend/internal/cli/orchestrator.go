package cli

import (
	"context"
	"fmt"
	"sort"
	"strings"
	"time"

	"github.com/spf13/cobra"
	"github.com/spf13/pflag"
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
	cmd.AddCommand(newRoutineCommandFor(ctx, "ao orchestrator routine", "orchestrator", "Wake an orchestrator on a schedule",
		"A routine wakes the orchestrator on a 5-field cron schedule in this machine's local time zone,\n"+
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
