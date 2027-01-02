// Package sessionimport reads local provider history without starting or modifying a provider.
package sessionimport

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"

	"github.com/klauspost/compress/zstd"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/agent/nativeconfig"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/pkg/nativehistory"
)

// Tool output and images dominate provider files, so whole files stream while
// oversized records keep only their short top-level fields.
const (
	maxTranscriptBytes = 4 << 30
	maxVisibleBytes    = 32 << 20
	maxSkimMember      = 4 << 10
)

// Variables so tests can use small limits. A string over maxSkimString in an
// oversized record is omitted; it would exceed maxVisibleBytes on its own.
var (
	maxRecordBytes = 64 << 20
	maxSkimString  = maxVisibleBytes
	// Text a reader holds before it can trim, such as while the active branch
	// is still unknown, across all branches.
	maxHeldText     = 2 * maxVisibleBytes
	nativeIDPattern = regexp.MustCompile(`^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$`)
)

var (
	errNativeIdentityMismatch = errors.New("native identity mismatch")
	errNoReadableConversation = errors.New("no readable native conversation")
	errRelativeCWD            = errors.New("transcript working directory must be absolute")
)

// Message is the readable archive; tool payloads and provider internal state are not display messages.
type Message = domain.ImportedMessage

type transcript struct {
	harness                   domain.AgentHarness
	root, path, nativeID, cwd string
	paths                     []string
	title                     string
	messages                  []Message
	last                      time.Time
	// shortened reports visible text that was too large to keep.
	shortened bool
	// fingerprint is the optional native-input evidence captured by discovery.
	fingerprint string
	// Native model alias used for provider-specific import readiness checks.
	model string
	// placeAt is the checkout a chat belongs to once its own folder is gone.
	placeAt string
}

// folder is where a chat belongs: its own folder, or placeAt once that is gone.
func (t transcript) folder() string {
	if t.placeAt != "" {
		if info, err := os.Stat(t.cwd); err != nil || !info.IsDir() {
			return t.placeAt
		}
	}
	return t.cwd
}

type textBlock = nativehistory.TextBlock

type contentText string

func (c *contentText) UnmarshalJSON(raw []byte) error {
	*c = contentText(visibleText(raw))
	return nil
}

func visibleText(content json.RawMessage) string { return nativehistory.VisibleText(content) }
func blockText(blocks []textBlock) string        { return nativehistory.BlockText(blocks) }
func codexPrompt(text string) string             { return nativehistory.CodexPrompt(text) }

// eachRecord streams JSONL. A record too large to decode is rewritten as it
// streams past, so a huge tool result neither hides the text beside it nor
// breaks the parent link that joins the history before it.
func eachRecord(r io.Reader, fn func([]byte) error) error {
	br := bufio.NewReaderSize(r, 256<<10)
	var (
		line      []byte
		skim      recordSkim
		oversized bool
	)
	for {
		chunk, err := br.ReadSlice('\n')
		if !oversized && len(line)+len(chunk) > maxRecordBytes {
			oversized = true
			skim.reset()
			skim.write(line)
			line = nil
		}
		if oversized {
			skim.write(chunk)
		} else {
			line = append(line, chunk...)
		}
		if errors.Is(err, bufio.ErrBufferFull) {
			continue
		}
		record := line
		if oversized {
			record = skim.record()
		}
		if len(bytes.TrimSpace(record)) > 0 {
			if fnErr := fn(record); fnErr != nil {
				return fnErr
			}
		}
		line, oversized = line[:0], false
		if errors.Is(err, io.EOF) {
			return nil
		}
		if err != nil {
			return err
		}
	}
}

// recordSkim rewrites one oversized JSON record: a string over maxSkimString
// becomes omittedText. If the rest is still over maxRecordBytes, only the
// short top-level scalars are kept, marked aoOmitted.
type recordSkim struct {
	full, top, member  []byte
	stringStart, depth int

	inString, escape, longString, drop, overflow, closed bool
}

const omittedText = "\x00omitted\x00"

var omittedJSON = []byte(`"\u0000omitted\u0000"`)

func (s *recordSkim) reset() {
	*s = recordSkim{top: append(s.top[:0], '{'), member: s.member[:0]}
}

func (s *recordSkim) write(p []byte) {
	for _, c := range p {
		if s.closed {
			return
		}
		s.copyFull(c)
		switch {
		case s.inString:
			switch {
			case s.escape:
				s.escape = false
			case c == '\\':
				s.escape = true
			case c == '"':
				s.inString = false
			}
		case c == '"':
			s.inString = true
		case c == '{' || c == '[':
			s.depth++
			if s.depth == 1 {
				continue
			}
			s.drop = true
		case c == '}' || c == ']':
			s.depth--
			if s.depth == 0 {
				s.keep()
				s.closed = true
				continue
			}
		case c == ',' && s.depth == 1:
			s.keep()
			continue
		}
		if s.depth != 1 || s.drop {
			continue
		}
		if len(s.member) >= maxSkimMember {
			s.drop = true
			continue
		}
		s.member = append(s.member, c)
	}
}

// copyFull runs before write updates the string state for c.
func (s *recordSkim) copyFull(c byte) {
	if s.overflow {
		return
	}
	closing := s.inString && !s.escape && c == '"'
	switch {
	case !s.inString && c == '"':
		s.stringStart, s.longString = len(s.full), false
	case s.inString && !s.longString && len(s.full)-s.stringStart > maxSkimString:
		s.full, s.longString = s.full[:s.stringStart], true
	}
	if s.longString {
		if closing {
			s.full, s.longString = append(s.full, omittedJSON...), false
		}
		return
	}
	s.full = append(s.full, c)
	if len(s.full) > maxRecordBytes {
		s.full, s.overflow = nil, true
	}
}

func (s *recordSkim) keep() {
	if m := bytes.TrimSpace(s.member); len(m) > 0 && !s.drop {
		if len(s.top) > 1 {
			s.top = append(s.top, ',')
		}
		s.top = append(s.top, m...)
	}
	s.member, s.drop = s.member[:0], false
}

// record is nil for a torn object, as a torn small record fails to decode.
func (s *recordSkim) record() []byte {
	switch {
	case !s.closed:
		return nil
	case !s.overflow:
		return s.full
	case len(s.top) > 1:
		s.top = append(s.top, ',')
	}
	return append(s.top, `"aoOmitted":true}`...)
}

type tagged struct {
	Message
	kind string
	id   string
}

// readTranscript reads one native conversation; Codex segments are passed oldest first.
func readTranscript(ctx context.Context, harness domain.AgentHarness, root string, paths ...string) (transcript, error) {
	if read := harnessImporters[harness].read; read != nil {
		return read(ctx, root, paths...)
	}
	return transcript{harness: harness, root: root}, errors.New("no transcript reader")
}

func readClaudeTranscript(ctx context.Context, root string, paths ...string) (transcript, error) {
	return readJSONLTranscript(ctx, domain.HarnessClaudeCode, root, paths...)
}

func readCodexTranscript(ctx context.Context, root string, paths ...string) (transcript, error) {
	return readJSONLTranscript(ctx, domain.HarnessCodex, root, paths...)
}

func readJSONLTranscript(ctx context.Context, harness domain.AgentHarness, root string, paths ...string) (transcript, error) {
	t := transcript{harness: harness, root: root}
	if len(paths) == 0 {
		return t, errors.New("no transcript")
	}
	root = canonical(root)
	providerRoot, err := os.OpenRoot(root)
	if err != nil {
		return t, err
	}
	defer func() { _ = providerRoot.Close() }()
	t.root = root
	switch harness {
	case domain.HarnessClaudeCode:
		t.nativeID = strings.TrimSuffix(filepath.Base(paths[0]), ".jsonl")
	case domain.HarnessCodex:
		// The rollout's own identity; copied fork ancestry never replaces it.
		t.nativeID = nativeconfig.CodexRolloutThread(paths[0])
	}
	result, err := nativehistory.Read(ctx, string(harness), func(consume func([]byte) error) error {
		for _, path := range paths {
			if err := readOne(providerRoot, root, path, consume); err != nil {
				return err
			}
			t.paths = append(t.paths, path)
		}
		return nil
	}, nativehistory.Options{
		NativeID: t.nativeID, Now: time.Now(), MaxVisibleBytes: maxVisibleBytes,
		MaxHeldText: maxHeldText, OmittedText: omittedText,
		OnMetadata: func(meta nativehistory.Metadata) error {
			if !strings.EqualFold(meta.ID, t.nativeID) {
				return errNativeIdentityMismatch
			}
			if meta.Subagent {
				return errors.New("subagent rollouts belong to their parent conversation")
			}
			return nil
		},
	})
	if err != nil {
		return t, err
	}
	t.path = t.paths[len(t.paths)-1]
	if harness == domain.HarnessCodex && !result.SawMetadata {
		return t, errNoReadableConversation
	}
	t.cwd, t.title, t.last, t.shortened = result.CWD, result.Title, result.Last, result.Shortened
	for _, message := range result.Messages {
		t.messages = append(t.messages, Message{Role: domain.MessageRole(message.Role), Text: message.Text, At: message.At})
	}
	// A session of only slash commands, such as /login, is not a conversation to continue.
	if !nativeIDPattern.MatchString(t.nativeID) || !result.Prompted || !slices.ContainsFunc(t.messages, func(m Message) bool { return m.Role == domain.MessageRoleUser }) {
		return t, errNoReadableConversation
	}
	finishErr := finishTranscript(&t)
	return t, finishErr
}

// finishTranscript rejects a relative working directory, dates
// undated messages by the newest record or else the file's mtime, and titles an
// untitled conversation by its opening prompt.
func finishTranscript(t *transcript) error {
	if t.cwd != "" && !filepath.IsAbs(t.cwd) {
		return errRelativeCWD
	}
	if t.last.IsZero() {
		if info, err := os.Stat(t.path); err == nil {
			t.last = info.ModTime()
		}
	}
	for i := range t.messages {
		if t.messages[i].At.IsZero() {
			t.messages[i].At = t.last
		}
	}
	if t.title == "" {
		for _, m := range t.messages {
			if m.Role == domain.MessageRoleUser {
				t.title = m.Text
				break
			}
		}
	}
	t.title = importTitle(t.title)
	return nil
}

func activeBranch[N any](nodes []N, index map[string]int, leaf string, parent func(N) string) []N {
	return nativehistory.ActiveBranch(nodes, index, leaf, parent)
}

func dropOldestHeld[N any](nodes []N, held, drop *int, first int, fields func(*N) (text *string, dropped *bool)) {
	nativehistory.DropOldestHeld(nodes, held, drop, first, fields, maxHeldText)
}

func trimVisible(items []tagged) []tagged {
	return nativehistory.TrimVisible(items, maxVisibleBytes, func(n tagged) string { return n.Text })
}

// readOne reads a file as it was when opened; appended records belong to the next scan.
func readOne(providerRoot *os.Root, root, path string, fn func([]byte) error) error {
	leaf, err := os.Lstat(path)
	if err != nil || !leaf.Mode().IsRegular() {
		return errors.New("transcript is not a regular file")
	}
	// Never follow a provider-file symlink out of the explicitly scanned root.
	physical, err := filepath.EvalSymlinks(path)
	if err != nil {
		return err
	}
	rel, err := filepath.Rel(root, physical)
	if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return errors.New("transcript is outside provider home")
	}
	f, err := providerRoot.Open(rel)
	if err != nil {
		return err
	}
	defer func() { _ = f.Close() }()
	before, err := f.Stat()
	if err != nil || !before.Mode().IsRegular() || before.Size() > maxTranscriptBytes {
		return errors.New("transcript exceeds read budget or is not a file")
	}
	r := io.LimitReader(f, before.Size())
	if strings.HasSuffix(path, ".zst") {
		decoder, err := zstd.NewReader(r, zstd.WithDecoderConcurrency(1), zstd.WithDecoderMaxMemory(maxTranscriptBytes))
		if err != nil {
			return err
		}
		defer decoder.Close()
		r = decoder
	}
	if err := eachRecord(r, fn); err != nil {
		return err
	}
	current, err := os.Stat(path)
	if err != nil || !os.SameFile(before, current) || current.Size() < before.Size() {
		return errors.New("transcript changed while reading; scan again")
	}
	return nil
}
