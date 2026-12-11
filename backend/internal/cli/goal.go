package cli

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"strings"
	"text/tabwriter"
	"time"

	"github.com/spf13/cobra"
)

type goalStepInputDTO struct {
	Key                string   `json:"key,omitempty"`
	Title              string   `json:"title"`
	Detail             string   `json:"detail,omitempty"`
	AcceptanceCriteria string   `json:"acceptanceCriteria,omitempty"`
	DependsOn          []string `json:"dependsOn,omitempty"`
}

type goalPlanDTO struct {
	Summary string             `json:"summary,omitempty"`
	Steps   []goalStepInputDTO `json:"steps"`
	Request *int               `json:"request,omitempty"`
}

type goalCreateDTO struct {
	ProjectID          string `json:"projectId"`
	Title              string `json:"title,omitempty"`
	Objective          string `json:"objective"`
	AcceptanceCriteria string `json:"acceptanceCriteria,omitempty"`
	RequireApproval    *bool  `json:"requireApproval,omitempty"`
	PauseOnFailure     bool   `json:"pauseOnFailure,omitempty"`
	MaxParallel        int    `json:"maxParallel,omitempty"`
	Plan               *bool  `json:"plan,omitempty"`
}

type goalStepUpdateDTO struct {
	Resolution *string `json:"resolution,omitempty"`
	Note       *string `json:"note,omitempty"`
}

type goalWorkerDTO struct {
	SessionID     string `json:"sessionId"`
	DisplayName   string `json:"displayName,omitempty"`
	DisplayStatus string `json:"displayStatus"`
	PR            *struct {
		URL   string `json:"url"`
		State string `json:"state"`
	} `json:"pr,omitempty"`
	LatestReport *struct {
		State string `json:"state"`
		Note  string `json:"note,omitempty"`
	} `json:"latestReport,omitempty"`
}

type goalStepDTO struct {
	ID                 string         `json:"id"`
	Key                string         `json:"key"`
	Title              string         `json:"title"`
	Detail             string         `json:"detail"`
	AcceptanceCriteria string         `json:"acceptanceCriteria"`
	DependsOn          []string       `json:"dependsOn"`
	Status             string         `json:"status"`
	Resolution         string         `json:"resolution"`
	ResolutionNote     string         `json:"resolutionNote,omitempty"`
	Attempt            int            `json:"attempt"`
	SessionID          string         `json:"sessionId,omitempty"`
	Worker             *goalWorkerDTO `json:"worker,omitempty"`
}

type goalDTO struct {
	ID                 string         `json:"id"`
	ProjectID          string         `json:"projectId"`
	Title              string         `json:"title"`
	Objective          string         `json:"objective"`
	AcceptanceCriteria string         `json:"acceptanceCriteria"`
	State              string         `json:"state"`
	Status             string         `json:"status"`
	RequireApproval    bool           `json:"requireApproval"`
	PauseOnFailure     bool           `json:"pauseOnFailure"`
	MaxParallel        int            `json:"maxParallel"`
	PlannerSessionID   string         `json:"plannerSessionId,omitempty"`
	PlanSummary        string         `json:"planSummary,omitempty"`
	PlanError          string         `json:"planError,omitempty"`
	PlanRevision       int            `json:"planRevision"`
	PlanRequest        int            `json:"planRequest"`
	StepCounts         map[string]int `json:"stepCounts"`
	Steps              []goalStepDTO  `json:"steps"`
	CreatedAt          time.Time      `json:"createdAt"`
}

type goalEnvelopeDTO struct {
	Goal goalDTO `json:"goal"`
}

type goalListDTO struct {
	Goals []goalDTO `json:"goals"`
}

func goalPath(id string, parts ...string) string {
	path := "goals/" + url.PathEscape(strings.TrimSpace(id))
	for _, part := range parts {
		path += "/" + url.PathEscape(part)
	}
	return path
}

func newGoalCommand(ctx *commandContext) *cobra.Command {
	cmd := &cobra.Command{Use: "goal", Aliases: []string{"goals"}, Short: "Set goals that the orchestrator plans into steps and AO serves with workers"}
	cmd.AddCommand(newGoalCreateCommand(ctx), newGoalListCommand(ctx), newGoalShowCommand(ctx))
	for _, action := range []struct{ name, short string }{
		{"start", "Approve the plan, or resume a paused goal, so workers start"},
		{"pause", "Stop new workers from starting"},
		{"cancel", "Cancel a goal; its workers are left alone"},
		{"replan", "Ask the orchestrator to plan the goal again"},
	} {
		cmd.AddCommand(newGoalActionCommand(ctx, action.name, action.short))
	}
	cmd.AddCommand(newGoalDeleteCommand(ctx))
	return cmd
}

func newGoalCreateCommand(ctx *commandContext) *cobra.Command {
	var project, title, criteria string
	var noReview, pauseOnFailure, noPlan, jsonOutput bool
	var maxParallel int
	cmd := &cobra.Command{Use: "create <objective>", Short: "Create a goal and ask the orchestrator to plan it", Args: usageArgs(cobra.MinimumNArgs(1)), RunE: func(cmd *cobra.Command, args []string) error {
		objective := strings.TrimSpace(strings.Join(args, " "))
		if objective == "" {
			return usageError{errors.New("the goal's objective is required")}
		}
		if maxParallel < 0 || maxParallel > 10 {
			return usageError{errors.New("--max-parallel must be 1 to 10")}
		}
		details, err := ctx.resolveSpawnProject(cmd.Context(), project)
		if err != nil {
			return err
		}
		body := goalCreateDTO{ProjectID: details.ID, Title: title, Objective: objective, AcceptanceCriteria: criteria, PauseOnFailure: pauseOnFailure, MaxParallel: maxParallel}
		if noReview {
			review := false
			body.RequireApproval = &review
		}
		if noPlan {
			plan := false
			body.Plan = &plan
		}
		var response goalEnvelopeDTO
		if err := ctx.postJSON(cmd.Context(), "goals", body, &response); err != nil {
			return err
		}
		if jsonOutput {
			return writeJSON(cmd.OutOrStdout(), response)
		}
		g := response.Goal
		next := "the orchestrator is planning it"
		if g.State != "planning" {
			next = "add steps with `ao plan step add " + g.ID + "`"
		}
		_, err = fmt.Fprintf(cmd.OutOrStdout(), "created goal %s (%s); %s\n", g.ID, g.Title, next)
		return err
	}}
	f := cmd.Flags()
	f.StringVarP(&project, "project", "p", "", "Project id (default: AO_PROJECT_ID or the registered project that contains the current directory)")
	f.StringVar(&title, "title", "", "Short title (default: the objective's first line)")
	f.StringVar(&criteria, "criteria", "", "How you will judge the goal done")
	f.BoolVar(&noReview, "no-review", false, "Start workers as soon as the plan is written, without waiting for you")
	f.BoolVar(&pauseOnFailure, "pause-on-failure", false, "Pause the goal when a step fails")
	f.IntVar(&maxParallel, "max-parallel", 0, "Workers that may run at once, 1 to 10 (default 3)")
	f.BoolVar(&noPlan, "no-plan", false, "Do not ask the orchestrator to plan; add steps yourself")
	f.BoolVar(&jsonOutput, "json", false, "Print JSON")
	return cmd
}

func newGoalListCommand(ctx *commandContext) *cobra.Command {
	var project string
	var jsonOutput bool
	cmd := &cobra.Command{Use: "list", Aliases: []string{"ls"}, Short: "List goals", Args: usageArgs(cobra.NoArgs), RunE: func(cmd *cobra.Command, _ []string) error {
		path := "goals"
		if project != "" {
			path += "?projectId=" + url.QueryEscape(project)
		}
		var response goalListDTO
		if err := ctx.getJSON(cmd.Context(), path, &response); err != nil {
			return err
		}
		if jsonOutput {
			return writeJSON(cmd.OutOrStdout(), response)
		}
		if len(response.Goals) == 0 {
			_, err := fmt.Fprintln(cmd.OutOrStdout(), "No goals. Create one with `ao goal create \"<objective>\"`.")
			return err
		}
		w := tabwriter.NewWriter(cmd.OutOrStdout(), 0, 0, 2, ' ', 0)
		_, _ = fmt.Fprintln(w, "ID\tPROJECT\tSTATUS\tSTEPS\tTITLE")
		for _, g := range response.Goals {
			_, _ = fmt.Fprintf(w, "%s\t%s\t%s\t%s\t%s\n", g.ID, g.ProjectID, g.Status, goalProgress(g), g.Title)
		}
		return w.Flush()
	}}
	cmd.Flags().StringVarP(&project, "project", "p", "", "Only this project's goals")
	cmd.Flags().BoolVar(&jsonOutput, "json", false, "Print JSON")
	return cmd
}

func newGoalShowCommand(ctx *commandContext) *cobra.Command {
	var jsonOutput bool
	cmd := &cobra.Command{Use: "show <goal>", Aliases: []string{"get"}, Short: "Show a goal and its plan", Args: usageArgs(cobra.ExactArgs(1)), RunE: func(cmd *cobra.Command, args []string) error {
		var response goalEnvelopeDTO
		if err := ctx.getJSON(cmd.Context(), goalPath(args[0]), &response); err != nil {
			return err
		}
		if jsonOutput {
			return writeJSON(cmd.OutOrStdout(), response)
		}
		return printGoal(cmd.OutOrStdout(), response.Goal)
	}}
	cmd.Flags().BoolVar(&jsonOutput, "json", false, "Print JSON")
	return cmd
}

func newGoalActionCommand(ctx *commandContext, action, short string) *cobra.Command {
	var jsonOutput bool
	cmd := &cobra.Command{Use: action + " <goal>", Short: short, Args: usageArgs(cobra.ExactArgs(1)), RunE: func(cmd *cobra.Command, args []string) error {
		var response goalEnvelopeDTO
		if err := ctx.postJSON(cmd.Context(), goalPath(args[0], action), struct{}{}, &response); err != nil {
			return err
		}
		if jsonOutput {
			return writeJSON(cmd.OutOrStdout(), response)
		}
		_, err := fmt.Fprintf(cmd.OutOrStdout(), "goal %s is %s\n", response.Goal.ID, response.Goal.Status)
		return err
	}}
	cmd.Flags().BoolVar(&jsonOutput, "json", false, "Print JSON")
	return cmd
}

func newGoalDeleteCommand(ctx *commandContext) *cobra.Command {
	return &cobra.Command{Use: "delete <goal>", Aliases: []string{"rm"}, Short: "Delete a goal and its plan; its workers are left alone", Args: usageArgs(cobra.ExactArgs(1)), RunE: func(cmd *cobra.Command, args []string) error {
		if err := ctx.deleteJSON(cmd.Context(), goalPath(args[0]), nil); err != nil {
			return err
		}
		_, err := fmt.Fprintf(cmd.OutOrStdout(), "deleted goal %s\n", args[0])
		return err
	}}
}

func newPlanCommand(ctx *commandContext) *cobra.Command {
	cmd := &cobra.Command{Use: "plan", Short: "Write and edit a goal's plan"}
	cmd.AddCommand(newPlanSetCommand(ctx), newPlanShowCommand(ctx), newPlanStepCommand(ctx))
	return cmd
}

func newPlanSetCommand(ctx *commandContext) *cobra.Command {
	var file string
	var request int
	var jsonOutput bool
	cmd := &cobra.Command{Use: "set <goal> --file <plan.json|->", Short: "Write a goal's plan from JSON {summary, steps:[{key,title,detail,acceptanceCriteria,dependsOn}]}", Args: usageArgs(cobra.ExactArgs(1)), RunE: func(cmd *cobra.Command, args []string) error {
		if file == "" {
			return usageError{errors.New("--file is required (use - for stdin)")}
		}
		var raw []byte
		var err error
		if file == "-" {
			raw, err = io.ReadAll(cmd.InOrStdin())
		} else {
			raw, err = os.ReadFile(file)
		}
		if err != nil {
			return fmt.Errorf("read plan: %w", err)
		}
		var plan goalPlanDTO
		dec := json.NewDecoder(strings.NewReader(string(raw)))
		dec.DisallowUnknownFields()
		if err := dec.Decode(&plan); err != nil {
			return usageError{fmt.Errorf("plan is not valid JSON {summary, steps:[{key,title,detail,acceptanceCriteria,dependsOn}]}: %w", err)}
		}
		if cmd.Flags().Changed("request") {
			plan.Request = &request
		}
		var response goalEnvelopeDTO
		if err := ctx.putJSON(cmd.Context(), goalPath(args[0], "plan"), plan, &response); err != nil {
			return err
		}
		if jsonOutput {
			return writeJSON(cmd.OutOrStdout(), response)
		}
		g := response.Goal
		next := ""
		switch g.State {
		case "review":
			next = "; it waits for the user to start it"
		case "running":
			next = "; AO is starting workers for the ready steps"
		}
		_, err = fmt.Fprintf(cmd.OutOrStdout(), "plan for goal %s saved (revision %d, %d steps)%s\n", g.ID, g.PlanRevision, len(g.Steps), next)
		return err
	}}
	cmd.Flags().StringVarP(&file, "file", "f", "", "Plan JSON file, or - for stdin")
	cmd.Flags().IntVar(&request, "request", 0, "The plan request this plan answers, from AO's plan request; refused if the goal was replanned since")
	cmd.Flags().BoolVar(&jsonOutput, "json", false, "Print JSON")
	return cmd
}

func newPlanShowCommand(ctx *commandContext) *cobra.Command {
	cmd := newGoalShowCommand(ctx)
	cmd.Aliases = nil
	cmd.Short = "Show a goal's plan with each step's status"
	return cmd
}

func newPlanStepCommand(ctx *commandContext) *cobra.Command {
	cmd := &cobra.Command{Use: "step", Short: "Add a step or record a step's outcome"}
	cmd.AddCommand(newPlanStepAddCommand(ctx))
	for _, r := range []struct{ name, resolution, short string }{
		{"done", "done", "Mark a step done"},
		{"skip", "skipped", "Skip a step; its dependents may start"},
		{"fail", "failed", "Mark a step failed"},
		{"reopen", "open", "Clear a step's recorded outcome"},
	} {
		cmd.AddCommand(newPlanStepResolveCommand(ctx, r.name, r.resolution, r.short))
	}
	cmd.AddCommand(newPlanStepRetryCommand(ctx))
	return cmd
}

func newPlanStepAddCommand(ctx *commandContext) *cobra.Command {
	var key, title, detail, criteria string
	var after []string
	var jsonOutput bool
	cmd := &cobra.Command{Use: "add <goal>", Short: "Add a step to a goal's plan", Args: usageArgs(cobra.ExactArgs(1)), RunE: func(cmd *cobra.Command, args []string) error {
		if strings.TrimSpace(title) == "" {
			return usageError{errors.New("--title is required")}
		}
		var response goalEnvelopeDTO
		body := goalStepInputDTO{Key: key, Title: title, Detail: detail, AcceptanceCriteria: criteria, DependsOn: after}
		if err := ctx.postJSON(cmd.Context(), goalPath(args[0], "steps"), body, &response); err != nil {
			return err
		}
		if jsonOutput {
			return writeJSON(cmd.OutOrStdout(), response)
		}
		_, err := fmt.Fprintf(cmd.OutOrStdout(), "added step %q to goal %s (%d steps)\n", strings.TrimSpace(title), response.Goal.ID, len(response.Goal.Steps))
		return err
	}}
	f := cmd.Flags()
	f.StringVar(&key, "key", "", "Stable step key (default: derived from the title)")
	f.StringVar(&title, "title", "", "Step title")
	f.StringVar(&detail, "detail", "", "The worker's task")
	f.StringVar(&criteria, "criteria", "", "How to tell the step is done")
	f.StringSliceVar(&after, "after", nil, "Keys of steps this one waits for (comma-separated)")
	f.BoolVar(&jsonOutput, "json", false, "Print JSON")
	return cmd
}

func newPlanStepResolveCommand(ctx *commandContext, name, resolution, short string) *cobra.Command {
	var note string
	cmd := &cobra.Command{Use: name + " <goal> <step>", Short: short, Args: usageArgs(cobra.ExactArgs(2)), RunE: func(cmd *cobra.Command, args []string) error {
		body := goalStepUpdateDTO{Resolution: &resolution}
		if cmd.Flags().Changed("note") {
			body.Note = &note
		}
		var response goalEnvelopeDTO
		if err := ctx.patchJSON(cmd.Context(), goalPath(args[0], "steps", args[1]), body, &response); err != nil {
			return err
		}
		_, err := fmt.Fprintf(cmd.OutOrStdout(), "step %s of goal %s: %s\n", args[1], response.Goal.ID, stepStatus(response.Goal, args[1]))
		return err
	}}
	cmd.Flags().StringVar(&note, "note", "", "Why (maximum 1000 characters)")
	return cmd
}

func newPlanStepRetryCommand(ctx *commandContext) *cobra.Command {
	return &cobra.Command{Use: "retry <goal> <step>", Short: "Start a fresh attempt at a step with a new worker", Args: usageArgs(cobra.ExactArgs(2)), RunE: func(cmd *cobra.Command, args []string) error {
		var response goalEnvelopeDTO
		if err := ctx.postJSON(cmd.Context(), goalPath(args[0], "steps", args[1], "retry"), struct{}{}, &response); err != nil {
			return err
		}
		_, err := fmt.Fprintf(cmd.OutOrStdout(), "step %s of goal %s: %s\n", args[1], response.Goal.ID, stepStatus(response.Goal, args[1]))
		return err
	}}
}

func stepStatus(g goalDTO, ref string) string {
	ref = strings.TrimSpace(ref)
	for _, step := range g.Steps {
		if step.ID == ref || strings.EqualFold(step.Key, ref) {
			return step.Status
		}
	}
	return "unknown"
}

func goalProgress(g goalDTO) string {
	finished := g.StepCounts["done"] + g.StepCounts["skipped"]
	return fmt.Sprintf("%d/%d", finished, len(g.Steps))
}

func printGoal(out io.Writer, g goalDTO) error {
	_, _ = fmt.Fprintf(out, "%s  %s\nProject: %s\nStatus: %s (%s steps done)\n", g.ID, g.Title, g.ProjectID, g.Status, goalProgress(g))
	_, _ = fmt.Fprintf(out, "Goal: %s\n", g.Objective)
	if g.AcceptanceCriteria != "" {
		_, _ = fmt.Fprintf(out, "Done when: %s\n", g.AcceptanceCriteria)
	}
	if g.PlannerSessionID != "" {
		_, _ = fmt.Fprintf(out, "Planner: %s\n", g.PlannerSessionID)
	}
	if g.PlanError != "" {
		_, _ = fmt.Fprintf(out, "Planner not reached yet (retrying): %s\n", g.PlanError)
	}
	if g.PlanSummary != "" {
		_, _ = fmt.Fprintf(out, "Plan: %s\n", g.PlanSummary)
	}
	if len(g.Steps) == 0 {
		_, err := fmt.Fprintln(out, "\nNo steps yet.")
		return err
	}
	_, _ = fmt.Fprintln(out)
	w := tabwriter.NewWriter(out, 0, 0, 2, ' ', 0)
	_, _ = fmt.Fprintln(w, "STEP\tSTATUS\tAFTER\tWORKER\tPR\tTITLE")
	for _, step := range g.Steps {
		worker, pr := "-", "-"
		if step.SessionID != "" {
			worker = step.SessionID
		}
		if step.Worker != nil && step.Worker.PR != nil {
			pr = step.Worker.PR.URL
		}
		after := strings.Join(step.DependsOn, ",")
		if after == "" {
			after = "-"
		}
		_, _ = fmt.Fprintf(w, "%s\t%s\t%s\t%s\t%s\t%s\n", step.Key, step.Status, after, worker, pr, step.Title)
	}
	if err := w.Flush(); err != nil {
		return err
	}
	for _, step := range g.Steps {
		if step.Detail == "" && step.AcceptanceCriteria == "" && step.ResolutionNote == "" {
			continue
		}
		_, _ = fmt.Fprintf(out, "\n%s: %s\n", step.Key, step.Title)
		if step.Detail != "" {
			_, _ = fmt.Fprintf(out, "  Task: %s\n", step.Detail)
		}
		if step.AcceptanceCriteria != "" {
			_, _ = fmt.Fprintf(out, "  Done when: %s\n", step.AcceptanceCriteria)
		}
		if step.ResolutionNote != "" {
			_, _ = fmt.Fprintf(out, "  Note: %s\n", step.ResolutionNote)
		}
	}
	return nil
}
