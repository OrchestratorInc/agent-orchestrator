package mcpserver

import (
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/sessionenv"
)

func listedToolNames(t *testing.T) map[string]bool {
	t.Helper()
	names := map[string]bool{}
	for _, tool := range runMCP(t, `{"jsonrpc":"2.0","id":1,"method":"tools/list"}`)[0].Result.Tools {
		names[tool.Name] = true
	}
	return names
}

// Only a bot's chat draws replies as messages, so only its server offers the split.
func TestMCPOffersNewMessageOnlyToBotSessions(t *testing.T) {
	t.Setenv(sessionenv.EnvBotID, "")
	if listedToolNames(t)["new_message"] {
		t.Fatal("new_message is listed outside a bot session")
	}
	t.Setenv(sessionenv.EnvBotID, "bot-1")
	if !listedToolNames(t)["new_message"] {
		t.Fatal("new_message is not listed in a bot session")
	}
}

// The call reaches no daemon: it only ends the agent's message and tells it to go on.
func TestMCPNewMessageTellsTheAgentToKeepWriting(t *testing.T) {
	t.Setenv(sessionenv.EnvBotID, "bot-1")
	result := runMCP(t, mcpCall("new_message", map[string]any{"message": "The build is fixed."}))[0].Result
	if result.IsError || len(result.Content) != 1 || result.Content[0].Text != newMessageAnswer {
		t.Fatalf("result = %+v", result)
	}
	if !IsFixedTool("new_message") {
		t.Error("new_message is not reported under its own name")
	}
}
