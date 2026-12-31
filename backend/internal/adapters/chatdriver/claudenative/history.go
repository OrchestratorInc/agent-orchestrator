package claudenative

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"github.com/google/uuid"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/pkg/chatdriver/acp"
	"github.com/aoagents/agent-orchestrator/backend/pkg/chatdriver/claudeacp"
)

type historyRecord struct {
	frame
	ParentUUID        string `json:"parentUuid"`
	LogicalParentUUID string `json:"logicalParentUuid"`
	CompactMetadata   struct {
		PreservedMessages *struct {
			AnchorUUID string   `json:"anchorUuid"`
			UUIDs      []string `json:"uuids"`
		} `json:"preservedMessages"`
		PreservedSegment *struct {
			HeadUUID   string `json:"headUuid"`
			AnchorUUID string `json:"anchorUuid"`
			TailUUID   string `json:"tailUuid"`
		} `json:"preservedSegment"`
	} `json:"compactMetadata"`
}

func (r historyRecord) compactBoundary() bool {
	return r.Type == "system" && r.Subtype == "compact_boundary"
}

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
	records := make(map[string]historyRecord)
	var boundaries []string
	leaf := ""
	for scan.Scan() {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		line := bytes.TrimSpace(scan.Bytes())
		if len(line) == 0 {
			continue
		}
		var r historyRecord
		if err := json.Unmarshal(line, &r); err != nil {
			if c.driver != nil && c.driver.log != nil {
				c.driver.log.Warn("skipping malformed Claude transcript line", "sessionID", c.info.ID, "error", err)
			}
			continue
		}
		if r.UUID == "" || r.IsSidechain {
			continue
		}
		if r.compactBoundary() {
			boundaries = append(boundaries, r.UUID)
		}
		records[r.UUID] = r
		leaf = r.UUID
	}
	if err := scan.Err(); err != nil {
		return nil, err
	}
	if leaf == "" {
		return nil, nil
	}
	origLeaf := leaf
	relinked := maps.Clone(records)
	if end, ok := relinkCompactedHistory(relinked, boundaries)[leaf]; ok {
		leaf = end
	}
	chain := walkHistoryChain(relinked, leaf, false)
	if len(boundaries) > 0 && !slices.ContainsFunc(chain, historyStartsTurn) {
		full := walkHistoryChain(records, origLeaf, true)
		last := -1
		for i, r := range full {
			if historyStartsTurn(r) {
				last = i
			}
		}
		if last >= 0 {
			chain = full[last:]
		}
	}
	var out []ports.ChatEvent
	var s stream
	turn := ""
	finish := func() {
		if turn != "" {
			out = append(out, ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: turn, ProviderEventID: turn + ":end", TurnState: domain.TurnStateRecovered})
		}
	}
	for _, r := range chain {
		if r.Type != "user" && r.Type != "assistant" {
			continue
		}
		if r.IsMeta || r.IsCompactSummary || r.IsSidechain || r.Parent != "" || r.UUID == "" {
			continue
		}
		if r.Type == "user" {
			content := blocks(r.Message.Content)
			if len(content) == 0 {
				continue
			}
			if !isToolResultOnly(content) {
				text := cleanHistoryUserText(blockText(r.Message.Content))
				if strings.TrimSpace(text) == "" || claudeacp.TranscriptNotice(text) {
					continue
				}
				finish()
				s = stream{plan: s.plan, order: s.order}
				userID := acp.ProviderItemID(c.cfg.ProviderScopeID, r.UUID)
				turn = acp.HistoryTurnID(c.cfg.ProviderScopeID, c.info.ID, r.UUID)
				out = append(out,
					ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: turn, ProviderEventID: turn + ":start"},
					ports.ChatEvent{Kind: ports.ChatEventUserMessageCompleted, NativeUserMessageID: r.UUID, ProviderTurnID: turn, ProviderItemID: userID, ClientMessageID: userID, ProviderEventID: turn + ":user", Text: text},
				)
				continue
			}
		}
		if turn == "" {
			continue
		}
		if r.Type == "assistant" {
			if r.Message.Model == "<synthetic>" {
				continue
			}
			if r.Message.ID != "" && s.id != r.Message.ID {
				s.id, s.index = r.Message.ID, 0
			}
		}
		for i, event := range s.consume(r.frame, c.cfg.WorkspacePath) {
			if event.Kind == ports.ChatEventMessageCompleted && claudeacp.AgentNotice(event.Text) {
				continue
			}
			event.ProviderItemID = acp.ProviderItemID(c.cfg.ProviderScopeID, event.ProviderItemID)
			event.ProviderTurnID = turn
			event.ProviderEventID = fmt.Sprintf("%s:%s:%d", turn, r.UUID, i)
			out = append(out, event)
		}
		if r.Type == "assistant" {
			s.index += len(blocks(r.Message.Content))
		}
	}
	finish()
	return out, nil
}

func relinkCompactedHistory(records map[string]historyRecord, boundaries []string) map[string]string {
	ends := make(map[string]string)
	reparent := func(id, parent string) {
		r := records[id]
		r.ParentUUID = parent
		records[id] = r
	}
	for _, id := range boundaries {
		metadata := records[id].CompactMetadata
		if kept := metadata.PreservedMessages; kept != nil {
			if len(kept.UUIDs) == 0 || slices.ContainsFunc(kept.UUIDs, func(u string) bool { _, ok := records[u]; return !ok }) {
				continue
			}
			parent := kept.AnchorUUID
			for _, keptID := range kept.UUIDs {
				reparent(keptID, parent)
				parent = keptID
			}
			first, last := kept.UUIDs[0], kept.UUIDs[len(kept.UUIDs)-1]
			ends[kept.AnchorUUID] = last
			for recordID, r := range records {
				if r.ParentUUID == kept.AnchorUUID && recordID != first {
					reparent(recordID, last)
				}
			}
		} else if segment := metadata.PreservedSegment; segment != nil {
			if _, ok := records[segment.HeadUUID]; ok {
				reparent(segment.HeadUUID, segment.AnchorUUID)
				ends[segment.AnchorUUID] = segment.TailUUID
			}
			for recordID, r := range records {
				if r.ParentUUID == segment.AnchorUUID && recordID != segment.HeadUUID {
					reparent(recordID, segment.TailUUID)
				}
			}
		}
	}
	return ends
}

func walkHistoryChain(records map[string]historyRecord, leaf string, crossCompaction bool) []historyRecord {
	var chain []historyRecord
	seen := make(map[string]bool)
	for leaf != "" && !seen[leaf] {
		r, ok := records[leaf]
		if !ok {
			break
		}
		seen[leaf] = true
		chain = append(chain, r)
		next := r.ParentUUID
		if next == "" && crossCompaction && r.LogicalParentUUID != "" {
			next = r.LogicalParentUUID
		}
		leaf = next
	}
	slices.Reverse(chain)
	return chain
}

func isToolResultOnly(content []block) bool {
	if len(content) == 0 {
		return false
	}
	for _, b := range content {
		if b.Type != "tool_result" {
			return false
		}
	}
	return true
}

func historyStartsTurn(r historyRecord) bool {
	if r.Type != "user" || r.IsMeta || r.IsCompactSummary || r.IsSidechain || r.Parent != "" {
		return false
	}
	content := blocks(r.Message.Content)
	if len(content) == 0 || isToolResultOnly(content) {
		return false
	}
	text := cleanHistoryUserText(blockText(r.Message.Content))
	return strings.TrimSpace(text) != "" && !claudeacp.TranscriptNotice(text)
}

var localCommandTags = []string{"command-name", "command-message", "command-args", "local-command-stdout", "local-command-stderr"}

func cleanHistoryUserText(text string) string {
	var rest strings.Builder
	for i := 0; i < len(text); {
		matched := false
		if text[i] == '<' {
			for _, tag := range localCommandTags {
				openTag, closeTag := "<"+tag+">", "</"+tag+">"
				if !strings.HasPrefix(text[i:], openTag) {
					continue
				}
				if end := strings.Index(text[i+len(openTag):], closeTag); end >= 0 {
					i += len(openTag) + end + len(closeTag)
					matched = true
				}
				break
			}
		}
		if !matched {
			rest.WriteByte(text[i])
			i++
		}
	}
	cleaned := rest.String()
	for _, pair := range [][2]string{
		{"<ao-standing-instructions>", "</ao-standing-instructions>"},
		{"Standing instructions from Agent Orchestrator. Follow them for this whole session:\n<ao_standing_instructions>", "</ao_standing_instructions>"},
	} {
		if _, after, ok := strings.Cut(cleaned, pair[1]); ok && strings.HasPrefix(cleaned, pair[0]) {
			cleaned = strings.TrimLeft(after, "\n")
		}
	}
	return cleaned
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
