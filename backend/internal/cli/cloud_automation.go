package cli

import (
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/spf13/cobra"
)

type cloudAutomation struct {
	ID                  string `json:"id"`
	ProjectID           string `json:"projectId"`
	DisplayName         string `json:"displayName"`
	Harness             string `json:"harness"`
	Model               string `json:"model,omitempty"`
	RRule               string `json:"rrule"`
	Timezone            string `json:"timezone"`
	Enabled             bool   `json:"enabled"`
	NextRunAt           string `json:"nextRunAt,omitempty"`
	ConsecutiveFailures int    `json:"consecutiveFailures"`
	DisabledReason      string `json:"disabledReason,omitempty"`
	LatestRun           *struct {
		Status string `json:"status"`
	} `json:"latestRun,omitempty"`
}

type automationFlags struct {
	project, name, prompt, promptFile, harness, model, effort, mode string
	rrule, cron, timezone, output                                   string
	maxRuntime                                                      int
	deleteOnComplete, disabled                                      bool
}

func (cc *cloudCLI) automationCommand() *cobra.Command {
	return groupCommand("automation", "Cloud automations: prompts a project's worker runs on a schedule", "",
		cc.automationLsCommand(), cc.automationGetCommand(), cc.automationCreateCommand(), cc.automationUpdateCommand(),
		cc.automationToggleCommand("enable", true), cc.automationToggleCommand("disable", false),
		cc.automationRunCommand(), cc.automationRunsCommand(), cc.automationDeleteCommand())
}

func addAutomationFlags(cmd *cobra.Command, f *automationFlags, create bool) {
	fs := cmd.Flags()
	fs.StringVar(&f.name, "name", "", "Automation name")
	fs.StringVar(&f.prompt, "prompt", "", "What the worker does each run (\"-\" reads stdin)")
	fs.StringVar(&f.promptFile, "prompt-file", "", "Read the prompt from a file")
	fs.StringVar(&f.harness, "agent", "", "claude-code, codex or cursor")
	fs.StringVar(&f.model, "model", "", "Model")
	fs.StringVar(&f.effort, "effort", "", "Reasoning effort")
	fs.StringVar(&f.mode, "mode", "", "standard or trusted")
	fs.StringVar(&f.rrule, "rrule", "", "Schedule as an RFC 5545 rule, for example FREQ=DAILY;BYHOUR=9;BYMINUTE=0")
	fs.StringVar(&f.cron, "cron", "", "Schedule as a cron expression, for example \"0 9 * * 1-5\"")
	fs.StringVar(&f.timezone, "timezone", "", "IANA timezone of the schedule (default: this machine's)")
	fs.StringVar(&f.output, "output", "", "artifact asks for a file instead of a pull request")
	fs.IntVar(&f.maxRuntime, "max-runtime", 0, "Minutes a run may take, 5 to 480 (default 60)")
	fs.BoolVar(&f.deleteOnComplete, "delete-session", false, "Delete each run's session when it finishes")
	if create {
		fs.StringVar(&f.project, "project", "", "Cloud project id or name")
		fs.BoolVar(&f.disabled, "disabled", false, "Create it turned off")
	}
}

// automationBody builds a create or update body from the flags that were set.
func (cc *cloudCLI) automationBody(cmd *cobra.Command, f automationFlags, create bool) (map[string]any, error) {
	body := map[string]any{}
	changed := cmd.Flags().Changed
	prompt := f.prompt
	if f.promptFile != "" {
		if f.prompt != "" {
			return nil, usageError{errors.New("pass --prompt or --prompt-file, not both")}
		}
		text, err := readFileArg(cmd, f.promptFile)
		if err != nil {
			return nil, err
		}
		prompt = text
	} else if f.prompt == "-" {
		text, err := readTextArg(cmd, "-")
		if err != nil {
			return nil, err
		}
		prompt = text
	}
	if f.rrule != "" && f.cron != "" {
		return nil, usageError{errors.New("pass --rrule or --cron, not both")}
	}
	if f.harness != "" && f.harness != "claude-code" && f.harness != "codex" && f.harness != "cursor" {
		return nil, usageError{errors.New(`--agent must be "claude-code", "codex" or "cursor"`)}
	}
	if f.mode != "" && f.mode != "standard" && f.mode != "trusted" {
		return nil, usageError{errors.New(`--mode must be "standard" or "trusted"`)}
	}
	if f.effort != "" && !cloudEfforts[f.effort] {
		return nil, usageError{fmt.Errorf("--effort %q is not a reasoning effort", f.effort)}
	}
	if changed("max-runtime") && (f.maxRuntime < 5 || f.maxRuntime > 480) {
		return nil, usageError{errors.New("--max-runtime must be 5 to 480 minutes")}
	}
	put := func(key, value string) {
		if value != "" {
			body[key] = value
		}
	}
	put("displayName", strings.TrimSpace(f.name))
	put("prompt", prompt)
	put("harness", f.harness)
	put("model", f.model)
	put("reasoningEffort", f.effort)
	put("mode", f.mode)
	put("rrule", f.rrule)
	put("cron", f.cron)
	put("timezone", f.timezone)
	if changed("output") {
		if f.output != "" && f.output != "artifact" {
			return nil, usageError{errors.New(`--output must be "artifact"`)}
		}
		body["requestedOutput"] = f.output
		if create && f.output == "" {
			delete(body, "requestedOutput")
		}
	}
	if changed("max-runtime") {
		body["maxRuntimeMinutes"] = f.maxRuntime
	}
	if changed("delete-session") {
		body["deleteSessionOnComplete"] = f.deleteOnComplete
	}
	if !create {
		return body, nil
	}
	missing := []string{}
	for flag, key := range map[string]string{"--name": "displayName", "--prompt": "prompt", "--agent": "harness"} {
		if body[key] == nil {
			missing = append(missing, flag)
		}
	}
	if f.rrule == "" && f.cron == "" {
		missing = append(missing, "--rrule or --cron")
	}
	if f.project == "" {
		missing = append(missing, "--project")
	}
	if len(missing) > 0 {
		return nil, usageError{fmt.Errorf("missing %s", strings.Join(missing, ", "))}
	}
	if body["timezone"] == nil {
		body["timezone"] = localTimezone()
	}
	if f.disabled {
		body["enabled"] = false
	}
	return body, nil
}

// localTimezone is this machine's IANA zone, else UTC.
func localTimezone() string {
	if name := time.Local.String(); name != "" && name != "Local" {
		return name
	}
	return "UTC"
}

func automationRow(a cloudAutomation) []string {
	state := "on"
	if !a.Enabled {
		state = "off"
	}
	last := "-"
	if a.LatestRun != nil {
		last = a.LatestRun.Status
	}
	return []string{a.DisplayName, a.Harness, state, shortTime(a.NextRunAt), last, a.ID}
}

func (cc *cloudCLI) automationLsCommand() *cobra.Command {
	var project, cursor string
	var limit int
	cmd := &cobra.Command{
		Use:   "ls",
		Short: "List cloud automations",
		Args:  noArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			ctx := cmd.Context()
			q := url.Values{"limit": {strconv.Itoa(limit)}}
			if project != "" {
				id, err := cc.resolveProject(ctx, project)
				if err != nil {
					return err
				}
				q.Set("projectId", id)
			}
			if cursor != "" {
				q.Set("cursor", cursor)
			}
			path, err := cc.orgPath(ctx, "/automations")
			if err != nil {
				return err
			}
			var page struct {
				Items []map[string]any `json:"items"`
				Page  cloudPage        `json:"page"`
			}
			if err := cc.do(ctx, http.MethodGet, path+"?"+q.Encode(), nil, &page); err != nil {
				return err
			}
			return cc.output(cmd, page, func(out io.Writer) error {
				if len(page.Items) == 0 {
					_, err := fmt.Fprintln(out, "No cloud automations. Make one with `ao cloud automation create`.")
					return err
				}
				rows := make([][]string, 0, len(page.Items))
				for _, item := range page.Items {
					var a cloudAutomation
					_ = decodeInto(item, &a)
					rows = append(rows, automationRow(a))
				}
				if err := table(out, "NAME\tAGENT\tSTATE\tNEXT RUN\tLAST RUN\tID", rows); err != nil {
					return err
				}
				return morePages(out, page.Page)
			})
		},
	}
	cmd.Flags().StringVar(&project, "project", "", "Only this project's automations")
	cmd.Flags().IntVar(&limit, "limit", 50, "How many to list (at most 100)")
	cmd.Flags().StringVar(&cursor, "cursor", "", "Continue a listing from its next cursor")
	return cmd
}

func (cc *cloudCLI) automationPath(cmd *cobra.Command, id, suffix string) (string, error) {
	if !uuidText.MatchString(id) {
		return "", usageError{fmt.Errorf("%q is not an automation id; see `ao cloud automation ls`", id)}
	}
	return cc.orgPath(cmd.Context(), "/automations/%s"+suffix, strings.ToLower(id))
}

func (cc *cloudCLI) printAutomation(cmd *cobra.Command, res map[string]any, verb string) error {
	return cc.output(cmd, res, func(out io.Writer) error {
		var a cloudAutomation
		raw, _ := res["automation"].(map[string]any)
		_ = decodeInto(raw, &a)
		if verb != "" {
			if _, err := fmt.Fprintf(out, "%s %s (%s).\n", verb, a.DisplayName, a.ID); err != nil {
				return err
			}
		}
		state := "on"
		if !a.Enabled {
			state = "off"
		}
		return kv(out, "Name", a.DisplayName, "ID", a.ID, "Project", a.ProjectID, "Agent", a.Harness, "Model", a.Model,
			"Schedule", a.RRule, "Timezone", a.Timezone, "State", state, "Next run", shortTime(a.NextRunAt),
			"Off because", a.DisabledReason)
	})
}

func (cc *cloudCLI) automationGetCommand() *cobra.Command {
	return &cobra.Command{
		Use:   "get <automation-id>",
		Short: "Show a cloud automation",
		Args:  usageArgs(cobra.ExactArgs(1)),
		RunE: func(cmd *cobra.Command, args []string) error {
			path, err := cc.automationPath(cmd, args[0], "")
			if err != nil {
				return err
			}
			var res map[string]any
			if err := cc.do(cmd.Context(), http.MethodGet, path, nil, &res); err != nil {
				return err
			}
			return cc.printAutomation(cmd, res, "")
		},
	}
}

func (cc *cloudCLI) automationCreateCommand() *cobra.Command {
	var f automationFlags
	cmd := &cobra.Command{
		Use:   "create",
		Short: "Schedule a prompt for a project's worker",
		Long: "Schedule a prompt a project's worker runs. Runs are at least an hour apart.\n\n" +
			"  ao cloud automation create --project api --name \"Nightly deps\" --agent codex \\\n" +
			"    --prompt \"Update dependencies and open a PR\" --cron \"0 3 * * *\"",
		Args: noArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			body, err := cc.automationBody(cmd, f, true)
			if err != nil {
				return err
			}
			projectID, err := cc.resolveProject(cmd.Context(), f.project)
			if err != nil {
				return err
			}
			body["projectId"] = projectID
			path, err := cc.orgPath(cmd.Context(), "/automations")
			if err != nil {
				return err
			}
			var res map[string]any
			if err := cc.do(cmd.Context(), http.MethodPost, path, body, &res); err != nil {
				return err
			}
			return cc.printAutomation(cmd, res, "Created")
		},
	}
	addAutomationFlags(cmd, &f, true)
	return cmd
}

func (cc *cloudCLI) automationUpdateCommand() *cobra.Command {
	var f automationFlags
	cmd := &cobra.Command{
		Use:   "update <automation-id>",
		Short: "Change a cloud automation",
		Args:  usageArgs(cobra.ExactArgs(1)),
		RunE: func(cmd *cobra.Command, args []string) error {
			body, err := cc.automationBody(cmd, f, false)
			if err != nil {
				return err
			}
			if len(body) == 0 {
				return usageError{errors.New("nothing to change; pass a flag, see `ao cloud automation update --help`")}
			}
			return cc.patchAutomation(cmd, args[0], body, "Updated")
		},
	}
	addAutomationFlags(cmd, &f, false)
	return cmd
}

func (cc *cloudCLI) patchAutomation(cmd *cobra.Command, id string, body map[string]any, verb string) error {
	path, err := cc.automationPath(cmd, id, "")
	if err != nil {
		return err
	}
	var res map[string]any
	if err := cc.do(cmd.Context(), http.MethodPatch, path, body, &res); err != nil {
		return err
	}
	return cc.printAutomation(cmd, res, verb)
}

func (cc *cloudCLI) automationToggleCommand(name string, enabled bool) *cobra.Command {
	return &cobra.Command{
		Use:   name + " <automation-id>",
		Short: map[bool]string{true: "Turn a cloud automation on", false: "Turn a cloud automation off"}[enabled],
		Args:  usageArgs(cobra.ExactArgs(1)),
		RunE: func(cmd *cobra.Command, args []string) error {
			return cc.patchAutomation(cmd, args[0], map[string]any{"enabled": enabled}, map[bool]string{true: "Turned on", false: "Turned off"}[enabled])
		},
	}
}

func (cc *cloudCLI) automationRunCommand() *cobra.Command {
	return &cobra.Command{
		Use:   "run <automation-id>",
		Short: "Run a cloud automation now",
		Args:  usageArgs(cobra.ExactArgs(1)),
		RunE: func(cmd *cobra.Command, args []string) error {
			path, err := cc.automationPath(cmd, args[0], "/runs")
			if err != nil {
				return err
			}
			var res map[string]any
			if err := cc.doKey(cmd.Context(), http.MethodPost, path, uuid.NewString(), nil, &res); err != nil {
				return err
			}
			return cc.output(cmd, res, func(out io.Writer) error {
				_, err := fmt.Fprintln(out, "Run started. Follow it with `ao cloud automation runs "+args[0]+"`.")
				return err
			})
		},
	}
}

func (cc *cloudCLI) automationRunsCommand() *cobra.Command {
	var limit int
	var cursor string
	cmd := &cobra.Command{
		Use:   "runs <automation-id>",
		Short: "List a cloud automation's runs",
		Args:  usageArgs(cobra.ExactArgs(1)),
		RunE: func(cmd *cobra.Command, args []string) error {
			path, err := cc.automationPath(cmd, args[0], "/runs")
			if err != nil {
				return err
			}
			q := url.Values{"limit": {strconv.Itoa(limit)}}
			if cursor != "" {
				q.Set("cursor", cursor)
			}
			var page struct {
				Items []map[string]any `json:"items"`
				Page  cloudPage        `json:"page"`
			}
			if err := cc.do(cmd.Context(), http.MethodGet, path+"?"+q.Encode(), nil, &page); err != nil {
				return err
			}
			return cc.output(cmd, page, func(out io.Writer) error {
				if len(page.Items) == 0 {
					_, err := fmt.Fprintln(out, "No runs yet.")
					return err
				}
				rows := make([][]string, 0, len(page.Items))
				for _, item := range page.Items {
					var run struct {
						ID           string `json:"id"`
						Status       string `json:"status"`
						Trigger      string `json:"trigger"`
						ScheduledFor string `json:"scheduledFor"`
						SessionID    string `json:"sessionId"`
						ErrorCode    string `json:"errorCode"`
					}
					_ = decodeInto(item, &run)
					rows = append(rows, []string{shortTime(run.ScheduledFor), run.Trigger, run.Status, or(run.ErrorCode, "-"), or(run.SessionID, "-"), run.ID})
				}
				if err := table(out, "SCHEDULED\tTRIGGER\tSTATUS\tERROR\tSESSION\tID", rows); err != nil {
					return err
				}
				return morePages(out, page.Page)
			})
		},
	}
	cmd.Flags().IntVar(&limit, "limit", 20, "How many to list (at most 100)")
	cmd.Flags().StringVar(&cursor, "cursor", "", "Continue a listing from its next cursor")
	return cmd
}

func (cc *cloudCLI) automationDeleteCommand() *cobra.Command {
	var yes bool
	cmd := &cobra.Command{
		Use:   "delete <automation-id>",
		Short: "Delete a cloud automation",
		Args:  usageArgs(cobra.ExactArgs(1)),
		RunE: func(cmd *cobra.Command, args []string) error {
			if !yes {
				return usageError{errors.New("pass --yes to delete the automation")}
			}
			path, err := cc.automationPath(cmd, args[0], "")
			if err != nil {
				return err
			}
			if err := cc.do(cmd.Context(), http.MethodDelete, path, nil, nil); err != nil {
				return err
			}
			return cc.output(cmd, map[string]any{"id": args[0], "deleted": true}, func(out io.Writer) error {
				_, err := fmt.Fprintln(out, "Deleted.")
				return err
			})
		},
	}
	cmd.Flags().BoolVar(&yes, "yes", false, "Confirm the delete")
	return cmd
}
