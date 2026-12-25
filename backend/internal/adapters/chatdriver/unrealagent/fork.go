package unrealagent

import (
	"bufio"
	"context"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

var _ ports.ChatIsolatedForker = (*Driver)(nil)
var _ ports.ChatForker = (*conversation)(nil)
var _ ports.ChatForkDeleter = (*conversation)(nil)

// ForkIntoHost starts an independent provider at the selected request boundary.
func (d *Driver) ForkIntoHost(ctx context.Context, sourceID, lastTurnID string, cfg ports.ChatStartConfig) (ports.ChatConversation, error) {
	if err := validateStart(cfg.WorkspacePath, cfg.Permissions, cfg.ReadOnly, cfg.NoFileEdits, cfg.AdditionalDirectories); err != nil {
		return nil, err
	}
	if err := d.validateLaunchAuth(ctx, cfg.Env); err != nil {
		return nil, err
	}
	operationCtx := ctx
	var release func()
	if cfg.AcquireForkSource != nil {
		var err error
		ctx, release, err = cfg.AcquireForkSource(ctx)
		if err != nil {
			return nil, err
		}
	}
	id, err := forkNativeSession(ctx, cfg.DataDir, sourceID, lastTurnID)
	if release != nil {
		release()
	}
	ctx = operationCtx
	if err != nil {
		return nil, err
	}
	if cfg.RecordFork != nil {
		if err := cfg.RecordFork(context.WithoutCancel(ctx), id); err != nil {
			cleanupCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
			defer cancel()
			return nil, errors.Join(err, deleteNativeFork(cleanupCtx, cfg.DataDir, sourceID, id))
		}
	}
	conv, err := d.Resume(ctx, ports.ChatResumeConfig{
		SessionID: cfg.SessionID, ProviderConversationID: id, DataDir: cfg.DataDir,
		WorkspacePath: cfg.WorkspacePath, Env: cfg.Env, PrepareEnv: cfg.PrepareEnv,
		Model: cfg.Model, Effort: cfg.Effort, Permissions: cfg.Permissions,
		ReadOnly: cfg.ReadOnly, SystemPrompt: cfg.SystemPrompt, ProviderScopeID: cfg.ProviderScopeID,
	})
	reconnected, ok := conv.(ports.ChatLiveReconnector)
	if err == nil && ok && reconnected.ReconnectedLive() {
		_ = conv.Close()
		err = errors.Errorf("%w: destination Unreal Agent host already owns a conversation", ports.ErrChatRecoveryInconclusive)
	}
	if err != nil {
		cleanupCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
		defer cancel()
		return nil, errors.Join(err, deleteNativeFork(cleanupCtx, cfg.DataDir, sourceID, id))
	}
	return conv, nil
}

func (c *conversation) Fork(ctx context.Context, anchor *string) (string, error) {
	id := ""
	if anchor != nil {
		id = *anchor
		if id == "" {
			return "", errors.Errorf("unreal agent fork anchor is empty")
		}
	}
	return forkNativeSession(ctx, c.cfg.DataDir, c.cfg.ProviderConversationID, id)
}

func (c *conversation) DeleteFork(ctx context.Context, id string) error {
	return deleteNativeFork(ctx, c.cfg.DataDir, c.cfg.ProviderConversationID, id)
}

func nativeSessionDirectory(dataDir string) string {
	return filepath.Join(dataDir, "agent-runtime", string(domain.HarnessUnreal), "sessions")
}

func forkNativeSession(ctx context.Context, dataDir, sourceID, anchor string) (string, error) {
	if !filepath.IsAbs(dataDir) || sourceID == "" {
		return "", errors.Errorf("unreal agent fork requires an absolute data directory and source id")
	}
	nativeTurn, err := nativeForkTurn(ctx, dataDir, sourceID, anchor)
	if err != nil {
		return "", errors.Errorf("read Unreal Agent fork source: %w", err)
	}
	id := uuid.NewString()
	encoded, err := forkedSession(ctx, dataDir, sourceID, id, nativeTurn)
	if err != nil {
		return "", errors.Errorf("fork Unreal Agent session: %w", err)
	}
	path := nativeSessionPath(dataDir, id)
	temporary := path + ".tmp"
	if err := os.WriteFile(temporary, encoded, 0o600); err != nil {
		return "", errors.Errorf("write Unreal Agent fork: %w", err)
	}
	if err := os.Rename(temporary, path); err != nil {
		_ = os.Remove(temporary)
		return "", errors.Errorf("publish Unreal Agent fork: %w", err)
	}
	return id, nil
}

// nativeSessionFormat is the version of Unreal's session files AO can fork.
const nativeSessionFormat = 2

type nativeRecord struct {
	Type string          `json:"type"`
	Data json.RawMessage `json:"data"`
}

type nativeSessionHeader struct {
	Version int
	Session struct {
		ID        string
		CreatedAt time.Time
	}
}

type nativeFork struct {
	ParentID       string
	PreviousTurnID string
}

type nativeItem struct {
	Sequence   int64
	RecordedAt time.Time
	Kind       string
	Data       any
}

type nativeItemIDs struct {
	Kind string
	Data struct {
		ID     string
		Kind   string
		TurnID string
	}
}

// forkedSession rewrites sourceID's log the way Unreal's own Fork does: every
// item through turn, without the operations, then a record naming the parent.
// Unreal's programs have no command for it.
func forkedSession(ctx context.Context, dataDir, sourceID, id, turn string) ([]byte, error) {
	var items [][]byte
	boundary := 0
	err := readNativeRecords(ctx, dataDir, sourceID, func(record nativeRecord) (bool, error) {
		switch record.Type {
		case "session":
			var header nativeSessionHeader
			if err := json.Unmarshal(record.Data, &header); err != nil {
				return false, err
			}
			if header.Version != nativeSessionFormat {
				return false, errors.Errorf("%w: Unreal Agent session format %d cannot be forked", ports.ErrChatCapabilityUnavailable, header.Version)
			}
		case "item":
			var stored struct{ Item json.RawMessage }
			if err := json.Unmarshal(record.Data, &stored); err != nil {
				return false, err
			}
			var ids nativeItemIDs
			if err := json.Unmarshal(stored.Item, &ids); err != nil {
				return false, err
			}
			if boundary > 0 && ids.Kind == "turn" {
				return false, nil
			}
			line, err := nativeLine("item", map[string]json.RawMessage{"Item": stored.Item})
			if err != nil {
				return false, err
			}
			items = append(items, line)
			if ids.Kind == "turn" && ids.Data.ID == turn || ids.Data.TurnID == turn {
				boundary = len(items)
			}
		}
		return true, nil
	})
	if err != nil {
		return nil, err
	}
	now := time.Now().UTC()
	header := nativeSessionHeader{Version: nativeSessionFormat}
	header.Session.ID, header.Session.CreatedAt = id, now
	encoded, err := nativeLine("session", header)
	if err != nil {
		return nil, err
	}
	for _, line := range items[:boundary] {
		encoded = append(encoded, line...)
	}
	last, err := nativeLine("item", map[string]nativeItem{"Item": {
		Sequence: int64(boundary) + 1, RecordedAt: now, Kind: "fork",
		Data: nativeFork{ParentID: sourceID, PreviousTurnID: turn},
	}})
	if err != nil {
		return nil, err
	}
	return append(encoded, last...), nil
}

func nativeLine(kind string, data any) ([]byte, error) {
	raw, err := json.Marshal(data)
	if err != nil {
		return nil, err
	}
	line, err := json.Marshal(nativeRecord{Type: kind, Data: raw})
	if err != nil {
		return nil, err
	}
	return append(line, '\n'), nil
}

func nativeSessionPath(dataDir, id string) string {
	return filepath.Join(nativeSessionDirectory(dataDir), id+".session.jsonl")
}

// readNativeRecords calls visit for each committed record until it returns
// false. An unfinished last line is ignored, as Unreal does.
func readNativeRecords(ctx context.Context, dataDir, id string, visit func(nativeRecord) (bool, error)) error {
	if id == "." || id == ".." || strings.ContainsAny(id, "/\\") {
		return errors.New("invalid source session id")
	}
	file, err := os.Open(nativeSessionPath(dataDir, id))
	if err != nil {
		return err
	}
	defer func() { _ = file.Close() }()
	reader := bufio.NewReader(file)
	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		line, err := reader.ReadBytes('\n')
		if errors.Is(err, io.EOF) {
			return nil
		}
		if err != nil {
			return err
		}
		var record nativeRecord
		if err := json.Unmarshal(line, &record); err != nil {
			return err
		}
		if more, err := visit(record); err != nil || !more {
			return err
		}
	}
}

func readNativeItems(ctx context.Context, dataDir, id string, visit func(nativeItemIDs) bool) error {
	return readNativeRecords(ctx, dataDir, id, func(record nativeRecord) (bool, error) {
		if record.Type != "item" {
			return true, nil
		}
		var stored struct{ Item nativeItemIDs }
		if err := json.Unmarshal(record.Data, &stored); err != nil {
			return false, err
		}
		return visit(stored.Item), nil
	})
}

// nativeInputIDs returns the messages the session has already recorded.
func nativeInputIDs(dataDir, id string) (map[string]struct{}, error) {
	seen := make(map[string]struct{})
	err := readNativeItems(context.Background(), dataDir, id, func(item nativeItemIDs) bool {
		if item.Kind == "input" && item.Data.Kind == "external" {
			seen[item.Data.ID] = struct{}{}
		}
		return true
	})
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return nil, errors.Errorf("read Unreal Agent session: %w", err)
	}
	return seen, nil
}

func nativeForkTurn(ctx context.Context, dataDir, sourceID, anchor string) (string, error) {
	// AO identifies a request by its external input ID. One request can span
	// several native turns (tools or compaction); copy through its final turn.
	nativeTurn, found := "", anchor == ""
	err := readNativeItems(ctx, dataDir, sourceID, func(item nativeItemIDs) bool {
		if item.Kind == "input" && item.Data.Kind == "external" && anchor != "" {
			if found && item.Data.ID != anchor {
				return false
			}
			found = item.Data.ID == anchor
		} else if item.Kind == "turn" && found {
			nativeTurn = item.Data.ID
		}
		return true
	})
	if err != nil {
		return "", err
	}
	if !found || nativeTurn == "" {
		return "", errors.Errorf("%w: Unreal Agent fork anchor is unavailable", ports.ErrChatCapabilityUnavailable)
	}
	return nativeTurn, nil
}

func deleteNativeFork(ctx context.Context, dataDir, parentID, id string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if !filepath.IsAbs(dataDir) || id == parentID {
		return errors.Errorf("refusing to delete the active Unreal Agent conversation")
	}
	if _, err := uuid.Parse(id); err != nil {
		return errors.Errorf("invalid Unreal Agent fork id: %w", err)
	}
	// Unreal has no delete command. Only AO-registered child IDs reach here.
	err := os.Remove(nativeSessionPath(dataDir, id))
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	return err
}
