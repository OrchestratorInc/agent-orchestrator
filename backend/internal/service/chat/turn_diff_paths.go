package chat

import (
	"path/filepath"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/fspath"
)

func pathOutsideSession(workspaceDir, artifactDir string, memoryDirs []string, path string) bool {
	if workspaceDir == "" || !filepath.IsAbs(path) {
		return false
	}
	if pathUnderRoot(workspaceDir, path) {
		return false
	}
	if artifactDir != "" && pathUnderRoot(artifactDir, path) {
		return false
	}
	for _, root := range memoryDirs {
		if root != "" && pathUnderRoot(root, path) {
			return false
		}
	}
	return true
}

func deriveTurnDiffOutsideWorkspace(turns []domain.ConversationTurn, workspaceDir, artifactDir string, loadMemoryRoots func() []string) []domain.ConversationTurn {
	if workspaceDir == "" || len(turns) == 0 {
		return turns
	}
	var loaded bool
	var memoryDirs []string
	getMemoryDirs := func() []string {
		if !loaded {
			loaded = true
			if loadMemoryRoots != nil {
				memoryDirs = loadMemoryRoots()
			}
		}
		return memoryDirs
	}
	var out []domain.ConversationTurn
	for i := range turns {
		diff := turns[i].Diff
		if diff == nil || len(diff.Files) == 0 {
			continue
		}
		var files []domain.ConversationDiffFile
		for j, file := range diff.Files {
			var outside bool
			if filepath.IsAbs(file.Path) && !pathUnderRoot(workspaceDir, file.Path) && (artifactDir == "" || !pathUnderRoot(artifactDir, file.Path)) {
				outside = true
				for _, root := range getMemoryDirs() {
					if root != "" && pathUnderRoot(root, file.Path) {
						outside = false
						break
					}
				}
			}
			if outside == file.OutsideWorkspace {
				continue
			}
			if files == nil {
				files = append([]domain.ConversationDiffFile(nil), diff.Files...)
			}
			files[j].OutsideWorkspace = outside
		}
		if files == nil {
			continue
		}
		if out == nil {
			out = append([]domain.ConversationTurn(nil), turns...)
		}
		copied := *diff
		copied.Files = files
		out[i].Diff = &copied
	}
	if out == nil {
		return turns
	}
	return out
}

func pathUnderRoot(root, path string) bool {
	return within(fspath.ResolveInOrder(root), fspath.ResolveInOrder(path))
}

func within(root, path string) bool {
	rel, err := filepath.Rel(root, path)
	return err == nil && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)) && !filepath.IsAbs(rel)
}
