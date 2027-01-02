// Package openinterpreteracp binds the user's own Open Interpreter (Rust) installation to AO's reusable ACP Chat transport.
package openinterpreteracp

import (
	"context"
	"log/slog"
	"maps"
	"strings"
	"time"

	acpsdk "github.com/coder/acp-go-sdk"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/processenv"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	aoprocess "github.com/aoagents/agent-orchestrator/backend/internal/process"
	acpdriver "github.com/aoagents/agent-orchestrator/backend/pkg/chatdriver/acp"
	"github.com/aoagents/agent-orchestrator/backend/pkg/chatdriver/nativeacp"
)

// launch refuses text-only background calls (task naming): Open Interpreter has no
// verified way to switch off its native tools, so naming falls back at once
// instead of running the provider with its tools on.
var launch = nativeacp.RefuseDisabledTools("Open Interpreter ACP", configure)

// New launches `interpreter acp`.
func New(plugin nativeacp.Plugin, log *slog.Logger) ports.ChatDriver {
	return nativeacp.New(plugin, nativeacp.Config{
		Harness:          domain.HarnessOpenInterpreter,
		Configure:        launch,
		SessionOptions:   acpdriver.ModelOption,
		SessionPreamble:  acpdriver.StandingPreamble,
		PermissionPolicy: acpdriver.StandardPermissionPolicy(ports.PermissionModeAuto, ports.PermissionModeBypassPermissions),
		RewriteUpdates:   dropRepeatedReply,
	}, log)
}

const browserCapability = "AO_BROWSER_CAPABILITY"

func configure(ctx context.Context, cfg acpdriver.LaunchConfig) ([]string, map[string]string, error) {
	var overrides map[string]string
	if cfg.Env[browserCapability] != "" && !snapshotsDisabled(ctx, cfg) {
		overrides = map[string]string{browserCapability: ""}
	}
	return []string{"acp", "-c", "check_for_update_on_startup=false"}, overrides, nil
}

// Open Interpreter saves exported variables in shell_snapshots on disk.
// Checking the written file is insufficient: untrusted project settings
// are ignored. Ask the same binary for its effective flags without the key.
func snapshotsDisabled(ctx context.Context, cfg acpdriver.LaunchConfig) bool {
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	cmd := aoprocess.CommandContext(ctx, cfg.ResolvedBinary, "features", "list")
	cmd.Dir = cfg.WorkspacePath
	env := maps.Clone(cfg.Env)
	env[browserCapability] = ""
	cmd.Env = processenv.Merge(env)
	out, err := cmd.Output()
	if err != nil {
		return false
	}
	var v1, v2 bool
	for _, line := range strings.Split(string(out), "\n") {
		fields := strings.Fields(line)
		if len(fields) < 3 {
			continue
		}
		switch fields[0] {
		case "shell_snapshot":
			v1 = fields[len(fields)-1] == "false"
		case "shell_snapshot_v2":
			v2 = fields[len(fields)-1] == "false"
		}
	}
	return v1 && v2
}

// dropRepeatedReply drops the final agent_message_chunk Open Interpreter 0.0.56 sends after streaming a reply,
// which repeats the whole reply with no message id to tell it apart. The repeat is matched against the latest
// run of chunks rather than everything since the last boundary, because a restored session's replayed reply
// is followed by live chunks with no boundary between them.
func dropRepeatedReply() acpdriver.UpdateRewriter {
	var chunks []string
	return func(update acpsdk.SessionUpdate) []acpsdk.SessionUpdate {
		chunk := update.AgentMessageChunk
		if chunk == nil || chunk.Content.Text == nil {
			if update.UserMessageChunk != nil || update.AgentThoughtChunk != nil || update.ToolCall != nil || update.ToolCallUpdate != nil {
				chunks = nil
			}
			return []acpsdk.SessionUpdate{update}
		}
		text := chunk.Content.Text.Text
		if repeatsLatestChunks(chunks, text) {
			chunks = nil
			return nil
		}
		chunks = append(chunks, text)
		if len(chunks) > maxTrackedChunks {
			chunks = chunks[len(chunks)-maxTrackedChunks:]
		}
		return []acpsdk.SessionUpdate{update}
	}
}

const (
	maxTrackedChunks = 8192
	// minSingleChunkRepeat keeps repeated short tokens such as "\n" or "-" from reading as a repeated reply.
	minSingleChunkRepeat = 16
)

// repeatsLatestChunks reports whether text is exactly the concatenation of the last k chunks, for k >= 2, or a
// repeat of the last chunk long enough not to be an ordinary repeated token. Trade-off: a real chunk that happens to
// equal the latest chunks joined together is dropped too; Open Interpreter sends no ids that could tell them apart.
func repeatsLatestChunks(chunks []string, text string) bool {
	if text == "" {
		return false
	}
	rest := text
	for k := 1; k <= len(chunks); k++ {
		last := chunks[len(chunks)-k]
		if !strings.HasSuffix(rest, last) {
			return false
		}
		rest = rest[:len(rest)-len(last)]
		if rest == "" {
			return k >= 2 || len(text) >= minSingleChunkRepeat
		}
	}
	return false
}
