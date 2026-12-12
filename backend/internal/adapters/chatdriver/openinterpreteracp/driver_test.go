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
