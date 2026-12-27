// Package openinterpreteracp binds the user's own Open Interpreter (Rust) installation to AO's reusable ACP Chat transport.
package openinterpreteracp

import (
	"context"
	"log/slog"
	"path/filepath"
	"strings"

	acpsdk "github.com/coder/acp-go-sdk"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/nativeconfig"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/openinterpreter"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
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
		SessionOptions:   sessionOptions,
		ValidateModel:    validateModel,
		SessionPreamble:  acpdriver.StandingPreamble,
		PermissionPolicy: acpdriver.StandardPermissionPolicy(ports.PermissionModeAuto, ports.PermissionModeBypassPermissions),
		RewriteUpdates:   dropRepeatedReply,
	}, log)
}

func configure(context.Context, acpdriver.LaunchConfig) ([]string, map[string]string, error) {
	return []string{"acp", "-c", "check_for_update_on_startup=false"}, nil, nil
}

func sessionOptions(settings ports.ChatTurnSettings) []acpdriver.SessionOption {
	_, settings.Model, _ = openinterpreter.SplitProviderModel(strings.TrimSpace(settings.Model))
	return acpdriver.ModelOption(settings)
}

// validateModel refuses a model of another provider: `interpreter acp` 0.0.56 ignores -c model_provider
// and would send it to the provider the user's configuration selects.
func validateModel(_ context.Context, cfg acpdriver.LaunchConfig, model string) error {
	provider, _, ok := openinterpreter.SplitProviderModel(strings.TrimSpace(model))
	if !ok {
		return nil
	}
	home, err := nativeconfig.Resolve(cfg.Env, "INTERPRETER_HOME", ".openinterpreter")
	if err != nil {
		return err
	}
	configured, known := openinterpreter.ConfiguredProvider(home)
	if known && configured == provider {
		return nil
	}
	if !known {
		configured = "a provider Orchestrator can't determine"
	}
	return errors.Errorf("Open Interpreter Chat always uses the provider in its own configuration (%s), so it can't run %q. "+
		"Use a terminal session for this model, or set model_provider = %q in %s and start a new chat",
		configured, model, provider, filepath.Join(home, "config.toml"))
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
