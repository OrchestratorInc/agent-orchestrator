package anthropicnative

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"maps"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strings"
	"sync"
)

const checkpointDirectory = "anthropicnative-checkpoints"

var ErrPendingTools = errors.New("native checkpoint contains unresolved tool calls; refusing to replay them")
var checkpointID = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$`)
var checkpointWrites sync.Mutex

type storedMessage struct {
	Role    string   `json:"role"`
	Content []string `json:"content"`
}

type checkpoint struct {
	Version int             `json:"version"`
	ID      string          `json:"id"`
	Origin  string          `json:"origin"`
	Model   string          `json:"model"`
	History []storedMessage `json:"history"`
	Pending []string        `json:"pending"`
}

func checkpointRoot(dataDir, id, origin, model string, create bool) (*os.Root, error) {
	if runtime.GOOS == "windows" {
		return nil, fmt.Errorf("native checkpoint permissions: %w", errors.ErrUnsupported)
	}
	if !filepath.IsAbs(dataDir) || !checkpointID.MatchString(id) || !filepath.IsLocal(id) || strings.TrimSpace(origin) == "" || strings.TrimSpace(model) == "" {
		return nil, errors.New("invalid native checkpoint location or binding")
	}
	root, err := os.OpenRoot(dataDir)
	if err != nil {
		return nil, err
	}
	defer root.Close()
	if create {
		if err := root.Mkdir(checkpointDirectory, 0700); err == nil {
			if err = syncCheckpointDir(root); err != nil {
				return nil, err
			}
		} else if !errors.Is(err, fs.ErrExist) {
			return nil, err
		}
	}
	st, err := root.Lstat(checkpointDirectory)
	if err != nil {
		return nil, err
	}
	if !st.IsDir() || st.Mode().Perm()&0077 != 0 {
		return nil, errors.New("native checkpoint directory is not private")
	}
	return root.OpenRoot(checkpointDirectory)
}

func syncCheckpointDir(root *os.Root) error {
	f, err := root.Open(".")
	if err != nil {
		return err
	}
	defer f.Close()
	return f.Sync()
}

func (c checkpoint) messages() ([]Message, []string, error) {
	if len(c.History) == 0 {
		return nil, nil, errors.New("empty native checkpoint history")
	}
	pending := map[string]bool{}
	seen := map[string]bool{}
	messages := make([]Message, 0, len(c.History))
	for _, m := range c.History {
		if (m.Role != "user" && m.Role != "assistant") || len(m.Content) == 0 {
			return nil, nil, errors.New("invalid checkpoint message")
		}
		msg := Message{Role: m.Role}
		for _, raw := range m.Content {
			var b struct {
				Type, ID, Status string
				ToolUseID        string `json:"tool_use_id"`
			}
			if json.Unmarshal([]byte(raw), &b) != nil || b.Type == "" {
				return nil, nil, errors.New("invalid checkpoint content block")
			}
			switch b.Type {
			case "tool_use":
				if m.Role != "assistant" || !checkpointID.MatchString(b.ID) || seen[b.ID] {
					return nil, nil, errors.New("invalid or repeated checkpoint tool call")
				}
				pending[b.ID], seen[b.ID] = true, true
			case "tool_result":
				if m.Role != "user" || !pending[b.ToolUseID] {
					return nil, nil, errors.New("unmatched checkpoint tool result")
				}
				switch b.Status {
				case "running":
				case "":
					delete(pending, b.ToolUseID)
				default:
					return nil, nil, errors.New("unknown checkpoint tool status")
				}
			}
			msg.Content = append(msg.Content, json.RawMessage(raw))
		}
		messages = append(messages, msg)
	}
	return messages, slices.Sorted(maps.Keys(pending)), nil
}

func readCheckpoint(root *os.Root, id, origin, model string) (checkpoint, error) {
	var c checkpoint
	name := id + ".json"
	st, err := root.Lstat(name)
	if err != nil {
		return c, err
	}
	if !st.Mode().IsRegular() || st.Mode().Perm()&0077 != 0 {
		return c, errors.New("native checkpoint is not a private file")
	}
	data, err := root.ReadFile(name)
	if err != nil {
		return c, err
	}
	if err = json.Unmarshal(data, &c); err != nil {
		return c, err
	}
	if c.Version != 1 || c.ID != id || c.Origin != origin || c.Model != model {
		return c, errors.New("native checkpoint version or binding mismatch")
	}
	return c, nil
}

// Save the entire history, including new tool calls, before any tool can execute.
func SaveCheckpoint(ctx context.Context, dataDir, id, origin, model string, messages []Message) error {
	checkpointWrites.Lock()
	defer checkpointWrites.Unlock()
	if err := ctx.Err(); err != nil {
		return err
	}
	root, err := checkpointRoot(dataDir, id, origin, model, true)
	if err != nil {
		return err
	}
	defer root.Close()
	c := checkpoint{Version: 1, ID: id, Origin: origin, Model: model}
	for _, m := range messages {
		s := storedMessage{Role: m.Role}
		for _, b := range m.Content {
			s.Content = append(s.Content, string(b))
		}
		c.History = append(c.History, s)
	}
	_, c.Pending, err = c.messages()
	if err != nil {
		return err
	}
	prev, err := readCheckpoint(root, id, origin, model)
	if err != nil && !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	if err == nil {
		if len(c.History) < len(prev.History) || !slices.EqualFunc(prev.History, c.History[:len(prev.History)], func(a, b storedMessage) bool { return a.Role == b.Role && slices.Equal(a.Content, b.Content) }) {
			return errors.New("native checkpoint history cannot be replaced")
		}
		if len(c.Pending) > 0 && len(c.History) == len(prev.History) {
			return ErrPendingTools
		}
	}
	data, err := json.Marshal(c)
	if err != nil {
		return err
	}
	tmp := ".part-" + rand.Text()
	f, err := root.OpenFile(tmp, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	defer func() { _ = root.Remove(tmp) }()
	_, err = f.Write(data)
	if err == nil {
		err = f.Sync()
	}
	if err = errors.Join(err, f.Close(), ctx.Err()); err != nil {
		return err
	}
	if err = root.Rename(tmp, id+".json"); err != nil {
		return err
	}
	return syncCheckpointDir(root)
}

func ResumeCheckpoint(ctx context.Context, dataDir, id, origin, model string) ([]Message, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	root, err := checkpointRoot(dataDir, id, origin, model, false)
	if err != nil {
		return nil, err
	}
	defer root.Close()
	c, err := readCheckpoint(root, id, origin, model)
	if err != nil {
		return nil, err
	}
	msgs, pending, err := c.messages()
	if err != nil {
		return nil, err
	}
	if len(c.Pending) > 0 || len(pending) > 0 {
		return nil, ErrPendingTools
	}
	return msgs, nil
}
