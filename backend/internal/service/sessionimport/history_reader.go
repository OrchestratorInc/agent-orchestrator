package sessionimport

import (
	"cmp"
	"context"
	"os"
	"path/filepath"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// SetAgents late-binds the adapters that read their own native history.
func (s *Service) SetAgents(agents ports.AgentResolver) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.agents = agents
}

func (s *Service) historyReader(harness domain.AgentHarness) (ports.AgentImportHistoryReader, bool) {
	if s.agents == nil {
		return nil, false
	}
	agent, ok := s.agents.Agent(harness)
	if !ok {
		return nil, false
	}
	reader, ok := agent.(ports.AgentImportHistoryReader)
	return reader, ok
}

func (s *Service) discover(ctx context.Context, harness domain.AgentHarness, root string, projects []string) ([]sourceFiles, error) {
	if !harnessImporters[harness].adapterHistory {
		return discoverFor(ctx, harness, root, projects)
	}
	reader, ok := s.historyReader(harness)
	if !ok {
		return nil, errors.Errorf("no import history reader for %s", harness)
	}
	items, err := reader.ListImportHistory(ctx, root)
	if errors.Is(err, os.ErrNotExist) || errors.Is(err, ports.ErrAgentBinaryNotFound) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	files := make([]sourceFiles, 0, len(items))
	for _, item := range items {
		file := sourceFiles{harness: harness, root: root, paths: []string{item.NativeID}, key: item.NativeID, modTime: item.Updated, size: item.Size}
		if item.MessageCount > 0 {
			file.preview = &parsed{source: historyTranscript(harness, root, item), count: item.MessageCount}
		}
		files = append(files, file)
	}
	return files, nil
}

func (s *Service) read(ctx context.Context, harness domain.AgentHarness, root string, projects []string, paths ...string) (transcript, error) {
	if !harnessImporters[harness].adapterHistory {
		return readTranscriptForProjects(ctx, harness, root, projects, paths...)
	}
	reader, ok := s.historyReader(harness)
	if !ok || len(paths) != 1 {
		return transcript{harness: harness, root: root}, errors.Errorf("no import history reader for %s", harness)
	}
	history, err := reader.ReadImportHistory(ctx, root, paths[0])
	if err != nil {
		return transcript{harness: harness, root: root}, err
	}
	if !filepath.IsAbs(history.CWD) {
		return transcript{harness: harness, root: root}, errRelativeCWD
	}
	return historyTranscript(harness, root, history), nil
}

func historyTranscript(harness domain.AgentHarness, root string, h ports.ImportedHistory) transcript {
	t := transcript{harness: harness, root: root, paths: []string{h.NativeID}, path: h.Path, nativeID: h.NativeID, cwd: h.CWD, last: h.Updated, fingerprint: h.Fingerprint, shortened: h.Shortened}
	items := make([]tagged, 0, len(h.Messages))
	opening := h.OpeningText
	for _, message := range h.Messages {
		if strings.TrimSpace(message.Text) == "" {
			continue
		}
		if len(message.Text) > maxVisibleBytes {
			t.shortened = true
			continue
		}
		if opening == "" && message.Role == domain.MessageRoleUser {
			opening = message.Text
		}
		items = append(items, tagged{Message: message})
	}
	kept := items
	if len(items) > 0 {
		kept = trimVisible(items)
	}
	t.shortened = t.shortened || len(kept) < len(items)
	for _, item := range kept {
		t.messages = append(t.messages, item.Message)
	}
	t.title = importTitle(cmp.Or(h.Title, opening))
	return t
}
