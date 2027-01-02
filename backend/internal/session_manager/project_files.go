package sessionmanager

import (
	"context"
	"os"
	"path/filepath"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/agentlaunch"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// WriteProjectFiles rewrites orchestrator.yaml, restarts V2 orchestrators whose
// prompt is now stale, and rewrites REPOS.md in every live session folder checked out
// from a project's owned root, so running agents see repo changes without a
// restart.
// The owned root ignores the file, so no checkout turns dirty. A session made
// before the project moved onto its owned root is checked out from the old
// root, which may track a REPOS.md of its own, so it is skipped.
func (m *Manager) WriteProjectFiles(ctx context.Context, projectID domain.ProjectID) error {
	project, err := m.loadProject(ctx, projectID)
	if err != nil {
		return err
	}
	if identity, err := m.orchestratorIdentity(ctx, project); err != nil {
		m.logger.Warn("render orchestrator.yaml", "projectID", project.ID, "error", err)
	} else {
		m.writeIdentityFile(project.ID, identity)
	}
	// Both modes point the orchestrator at OBJECTIVE.md for its current objective.
	m.writeObjectiveFile(project)
	m.refreshOrchestratorPromptsInBackground(projectID)
	return m.writeLiveReposFiles(ctx, project)
}

// RefreshReposFiles rewrites REPOS.md in every live session folder of every
// project, so a folder that missed a repo change while the daemon was down,
// or before this was fixed, is current again. It restarts nothing.
func (m *Manager) RefreshReposFiles(ctx context.Context) error {
	recs, err := m.store.ListAllSessions(ctx)
	if err != nil {
		return err
	}
	seen := map[domain.ProjectID]bool{}
	var errs []error
	for _, rec := range recs {
		if rec.ProjectID == "" || rec.IsTerminated || seen[rec.ProjectID] {
			continue
		}
		seen[rec.ProjectID] = true
		project, err := m.loadProject(ctx, rec.ProjectID)
		if err != nil {
			errs = append(errs, err)
			continue
		}
		errs = append(errs, m.writeLiveReposFiles(ctx, project))
	}
	return errors.Join(errs...)
}

func (m *Manager) writeLiveReposFiles(ctx context.Context, project domain.ProjectRecord) error {
	if !project.RootManaged {
		return nil
	}
	projectID := domain.ProjectID(project.ID)
	repos, err := m.store.ListWorkspaceRepos(ctx, project.ID)
	if err != nil {
		return errors.Errorf("list repos for %s: %w", projectID, err)
	}
	recs, err := m.store.ListSessions(ctx, projectID)
	if err != nil {
		return errors.Errorf("list sessions for %s: %w", projectID, err)
	}
	text := []byte(domain.ProjectReposFileText(projectNameForFiles(project), repos))
	for _, rec := range recs {
		if rec.IsTerminated || rec.WorkspaceLayout == domain.SessionWorkspaceLayoutSingle || rec.Metadata.WorkspacePath == "" ||
			!checkedOutFrom(rec, project.Path) {
			continue
		}
		m.writeReposFile(rec.Metadata.WorkspacePath, text)
	}
	return nil
}

// checkedOutFrom reports a session whose root checkout came from root. A nested
// session made fresh records no source, so its checkout's git link decides.
func checkedOutFrom(rec domain.SessionRecord, root string) bool {
	if root == "" {
		return false
	}
	if source := rec.Metadata.WorkspaceRepoPath; source != "" {
		return filepath.Clean(source) == filepath.Clean(root)
	}
	return worktreeOf(rec.Metadata.WorkspacePath, root)
}

// worktreeOf reports a git worktree at dir whose repository is the one at root.
func worktreeOf(dir, root string) bool {
	data, err := os.ReadFile(filepath.Join(dir, ".git"))
	if err != nil {
		return false
	}
	gitdir, ok := strings.CutPrefix(strings.TrimSpace(string(data)), "gitdir: ")
	if !ok {
		return false
	}
	if !filepath.IsAbs(gitdir) {
		gitdir = filepath.Join(dir, gitdir)
	}
	sep := string(filepath.Separator)
	return strings.HasPrefix(filepath.Clean(gitdir)+sep, filepath.Join(root, ".git")+sep)
}

// writeSessionReposFile writes REPOS.md into a new session's root checkout.
func (m *Manager) writeSessionReposFile(ctx context.Context, project domain.ProjectRecord, workspacePath string) {
	if !project.RootManaged || project.Kind.WithDefault() != domain.ProjectKindWorkspace {
		return
	}
	repos, err := m.store.ListWorkspaceRepos(ctx, project.ID)
	if err != nil {
		m.logger.Warn("write REPOS.md: list repos", "projectID", project.ID, "error", err)
		return
	}
	m.writeReposFile(workspacePath, []byte(domain.ProjectReposFileText(projectNameForFiles(project), repos)))
}

func (m *Manager) writeReposFile(dir string, text []byte) {
	if info, err := os.Stat(dir); err != nil || !info.IsDir() {
		return
	}
	if err := os.WriteFile(filepath.Join(dir, domain.ProjectReposFileName), text, 0o600); err != nil {
		m.logger.Warn("write REPOS.md", "dir", dir, "error", err)
	}
}

func projectNameForFiles(project domain.ProjectRecord) string {
	if project.DisplayName != "" {
		return project.DisplayName
	}
	return project.ID
}

// loadSessionProject loads the project as the session knows it. A session made
// as a single-repo checkout before its project gained repos keeps seeing a
// single-repo project on its own repo, with that repo's setup, so restore,
// cleanup and the file views treat it the way it was made.
func (m *Manager) loadSessionProject(ctx context.Context, rec domain.SessionRecord) (domain.ProjectRecord, error) {
	project, err := m.loadProject(ctx, rec.ProjectID)
	if err != nil {
		return project, err
	}
	return m.sessionProjectView(ctx, project, rec)
}

func (m *Manager) sessionProjectView(ctx context.Context, project domain.ProjectRecord, rec domain.SessionRecord) (domain.ProjectRecord, error) {
	if rec.WorkspaceLayout != domain.SessionWorkspaceLayoutSingle || project.Kind.WithDefault() != domain.ProjectKindWorkspace {
		return project, nil
	}
	repos, err := m.store.ListWorkspaceRepos(ctx, project.ID)
	if err != nil {
		return domain.ProjectRecord{}, errors.Errorf("list repos for session %s: %w", rec.ID, err)
	}
	view := project
	view.Kind = domain.ProjectKindSingleRepo
	view.RootManaged = false
	if repo, ok := singleSessionSourceRepo(project, repos, rec); ok {
		view.Path = repo.SourcePathUnder(project.Path)
		view.Config.DefaultBranch = repo.DefaultBranch
		view.Config.Symlinks = repo.Setup.Symlinks
		view.Config.PostCreate = repo.Setup.PostCreate
		view.Config.PreRemove = repo.Setup.PreRemove
		return view, nil
	}
	if rec.Metadata.WorkspaceRepoPath == "" {
		return domain.ProjectRecord{}, errors.Errorf("session %s was checked out from a single repo before project %s moved onto its own root, and no repo in the project is that one: %w", rec.ID, project.ID, ports.ErrWorkspaceRepoUnavailable)
	}
	view.Path = rec.Metadata.WorkspaceRepoPath
	return view, nil
}

// singleSessionSourceRepo is the repo a single-repo session on a converted
// project came from: the one at its recorded path or, for a session too old to
// have recorded one, the only top-level repo the project had when it was made.
func singleSessionSourceRepo(project domain.ProjectRecord, repos []domain.WorkspaceRepoRecord, rec domain.SessionRecord) (domain.WorkspaceRepoRecord, bool) {
	if rec.Metadata.WorkspaceRepoPath != "" {
		source := filepath.Clean(rec.Metadata.WorkspaceRepoPath)
		for _, repo := range repos {
			if filepath.Clean(repo.SourcePathUnder(project.Path)) == source {
				return repo, true
			}
		}
		return domain.WorkspaceRepoRecord{}, false
	}
	var found []domain.WorkspaceRepoRecord
	for _, repo := range repos {
		if !strings.Contains(filepath.ToSlash(repo.RelativePath), "/") && !addedAfter(repo, rec) {
			found = append(found, repo)
		}
	}
	if len(found) != 1 {
		return domain.WorkspaceRepoRecord{}, false
	}
	return found[0], true
}

// sessionRepoPath is the repo rec's own checkout belongs to. It is empty only
// when the project's repo is the right one, so a single-repo session made
// before its project moved onto an owned root never reaches the new root.
func (m *Manager) sessionRepoPath(ctx context.Context, rec domain.SessionRecord) (string, error) {
	if rec.Metadata.WorkspaceRepoPath != "" || rec.WorkspaceLayout != domain.SessionWorkspaceLayoutSingle || rec.ProjectID == "" {
		return rec.Metadata.WorkspaceRepoPath, nil
	}
	project, err := m.loadProject(ctx, rec.ProjectID)
	if err != nil || project.Kind.WithDefault() != domain.ProjectKindWorkspace {
		return "", err
	}
	view, err := m.sessionProjectView(ctx, project, rec)
	return view.Path, err
}

// workspaceFor is the workspace handle for rec's own checkout. Every workspace
// call on an existing session goes through it rather than workspaceInfo.
func (m *Manager) workspaceFor(ctx context.Context, rec domain.SessionRecord) (ports.WorkspaceInfo, error) {
	info := workspaceInfo(rec)
	repo, err := m.sessionRepoPath(ctx, rec)
	if err != nil {
		return ports.WorkspaceInfo{}, err
	}
	info.RepoPath = repo
	return info, nil
}

// promptProject is the project as the session whose folder sessionID works in
// knows it, so a subagent of a session made before its project moved onto an
// owned root is told about that session's one repo. A session not stored yet
// gets the project itself.
func (m *Manager) promptProject(ctx context.Context, projectID domain.ProjectID, sessionID domain.SessionID) (domain.ProjectRecord, error) {
	if projectID == "" || sessionID == "" {
		return m.loadProject(ctx, projectID)
	}
	rec, ok, err := m.store.GetSession(ctx, sessionID)
	if err != nil {
		return domain.ProjectRecord{}, errors.Errorf("read session %s: %w", sessionID, err)
	}
	if !ok || rec.ProjectID != projectID {
		return m.loadProject(ctx, projectID)
	}
	seen := map[domain.SessionID]bool{}
	for rec.BorrowsWorkspace() && !seen[rec.ID] {
		seen[rec.ID] = true
		parent, found, err := m.store.GetSession(ctx, rec.ParentSessionID)
		if err != nil {
			return domain.ProjectRecord{}, errors.Errorf("read session %s: %w", rec.ParentSessionID, err)
		}
		if !found || parent.ProjectID != projectID {
			break
		}
		rec = parent
	}
	return m.loadSessionProject(ctx, rec)
}

// sessionSetupView is the project as a nested session made before its project
// moved onto an owned root knows it, for replaying setup and cleanup. Moving
// put the old root's setup on a new repo row and moved its children one level
// down; this view puts the old root back as the project path with its setup,
// and workspaceReposFor returns the children where the session has them. Any
// other session gets project unchanged.
func (m *Manager) sessionSetupView(ctx context.Context, project domain.ProjectRecord, rec domain.SessionRecord) domain.ProjectRecord {
	source := filepath.Clean(rec.Metadata.WorkspaceRepoPath)
	if rec.WorkspaceLayout != domain.SessionWorkspaceLayoutNested || !project.RootManaged ||
		project.Kind.WithDefault() != domain.ProjectKindWorkspace || rec.Metadata.WorkspaceRepoPath == "" ||
		source == filepath.Clean(project.Path) {
		return project
	}
	repos, err := m.store.ListWorkspaceRepos(ctx, project.ID)
	if err != nil {
		return project
	}
	for _, repo := range repos {
		if strings.Contains(filepath.ToSlash(repo.RelativePath), "/") || filepath.Clean(repo.SourcePathUnder(project.Path)) != source {
			continue
		}
		view := project
		view.Path = source
		view.RootManaged = false
		view.Config.DefaultBranch = repo.DefaultBranch
		view.Config.Symlinks = repo.Setup.Symlinks
		view.Config.PostCreate = repo.Setup.PostCreate
		view.Config.PreRemove = repo.Setup.PreRemove
		return view
	}
	return project
}

// workspaceReposFor lists a workspace project's repos where a session of
// project has them. For a sessionSetupView (its path is one repo's source),
// that repo is the session root and the repos under it sit one level up;
// repos outside it came later and the session has no checkout of them.
func (m *Manager) workspaceReposFor(ctx context.Context, project domain.ProjectRecord) ([]domain.WorkspaceRepoRecord, error) {
	repos, err := m.store.ListWorkspaceRepos(ctx, project.ID)
	if err != nil || project.RootManaged {
		return repos, err
	}
	root := filepath.Clean(project.Path)
	for _, repo := range repos {
		rel := filepath.ToSlash(repo.RelativePath)
		if repo.Origin != domain.WorkspaceRepoOriginAdded || strings.Contains(rel, "/") || filepath.Clean(repo.SourcePath) != root {
			continue
		}
		var under []domain.WorkspaceRepoRecord
		for _, child := range repos {
			if rest, ok := strings.CutPrefix(filepath.ToSlash(child.RelativePath), rel+"/"); ok {
				child.RelativePath = rest
				under = append(under, child)
			}
		}
		return under, nil
	}
	return repos, nil
}

// OwnedRootRepairer recreates a project's owned root when it is missing on
// disk.
type OwnedRootRepairer interface {
	RepairOwnedRoot(ctx context.Context, id domain.ProjectID) error
}

// SetOwnedRootRepairer late-binds the project service, which owns root
// creation. Call it before the daemon serves requests.
func (m *Manager) SetOwnedRootRepairer(repairer OwnedRootRepairer) {
	m.ownedRoots = repairer
}

// repairOwnedRoot rebuilds a missing owned root before a spawn needs it.
func (m *Manager) repairOwnedRoot(ctx context.Context, project domain.ProjectRecord) error {
	if !project.RootManaged || m.ownedRoots == nil {
		return nil
	}
	if _, err := os.Stat(project.Path); err == nil || !errors.Is(err, os.ErrNotExist) {
		return nil
	}
	return m.ownedRoots.RepairOwnedRoot(ctx, domain.ProjectID(project.ID))
}

// SupportsChat reports whether an agent has a Chat driver at all, whether or
// not it is installed or signed in here.
func (m *Manager) SupportsChat(harness domain.AgentHarness) bool {
	return m.chat != nil && m.chat.SupportsChat(harness)
}

// CanRunInChat reports whether an agent can run in Chat here: it has a Chat
// driver, and readiness does not say it is missing or signed out. A readiness
// check that fails says nothing either way, so it returns the error rather
// than false: a caller must not retire or replace an orchestrator over a
// probe that went wrong once.
func (m *Manager) CanRunInChat(ctx context.Context, harness domain.AgentHarness) (bool, error) {
	if m.chat == nil || !m.chat.SupportsChat(harness) {
		return false, nil
	}
	if m.agentReadiness == nil {
		return true, nil
	}
	snapshot, err := m.agentReadiness.EnsureAgentReadiness(ctx, string(harness), domain.AgentReadinessPurposeLaunch)
	if err != nil {
		return false, errors.Errorf("check %s readiness: %w", harness, err)
	}
	return snapshot.EffectiveReadiness != domain.AgentReadinessNotReady, nil
}

// CanStartOrchestratorInChat is CanRunInChat for a new orchestrator, which
// must also be able to chat as Spawn would start it: on the installed version of
// the agent, in the permission mode it would get and with the project's environment.
func (m *Manager) CanStartOrchestratorInChat(ctx context.Context, harness domain.AgentHarness, project domain.ProjectConfig) (bool, error) {
	harness = m.installedAgent(ctx, harness)
	canRun, err := m.CanRunInChat(ctx, harness)
	if err != nil || !canRun {
		return canRun, err
	}
	mode := effectiveAgentConfig(harness, domain.KindOrchestrator, project).Permissions
	if mode == "" {
		mode = m.defaultPermissions(ctx, harness, domain.KindOrchestrator, project)
	}
	if mode == "" {
		mode = ports.PermissionModeAuto
		if harness == domain.HarnessUnreal {
			mode = ports.PermissionModeBypassPermissions
		} else if modes := m.chatPermissionModes(ctx, harness); len(modes) == 1 && modes[0] == ports.PermissionModeDefault {
			mode = ports.PermissionModeDefault
		}
	}
	env, err := m.chatPreflightEnv(ports.SpawnConfig{Harness: harness}, project.Env)
	if err != nil {
		err = errors.Errorf("%w: %w", ports.ErrChatDriverUnavailable, err)
	} else {
		err = m.preflightChat(ctx, harness, mode, env)
	}
	err = agentlaunch.RedactError(err, project.Env)
	if errors.Is(err, ports.ErrChatUnsupported) || errors.Is(err, ports.ErrChatPermissionModeUnsupported) {
		return false, nil
	}
	return err == nil, err
}

// installedAgent is the agent a saved choice starts here, as the session service resolves it before a spawn.
func (m *Manager) installedAgent(ctx context.Context, saved domain.AgentHarness) domain.AgentHarness {
	if m.agentReadiness == nil {
		return saved
	}
	harness := ports.SavedOpenCode(ctx, m.agentReadiness, saved)
	snapshot, err := m.agentReadiness.EnsureAgentReadiness(ctx, string(harness), domain.AgentReadinessPurposeLaunch)
	if installed := domain.AgentHarness(snapshot.ID); err == nil && domain.SameAgent(harness, installed) {
		return installed
	}
	return harness
}
