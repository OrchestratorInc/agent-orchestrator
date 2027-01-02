package openinterpreteracp

import (
	"context"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	acpsdk "github.com/coder/acp-go-sdk"

	acpdriver "github.com/aoagents/agent-orchestrator/backend/pkg/chatdriver/acp"
)

func TestBrowserCredentialRequiresEffectiveSnapshotSettings(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX fixture")
	}
	const key = "AO_BROWSER_CAPABILITY"
	ws := t.TempDir()
	bin := filepath.Join(ws, "interpreter")
	script := `#!/bin/sh
test "$1 $2" = "features list" && test -z "$AO_BROWSER_CAPABILITY" || exit 1
echo "shell_snapshot stable $SNAPSHOT"
echo "shell_snapshot_v2 under development false"
`
	if err := os.WriteFile(bin, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	for _, state := range []string{"true", "false", "unknown"} {
		env := map[string]string{key: "never-persist", "SNAPSHOT": state}
		_, overrides, err := configure(context.Background(), acpdriver.LaunchConfig{ResolvedBinary: bin, WorkspacePath: ws, Env: env})
		if err != nil {
			t.Fatal(err)
		}
		if value, masked := overrides[key]; masked != (state != "false") || value != "" {
			t.Fatalf("snapshot %s: credential masking incorrect", state)
		}
	}
}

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
