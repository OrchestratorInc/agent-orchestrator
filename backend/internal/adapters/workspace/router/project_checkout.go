package router

import (
	"context"
	"os"
	"path/filepath"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/process"
)

type projectCheckout struct {
	project domain.ProjectRecord
	git     GitWorkspace
}

func sameDirectory(a, b string) bool {
	if !filepath.IsAbs(a) || !filepath.IsAbs(b) {
		return false
	}
	if a == b {
		return true
	}
	first, err := os.Stat(a)
	if err != nil {
		return false
	}
	second, err := os.Stat(b)
	return err == nil && os.SameFile(first, second)
}

func (p projectCheckout) Create(ctx context.Context, cfg ports.WorkspaceConfig) (ports.WorkspaceInfo, error) {
	if !cfg.DirectCheckout || cfg.SessionID == "" || !p.project.ArchivedAt.IsZero() || !filepath.IsAbs(p.project.Path) {
		return ports.WorkspaceInfo{}, errors.Errorf("project checkout requires an active registered project and session: %w", ports.ErrWorkspaceUnsafePath)
	}
	path, err := filepath.EvalSymlinks(p.project.Path)
	if err != nil {
		return ports.WorkspaceInfo{}, errors.Errorf("resolve project checkout: %w", err)
	}
	if cfg.Path != "" && !sameDirectory(path, cfg.Path) || cfg.RepoPath != "" && !sameDirectory(path, cfg.RepoPath) {
		return ports.WorkspaceInfo{}, errors.Errorf("project checkout no longer matches the session: %w", ports.ErrWorkspaceUnsafePath)
	}
	if err := process.CheckGitRepository(ctx, path); err != nil {
		return ports.WorkspaceInfo{}, err
	}
	root, err := process.CommandContext(ctx, "git", "-C", path, "rev-parse", "--show-toplevel").Output()
	if err != nil || !sameDirectory(path, strings.TrimSuffix(string(root), "\n")) {
		return ports.WorkspaceInfo{}, errors.Errorf("registered project must be the root of a Git checkout: %w", ports.ErrWorkspaceUnsafePath)
	}
	out, err := process.CommandContext(ctx, "git", "-C", path, "--no-optional-locks", "status",
		"--porcelain=v2", "--branch", "--no-ahead-behind", "--untracked-files=no", "--ignore-submodules=all", "--", ":(exclude)**").Output()
	if err != nil {
		return ports.WorkspaceInfo{}, errors.Errorf("read project checkout: %w", err)
	}
	var branch, head string
	for line := range strings.Lines(string(out)) {
		line = strings.TrimSpace(line)
		if value, ok := strings.CutPrefix(line, "# branch.head "); ok {
			branch = value
		}
		if value, ok := strings.CutPrefix(line, "# branch.oid "); ok {
			head = value
		}
	}
	if branch == "" || branch == "(unknown)" || head == "" {
		return ports.WorkspaceInfo{}, errors.New("could not determine the project's current Git branch")
	}
	if branch == "(detached)" {
		branch = "HEAD"
	}
	if head == "(initial)" {
		head = ""
	}
	return ports.WorkspaceInfo{
		ProjectID: cfg.ProjectID, SessionID: cfg.SessionID, DirectCheckout: true,
		Path: path, RepoPath: path, Branch: branch, BaseSHA: head, BaseRef: head,
	}, nil
}

func (p projectCheckout) Restore(ctx context.Context, cfg ports.WorkspaceConfig) (ports.WorkspaceInfo, error) {
	return p.Create(ctx, cfg)
}

func (p projectCheckout) ObserveWorkspace(ctx context.Context, info ports.WorkspaceInfo) (ports.WorkspaceObservation, error) {
	observer, ok := p.git.(ports.WorkspaceObserver)
	if !ok {
		return ports.WorkspaceObservation{}, errors.New("project checkout does not support observation")
	}
	current, err := p.Create(ctx, ports.WorkspaceConfig{
		ProjectID: info.ProjectID, SessionID: info.SessionID, DirectCheckout: true, Path: info.Path, RepoPath: info.RepoPath,
	})
	if err != nil {
		return ports.WorkspaceObservation{}, err
	}
	return observer.ObserveWorkspace(ctx, current)
}

func (projectCheckout) Destroy(context.Context, ports.WorkspaceInfo) error { return nil }

func (projectCheckout) ForceDestroy(context.Context, ports.WorkspaceInfo) error { return nil }

func (projectCheckout) DestroyReclaim(context.Context, ports.WorkspaceInfo) (ports.WorkspaceReclaim, error) {
	return ports.WorkspaceReclaimAlreadyAbsent, nil
}

func (projectCheckout) StashUncommitted(context.Context, ports.WorkspaceInfo) (string, error) {
	return "", nil
}

func (projectCheckout) ApplyPreserved(_ context.Context, _ ports.WorkspaceInfo, ref string) error {
	if ref != "" {
		return errors.Errorf("cannot apply a preserved worktree to the project's checkout: %w", ports.ErrWorkspaceUnsafePath)
	}
	return nil
}

func (projectCheckout) AddExclude(context.Context, ports.WorkspaceInfo, ...string) error {
	return nil
}
