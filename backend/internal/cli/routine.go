package cli

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/url"
	"slices"
	"strings"
	"text/tabwriter"
	"time"

	"github.com/spf13/cobra"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/pkg/cron"
)

type routineListEntry struct {
	ProjectID string `json:"projectId"`
	routineConfig
}

type routineListResult struct {
	Routines []routineListEntry `json:"routines"`
}

func newRoutineCommand(ctx *commandContext) *cobra.Command {
	return newRoutineCommandFor(ctx, "ao routine", "project", "Wake a project's orchestrator on a schedule (Orchestrator V2)",
		"A routine wakes the project's orchestrator on a 5-field cron schedule in its --timezone (default: the last time zone reported by the app, otherwise this machine's),\n"+
			"at most once every 15 minutes. By default a run is skipped when nothing in the project changed since the last one.")
}

// newRoutineCommandFor builds `routine add|list|remove` for `ao routine` and
// `ao orchestrator routine`; noun only changes the wording.
func newRoutineCommandFor(ctx *commandContext, path, noun, short, long string) *cobra.Command {
	cmd := &cobra.Command{
		Use:   "routine",
		Short: short,
		Long:  long,
	}

	var addJSON, onlyIfChanged, deliversDigest bool
	var name, schedule, timezone, runAs, catchUp string
	add := &cobra.Command{
		Use:     "add <" + noun + "> <instruction>",
		Short:   "Add a routine",
		Example: "  " + path + ` add my-` + noun + ` --name "Morning brief" --schedule "0 9 * * *" "Summarize what each worker did overnight and what needs me"`,
		Args:    usageArgs(cobra.MinimumNArgs(2)),
		RunE: func(cmd *cobra.Command, args []string) error {
			project := strings.TrimSpace(args[0])
			if project == "" {
				return usageError{errors.New("usage: project id is required")}
			}
			r := routineConfig{
				Name: strings.TrimSpace(name), Schedule: strings.TrimSpace(schedule), Timezone: strings.TrimSpace(timezone),
				Instruction: strings.TrimSpace(strings.Join(args[1:], " ")),
				RunAs:       strings.TrimSpace(runAs), DeliversDigest: deliversDigest,
			}
			if r.RunAs != string(domain.RoutineRunAsWorker) && r.RunAs != string(domain.RoutineRunAsOrchestrator) {
				return usageError{fmt.Errorf("usage: --run-as must be %s or %s", domain.RoutineRunAsWorker, domain.RoutineRunAsOrchestrator)}
			}
			if r.Name == "" || r.Schedule == "" {
				return usageError{errors.New("usage: --name and --schedule are required")}
			}
			if err := domain.ValidateRoutineSchedule(r.Schedule); err != nil {
				return usageError{err}
			}
			if err := domain.ValidateRoutineTimezone(r.Timezone); err != nil {
				return usageError{fmt.Errorf("--timezone: %w", err)}
			}
			id, err := newRoutineID()
			if err != nil {
				return err
			}
			now := time.Now().UTC().Truncate(time.Second)
			r.ID, r.CreatedAt, r.OnlyIfChanged = id, &now, &onlyIfChanged
			before := map[string]bool{}
			res, err := ctx.editProjectConfig(cmd.Context(), project, func(cfg *projectConfig) error {
				clear(before)
				for _, old := range cfg.Routines {
					before[old.ID] = true
				}
				cfg.Routines = append(cfg.Routines, r)
				return nil
			})
			if err != nil {
				return err
			}
			if res.Project.Config != nil {
				if i := slices.IndexFunc(res.Project.Config.Routines, func(saved routineConfig) bool { return !before[saved.ID] }); i >= 0 {
					r = res.Project.Config.Routines[i]
				}
			}
			if addJSON {
				return writeJSON(cmd.OutOrStdout(), routineListEntry{ProjectID: project, routineConfig: r})
			}
			_, err = fmt.Fprintf(cmd.OutOrStdout(), "added routine %s to %s %s\n", r.ID, noun, project)
			return err
		},
	}
	add.Flags().StringVar(&name, "name", "", "Routine name, such as \"Morning brief\"")
	add.Flags().StringVar(&schedule, "schedule", "", "5-field cron schedule in --timezone, such as \"0 9 * * *\"")
	add.Flags().StringVar(&timezone, "timezone", "", "IANA timezone the schedule is in, such as Asia/Kolkata (default: the last time zone reported by the app, otherwise this machine's)")
	add.Flags().StringVar(&runAs, "run-as", string(domain.RoutineRunAsWorker), "Who runs it: worker (a hidden worker in a fresh checkout reports the result) or orchestrator (the orchestrator does it in its own turn)")
	// --catch-up is deprecated and ignored, but still accepted so older scripts and agents keep working.
	add.Flags().StringVar(&catchUp, "catch-up", "", "Deprecated and ignored: a run missed while Orchestrator was off always runs once when it is back, marked late")
	add.Flags().BoolVar(&onlyIfChanged, "only-if-changed", false, "Skip a run when nothing in the project changed since the last one (by default every run happens)")
	add.Flags().BoolVar(&deliversDigest, "delivers-digest", false, "For a brief: first show the user their waiting background updates, then run")
	ctx.bindJSON(add, &addJSON)

	var listJSON bool
	list := &cobra.Command{
		Use:   "list [" + noun + "]",
		Short: "List routines of one " + noun + ", or of every " + noun,
		Args:  usageArgs(cobra.MaximumNArgs(1)),
		RunE: func(cmd *cobra.Command, args []string) error {
			var projects []string
			if len(args) == 1 {
				projects = []string{strings.TrimSpace(args[0])}
			}
			entries, err := ctx.listRoutines(cmd.Context(), projects)
			if err != nil {
				return err
			}
			if listJSON {
				return writeJSON(cmd.OutOrStdout(), routineListResult{Routines: entries})
			}
			return writeRoutineTable(cmd.OutOrStdout(), noun, entries)
		},
	}
	ctx.bindJSON(list, &listJSON)

	var removeProject string
	var removeJSON bool
	remove := &cobra.Command{
		Use:   "remove <id>",
		Short: "Remove a routine",
		Args:  usageArgs(cobra.ExactArgs(1)),
		RunE: func(cmd *cobra.Command, args []string) error {
			id := strings.TrimSpace(args[0])
			project := strings.TrimSpace(removeProject)
			if project == "" {
				entries, err := ctx.listRoutines(cmd.Context(), nil)
				if err != nil {
					return err
				}
				i := slices.IndexFunc(entries, func(e routineListEntry) bool { return e.ID == id })
				if i < 0 {
					return fmt.Errorf("no routine %s", id)
				}
				project = entries[i].ProjectID
			}
			if err := ctx.editRoutines(cmd.Context(), project, func(routines []routineConfig) ([]routineConfig, error) {
				i := slices.IndexFunc(routines, func(r routineConfig) bool { return r.ID == id })
				if i < 0 {
					return nil, fmt.Errorf("%s %s has no routine %s", noun, project, id)
				}
				return slices.Delete(routines, i, i+1), nil
			}); err != nil {
				return err
			}
			if removeJSON {
				return writeJSON(cmd.OutOrStdout(), map[string]any{"id": id, "projectId": project, "removed": true})
			}
			_, err := fmt.Fprintf(cmd.OutOrStdout(), "removed routine %s from %s %s\n", id, noun, project)
			return err
		},
	}
	remove.Flags().StringVar(&removeProject, "project", "", "Project the routine belongs to; --orchestrator is an alias (default: find it)")
	aliasOrchestratorFlag(remove.Flags())
	ctx.bindJSON(remove, &removeJSON)

	cmd.AddCommand(add, list, remove, newRoutinePauseCommand(ctx, noun, true), newRoutinePauseCommand(ctx, noun, false))
	return cmd
}

// newRoutinePauseCommand builds `pause <id>` (paused) or `resume <id>`; a resumed routine skips the runs it missed.
func newRoutinePauseCommand(ctx *commandContext, noun string, paused bool) *cobra.Command {
	verb, short := "resume", "Resume a paused routine; it skips the runs it missed and runs at its next time"
	if paused {
		verb, short = "pause", "Pause a routine until it is resumed"
	}
	var project string
	var asJSON bool
	cmd := &cobra.Command{
		Use:   verb + " <id>",
		Short: short,
		Args:  usageArgs(cobra.ExactArgs(1)),
		RunE: func(cmd *cobra.Command, args []string) error {
			id := strings.TrimSpace(args[0])
			owner := strings.TrimSpace(project)
			if owner == "" {
				entries, err := ctx.listRoutines(cmd.Context(), nil)
				if err != nil {
					return err
				}
				i := slices.IndexFunc(entries, func(e routineListEntry) bool { return e.ID == id })
				if i < 0 {
					return fmt.Errorf("no routine %s", id)
				}
				owner = entries[i].ProjectID
			}
			var res struct {
				ID     string `json:"id"`
				Paused bool   `json:"paused"`
			}
			path := "projects/" + url.PathEscape(owner) + "/routines/" + url.PathEscape(id) + "/pause"
			if err := ctx.postJSON(cmd.Context(), path, map[string]bool{"paused": paused}, &res); err != nil {
				return err
			}
			if asJSON {
				return writeJSON(cmd.OutOrStdout(), map[string]any{"id": id, "projectId": owner, "paused": res.Paused})
			}
			done := "resumed"
			if paused {
				done = "paused"
			}
			_, err := fmt.Fprintf(cmd.OutOrStdout(), "%s routine %s of %s %s\n", done, id, noun, owner)
			return err
		},
	}
	cmd.Flags().StringVar(&project, "project", "", "Project the routine belongs to; --orchestrator is an alias (default: find it)")
	aliasOrchestratorFlag(cmd.Flags())
	ctx.bindJSON(cmd, &asJSON)
	return cmd
}

func newRoutineID() (string, error) {
	b := make([]byte, 5)
	if _, err := rand.Read(b); err != nil {
		return "", fmt.Errorf("make routine id: %w", err)
	}
	return "rt_" + hex.EncodeToString(b), nil
}

func (c *commandContext) editRoutines(ctx context.Context, project string, edit func([]routineConfig) ([]routineConfig, error)) error {
	if project == "" {
		return usageError{errors.New("usage: project id is required")}
	}
	_, err := c.editProjectConfig(ctx, project, func(cfg *projectConfig) error {
		routines, err := edit(cfg.Routines)
		cfg.Routines = routines
		return err
	})
	return err
}

func (c *commandContext) listRoutines(ctx context.Context, projects []string) ([]routineListEntry, error) {
	if projects == nil {
		var res projectListResult
		if err := c.getJSON(ctx, "projects", &res); err != nil {
			return nil, err
		}
		for _, p := range res.Projects {
			if p.ResolveError == "" {
				projects = append(projects, p.ID)
			}
		}
	}
	entries := []routineListEntry{}
	for _, project := range projects {
		cfg, err := c.currentProjectConfig(ctx, project)
		if err != nil {
			return nil, err
		}
		for _, r := range cfg.Routines {
			entries = append(entries, routineListEntry{ProjectID: project, routineConfig: r})
		}
	}
	return entries, nil
}

func writeRoutineTable(w io.Writer, noun string, entries []routineListEntry) error {
	if len(entries) == 0 {
		_, err := fmt.Fprintln(w, "no routines")
		return err
	}
	tw := tabwriter.NewWriter(w, 0, 0, 2, ' ', 0)
	_, _ = fmt.Fprintln(tw, "ID\t"+strings.ToUpper(noun)+"\tNAME\tSCHEDULE\tRUN AS\tONLY IF CHANGED\tINSTRUCTION")
	for _, e := range entries {
		onlyIfChanged := e.OnlyIfChanged != nil && *e.OnlyIfChanged
		runAs := e.RunAs
		if runAs == "" {
			runAs = string(domain.RoutineRunAsWorker)
		}
		when := cron.Describe(e.Schedule)
		if e.Timezone != "" {
			when += " (" + e.Timezone + ")"
		}
		_, _ = fmt.Fprintf(tw, "%s\t%s\t%s\t%s\t%s\t%t\t%s\n", e.ID, e.ProjectID, e.Name, when, runAs, onlyIfChanged, strings.ReplaceAll(e.Instruction, "\n", " "))
	}
	return tw.Flush()
}
