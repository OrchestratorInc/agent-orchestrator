package sessionmanager

import (
	"cmp"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/workspace/dirseed"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/workspace/forkseed"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/fspath"
	"github.com/aoagents/agent-orchestrator/backend/internal/nativetransfer"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/sessionartifacts"
)

// forkSeedApplier writes a fork source's captured files into the fork.
type forkSeedApplier interface {
	Apply(ctx context.Context, worktree, ref string) error
	Delete(ctx context.Context, workspace, ref string) error
	// RecordBase, UnchangedSince and DiscardChanges let cleanup tell a fork's
	// inherited uncommitted changes from its own.
	RecordBase(ctx context.Context, worktree, ref string) error
	UnchangedSince(ctx context.Context, worktree, ref string) (bool, error)
	DiscardChanges(ctx context.Context, worktree string) error
	// RestoreBase writes a fork's starting files back into a recreated
	// worktree that is still at the fork's start commit.
	RestoreBase(ctx context.Context, worktree, ref string) (bool, error)
}

type gitForkSeeds struct{}

func (gitForkSeeds) Apply(ctx context.Context, worktree, ref string) error {
	return forkseed.Apply(ctx, worktree, ref)
}

func (gitForkSeeds) Delete(ctx context.Context, workspace, ref string) error {
	return forkseed.Delete(ctx, workspace, ref)
}

func (gitForkSeeds) RecordBase(ctx context.Context, worktree, ref string) error {
	return forkseed.RecordBase(ctx, worktree, ref)
}

func (gitForkSeeds) UnchangedSince(ctx context.Context, worktree, ref string) (bool, error) {
	return forkseed.UnchangedSince(ctx, worktree, ref)
}

func (gitForkSeeds) RestoreBase(ctx context.Context, worktree, ref string) (bool, error) {
	return forkseed.RestoreBase(ctx, worktree, ref)
}

func (gitForkSeeds) DiscardChanges(ctx context.Context, worktree string) error {
	return forkseed.DiscardChanges(ctx, worktree)
}

// createForkWorkspace creates the fork's branch at the source's HEAD, then
// copies in the source's uncommitted and untracked files. A worktree that was
// created is returned with any error, so the caller rolls it back.
func (m *Manager) createForkWorkspace(ctx context.Context, fork *ports.SpawnFork, cfg ports.WorkspaceConfig) (ports.WorkspaceInfo, *ports.WorkspaceProjectInfo, error) {
	if fork.SeedDir != "" {
		return m.createPlainForkWorkspace(ctx, fork, cfg)
	}
	if fork.StartPoint == "" {
		return ports.WorkspaceInfo{}, nil, errors.New("session fork: missing start point")
	}
	cfg.FreshBranch = true
	cfg.StartPoint = fork.StartPoint
	ws, err := m.workspace.Create(ctx, cfg)
	if err != nil || fork.SeedRef == "" {
		return ws, nil, err
	}
	applyErr := m.forkSeeds.Apply(ctx, ws.Path, fork.SeedRef)
	if !fork.KeepSeedRef {
		cleanupCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
		defer cancel()
		// The ref is only needed to copy the files; the reaper removes it if
		// this fails, since a seed ref with no live fork is a leftover.
		_ = m.forkSeeds.Delete(cleanupCtx, ws.Path, fork.SeedRef)
	}
	if applyErr != nil {
		return ws, nil, errors.Errorf("session fork: copy source files: %w", applyErr)
	}
	m.markForkWorkspace(ws.Path)
	// Record what the fork starts with, so archiving an unchanged fork can
	// clean up its worktree instead of keeping the inherited changes.
	if err := m.forkSeeds.RecordBase(ctx, ws.Path, forkseed.BaseRef(string(cfg.SessionID))); err != nil {
		m.logger.Warn("session fork: record the fork's starting files", "workspace", ws.Path, "err", err)
	}
	if err := m.restoreAttachments(ctx, cfg.SessionID, ws); err != nil {
		m.logger.Warn("session fork: place attachments in the fork", "workspace", ws.Path, "err", err)
	}
	if fork.SourceWorkspace != "" {
		cloned, err := cloneForkDependencies(ctx, fork.SourceWorkspace, ws.Path)
		if err != nil && !errors.Is(err, dirseed.ErrCloneUnsupported) {
			m.logger.Warn("session fork: clone dependencies; setup will install them", "workspace", ws.Path, "err", err)
		} else if len(cloned) > 0 {
			m.logger.Info("session fork: cloned dependencies", "workspace", ws.Path, "folders", cloned)
		}
	}
	return ws, nil, nil
}

// createPlainForkWorkspace makes a plain-folder fork's workspace and moves
// the copy of its original's files into it. A plain folder is never removed
// while it has files, so there are no starting files to record. A folder that was created is
// returned with any error, so the caller rolls it back.
func (m *Manager) createPlainForkWorkspace(ctx context.Context, fork *ports.SpawnFork, cfg ports.WorkspaceConfig) (ports.WorkspaceInfo, *ports.WorkspaceProjectInfo, error) {
	ws, err := m.workspace.Create(ctx, cfg)
	if err != nil {
		return ws, nil, err
	}
	if err := dirseed.Apply(ctx, fork.SeedDir, ws.Path); err != nil {
		// The folder was empty a moment ago, so anything in it came from the
		// seed. Emptied, the caller's rollback removes it; a plain folder with
		// files is otherwise kept as the session's work. The reaper removes a
		// seed that is left behind.
		clearFolder(ws.Path)
		_ = dirseed.Delete(fork.SeedDir)
		return ws, nil, errors.Errorf("session fork: copy source files: %w", err)
	}
	m.markForkWorkspace(ws.Path)
	if err := m.restoreAttachments(ctx, cfg.SessionID, ws); err != nil {
		m.logger.Warn("session fork: place attachments in the fork", "workspace", ws.Path, "err", err)
	}
	// An older turn's snapshot leaves dependency folders out; a copy of the
	// folder as it is already has them, and those are left alone.
	if fork.SourceWorkspace != "" {
		if _, err := cloneForkDependencies(ctx, fork.SourceWorkspace, ws.Path); err != nil && !errors.Is(err, dirseed.ErrCloneUnsupported) {
			m.logger.Warn("session fork: clone dependencies", "workspace", ws.Path, "err", err)
		}
	}
	return ws, nil, nil
}

// clearFolder removes everything inside dir, keeping dir itself.
func clearFolder(dir string) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	for _, entry := range entries {
		_ = os.RemoveAll(filepath.Join(dir, entry.Name()))
	}
}

// plainFolderProject reports whether a session's workspace is a plain folder
// with no git repository: a standalone agent's, or a Scratch project's.
func plainFolderProject(project domain.ProjectRecord, rec domain.SessionRecord) bool {
	return projectKindForSession(project, rec.ProjectID) == domain.ProjectKindScratch
}

// copyForkFiles copies the source's artifacts into the fork's artifact
// folder, as of the forked turn when the fork has one, registers the ones
// registered there, and copies its message
// attachments into the fork's own store.
func (m *Manager) copyForkFiles(ctx context.Context, fork *ports.SpawnFork, id domain.SessionID, artifactDir string) error {
	if artifactDir != "" {
		var err error
		if fork.ArtifactsAsOf.IsZero() && fork.ArtifactsTurnID == "" {
			if err = m.scanForkSource(ctx, fork.SourceSessionID); err == nil {
				err = m.copyForkArtifacts(ctx, fork.SourceSessionID, artifactDir)
			}
		} else {
			err = m.copyForkArtifactsAsOf(ctx, fork.SourceSessionID, artifactDir, fork.ArtifactsAsOf, fork.ArtifactsTurnID)
		}
		if err != nil {
			return err
		}
		if err := m.registerForkArtifacts(ctx, fork, id, artifactDir); err != nil {
			return err
		}
	}
	return m.copyForkAttachments(ctx, fork, id)
}

// ArtifactScanner brings a session's artifact rows up to date with its files.
type ArtifactScanner interface {
	Scan(ctx context.Context, sess domain.SessionRecord) error
}

// SetArtifactScanner lets a fork notice a file its original just renamed.
func (m *Manager) SetArtifactScanner(scanner ArtifactScanner) { m.artifactScanner = scanner }

func (m *Manager) scanForkSource(ctx context.Context, source domain.SessionID) error {
	if m.artifactScanner == nil || source == "" {
		return nil
	}
	rec, ok, err := m.store.GetSession(ctx, source)
	if err != nil || !ok {
		return err
	}
	return m.artifactScanner.Scan(ctx, rec)
}

type artifactRegistrar interface {
	ListSessionArtifactsForSessions(ctx context.Context, ids []domain.SessionID) (map[domain.SessionID][]domain.SessionArtifactRecord, error)
	AddSessionArtifacts(ctx context.Context, id domain.SessionID, registrations []domain.SessionArtifactRegistration, registeredAt time.Time) ([]string, bool, error)
}

// registerForkArtifacts registers the copied files that were registered in the
// source by the forked turn. They are new artifacts of the fork, so the
// source's published links stay its own.
func (m *Manager) registerForkArtifacts(ctx context.Context, fork *ports.SpawnFork, id domain.SessionID, dir string) error {
	store, ok := m.store.(artifactRegistrar)
	if !ok || fork.SourceSessionID == "" {
		return nil
	}
	rows, err := store.ListSessionArtifactsForSessions(ctx, []domain.SessionID{fork.SourceSessionID})
	if err != nil {
		return errors.Errorf("list artifacts of %s: %w", fork.SourceSessionID, err)
	}
	// Each registered artifact, by the paths it may have in the fork, the
	// likeliest first.
	var artifacts [][]string
	turnPaths, known, err := sessionartifacts.TurnRegistered(m.artifactDir(fork.SourceSessionID), fork.ArtifactsTurnID)
	if err != nil {
		return err
	}
	if known {
		for _, path := range turnPaths {
			artifacts = append(artifacts, []string{path})
		}
	} else {
		olderTurn := !fork.ArtifactsAsOf.IsZero() || fork.ArtifactsTurnID != ""
		for _, row := range rows[fork.SourceSessionID] {
			if row.RegisteredAt == nil || (!fork.ArtifactsAsOf.IsZero() && row.RegisteredAt.After(fork.ArtifactsAsOf)) {
				continue
			}
			paths := []string{row.Path}
			if olderTurn {
				// A later turn may have renamed it; the newest earlier path is last.
				for _, previous := range slices.Backward(row.PreviousPaths) {
					paths = append(paths, previous)
				}
			}
			artifacts = append(artifacts, paths)
		}
	}
	var registrations []domain.SessionArtifactRegistration
	for _, paths := range artifacts {
		for _, path := range paths {
			if registration, err := sessionartifacts.Registrable(dir, path); err == nil {
				registrations = append(registrations, registration)
				break
			}
		}
	}
	if len(registrations) == 0 {
		return nil
	}
	if _, _, err := store.AddSessionArtifacts(ctx, id, registrations, m.clock()); err != nil {
		return errors.Errorf("register artifacts of %s: %w", id, err)
	}
	return nil
}

// copyForkArtifacts copies the source's artifact files into the fork's own
// folder, so the fork's links and edits never touch the original's. The
// version store is not copied: the fork's history of its artifacts starts
// fresh.
func (m *Manager) copyForkArtifacts(ctx context.Context, source domain.SessionID, dst string) error {
	if source == "" {
		return nil
	}
	if err := copyTree(ctx, m.artifactDir(source), dst, sessionartifacts.VersionsDir, nil); err != nil {
		return errors.Errorf("copy artifacts of %s: %w", source, err)
	}
	return nil
}

type artifactVersionLister interface {
	ListSessionArtifactVersions(ctx context.Context, id domain.SessionID, path string) ([]domain.SessionArtifactVersion, error)
	ListLatestSessionArtifactVersions(ctx context.Context, id domain.SessionID) ([]domain.SessionArtifactVersion, error)
}

// copyForkArtifactsAsOf copies the source's artifacts as they were at asOf,
// for a fork of an older turn. Each file takes its newest saved version
// modified by then; a file first written later is left out, and one deleted
// since still comes from its saved version. A file with no saved versions
// goes by its modification time.
func (m *Manager) copyForkArtifactsAsOf(ctx context.Context, source domain.SessionID, dst string, asOf time.Time, turnID string) error {
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	src := m.artifactDir(source)
	// The list kept as the next turn started holds every artifact under the
	// path it had, even one a later turn renamed or edited past the version
	// limit. Turns from before it was kept go by the version store.
	if turnID != "" {
		files, found, err := sessionartifacts.TurnArtifacts(src, turnID)
		if err != nil {
			return err
		}
		if found {
			return copyTurnArtifacts(ctx, src, dst, files)
		}
	}
	lister, _ := m.store.(artifactVersionLister)
	// Every path the session has had: the files there now, and any saved
	// in the version store, which keeps deleted ones.
	paths := map[string]bool{}
	err := filepath.WalkDir(src, func(path string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		rel, err := filepath.Rel(src, path)
		if err != nil {
			return err
		}
		if entry.IsDir() && rel == sessionartifacts.VersionsDir {
			return filepath.SkipDir
		}
		if entry.Type().IsRegular() {
			paths[filepath.ToSlash(rel)] = true
		}
		return nil
	})
	if err != nil && !errors.Is(err, fs.ErrNotExist) {
		return errors.Errorf("list artifacts of %s: %w", source, err)
	}
	if lister != nil {
		latest, err := lister.ListLatestSessionArtifactVersions(ctx, source)
		if err != nil {
			return errors.Errorf("list saved artifact versions of %s: %w", source, err)
		}
		for _, version := range latest {
			paths[version.Path] = true
		}
	}
	for rel := range paths {
		if err := m.copyArtifactAsOf(ctx, lister, source, src, dst, rel, asOf); err != nil {
			return errors.Errorf("copy artifact %s of %s: %w", rel, source, err)
		}
	}
	return nil
}

// copyTurnArtifacts copies the artifacts a turn's kept list names from src's
// kept content into dst.
func copyTurnArtifacts(ctx context.Context, src, dst string, files map[string]string) error {
	for rel, sum := range files {
		if err := ctx.Err(); err != nil {
			return err
		}
		local := filepath.FromSlash(rel)
		if !filepath.IsLocal(local) {
			continue
		}
		if err := copyRegularFileMkdir(sessionartifacts.KeptBlobPath(src, sum), filepath.Join(dst, local)); err != nil {
			return errors.Errorf("copy artifact %s: %w", rel, err)
		}
	}
	return nil
}

// copyArtifactAsOf copies one artifact path as it was at asOf, if it existed.
func (m *Manager) copyArtifactAsOf(ctx context.Context, lister artifactVersionLister, source domain.SessionID, src, dst, rel string, asOf time.Time) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	local := filepath.FromSlash(rel)
	if !filepath.IsLocal(local) {
		return nil
	}
	target := filepath.Join(dst, local)
	var versions []domain.SessionArtifactVersion
	if lister != nil {
		var err error
		if versions, err = lister.ListSessionArtifactVersions(ctx, source, rel); err != nil {
			return err
		}
	}
	if len(versions) == 0 {
		info, err := os.Lstat(filepath.Join(src, local))
		if errors.Is(err, fs.ErrNotExist) {
			return nil
		}
		if err != nil || !info.Mode().IsRegular() || info.ModTime().After(asOf) {
			return err
		}
		return copyRegularFileMkdir(filepath.Join(src, local), target)
	}
	var chosen *domain.SessionArtifactVersion
	for i := range versions {
		if !versions[i].ModTime.After(asOf) && (chosen == nil || versions[i].Version > chosen.Version) {
			chosen = &versions[i]
		}
	}
	if chosen == nil {
		return nil // first written after that turn
	}
	blob := filepath.Join(src, sessionartifacts.VersionsDir, "blobs", chosen.SHA256[:2], chosen.SHA256)
	return copyRegularFileMkdir(blob, target)
}

func copyRegularFileMkdir(from, to string) error {
	if err := os.MkdirAll(filepath.Dir(to), 0o700); err != nil {
		return err
	}
	return copyRegularFile(from, to)
}

// copyForkAttachments copies the files attached to the source's messages into
// the fork's own store; they are placed in the fork's worktree once it exists.
// A fork of an older turn takes only the attachments its conversation had by
// then.
func (m *Manager) copyForkAttachments(ctx context.Context, fork *ports.SpawnFork, id domain.SessionID) error {
	if fork.SourceSessionID == "" || m.dataDir == "" {
		return nil
	}
	var only map[string]bool
	if fork.LimitAttachments {
		only = map[string]bool{}
		for _, name := range fork.AttachmentNames {
			only[name] = true
		}
	}
	root := filepath.Join(m.dataDir, "attachments")
	if err := copyTree(ctx, filepath.Join(root, string(fork.SourceSessionID)), filepath.Join(root, string(id)), "", only); err != nil {
		return errors.Errorf("copy attachments of %s: %w", fork.SourceSessionID, err)
	}
	return nil
}

// copyTree copies regular files and folders, skipping symlinks, special
// files, and a top-level folder named skip. With only set, it copies just the
// top-level files named there. A missing src is not an error.
func copyTree(ctx context.Context, src, dst, skip string, only map[string]bool) error {
	err := filepath.WalkDir(src, func(path string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		rel, err := filepath.Rel(src, path)
		if err != nil {
			return err
		}
		if skip != "" && entry.IsDir() && rel == skip {
			return filepath.SkipDir
		}
		target := filepath.Join(dst, rel)
		switch {
		case entry.IsDir():
			if only != nil && rel != "." {
				return filepath.SkipDir
			}
			return os.MkdirAll(target, 0o700)
		case entry.Type().IsRegular():
			if only != nil && !only[rel] {
				return nil
			}
			return copyRegularFile(path, target)
		default:
			return nil
		}
	})
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	return err
}

type forkLinkRewriter interface {
	ConversationForSession(ctx context.Context, id domain.SessionID) (domain.ConversationRecord, error)
	RewriteConversationText(ctx context.Context, conversationID, from, to string) (int, error)
	CopyForkMessageContent(ctx context.Context, sourceConversationID, forkConversationID string) (int, error)
}

// pointForkLinksAtFork fixes the fork's imported history: the original's
// artifact links point at the fork's own copies, and pasted images come back
// from the original's messages. Links to the original session itself are left
// alone.
func (m *Manager) pointForkLinksAtFork(ctx context.Context, project domain.ProjectID, source, fork domain.SessionID) {
	rewriter, ok := m.store.(forkLinkRewriter)
	if !ok || source == "" {
		return
	}
	conversation, err := rewriter.ConversationForSession(ctx, fork)
	if err != nil {
		m.logger.Warn("session fork: find conversation for link rewrite", "session", fork, "err", err)
		return
	}
	// The agent's history writes pasted images as "[Image]"; take them back
	// from the original's messages first: they are matched by unchanged text.
	if original, err := rewriter.ConversationForSession(ctx, source); err != nil {
		m.logger.Warn("session fork: find the original's conversation", "session", source, "err", err)
	} else if _, err := rewriter.CopyForkMessageContent(ctx, original.ID, conversation.ID); err != nil {
		m.logger.Warn("session fork: copy images from the original", "session", fork, "err", err)
	}
	prefix := "ao://sessions/" + string(cmp.Or(project, domain.StandaloneLinkProject)) + "/"
	from := prefix + string(source) + "/artifacts/"
	to := prefix + string(fork) + "/artifacts/"
	if _, err := rewriter.RewriteConversationText(ctx, conversation.ID, from, to); err != nil {
		m.logger.Warn("session fork: point artifact links at the fork", "session", fork, "err", err)
	}
}

func copyRegularFile(from, to string) error {
	in, err := os.Open(from)
	if err != nil {
		return err
	}
	defer func() { _ = in.Close() }()
	out, err := os.OpenFile(to, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, in); err != nil {
		_ = out.Close()
		return err
	}
	return out.Close()
}

type forkOriginKey struct{}

type forkOrigin struct {
	sourceID domain.SessionID
	title    string
	// workspace is the original's worktree, which the copied conversation
	// names.
	workspace string
	// plain marks a fork of a plain folder: a copy of the original's folder,
	// with no branch of its own.
	plain bool
}

func withForkOrigin(ctx context.Context, sourceID domain.SessionID, title, workspace string, plain bool) context.Context {
	return context.WithValue(ctx, forkOriginKey{}, forkOrigin{sourceID: sourceID, title: title, workspace: workspace, plain: plain})
}

type forkLineageReader interface {
	GetSessionFork(ctx context.Context, forkID domain.SessionID) (domain.SessionFork, bool, error)
}

// forkBoundaryPrompt tells a fork's agent that it is a separate session from
// the one it was copied from, so it doesn't act on the original's PRs.
func (m *Manager) forkBoundaryPrompt(ctx context.Context, id domain.SessionID) string {
	origin, ok := ctx.Value(forkOriginKey{}).(forkOrigin)
	if !ok {
		lineage, isReader := m.store.(forkLineageReader)
		if !isReader {
			return ""
		}
		fork, found, err := lineage.GetSessionFork(ctx, id)
		if err != nil || !found {
			return ""
		}
		origin = forkOrigin{sourceID: fork.SourceSessionID, title: fork.SourceTitle}
		if source, found, err := m.store.GetSession(ctx, fork.SourceSessionID); err == nil && found {
			origin.workspace = source.Metadata.WorkspacePath
		}
		if rec, found, err := m.store.GetSession(ctx, id); err == nil && found {
			if project, err := m.loadSessionProject(ctx, rec); err == nil {
				origin.plain = plainFolderProject(project, rec)
			}
		}
	}
	if origin.sourceID == "" {
		return ""
	}
	title := ""
	if origin.title != "" {
		title = fmt.Sprintf(" (%q)", origin.title)
	}
	if origin.plain {
		return plainForkBoundaryPrompt(origin, title, id)
	}
	worktree := ""
	if path := strings.TrimSpace(origin.workspace); path != "" {
		worktree = fmt.Sprintf(" The original's worktree is `%s`, and the conversation you copied names paths in it. Those files are the original's: never read, write, or run commands in that folder. The same files are in this session's own worktree, your working directory; use the same relative paths there.", path)
	}
	return fmt.Sprintf(`## Session Fork

This session is a fork of Orchestrator session %s%s. It started with that session's conversation and files, but it is a separate session (%s) with its own worktree, branch, and artifact folder. Work only in this session's own worktree; never edit the original's worktree.%s

The original's pull requests belong to the original session. Don't push to their branches, comment on them, request reviews of them, or claim them. If this work needs a PR, open a new one from this session's branch; target the original's branch when this work builds on it.

Plans and tasks from before the fork are background. Continue only what the user asks in this session, and report progress as this session, not as the original.`, origin.sourceID, title, id, worktree)
}

// plainForkBoundaryPrompt is the fork note for a copy of a plain folder. The
// folder may hold a repository the original cloned, still on the original's
// branch, whose pull requests AO never tracked, so the fork is told to branch
// before committing rather than given a list of PRs to leave alone.
func plainForkBoundaryPrompt(origin forkOrigin, title string, id domain.SessionID) string {
	folder := ""
	if path := strings.TrimSpace(origin.workspace); path != "" {
		folder = fmt.Sprintf(" The original's folder is `%s`, and the conversation you copied names paths in it. Those files are the original's: never read, write, or run commands in that folder. The same files are in this session's own folder, your working directory; use the same relative paths there.", path)
	}
	return fmt.Sprintf(`## Session Fork

This session is a fork of Orchestrator session %s%s. It started with that session's conversation and a copy of its folder, but it is a separate session (%s) with its own folder and artifact folder. Work only in this session's own folder; never edit the original's.%s

Any git repository in this folder is a copy of the original's: it is still checked out on the original's branch, with the same remotes. The branches the original pushed and the pull requests it opened belong to the original session. Before you commit, create a new branch, and never push to the original's branches, comment on its pull requests, or request reviews of them. If this work needs a pull request, open a new one from your own branch.

Plans and tasks from before the fork are background. Continue only what the user asks in this session, and report progress as this session, not as the original.`, origin.sourceID, title, id, folder)
}

func (m *Manager) isSessionFork(ctx context.Context, id domain.SessionID) bool {
	lineage, ok := m.store.(forkLineageReader)
	if !ok {
		return false
	}
	_, found, err := lineage.GetSessionFork(ctx, id)
	return err == nil && found
}

// cleanupForkLeftovers removes a fork's canvas, its starting-files ref, and
// the agent's own session file made for it. The original's are never touched.
// Its artifact files are left to the caller, which may be keeping them.
func (m *Manager) cleanupForkLeftovers(ctx context.Context, rec domain.SessionRecord, nativeFile forkTranscript) {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
	defer cancel()
	m.cleanupCanvasDir(rec.ID)
	if project, err := m.loadSessionProject(ctx, rec); err == nil && project.Path != "" {
		_ = m.forkSeeds.Delete(ctx, project.Path, forkseed.BaseRef(string(rec.ID)))
	}
	m.removeForkTranscript(ctx, rec, nativeFile)
}

type forkTranscript struct {
	SessionID domain.SessionID
	CreatedAt int64
	Harness   domain.AgentHarness
	NativeID  string
	Path      string
	File      domain.FileIdentity
	Size      int64
	Digest    [sha256.Size]byte
	configDir string
}

func (m *Manager) forkTranscriptRecord(ctx context.Context, id domain.SessionID) (*os.Root, string) {
	name := filepath.Base(string(id))
	if ctx.Err() != nil || m.dataDir == "" || name == "." || !filepath.IsLocal(name) || name != string(id) {
		return nil, ""
	}
	data, err := os.OpenRoot(m.dataDir)
	if err != nil {
		return nil, ""
	}
	defer func() { _ = data.Close() }()
	info, err := data.Lstat("fork-transcripts")
	if err != nil || !info.IsDir() {
		return nil, ""
	}
	root, err := data.OpenRoot("fork-transcripts")
	if err != nil {
		return nil, ""
	}
	return root, name + ".json"
}

func (m *Manager) locateForkTranscript(ctx context.Context, rec domain.SessionRecord, native, workspace string, env map[string]string) (string, string) {
	agent, ok := m.agents.Agent(rec.Harness)
	if !ok || !filepath.IsLocal(native) || filepath.Base(native) != native {
		return "", ""
	}
	configs, hasConfig := agent.(ports.AgentNativeSessionConfigProvider)
	locator, hasLocator := agent.(ports.AgentTranscriptLocator)
	if !hasConfig || !hasLocator {
		return "", ""
	}
	dir, err := configs.NativeSessionConfigDir(ctx, env)
	if err != nil || !filepath.IsAbs(dir) {
		return "", ""
	}
	path, found, err := locator.LocateTranscript(ctx, ports.NativeSessionRef{NativeSessionID: native, ConfigDir: dir})
	if err != nil || !found {
		return "", ""
	}
	rel, err := filepath.Rel(dir, path)
	if err != nil || !filepath.IsLocal(rel) || rel == "." {
		return "", ""
	}
	if workspace != "" && rec.Harness == domain.HarnessClaudeCode {
		key, err := nativetransfer.ClaudeProjectDirName(workspace)
		if err != nil || rel != filepath.Join("projects", key, native+".jsonl") {
			return "", ""
		}
	}
	return dir, rel
}

func (f forkTranscript) openFolder(ctx context.Context) (*os.Root, string) {
	if ctx.Err() != nil {
		return nil, ""
	}
	config, err := os.OpenRoot(f.configDir)
	if err != nil {
		return nil, ""
	}
	defer func() { _ = config.Close() }()
	folder, err := config.OpenRoot(filepath.Dir(f.Path))
	if err != nil {
		return nil, ""
	}
	return folder, filepath.Base(f.Path)
}

func openForkFile(ctx context.Context, folder *os.Root, name string) *os.File {
	base := filepath.Base(name)
	if ctx.Err() != nil || !filepath.IsLocal(base) || base != name || base == "." {
		return nil
	}
	parent, err := folder.Open(".")
	if err != nil {
		return nil
	}
	defer func() { _ = parent.Close() }()
	return openForkFileAt(ctx, parent, base)
}

func (f *forkTranscript) fingerprint(ctx context.Context, folder *os.Root, name string) bool {
	if ctx.Err() != nil {
		return false
	}
	info, err := folder.Lstat(name)
	if err != nil || !info.Mode().IsRegular() || f.Size <= 0 || info.Size() < f.Size {
		return false
	}
	file := openForkFile(ctx, folder, name)
	if file == nil {
		return false
	}
	defer func() { _ = file.Close() }()
	opened, id := sessionartifacts.StatIdentity(ctx, file)
	if !os.SameFile(info, opened) || !opened.Mode().IsRegular() || !id.SameFile(id) {
		return false
	}
	f.File = id
	// The agent can append turns, so compare the original prefix instead of modification time.
	f.File.ModTime = 0
	hash := sha256.New()
	if _, err := io.CopyN(hash, contextReader{ctx, file}, f.Size); err != nil || ctx.Err() != nil {
		return false
	}
	f.Digest = [sha256.Size]byte(hash.Sum(nil))
	current, err := folder.Lstat(name)
	return err == nil && ctx.Err() == nil && os.SameFile(opened, current)
}

func (m *Manager) recordForkTranscript(ctx context.Context, rec domain.SessionRecord, sourceID domain.SessionID, native, workspace string, env map[string]string) {
	if m.dataDir == "" || native == "" || workspace == "" {
		return
	}
	source, found, err := m.store.GetSession(ctx, sourceID)
	if err != nil || !found || native == source.Metadata.AgentSessionID || native == source.Metadata.ProviderConversationID {
		return
	}
	f := forkTranscript{SessionID: rec.ID, CreatedAt: rec.CreatedAt.UnixMilli(), Harness: rec.Harness, NativeID: native}
	f.configDir, f.Path = m.locateForkTranscript(ctx, rec, native, workspace, env)
	if f.Path == "" {
		return
	}
	folder, name := f.openFolder(ctx)
	if folder == nil {
		return
	}
	defer func() { _ = folder.Close() }()
	info, err := folder.Lstat(name)
	if err != nil {
		return
	}
	f.Size = info.Size()
	if !f.fingerprint(ctx, folder, name) {
		return
	}
	if err := os.MkdirAll(filepath.Join(m.dataDir, "fork-transcripts"), 0o700); err != nil {
		return
	}
	root, record := m.forkTranscriptRecord(ctx, rec.ID)
	if root == nil {
		return
	}
	defer func() { _ = root.Close() }()
	tmp, err := root.OpenFile(record+".tmp", os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return
	}
	defer func() { _ = root.Remove(record + ".tmp") }()
	err = json.NewEncoder(tmp).Encode(f)
	if closeErr := tmp.Close(); err == nil {
		err = closeErr
	}
	if err == nil {
		err = root.Rename(record+".tmp", record)
	}
	if err != nil {
		m.logger.Warn("session fork: preserve unrecorded transcript", "session", rec.ID, "err", err)
	}
}

func (m *Manager) forkNativeSessionFile(ctx context.Context, rec domain.SessionRecord, env map[string]string) forkTranscript {
	root, record := m.forkTranscriptRecord(ctx, rec.ID)
	if root == nil {
		return forkTranscript{}
	}
	defer func() { _ = root.Close() }()
	info, err := root.Lstat(record)
	if err != nil || !info.Mode().IsRegular() || info.Size() > 4096 {
		return forkTranscript{}
	}
	var f forkTranscript
	file := openForkFile(ctx, root, record)
	if file == nil {
		return forkTranscript{}
	}
	defer func() { _ = file.Close() }()
	data, err := io.ReadAll(io.LimitReader(file, 4097))
	if err != nil || len(data) > 4096 || json.Unmarshal(data, &f) != nil || f.SessionID != rec.ID || f.CreatedAt != rec.CreatedAt.UnixMilli() || f.Harness != rec.Harness {
		return forkTranscript{}
	}
	dir, rel := m.locateForkTranscript(ctx, rec, f.NativeID, "", env)
	if rel == "" || rel != f.Path {
		return forkTranscript{}
	}
	f.configDir = dir
	return f
}

func (m *Manager) removeForkTranscript(ctx context.Context, rec domain.SessionRecord, f forkTranscript) {
	if root, record := m.forkTranscriptRecord(ctx, rec.ID); root != nil {
		_ = root.Remove(record)
		_ = root.Close()
	}
	if f.configDir == "" {
		return
	}
	folder, name := f.openFolder(ctx)
	if folder == nil {
		return
	}
	defer func() { _ = folder.Close() }()
	if !f.matches(ctx, folder, name) {
		return
	}
	if err := f.claimAndRemove(ctx, folder, name); err != nil {
		m.logger.Warn("session fork: remove the agent's session copy", "session", rec.ID, "err", err)
	}
}

func (f forkTranscript) matches(ctx context.Context, folder *os.Root, name string) bool {
	current := f
	return current.fingerprint(ctx, folder, name) && current.File.SameFile(f.File) && current.Digest == f.Digest
}

func (f forkTranscript) claimAndRemove(ctx context.Context, folder *os.Root, name string) (resultErr error) {
	source, err := folder.Open(".")
	if err != nil {
		return err
	}
	defer func() { _ = source.Close() }()
	private := ".ao-fork-" + rand.Text()
	if err := folder.Mkdir(private, 0o700); err != nil {
		return err
	}
	defer func() {
		cleanup, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
		defer cancel()
		if err := removeForkClaimDir(cleanup, source, private); err != nil && !errors.Is(err, os.ErrNotExist) {
			resultErr = errors.Join(resultErr, errors.Errorf("remove fork claim directory %s: %w", private, err))
		}
	}()
	held, err := folder.OpenRoot(private)
	if err != nil {
		return err
	}
	defer func() { _ = held.Close() }()
	target, err := held.Open(".")
	if err != nil {
		return err
	}
	defer func() { _ = target.Close() }()
	dir, err := folder.Lstat(private)
	if err != nil {
		return err
	}
	if opened, err := target.Stat(); err != nil || !dir.IsDir() || !os.SameFile(dir, opened) {
		return errors.New("fork cleanup directory changed")
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := fspath.RenameNoReplaceAt(source, target, name); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	if f.matches(ctx, held, name) {
		if err = held.Remove(name); err == nil {
			return nil
		}
	}
	if restoreErr := fspath.RenameNoReplaceAt(target, source, name); restoreErr != nil {
		return errors.Errorf("preserved transcript in %s: %w", private, restoreErr)
	}
	return err
}

// ForkRetrier rebuilds the copy step for a fork whose start failed.
type ForkRetrier func(ctx context.Context, fork domain.SessionRecord) (*ports.SpawnFork, error)

// SetForkRetrier wires how a failed fork is made again on retry.
func (m *Manager) SetForkRetrier(retry ForkRetrier) { m.forkRetry = retry }

// dropInheritedForkChanges discards a fork's uncommitted changes when they
// are only the ones it inherited: its files still match what it started with,
// and its original is a live session that still holds them. Cleanup then
// removes the worktree like any clean one. It reports whether it discarded.
func (m *Manager) dropInheritedForkChanges(ctx context.Context, rec domain.SessionRecord, ws ports.WorkspaceInfo) bool {
	lineage, ok := m.store.(forkLineageReader)
	if !ok || ws.Path == "" {
		return false
	}
	fork, found, err := lineage.GetSessionFork(ctx, rec.ID)
	if err != nil || !found {
		return false
	}
	// A plain folder has no git to tell inherited changes from the fork's
	// own; everything in it is kept.
	if project, err := m.loadSessionProject(ctx, rec); err != nil || plainFolderProject(project, rec) {
		return false
	}
	source, found, err := m.store.GetSession(ctx, fork.SourceSessionID)
	if err != nil || !found || source.IsTerminated {
		return false
	}
	unchanged, err := m.forkSeeds.UnchangedSince(ctx, ws.Path, forkseed.BaseRef(string(rec.ID)))
	if err != nil || !unchanged {
		return false
	}
	if err := m.forkSeeds.DiscardChanges(ctx, ws.Path); err != nil {
		m.logger.Warn("session fork: drop inherited changes before cleanup", "session", rec.ID, "err", err)
		return false
	}
	return true
}

// restoreForkStartingFiles puts a fork's starting files back into its worktree
// after restore recreated it. Archiving drops a fork's inherited changes when
// it never touched them, so the worktree can be removed; they live on under
// the fork's starting-files ref until it is deleted.
func (m *Manager) restoreForkStartingFiles(ctx context.Context, project domain.ProjectRecord, rec domain.SessionRecord, worktree string) {
	// A plain-folder fork keeps no starting files: its folder is never
	// removed while it has any.
	if worktree == "" || plainFolderProject(project, rec) || !m.isSessionFork(ctx, rec.ID) {
		return
	}
	if _, err := m.forkSeeds.RestoreBase(ctx, worktree, forkseed.BaseRef(string(rec.ID))); err != nil {
		m.logger.Warn("session fork: put starting files back after restore", "session", rec.ID, "err", err)
	}
}
