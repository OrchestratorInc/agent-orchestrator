package cli

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"os"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/teamcredential"
)

func taskCLIAvailable() bool {
	return os.Getenv("AO_TASK_CLI") == "1" && os.Getenv(teamcredential.AgentEnv) != "" && os.Getenv("AO_PROJECT_ID") != "" && sessionIDPattern.MatchString(os.Getenv("AO_SESSION_ID"))
}

var taskCLITool = map[string]any{
	"name":        "task_cli",
	"description": "Run ao task in this native chat. Supply only the arguments after ao task, e.g. [\"ready\"] or [\"show\",\"T-1\"]. Returns JSON. Use a unique --request-id for mutations and reuse it for an identical retry.",
	"inputSchema": map[string]any{"type": "object", "additionalProperties": false, "required": []string{"args"}, "properties": map[string]any{
		"args": map[string]any{"type": "array", "minItems": 1, "items": map[string]any{"type": "string"}},
	}},
}

// Use the same Cobra subtree as the installed agent CLI. No shell parsing,
// project override, generic AO command dispatch or second task API.
func (c *commandContext) taskCLI(ctx context.Context, raw json.RawMessage) map[string]any {
	var input struct {
		Args []string `json:"args"`
	}
	if !taskCLIAvailable() || json.Unmarshal(raw, &input) != nil || len(input.Args) == 0 || len(raw) > 200000 {
		return mcpToolError(errors.New("expected task arguments in a linked session"))
	}
	for _, arg := range input.Args {
		if arg == "--project" || strings.HasPrefix(arg, "--project=") {
			return mcpToolError(errors.New("the project is fixed for this chat"))
		}
	}
	var out bytes.Buffer
	deps := c.deps
	deps.Out = &out
	cmd := newTaskCommand(&commandContext{deps: deps})
	cmd.SetOut(&out)
	cmd.SetErr(&out)
	cmd.SetIn(strings.NewReader(""))
	cmd.SilenceUsage = true
	cmd.SilenceErrors = true
	cmd.SetArgs(append([]string{"--json"}, input.Args...))
	if err := cmd.ExecuteContext(ctx); err != nil {
		if out.Len() > 0 {
			return mcpToolError(errors.New(out.String()))
		}
		return mcpToolError(err)
	}
	return map[string]any{"content": []any{mcpText(out.String())}}
}
