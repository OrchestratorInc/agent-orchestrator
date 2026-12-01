package session

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"unicode/utf8"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
)

var claudeProjectKeyNonAlnum = regexp.MustCompile(`[^A-Za-z0-9]`)

func claudeProjectKey(path string) string {
	return claudeProjectKeyNonAlnum.ReplaceAllString(filepath.Clean(path), "-")
}

// sessionMemoryRoots returns the deduplicated agent memory directories owned by
// this session or its project in priority order. Each root is confined to a
// Claude project's memory/ subdirectory so transcripts, credentials, and other
// projects' directories are never exposed.
func (s *Service) sessionMemoryRoots(ctx context.Context, rec domain.SessionRecord) []string {
	var project domain.ProjectRecord
	var hasProject bool
	if s.store != nil && rec.ProjectID != "" {
		if p, ok, err := s.store.GetProject(ctx, string(rec.ProjectID)); err == nil && ok {
			project = p
			hasProject = true
		}
	}

	configDirs := make([]string, 0, 3)
	seenConfig := make(map[string]struct{}, 3)
	addConfigDir := func(raw string) {
		trimmed := strings.TrimSpace(raw)
		if trimmed == "" {
			return
		}
		expanded := expandHomePath(trimmed)
		if !filepath.IsAbs(expanded) {
			return
		}
		cleaned := filepath.Clean(expanded)
		if _, ok := seenConfig[cleaned]; ok {
			return
		}
		seenConfig[cleaned] = struct{}{}
		configDirs = append(configDirs, cleaned)
	}
	if hasProject && project.Config.Env != nil {
		addConfigDir(project.Config.Env["CLAUDE_CONFIG_DIR"])
	}
	addConfigDir(os.Getenv("CLAUDE_CONFIG_DIR"))
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		addConfigDir(filepath.Join(home, ".claude"))
	}

	projectPaths := make([]string, 0, 4)
	seenPaths := make(map[string]struct{}, 4)
	addProjectPath := func(raw string) {
		trimmed := strings.TrimSpace(raw)
		if trimmed == "" {
			return
		}
		expanded := expandHomePath(trimmed)
		if !filepath.IsAbs(expanded) {
			return
		}
		cleaned := filepath.Clean(expanded)
		if _, ok := seenPaths[cleaned]; !ok {
			seenPaths[cleaned] = struct{}{}
			projectPaths = append(projectPaths, cleaned)
		}
		if resolved, err := resolvedFilesystemPath(cleaned); err == nil && resolved != "" {
			resolvedClean := filepath.Clean(resolved)
			if _, ok := seenPaths[resolvedClean]; !ok {
				seenPaths[resolvedClean] = struct{}{}
				projectPaths = append(projectPaths, resolvedClean)
			}
		}
	}

	// Priority order: main project repo first (where Claude Code stores
	// auto-memory for git worktrees), then this session's worktree, then any
	// multi-repo workspace repos and worktrees.
	if hasProject {
		addProjectPath(project.Path)
	}
	addProjectPath(rec.Metadata.WorkspacePath)
	if hasProject && strings.TrimSpace(project.Path) != "" && s.store != nil && rec.ProjectID != "" {
		if repos, err := s.store.ListWorkspaceRepos(ctx, string(rec.ProjectID)); err == nil {
			for _, repo := range repos {
				if rel := strings.TrimSpace(repo.RelativePath); rel != "" {
					addProjectPath(filepath.Join(project.Path, filepath.FromSlash(rel)))
				}
			}
		}
	}
	if s.store != nil {
		if worktrees, err := s.store.ListSessionWorktrees(ctx, rec.ID); err == nil {
			for _, wt := range worktrees {
				addProjectPath(wt.WorktreePath)
			}
		}
	}

	roots := make([]string, 0, len(configDirs)*len(projectPaths))
	seenRoots := make(map[string]struct{}, len(configDirs)*len(projectPaths))
	for _, cfgDir := range configDirs {
		for _, p := range projectPaths {
			root := filepath.Join(cfgDir, "projects", claudeProjectKey(p), "memory")
			if _, ok := seenRoots[root]; ok {
				continue
			}
			seenRoots[root] = struct{}{}
			roots = append(roots, root)
		}
	}
	return roots
}

func isMemoryNotFoundErr(err error) bool {
	var apiErr *apierr.Error
	if !errors.As(err, &apiErr) {
		return false
	}
	return apiErr.Code == "WORKSPACE_FILE_NOT_FOUND" || apiErr.Code == "SESSION_WORKSPACE_NOT_FOUND"
}

func (s *Service) resolveMemoryFile(ctx context.Context, rec domain.SessionRecord, rel string) (string, string, os.FileInfo, error) {
	clean, err := cleanWorkspaceRelativePath(rel)
	if err != nil {
		return "", "", nil, err
	}
	for _, root := range s.sessionMemoryRoots(ctx, rec) {
		fileName, info, err := confinedWorkspaceFile(root, clean)
		if err == nil {
			return root, fileName, info, nil
		}
		if isMemoryNotFoundErr(err) {
			continue
		}
		return "", "", nil, err
	}
	return "", "", nil, apierr.NotFound("MEMORY_FILE_NOT_FOUND", "Memory file not found")
}

// GetMemoryFile reads one bounded file inside the session's or project's agent
// memory directory. Memory files are not git-tracked in the session worktree,
// so they are returned as unmodified files with no diff.
func (s *Service) GetMemoryFile(ctx context.Context, id domain.SessionID, rawPath string) (WorkspaceFileDetail, error) {
	rec, err := s.sessionWorkspaceRecord(ctx, id)
	if err != nil {
		return WorkspaceFileDetail{}, err
	}
	clean, err := cleanWorkspaceRelativePath(rawPath)
	if err != nil {
		return WorkspaceFileDetail{}, err
	}
	root, _, _, err := s.resolveMemoryFile(ctx, rec, clean)
	if err != nil {
		return WorkspaceFileDetail{}, err
	}
	detail, err := scratchWorkspaceFile(root, id, clean)
	if err != nil {
		return WorkspaceFileDetail{}, err
	}
	detail.Status = WorkspaceFileUnmodified
	detail.Additions = 0
	detail.Deletions = 0
	return finalizeWorkspaceFileDetail(detail), nil
}

// UpdateMemoryFile replaces one existing, bounded UTF-8 file inside the
// session's or project's agent memory directory after verifying its fingerprint.
func (s *Service) UpdateMemoryFile(ctx context.Context, id domain.SessionID, input UpdateWorkspaceFileInput) (WorkspaceFileDetail, error) {
	if input.ExpectedFileFingerprint == "" {
		return WorkspaceFileDetail{}, apierr.Invalid("WORKSPACE_FILE_FINGERPRINT_REQUIRED", "expectedFileFingerprint is required", nil)
	}
	if len(input.Content) > maxWorkspaceFileBytes {
		return WorkspaceFileDetail{}, apierr.Invalid("WORKSPACE_FILE_TOO_LARGE", "File is too large to edit", map[string]any{"limitBytes": maxWorkspaceFileBytes})
	}
	if !utf8.ValidString(input.Content) || isBinary([]byte(input.Content)) {
		return WorkspaceFileDetail{}, apierr.Invalid("WORKSPACE_FILE_BINARY", "Only UTF-8 text files can be edited", nil)
	}
	if err := ctx.Err(); err != nil {
		return WorkspaceFileDetail{}, err
	}

	s.workspaceEditsMu.Lock()
	defer s.workspaceEditsMu.Unlock()

	current, err := s.GetMemoryFile(ctx, id, input.Path)
	if err != nil {
		return WorkspaceFileDetail{}, err
	}
	if current.Binary || current.ContentTruncated {
		return WorkspaceFileDetail{}, apierr.Invalid("WORKSPACE_FILE_NOT_EDITABLE", "Only complete text files can be edited", nil)
	}
	if current.FileFingerprint != input.ExpectedFileFingerprint {
		return WorkspaceFileDetail{}, apierr.Conflict("WORKSPACE_FILE_STALE", "File changed while it was being edited", map[string]any{"fileFingerprint": current.FileFingerprint})
	}

	rec, err := s.sessionWorkspaceRecord(ctx, id)
	if err != nil {
		return WorkspaceFileDetail{}, err
	}
	_, fileName, info, err := s.resolveMemoryFile(ctx, rec, input.Path)
	if err != nil {
		return WorkspaceFileDetail{}, err
	}
	latest, err := os.ReadFile(fileName)
	if err != nil {
		return WorkspaceFileDetail{}, apierr.NotFound("MEMORY_FILE_NOT_FOUND", "Memory file not found")
	}
	if string(latest) != current.Content {
		return WorkspaceFileDetail{}, apierr.Conflict("WORKSPACE_FILE_STALE", "File changed while it was being edited", nil)
	}
	if err := atomicReplaceMemoryFile(fileName, info.Mode().Perm(), current.Content, []byte(input.Content)); err != nil {
		return WorkspaceFileDetail{}, err
	}
	return s.GetMemoryFile(ctx, id, input.Path)
}

func atomicReplaceMemoryFile(fileName string, mode os.FileMode, expected string, content []byte) error {
	tmp, err := os.CreateTemp(filepath.Dir(fileName), ".ao-memory-*.tmp")
	if err != nil {
		return fmt.Errorf("create memory temp file: %w", err)
	}
	tmpName := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpName)
		}
	}()
	if err := tmp.Chmod(mode); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("chmod memory temp file: %w", err)
	}
	if _, err := tmp.Write(content); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("write memory temp file: %w", err)
	}
	if err := tmp.Close(); err != nil {
		return fmt.Errorf("close memory temp file: %w", err)
	}
	latest, err := os.ReadFile(fileName)
	if err != nil {
		return apierr.NotFound("MEMORY_FILE_NOT_FOUND", "Memory file not found")
	}
	if string(latest) != expected {
		return apierr.Conflict("WORKSPACE_FILE_STALE", "File changed while it was being edited", nil)
	}
	if err := os.Rename(tmpName, fileName); err != nil {
		return fmt.Errorf("replace memory file: %w", err)
	}
	cleanup = false
	return nil
}
