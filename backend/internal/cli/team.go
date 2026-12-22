package cli

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/config"
	"github.com/aoagents/agent-orchestrator/backend/internal/teamcredential"
	"github.com/spf13/cobra"
)

func newTeamCommand(c *commandContext) *cobra.Command {
	var projectID string
	root := &cobra.Command{Use: "team", Short: "Manage project chiefs, missions, roles, mail, and durable memory"}
	root.PersistentFlags().StringVar(&projectID, "project", "", "Project ID (defaults to the current AO session or repository)")
	for _, operation := range []string{"status", "inbox", "export", "enable"} {
		operation := operation
		command := &cobra.Command{Use: operation, Args: cobra.NoArgs, RunE: func(cmd *cobra.Command, args []string) error {
			return c.teamAction(cmd, projectID, operation, json.RawMessage(`{}`))
		}}
		root.AddCommand(command)
	}
	var payload, file string
	act := &cobra.Command{Use: "act OPERATION", Short: "Apply a team action using a JSON argument object", Args: cobra.ExactArgs(1), RunE: func(cmd *cobra.Command, args []string) error {
		if args[0] == "queue" {
			return usageError{fmt.Errorf("use ao task for project queue operations")}
		}
		if file != "" {
			var data []byte
			var err error
			if file == "-" {
				data, err = io.ReadAll(c.deps.In)
			} else {
				data, err = os.ReadFile(file)
			}
			if err != nil {
				return err
			}
			payload = string(data)
		}
		var object map[string]any
		if err := json.Unmarshal([]byte(payload), &object); err != nil || object == nil {
			return usageError{fmt.Errorf("team arguments must be a JSON object")}
		}
		return c.teamAction(cmd, projectID, args[0], json.RawMessage(payload))
	}}
	act.Flags().StringVar(&payload, "json", "{}", "JSON object of operation arguments")
	act.Flags().StringVar(&file, "file", "", "JSON argument file, or - for stdin")
	act.MarkFlagsMutuallyExclusive("json", "file")
	root.AddCommand(act)
	var reason string
	broadcast := &cobra.Command{Use: "broadcast", Short: "Tell running team agents to reload their instructions, memory policy, and datashard context", Args: cobra.NoArgs, RunE: func(cmd *cobra.Command, args []string) error {
		arguments := map[string]string{}
		if strings.TrimSpace(reason) != "" {
			arguments["reason"] = reason
		}
		encoded, err := json.Marshal(arguments)
		if err != nil {
			return err
		}
		return c.teamAction(cmd, projectID, "context-broadcast", encoded)
	}}
	broadcast.Flags().StringVar(&reason, "reason", "", "What changed, shown to each agent")
	root.AddCommand(broadcast)
	root.AddCommand(newTeamSpecCommand(c, &projectID))
	var agyHook bool
	hook := &cobra.Command{Use: "hook EVENT", Hidden: true, Args: cobra.ExactArgs(1), RunE: func(cmd *cobra.Command, args []string) error {
		session := strings.TrimSpace(os.Getenv("AO_SESSION_ID"))
		if !sessionIDPattern.MatchString(session) {
			_, err := fmt.Fprintln(c.deps.Out, "{}")
			return err
		}
		var agyInput agyTeamHookInput
		if agyHook {
			if err := json.NewDecoder(c.deps.In).Decode(&agyInput); err != nil || !agyInput.handles(args[0]) {
				_, err := fmt.Fprintln(c.deps.Out, "{}")
				return err
			}
		} else if _, err := io.Copy(io.Discard, c.deps.In); err != nil {
			return err
		}
		// The launch identity proves this callback belongs to the live
		// provider generation: the supervised terminal launch id for TUI,
		// the chat host boot id for Chat. Callbacks that predate it send ""
		// and stay accepted for backward compatibility.
		event, native := teamHookEvent(args[0])
		if agyHook && native == "PreInvocation" {
			event = "UserPromptSubmit"
		}
		body := map[string]string{"event": event}
		if launchID := validLaunchID(os.Getenv("AO_RUNTIME_LAUNCH_ID")); launchID != "" {
			body["launchId"] = launchID
		}
		var response struct {
			Result json.RawMessage `json:"result"`
		}
		if err := c.teamPost(cmd, "sessions/"+url.PathEscape(session)+"/team-hook", session, body, &response); err != nil {
			return err
		}
		result := response.Result
		if agyHook {
			return agyInput.writeResult(c.deps.Out, native, result)
		}
		if native != event {
			result = nativeTeamHookResult(result, native)
		}
		_, err := fmt.Fprintln(c.deps.Out, string(result))
		return err
	}}
	hook.Flags().BoolVar(&agyHook, "agy", false, "Use the Antigravity hook format")
	root.AddCommand(hook)
	return root
}

// geminiTeamHookEvents maps Gemini CLI's hook events onto the team boundaries
// the daemon accepts. SessionStart shares its name and output shape.
var geminiTeamHookEvents = map[string]string{
	"BeforeAgent": "UserPromptSubmit",
	"AfterTool":   "PostToolUse",
	"AfterAgent":  "Stop",
}

// teamHookEvent returns the daemon's team event for a native hook event, and
// the native name to answer under.
func teamHookEvent(native string) (string, string) {
	if event, ok := geminiTeamHookEvents[native]; ok {
		return event, native
	}
	return native, native
}

// nativeTeamHookResult renames hookSpecificOutput.hookEventName to the
// harness's own event. Gemini reads additionalContext under the same keys and
// treats a "block" decision on AfterAgent as a retry with the reason as the
// next prompt, so nothing else changes. A result that is not that shape
// passes through untouched.
func nativeTeamHookResult(result json.RawMessage, native string) json.RawMessage {
	var output map[string]json.RawMessage
	if json.Unmarshal(result, &output) != nil {
		return result
	}
	raw, ok := output["hookSpecificOutput"]
	if !ok {
		return result
	}
	var specific map[string]json.RawMessage
	if json.Unmarshal(raw, &specific) != nil {
		return result
	}
	name, err := json.Marshal(native)
	if err != nil {
		return result
	}
	specific["hookEventName"] = name
	if output["hookSpecificOutput"], err = json.Marshal(specific); err != nil {
		return result
	}
	encoded, err := json.Marshal(output)
	if err != nil {
		return result
	}
	return encoded
}

func (c *commandContext) teamAction(cmd *cobra.Command, projectID, operation string, arguments json.RawMessage) error {
	result, err := c.teamResult(cmd, projectID, operation, arguments)
	if err != nil {
		return err
	}
	return c.printTeamResult(result)
}

func (c *commandContext) teamResult(cmd *cobra.Command, projectID, operation string, arguments json.RawMessage) (json.RawMessage, error) {
	project, err := c.resolveSpawnProject(cmd.Context(), projectID)
	if err != nil {
		return nil, err
	}
	var response struct {
		Result json.RawMessage `json:"result"`
	}
	request := struct {
		Operation string          `json:"operation"`
		SessionID string          `json:"sessionId,omitempty"`
		Arguments json.RawMessage `json:"arguments"`
	}{operation, strings.TrimSpace(os.Getenv("AO_SESSION_ID")), arguments}
	if err := c.teamPost(cmd, "projects/"+url.PathEscape(project.ID)+"/team", request.SessionID, request, &response); err != nil {
		return nil, err
	}
	return response.Result, nil
}

func (c *commandContext) teamPost(cmd *cobra.Command, path, session string, body, out any) error {
	token := os.Getenv(teamcredential.AgentEnv)
	if session == "" {
		cfg, err := config.Load()
		if err != nil {
			return err
		}
		token, err = teamcredential.ReadPrincipal(cfg.DataDir)
		if err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
	}
	headers := map[string]string{}
	if token != "" {
		headers[teamcredential.Header] = token
	}
	return c.doJSONPathWithHeaders(cmd.Context(), http.MethodPost, "/api/v1/"+path, body, out, headers)
}

func (c *commandContext) printTeamResult(result json.RawMessage) error {
	var output any
	if err := json.Unmarshal(result, &output); err != nil {
		return err
	}
	encoder := json.NewEncoder(c.deps.Out)
	encoder.SetIndent("", "  ")
	return encoder.Encode(output)
}
