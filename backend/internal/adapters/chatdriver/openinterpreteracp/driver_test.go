package openinterpreteracp

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	acpsdk "github.com/coder/acp-go-sdk"

	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	acpdriver "github.com/aoagents/agent-orchestrator/backend/pkg/chatdriver/acp"
)

func TestDropRepeatedReplyKeepsEachReplyOnce(t *testing.T) {
	rewrite := dropRepeatedReply()
	var got []string
	for _, update := range []acpsdk.SessionUpdate{
		acpsdk.UpdateAgentMessageText("KI"),
		acpsdk.UpdateAgentMessageText("WI"),
		acpsdk.UpdateAgentMessageText("-3"),
		acpsdk.UpdateAgentMessageText("KIWI-3"),
		acpsdk.StartToolCall("t1", "ls"),
		acpsdk.UpdateAgentMessageText("ok"),
		acpsdk.UpdateAgentMessageText("ok"),
		acpsdk.UpdateAgentMessageText("next"),
	} {
		for _, kept := range rewrite(update) {
			switch {
			case kept.AgentMessageChunk != nil:
				got = append(got, kept.AgentMessageChunk.Content.Text.Text)
			case kept.ToolCall != nil:
				got = append(got, "tool")
			}
		}
	}
	if strings.Join(got, "|") != "KI|WI|-3|tool|ok|ok|next" {
		t.Fatalf("updates = %q", got)
	}
}

func TestDropRepeatedReplyAfterARestoredSessionReplay(t *testing.T) {
	rewrite := dropRepeatedReply()
	var got []string
	for _, update := range []acpsdk.SessionUpdate{
		acpsdk.UpdateUserMessageText("old question"),
		acpsdk.UpdateAgentMessageText("MANGO-7"),
		acpsdk.UpdateAgentMessageText("PE"),
		acpsdk.UpdateAgentMessageText("AR-4"),
		acpsdk.UpdateAgentMessageText("PEAR-4"),
		acpsdk.UpdateAgentMessageText("\n"),
		acpsdk.UpdateAgentMessageText("\n"),
	} {
		for _, kept := range rewrite(update) {
			if kept.AgentMessageChunk != nil {
				got = append(got, kept.AgentMessageChunk.Content.Text.Text)
			}
		}
	}
	if strings.Join(got, "|") != "MANGO-7|PE|AR-4|\n|\n" {
		t.Fatalf("updates = %q", got)
	}
}

// `interpreter acp` 0.0.56 takes its provider only from the native configuration,
// so another provider's model would be sent there, with the prompt.
func TestModelOfAnotherProviderIsRefusedBeforeATurn(t *testing.T) {
	for _, tt := range []struct {
		name, config, model, sent string
		refused                   bool
	}{
		{name: "anthropic on default openai", model: "anthropic:claude-haiku-5-5", refused: true},
		{name: "openai on configured anthropic", config: `model_provider = "anthropic"`, model: "openai:gpt-5.6", refused: true},
		{name: "provider can't be determined", config: `profile = "work"`, model: "openai:gpt-5.6", refused: true},
		{name: "configured anthropic", config: `model_provider = "anthropic"`, model: "anthropic:claude-haiku-5-5", sent: "claude-haiku-5-5"},
		{name: "default openai", model: "openai:gpt-5.6", sent: "gpt-5.6"},
		{name: "no provider named", config: `model_provider = "anthropic"`, model: "claude-haiku-5-5", sent: "claude-haiku-5-5"},
	} {
		t.Run(tt.name, func(t *testing.T) {
			home := t.TempDir()
			if err := os.WriteFile(filepath.Join(home, "config.toml"), []byte(tt.config), 0o600); err != nil {
				t.Fatal(err)
			}
			err := validateModel(t.Context(), acpdriver.LaunchConfig{Env: map[string]string{"INTERPRETER_HOME": home}}, tt.model)
			if (err != nil) != tt.refused {
				t.Fatalf("validateModel = %v, want refused %v", err, tt.refused)
			}
			if tt.refused {
				return
			}
			options := sessionOptions(ports.ChatTurnSettings{Model: tt.model})
			if len(options) != 1 || options[0].Value != tt.sent {
				t.Fatalf("options = %+v, want model %q", options, tt.sent)
			}
		})
	}
}
