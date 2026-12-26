package cli

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"strings"

	"github.com/spf13/cobra"
)

// The queue is a daemon operation. Agents never supply an actor or execution host.
func newTaskCommand(c *commandContext) *cobra.Command {
	var project string
	var machine bool
	root := &cobra.Command{Use: "task", Short: "Work on the current project's task queue from a managed agent session"}
	root.PersistentFlags().StringVar(&project, "project", "", "Project ID (defaults to the current session)")
	root.PersistentFlags().BoolVar(&machine, "json", false, "Emit compact, versioned JSON")

	command := func(use, short, action string, positional []string, flags ...string) *cobra.Command {
		cmd := &cobra.Command{Use: use, Short: short, Args: exactArgs(len(positional))}
		if action == "tree" {
			cmd.Args = atMostOneArg
		}
		for _, flag := range flags {
			switch flag {
			case "limit", "depth", "offset":
				cmd.Flags().Int(flag, 0, taskFlagHelp[flag])
			case "rev":
				cmd.Flags().Int(flag, 0, "Expected task revision (required)")
			case "after", "hosts":
				cmd.Flags().StringSlice(flag, nil, taskFlagHelp[flag])
			case "transitive", "reverse", "ste-reviewed", "include-archived", "summary", "approve", "return", "unread":
				cmd.Flags().Bool(flag, false, taskFlagHelp[flag])
			default:
				cmd.Flags().String(flag, "", taskFlagHelp[flag])
			}
		}
		cmd.RunE = func(cmd *cobra.Command, args []string) error {
			values := map[string]any{"action": action}
			for i, arg := range args {
				if strings.TrimSpace(arg) == "" {
					return usageError{fmt.Errorf("%s cannot be empty", positional[i])}
				}
				values[positional[i]] = arg
			}
			for _, key := range flags {
				f := cmd.Flags().Lookup(key)
				if !f.Changed {
					continue
				}
				switch key {
				case "limit", "depth", "offset":
					n, _ := cmd.Flags().GetInt(key)
					if n < 0 || (key != "offset" && n == 0) {
						return usageError{fmt.Errorf("invalid --%s", key)}
					}
					values[key] = n
				case "rev":
					n, _ := cmd.Flags().GetInt(key)
					if n < 1 {
						return usageError{fmt.Errorf("--rev must be positive")}
					}
					values["revision"] = n
				case "hosts", "after":
					list, _ := cmd.Flags().GetStringSlice(key)
					if len(list) == 0 {
						return usageError{fmt.Errorf("--%s requires a nonempty list", key)}
					}
					values[key] = list
				case "approve", "return", "ste-reviewed", "include-archived", "summary", "transitive", "reverse", "unread":
					b, _ := cmd.Flags().GetBool(key)
					if b {
						values[strings.ReplaceAll(key, "-", "_")] = true
					}
				default:
					field := strings.ReplaceAll(key, "-", "_")
					val := strings.TrimSpace(f.Value.String())
					if val == "" {
						return usageError{fmt.Errorf("--%s cannot be empty", key)}
					}
					values[field] = val
				}
			}
			if cmd.Flags().Lookup("rev") != nil && values["revision"] == nil {
				return usageError{fmt.Errorf("--rev is required")}
			}
			for _, name := range taskRequired[action] {
				if values[name] == nil {
					return usageError{fmt.Errorf("--%s is required", name)}
				}
			}
			if action == "review" {
				if (values["approve"] == nil) == (values["return"] == nil) {
					return usageError{fmt.Errorf("specify exactly one of --approve or --return")}
				}
				values["approve"] = values["approve"] != nil
				delete(values, "return")
			}
			if action == "move" && values["parent"] == "root" {
				values["parent"] = nil
			}
			if raw, ok := values["definition"].(string); ok {
				var definition map[string]any
				if err := json.Unmarshal([]byte(raw), &definition); err != nil || definition == nil {
					return usageError{fmt.Errorf("--definition requires a JSON object")}
				}
				values["definition"] = definition
			}
			if raw, ok := values["assessment"].(string); ok {
				var assessment map[string]any
				if err := json.Unmarshal([]byte(raw), &assessment); err != nil || assessment == nil {
					return usageError{fmt.Errorf("--assessment requires a JSON object")}
				}
				values["assessment"] = assessment
			}
			if action == "batch" || action == "split" {
				raw := []byte(values["tasks"].(string))
				if action == "split" && string(raw) == "-" {
					const limit = 190000
					var err error
					raw, err = io.ReadAll(io.LimitReader(cmd.InOrStdin(), limit+1))
					if err != nil || len(raw) > limit {
						return usageError{fmt.Errorf("cannot read a subtask list of at most %d bytes", limit)}
					}
				}
				var tasks []map[string]any
				if err := json.Unmarshal(raw, &tasks); err != nil || len(tasks) < 1 || len(tasks) > 100 {
					return usageError{fmt.Errorf("expected a JSON array of 1..100 task objects")}
				}
				values["tasks"] = tasks
			}
			if action == "edit" && values["title"] == nil && values["priority"] == nil && values["hosts"] == nil && values["brief"] == nil && values["source"] == nil && values["acceptance"] == nil && values["definition"] == nil && values["review"] == nil && values["assessment"] == nil {
				return usageError{fmt.Errorf("specify a field to edit")}
			}
			if !sessionIDPattern.MatchString(strings.TrimSpace(os.Getenv("AO_SESSION_ID"))) {
				return usageError{fmt.Errorf("ao task requires a managed AO agent session")}
			}
			payload, err := json.Marshal(values)
			if err != nil {
				return err
			}
			result, err := c.teamResult(cmd, project, "queue", payload)
			if err != nil {
				var failure apiResponseError
				if machine && errors.As(err, &failure) {
					if writeErr := json.NewEncoder(c.deps.Out).Encode(map[string]any{"version": 1, "error": failure.ErrorBody}); writeErr != nil {
						return writeErr
					}
				}
				return err
			}
			if machine {
				return json.NewEncoder(c.deps.Out).Encode(result)
			}
			return c.printTeamResult(result)
		}
		return cmd
	}
	id := []string{"task"}
	deps := command("deps TASK", "Inspect prerequisites or dependents", "deps", id, "transitive", "reverse")
	edge := []string{"task", "prerequisite"}
	deps.AddCommand(
		command("add TASK PREREQUISITE", "Require another task to finish first", "dep_add", edge, "rev", "request-id"),
		command("remove TASK PREREQUISITE", "Remove a prerequisite", "dep_remove", edge, "rev", "request-id"),
	)
	role := &cobra.Command{Use: "role", Short: "Inspect queue roles or request a role change"}
	role.AddCommand(
		command("list", "List agent roles, role requests and roles set before an agent registered", "roles", nil),
		command("request AGENT ROLE", "Ask the Principal to change an agent's role (worker, planner or orchestrator)", "role_request", []string{"agent", "role"}, "reason", "request-id"),
		command("set ROLE", "Set an agent's role directly (Principal only)", "role_set", []string{"role"}, "agent", "host", "session", "request-id"),
		command("approve REQUEST", "Approve a role request (Principal only)", "role_approve", []string{"request"}, "request-id"),
		command("deny REQUEST", "Deny a role request (Principal only)", "role_deny", []string{"request"}, "reason", "request-id"),
	)
	root.AddCommand(deps, role,
		command("batch JSON", "Create a plan atomically with @key references", "batch", []string{"tasks"}, "request-id"),
		command("split TASK JSON", "Split an unclaimed task into subtasks with @key references", "split", []string{"task", "tasks"}, "rev", "request-id"),
		command("create TITLE", "Create an open task or summary", "create", []string{"title"}, "priority", "hosts", "parent", "summary", "after", "review", "definition", "ste-reviewed", "assessment", "brief", "acceptance", "source", "request-id"),
		command("edit TASK", "Change an open task", "edit", id, "rev", "title", "priority", "hosts", "review", "definition", "ste-reviewed", "assessment", "brief", "acceptance", "source", "request-id"),
		command("move TASK", "Change a task's parent without changing readiness", "move", id, "rev", "parent", "request-id"),
		command("list", "List tasks in priority order", "list", nil, "state", "owner", "reviewer", "archive"),
		command("tree [TASK]", "Show all roots or one subtree", "tree", id, "limit", "offset", "depth", "include-archived"),
		command("archive TASK", "Archive a closed task or group", "archive", id, "rev", "request-id"),
		command("restore TASK", "Restore an archived task or group", "restore", id, "rev", "request-id"),
		command("guide", "Show your queue identity, role, permissions and the task format of the running queue", "guide", nil),
		command("show TASK", "Inspect a task and direct dependencies", "show", id),
		command("why TASK", "Explain eligibility and blockers", "why", id),
		command("ready", "List work this agent can start", "ready", nil, "owner"),
		command("claim TASK", "Atomically claim a specific task", "claim", id, "request-id"),
		command("next", "Select and claim the highest-priority eligible task", "next", nil, "request-id"),
		command("release TASK", "Return owned work to the queue", "release", id, "rev", "reason", "request-id"),
		command("submit TASK", "Record results and request review if configured", "submit", id, "rev", "result", "evidence", "pr", "request-id"),
		command("link-pr TASK URL", "Link a pull request to a task", "link_pr", []string{"task", "url"}, "request-id"),
		command("unlink-pr TASK URL", "Remove a pull request link", "unlink_pr", []string{"task", "url"}, "request-id"),
		command("cancel TASK", "Cancel an open task (Principal only)", "cancel", id, "rev", "reason", "request-id"),
		command("review TASK", "Approve a submission or return it with feedback", "review", id, "rev", "approve", "return", "body", "request-id"),
		command("post TASK", "Start a task discussion", "post", id, "to", "body", "request-id"),
		command("reply MESSAGE", "Reply to an agent on the same task", "reply", []string{"message"}, "body", "request-id"),
		command("thread TASK", "Read task discussions without marking delivery", "thread", id, "root"),
		command("inbox", "Retrieve task messages and record delivery", "inbox", nil, "unread"),
		command("ack MESSAGE", "Acknowledge a delivered task message", "ack", []string{"message"}, "request-id"),
	)
	return root
}

var taskRequired = map[string][]string{
	"move": {"parent"}, "release": {"reason"}, "cancel": {"reason"}, "submit": {"result"},
	"review": {"body"}, "post": {"to", "body"}, "reply": {"body"}, "role_request": {"reason"},
}

var taskFlagHelp = map[string]string{
	"pr":               "Pull request URL to link and include in the evidence",
	"archive":          "Show active, archived or all tasks",
	"include-archived": "Include archived tasks in the tree",
	"limit":            "Page size per level (1..100)", "depth": "Levels to expand (1..20)", "offset": "First child index of the requested root",
	"definition":   "Complete JSON object with type execution (objective, inputs, implementation, deliverables, verification) or discovery (question, background, optional hypothesis, method, expected_output)",
	"assessment":   "JSON object with judgement, risk (low, medium or high), scope (small, medium or large), reason (one sentence), and optional skills and allowed_agents lists. On edit, the given keys replace the old keys",
	"ste-reviewed": "Confirm clear, jargon-free language and ASD-STE100 review for agent-written tasks",
	"brief":        "Group or legacy task details", "acceptance": "Completion criteria", "source": "Source link or message reference",
	"priority": "P0 (highest) through P3 (default P2)", "hosts": "Comma-separated allowed host names or any",
	"parent": "Parent summary ID (root to detach on move)", "summary": "Create a grouping task that cannot be claimed",
	"after": "Comma-separated prerequisite task IDs", "review": "Reviewer agent ID or principal",
	"request-id": "Stable retry key for this mutation", "title": "New task title",
	"state": "open, running, review, done or cancelled", "owner": "any, me, unassigned or an agent ID (list only)",
	"reviewer": "Reviewer ID or me", "transitive": "Traverse all reachable edges", "reverse": "List tasks depending on this task",
	"reason": "Why you return the work, request the role or deny the request",
	"agent":  "Queue agent ID", "host": "Enrolled host ID of a chat that has not registered yet", "session": "AO session ID of that chat", "result": "Result summary", "evidence": "Verification or artifact reference",
	"approve": "Accept the submission", "return": "Return for changes", "body": "Message or review feedback",
	"to": "Recipient agent ID", "root": "Root message ID", "unread": "Only messages awaiting acknowledgement",
}
