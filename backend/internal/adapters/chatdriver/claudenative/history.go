package claudenative

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/google/uuid"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/pkg/chatdriver/acp"
	"github.com/aoagents/agent-orchestrator/backend/pkg/chatdriver/claudeacp"
)

func (d *driver) transcript(ctx context.Context, env map[string]string, id string) (string, bool, error) {
	dir, err := d.plugin.NativeSessionConfigDir(ctx, env)
	if err != nil {
		return "", false, err
	}
	return d.plugin.LocateTranscript(ctx, ports.NativeSessionRef{NativeSessionID: id, ConfigDir: dir})
}

func (d *driver) ForkIntoHost(ctx context.Context, sourceID, lastTurn string, cfg ports.ChatStartConfig) (ports.ChatConversation, error) {
	if !d.native {
		forker, ok := d.fallback.(ports.ChatIsolatedForker)
		if !ok {
			return nil, ports.ErrChatCapabilityUnavailable
		}
		return forker.ForkIntoHost(ctx, sourceID, lastTurn, cfg)
	}
	if ports.InRemovedCloudSandbox(cfg.WorkspacePath) {
		return nil, ports.ErrCloudSandboxRemoved
	}
	if sourceID == "" || lastTurn != "" || !filepath.IsAbs(cfg.WorkspacePath) {
		return nil, ports.ErrChatCapabilityUnavailable
	}
	if cfg.PrepareEnv != nil {
		env, err := cfg.PrepareEnv(ctx)
		if err != nil {
			return nil, err
		}
		cfg.Env, cfg.PrepareEnv = env, nil
	}
	forker, ok := d.fallback.(ports.ChatWorkspaceForker)
	if !ok {
		return nil, ports.ErrChatCapabilityUnavailable
	}
	copyCtx := ctx
	var release func()
	var err error
	if cfg.AcquireForkSource != nil {
		copyCtx, release, err = cfg.AcquireForkSource(ctx)
		if err != nil {
			return nil, err
		}
	}
	id, err := forker.ForkIntoWorkspace(copyCtx, sourceID, cfg.WorkspacePath, "", cfg)
	if release != nil {
		release()
	}
	if err != nil {
		return nil, err
	}
	if !independentFork(sourceID, id) {
		return nil, errors.New("Claude did not create an independent session")
	}
	if cfg.RecordFork != nil {
		if err := cfg.RecordFork(context.WithoutCancel(ctx), id); err != nil {
			return nil, err
		}
	}
	return d.open(ctx, cfg, id, false, false)
}

func (c *conversation) ReadHistory(ctx context.Context) ([]ports.ChatEvent, error) {
	path, found, err := c.driver.transcript(ctx, c.cfg.Env, c.info.ID)
	if err != nil {
		return nil, err
	}
	if !found {
		return nil, ports.ErrChatHistoryUnavailable
	}
	file, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer func() { _ = file.Close() }()
	scan := bufio.NewScanner(file)
	scan.Buffer(nil, 256<<20)
	var out []ports.ChatEvent
	var s stream
	turn := ""
	finish := func() {
		if turn != "" {
			out = append(out, ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: turn, ProviderEventID: turn + ":end", TurnState: domain.TurnStateRecovered})
		}
	}
	for scan.Scan() {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		var header struct{ Type string }
		if err := json.Unmarshal(scan.Bytes(), &header); err != nil {
			return nil, err
		}
		if header.Type != "user" && header.Type != "assistant" {
			continue
		}
		var m frame
		if err := json.Unmarshal(scan.Bytes(), &m); err != nil {
			return nil, err
		}
		if m.IsMeta || m.IsCompactSummary || m.IsSidechain || m.Parent != "" || m.UUID == "" {
			continue
		}
		if m.Type == "user" {
			content := blocks(m.Message.Content)
			if len(content) == 0 {
				continue
			}
			if content[0].Type != "tool_result" {
				text := blockText(m.Message.Content)
				if claudeacp.TranscriptNotice(text) {
					continue
				}
				finish()
				s = stream{plan: s.plan, order: s.order}
				userID := acp.ProviderItemID(c.cfg.ProviderScopeID, m.UUID)
				turn = acp.HistoryTurnID(c.cfg.ProviderScopeID, c.info.ID, m.UUID)
				out = append(out, ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: turn, ProviderEventID: turn + ":start"}, ports.ChatEvent{Kind: ports.ChatEventUserMessageCompleted, NativeUserMessageID: m.UUID, ProviderTurnID: turn, ProviderItemID: userID, ClientMessageID: userID, ProviderEventID: turn + ":user", Text: text})
				continue
			}
		}
		if turn == "" {
			continue
		}
		if m.Type == "assistant" && m.Message.ID != "" && s.id != m.Message.ID {
			s.id, s.index = m.Message.ID, 0
		}
		for i, event := range s.consume(m, c.cfg.WorkspacePath) {
			event.ProviderItemID = acp.ProviderItemID(c.cfg.ProviderScopeID, event.ProviderItemID)
			event.ProviderTurnID = turn
			event.ProviderEventID = fmt.Sprintf("%s:%s:%d", turn, m.UUID, i)
			out = append(out, event)
		}
		if m.Type == "assistant" {
			s.index += len(blocks(m.Message.Content))
		}
	}
	if err := scan.Err(); err != nil {
		return nil, err
	}
	finish()
	return out, nil
}

func (c *conversation) RefreshHistory(ctx context.Context) ([]ports.ChatEvent, error) {
	return c.ReadHistory(ctx)
}

func independentFork(parent, child string) bool {
	source, err := uuid.Parse(strings.TrimSpace(parent))
	if err != nil {
		return false
	}
	fork, err := uuid.Parse(strings.TrimSpace(child))
	return err == nil && fork != source
}

func (c *conversation) DeleteFork(ctx context.Context, id string) error {
	if !independentFork(c.info.ID, id) {
		return errors.New("Cannot delete the active or an invalid Claude session")
	}
	path, found, err := c.driver.transcript(ctx, c.cfg.Env, id)
	if err != nil || !found {
		return err
	}
	parent, found, err := c.driver.transcript(ctx, c.cfg.Env, c.info.ID)
	if err != nil {
		return err
	}
	if !found {
		return ports.ErrChatHistoryUnavailable
	}
	file, err := os.Open(parent)
	if err != nil {
		return err
	}
	defer func() { _ = file.Close() }()
	source, err := file.Stat()
	if err != nil {
		return err
	}
	child, err := os.Lstat(path)
	if err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if !source.Mode().IsRegular() || !child.Mode().IsRegular() || os.SameFile(source, child) {
		return errors.New("Cannot verify an independent Claude fork transcript")
	}
	if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return nil
}
