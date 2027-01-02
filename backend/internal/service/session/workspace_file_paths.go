package session

import (
	"context"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

// WorkspaceFilePaths is a session workspace's file paths, without file details.
type WorkspaceFilePaths struct {
	SessionID domain.SessionID
	Paths     []string
	Truncated bool
}

const maxWorkspaceFilePaths = 20000

type workspacePathSource struct {
	root    string
	prefix  string
	exclude []string
	resolve func(context.Context) workspaceCompareTarget
}

func (s *Service) taskBaseFiles(ctx context.Context, project domain.ProjectRecord) (WorkspaceFilePaths, error) {
	var files WorkspaceFilePaths
	if project.Kind.WithDefault() == domain.ProjectKindScratch {
		return files, nil
	}
	repos := []domain.WorkspaceRepoRecord{{DefaultBranch: project.Config.DefaultBranch}}
	if project.Kind.WithDefault() == domain.ProjectKindWorkspace {
		children, err := s.store.ListWorkspaceRepos(ctx, project.ID)
		if err != nil {
			return files, err
		}
		repos = append(repos, children...)
	}
	for _, repo := range repos {
		root := repo.SourcePathUnder(project.Path)
		if !filepath.IsAbs(root) || repo.GitStatus.WithDefault() != domain.GitStatusReady {
			continue
		}
		branch := strings.TrimSpace(repo.DefaultBranch)
		if remote, _, ok := strings.Cut(branch, "/"); ok && remote != "refs" {
			remotes, err := gitWorkspaceOutput(ctx, root, "remote")
			if err != nil {
				return WorkspaceFilePaths{}, err
			}
			if slices.Contains(strings.Fields(remotes), remote) {
				branch = "refs/remotes/" + branch
			}
		}
		project.Config.DefaultBranch = branch
		_, _, sha := viewDefaultBranch(ctx, root, project, true)
		if sha == "" {
			continue
		}
		raw, truncated, err := gitWorkspaceOutputCapped(ctx, root, 4<<20, "ls-tree", "-r", "--name-only", "-z", sha, "--")
		if err != nil {
			return WorkspaceFilePaths{}, err
		}
		for {
			path, rest, ok := strings.Cut(raw, "\x00")
			if !ok {
				break
			}
			if len(files.Paths) == maxWorkspaceFilePaths {
				files.Truncated = true
				return files, nil
			}
			files.Paths = append(files.Paths, joinWorkspaceRelative(repo.RelativePath, path))
			raw = rest
		}
		files.Truncated = files.Truncated || truncated
	}
	return files, ctx.Err()
}

// ListWorkspaceFilePaths lists the session workspace's file paths.
func (s *Service) ListWorkspaceFilePaths(ctx context.Context, id domain.SessionID) (WorkspaceFilePaths, error) {
	rec, sources, scratch, err := s.workspacePathSources(ctx, id)
	if err != nil {
		return WorkspaceFilePaths{}, err
	}
	if scratch {
		files, truncated, err := scratchWorkspaceFiles(ctx, rec.Metadata.WorkspacePath)
		if err != nil {
			return WorkspaceFilePaths{}, err
		}
		paths := make([]string, len(files))
		for i, file := range files {
			paths[i] = file.Path
		}
		return WorkspaceFilePaths{SessionID: id, Paths: paths, Truncated: truncated}, nil
	}
	paths, truncated, err := s.workspaceSourcePaths(ctx, id, sources, maxWorkspaceFilePaths, false, nil)
	if err != nil {
		return WorkspaceFilePaths{}, err
	}
	return WorkspaceFilePaths{SessionID: id, Paths: paths, Truncated: truncated}, nil
}

func (s *Service) workspacePathSources(ctx context.Context, id domain.SessionID) (domain.SessionRecord, []workspacePathSource, bool, error) {
	rec, err := s.sessionWorkspaceRecord(ctx, id)
	if err != nil {
		return domain.SessionRecord{}, nil, false, err
	}
	project, projectOK, err := s.sessionProject(ctx, rec)
	if err != nil {
		return domain.SessionRecord{}, nil, false, err
	}
	projectKind := domain.ProjectKindSingleRepo
	if isStandaloneScratchWorkspace(rec) {
		projectKind = domain.ProjectKindScratch
	}
	if projectOK {
		projectKind = project.Kind.WithDefault()
	}
	if projectKind == domain.ProjectKindScratch {
		return rec, nil, true, nil
	}
	var rows []domain.SessionWorktreeRecord
	if projectKind == domain.ProjectKindWorkspace {
		rows, err = s.store.ListSessionWorktrees(ctx, rec.ID)
		if err != nil {
			return domain.SessionRecord{}, nil, false, errors.Errorf("list workspace project rows: %w", err)
		}
	}
	if len(rows) == 0 {
		prs, err := s.workspaceComparePRs(ctx, rec.ID)
		if err != nil {
			return domain.SessionRecord{}, nil, false, err
		}
		resolve := func(rctx context.Context) workspaceCompareTarget {
			return resolveWorkspaceCompare(rctx, rec.Metadata.WorkspacePath, rec.Metadata.DiffBaseSHA, rec.Metadata.DiffBaseRef, defaultBranchForProject(project, projectOK), prs)
		}
		return rec, []workspacePathSource{{root: rec.Metadata.WorkspacePath, resolve: resolve}}, false, nil
	}
	prefixes := workspaceProjectPrefixes(rec.Metadata.WorkspacePath, rows)
	childPrefixes := nonEmptyWorkspacePrefixes(prefixes)
	defaultBranch := defaultBranchForProject(project, true)
	sources := make([]workspacePathSource, 0, len(rows))
	for _, row := range rows {
		if strings.TrimSpace(row.WorktreePath) == "" {
			continue
		}
		prefix, ok := prefixes[row.RepoName]
		if !ok {
			continue
		}
		source := workspacePathSource{root: row.WorktreePath, prefix: prefix}
		if prefix == "" {
			source.exclude = childPrefixes
		}
		baseRef := row.BaseRef
		if strings.TrimSpace(baseRef) == "" {
			baseRef = defaultBranch
		}
		source.resolve = func(rctx context.Context) workspaceCompareTarget {
			return resolveWorkspaceProjectCompare(rctx, row.WorktreePath, row.BaseSHA, baseRef)
		}
		sources = append(sources, source)
	}
	return rec, sources, false, nil
}

func (s *Service) workspaceSourcePaths(ctx context.Context, id domain.SessionID, sources []workspacePathSource, limit int, includeDeleted bool, keep func(string) bool) ([]string, bool, error) {
	inventories := make([][]string, len(sources))
	total := 0
	for i, source := range sources {
		parts, err := s.workspacePaths(ctx, id, source.root)
		if err != nil {
			return nil, false, err
		}
		inventories[i] = parts
		total += len(parts)
	}
	paths := make([]string, 0, min(total, limit))
	seen := map[string]struct{}{}
	add := func(source workspacePathSource, part string) {
		rel := filepath.ToSlash(part)
		if rel == "" || workspacePathExcluded(rel, source.exclude) {
			return
		}
		path := joinWorkspaceRelative(source.prefix, rel)
		if keep != nil && !keep(path) {
			return
		}
		if _, ok := seen[path]; ok {
			return
		}
		if !includeDeleted {
			if _, err := os.Lstat(filepath.Join(source.root, filepath.FromSlash(rel))); err != nil {
				return
			}
		}
		seen[path] = struct{}{}
		paths = append(paths, path)
	}
	if includeDeleted || total > limit {
		for _, source := range sources {
			_, changes, err := s.resolveWorkspaceChanges(ctx, id, source.root, source.resolve)
			if err != nil {
				return nil, false, err
			}
			for _, rel := range slices.Sorted(maps.Keys(changes.changedPaths())) {
				add(source, rel)
			}
		}
	}
	for i, source := range sources {
		for _, rel := range inventories[i] {
			if len(paths) > limit {
				break
			}
			add(source, rel)
		}
	}
	truncated := len(paths) > limit
	if truncated {
		paths = paths[:limit]
	}
	sort.Strings(paths)
	return paths, truncated, nil
}

func workspacePathSourceFor(sources []workspacePathSource, path string) (workspacePathSource, string, bool) {
	var best workspacePathSource
	found := false
	for _, source := range sources {
		if source.prefix != "" && (!strings.HasPrefix(path, source.prefix+"/") || len(path) == len(source.prefix)+1) {
			continue
		}
		if !found || len(source.prefix) > len(best.prefix) {
			best, found = source, true
		}
	}
	if !found {
		return workspacePathSource{}, "", false
	}
	if best.prefix == "" {
		return best, path, true
	}
	return best, strings.TrimPrefix(path, best.prefix+"/"), true
}

func (s *Service) workspaceSourceFileSummary(ctx context.Context, id domain.SessionID, sources []workspacePathSource, path string) (WorkspaceFileSummary, error) {
	source, rel, ok := workspacePathSourceFor(sources, path)
	if !ok {
		return WorkspaceFileSummary{}, errors.Errorf("no worktree owns workspace path %q", path)
	}
	_, changes, err := s.resolveWorkspaceChanges(ctx, id, source.root, source.resolve)
	if err != nil {
		return WorkspaceFileSummary{}, err
	}
	status := changes.statuses[rel]
	if status == "" {
		status = WorkspaceFileUnmodified
	}
	size, binary := workspaceFileSizeAndBinary(source.root, rel, status)
	file := WorkspaceFileSummary{
		Path:         path,
		PreviousPath: joinWorkspaceRelative(source.prefix, changes.previous[rel]),
		Status:       status,
		Additions:    changes.counts[rel][0],
		Deletions:    changes.counts[rel][1],
		Size:         size,
		Binary:       binary,
	}
	file.FileFingerprint = summaryFingerprint(file)
	return file, nil
}
