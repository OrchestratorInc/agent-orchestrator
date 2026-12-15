package cli

import (
	"encoding/json"
	"errors"
	"net/url"
	"os"
	"strings"

	"github.com/spf13/cobra"

	"github.com/aoagents/agent-orchestrator/backend/internal/config"
	"github.com/aoagents/agent-orchestrator/backend/internal/mcpserver"
)

func newComputerCommand(c *commandContext) *cobra.Command {
	var input string
	cmd := &cobra.Command{
		Use:   "computer <tools|run|stop|config|metrics|tool-name>",
		Short: "Run goals through Orchestrator's local-first computer-use layer",
		Example: `  ao computer tools
  ao computer list_windows
  ao computer run --app Safari --goal "Scroll down a page"
  ao computer stop
  ao computer metrics`,
		Args: exactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			if callerSession() == "" {
				return usageError{errors.New("ao computer requires an Orchestrator session")}
			}
			ctx := cmd.Context()
			var out json.RawMessage
			switch args[0] {
			case "tools":
				if cmd.Flags().Changed("input") {
					return usageError{errors.New("computer tools takes no input")}
				}
				if err := c.getJSON(ctx, "computer-use/agent-tools", &out); err != nil {
					return err
				}
			case "config":
				if err := c.getJSON(ctx, "computer-use/config", &out); err != nil {
					return err
				}
			case "metrics":
				if err := c.getJSON(ctx, "computer-use/metrics", &out); err != nil {
					return err
				}
			case "stop":
				sessionID := callerSession()
				if err := c.postJSON(ctx, "computer-use/sessions/"+url.PathEscape(sessionID)+"/stop", map[string]any{"reason": "cli_stop"}, &out); err != nil {
					return err
				}
			default:
				fields, err := commandInput(cmd, input)
				if err != nil {
					return err
				}
				request := mcpserver.ComputerCall(args[0], fields)
				if request.Target == "" {
					return errors.New("this chat has no computer selected. Enable computer use and start a new chat")
				}
				if err := c.postJSON(ctx, "computer-use/call", request, &out); err != nil {
					return err
				}
			}
			return writeJSON(cmd.OutOrStdout(), out)
		},
	}
	cmd.Flags().StringVar(&input, "input", "", "Tool arguments as one JSON object, or - to read stdin")
	cmd.AddCommand(newComputerRunCommand(c))
	return markJSON(cmd)
}

func newComputerRunCommand(c *commandContext) *cobra.Command {
	var (
		goal        string
		app         string
		windowTitle string
		pid         int
		windowID    int64
		maxSteps    int
		dryRun      bool
	)
	cmd := &cobra.Command{
		Use:   "run",
		Short: "Run a goal through Orchestrator's local-first computer-use engine",
		Args:  noArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			if callerSession() == "" {
				return usageError{errors.New("ao computer run requires an Orchestrator session")}
			}
			if strings.TrimSpace(goal) == "" {
				return usageError{errors.New("--goal is required")}
			}
			target := strings.TrimSpace(os.Getenv(config.EnvComputerUseTarget))
			if target == "" {
				return errors.New("this chat has no computer selected. Enable computer use and start a new chat")
			}
			body := map[string]any{
				"goal":      goal,
				"sessionId": callerSession(),
				"target":    target,
			}
			if app != "" {
				body["app"] = app
			}
			if windowTitle != "" {
				body["windowTitle"] = windowTitle
			}
			if pid > 0 {
				body["pid"] = pid
			}
			if windowID > 0 {
				body["windowId"] = windowID
			}
			if maxSteps > 0 {
				body["maxSteps"] = maxSteps
			}
			if cmd.Flags().Changed("dry-run") {
				body["dryRun"] = dryRun
			}
			var out json.RawMessage
			if err := c.postJSON(cmd.Context(), "computer-use/tasks", body, &out); err != nil {
				return err
			}
			return writeJSON(cmd.OutOrStdout(), out)
		},
	}
	cmd.Flags().StringVar(&goal, "goal", "", "Natural-language desktop goal to perform")
	cmd.Flags().StringVar(&app, "app", "", "Application name to target or launch")
	cmd.Flags().StringVar(&windowTitle, "window-title", "", "Window title substring")
	cmd.Flags().IntVar(&pid, "pid", 0, "Target window PID")
	cmd.Flags().Int64Var(&windowID, "window-id", 0, "Target window ID")
	cmd.Flags().IntVar(&maxSteps, "max-steps", 0, "Maximum Observe-Decide-Execute-Verify steps")
	cmd.Flags().BoolVar(&dryRun, "dry-run", false, "Plan and validate without posting input")
	return markJSON(cmd)
}
