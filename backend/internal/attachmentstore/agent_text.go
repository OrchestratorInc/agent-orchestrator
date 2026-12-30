package attachmentstore

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"strings"
	"unicode/utf8"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

// AgentTextLimit is the most AO-generated text (PR feedback relayed to an
// agent) sent inline in one message. Longer text goes to a file the agent is
// asked to read.
const AgentTextLimit = 4000

// OverflowName is the attachment FitAgentText writes text to: named for its
// content, so a re-render of the same text reuses the file and any change to
// the text gets a file of its own.
func OverflowName(text string) string {
	sum := sha256.Sum256([]byte(text))
	return "attachment-updates-" + hex.EncodeToString(sum[:8]) + ".md"
}

// FitAgentText returns text unchanged when it fits limit (AgentTextLimit less
// anything the caller adds around it). Otherwise it
// writes text to the session's OverflowName attachment and returns a short message
// pointing the agent at that file, with the first line of each item so the
// agent knows what is there before opening it.
func (s *Store) FitAgentText(ctx context.Context, id domain.SessionID, workspacePath, text string, items []string, limit int) (string, error) {
	if len(text) <= limit {
		return text, nil
	}
	return s.SpillAgentText(ctx, id, workspacePath, text, items, limit)
}

// SpillAgentText writes text to the session's OverflowName attachment whatever
// its size and returns a pointer to it of at most limit bytes.
func (s *Store) SpillAgentText(ctx context.Context, id domain.SessionID, workspacePath, text string, items []string, limit int) (string, error) {
	// The name is the text's digest, so an existing file already holds this
	// exact text: a batch is rendered once to validate it and again to send it.
	name := OverflowName(text)
	exists, err := s.Exists(ctx, id, name)
	if err != nil {
		return "", err
	}
	if err := ignoreWorkspaceAttachments(ctx, workspacePath); err != nil {
		return "", err
	}
	if !exists {
		if err := s.Put(ctx, id, workspacePath, name, []byte(text)); err != nil {
			return "", err
		}
	} else if !workspaceFileHolds(ctx, workspacePath, name, text) {
		if err := writeReaderAtomicUnder(ctx, workspacePath, filepath.FromSlash(WorkspaceDir), name, strings.NewReader(text), true); err != nil {
			return "", errors.Errorf("restore workspace attachment: %w", err)
		}
	}
	return overflowPointer(path.Join(WorkspaceDir, name), items, limit), nil
}

var overflowRef = regexp.MustCompile(`\.ao/attachments/(attachment-(?:pr-)?updates-[0-9a-f]{16}\.md)`)

// RestoreOverflow rewrites the worktree copy of each overflow file text points
// at from its canonical copy, for a retry sent after the worktree was cleaned.
func (s *Store) RestoreOverflow(ctx context.Context, id domain.SessionID, workspacePath, text string) error {
	ignored := false
	for _, match := range overflowRef.FindAllStringSubmatch(text, -1) {
		file, _, err := s.Open(ctx, id, match[1])
		if errors.Is(err, fs.ErrNotExist) {
			continue
		}
		if err != nil {
			return errors.Errorf("open canonical %s: %w", match[1], err)
		}
		if !ignored {
			if err := ignoreWorkspaceAttachments(ctx, workspacePath); err != nil {
				_ = file.Close()
				return err
			}
			ignored = true
		}
		err = writeReaderAtomicUnder(ctx, workspacePath, filepath.FromSlash(WorkspaceDir), match[1], file, true)
		_ = file.Close()
		if err != nil {
			return errors.Errorf("restore workspace %s: %w", match[1], err)
		}
	}
	return nil
}

var attachmentRef = regexp.MustCompile(`\.ao/attachments/((?:attachment|image)-[A-Za-z0-9][A-Za-z0-9._-]*)`)

// ProjectReferenced copies the session files text names into another checkout.
func (s *Store) ProjectReferenced(ctx context.Context, id domain.SessionID, checkout, text string) error {
	matches := attachmentRef.FindAllStringSubmatch(text, -1)
	if len(matches) == 0 {
		return nil
	}
	root, err := os.OpenRoot(checkout)
	if err != nil {
		return errors.Errorf("open checkout: %w", err)
	}
	defer func() { _ = root.Close() }()
	for _, match := range matches {
		name := match[1]
		if _, err := root.Lstat(path.Join(WorkspaceDir, name)); err == nil {
			continue
		}
		file, _, err := s.Open(ctx, id, name)
		if errors.Is(err, fs.ErrNotExist) {
			continue
		}
		if err != nil {
			return errors.Errorf("open canonical %s: %w", name, err)
		}
		err = ignoreWorkspaceAttachments(ctx, checkout)
		if err == nil {
			err = writeReaderAtomicUnder(ctx, checkout, filepath.FromSlash(WorkspaceDir), name, file, false)
		}
		_ = file.Close()
		if err != nil && !errors.Is(err, ErrExists) {
			return errors.Errorf("copy %s to checkout: %w", name, err)
		}
	}
	return nil
}

// ignoreWorkspaceAttachments keeps attachments out of git in a worktree
// whose attachment directory has no exclude rule yet.
func ignoreWorkspaceAttachments(ctx context.Context, workspacePath string) error {
	err := writeReaderAtomicUnder(ctx, workspacePath, filepath.FromSlash(WorkspaceDir), ".gitignore", strings.NewReader("*\n"), false)
	if err != nil && !errors.Is(err, ErrExists) {
		return errors.Errorf("ignore workspace attachments: %w", err)
	}
	return nil
}

func workspaceFileHolds(ctx context.Context, workspacePath, name, text string) bool {
	if strings.TrimSpace(workspacePath) == "" {
		return false
	}
	root, err := os.OpenRoot(filepath.Join(workspacePath, filepath.FromSlash(WorkspaceDir)))
	if err != nil {
		return false
	}
	defer func() { _ = root.Close() }()
	file, info, err := openRegularFile(ctx, root, name, int64(len(text)))
	if err != nil {
		return false
	}
	defer func() { _ = file.Close() }()
	if info.Size() != int64(len(text)) {
		return false
	}
	data, err := io.ReadAll(file)
	return err == nil && string(data) == text
}

// overflowPointer lists each item's first line, stopping before the limit with
// a count of the rest.
func overflowPointer(file string, items []string, limit int) string {
	var b strings.Builder
	noun := "updates"
	if len(items) == 1 {
		noun = "update"
	}
	fmt.Fprintf(&b, "Read %s for the full text of %d %s:", file, len(items), noun)
	for i, item := range items {
		first, _, _ := strings.Cut(strings.TrimSpace(item), "\n")
		if len(first) > 120 {
			cut := 120
			for cut > 0 && !utf8.RuneStart(first[cut]) {
				cut--
			}
			first = first[:cut] + "…"
		}
		line := "\n- " + first
		if b.Len()+len(line) > limit-64 {
			fmt.Fprintf(&b, "\n- and %d more in the file", len(items)-i)
			break
		}
		b.WriteString(line)
	}
	return b.String()
}
