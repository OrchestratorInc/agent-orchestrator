package openinterpreteracp

import (
	"strings"
	"testing"

	acpsdk "github.com/coder/acp-go-sdk"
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
	if strings.Join(got, "|") != "KI|WI|-3|tool|ok|next" {
		t.Fatalf("updates = %q", got)
	}
}
