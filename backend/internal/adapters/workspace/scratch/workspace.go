package scratch

import (
	"context"
	"encoding/json"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/hookutil"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// Options configures the scratch workspace adapter.
type Options struct {
	ManagedRoot string
	// RetiredRoots are folders that held session workspaces before their
	// feature was retired (bots kept theirs under <data>/bots). Sessions
	// recorded there may still be restored, observed and torn down; nothing
	// new is ever created in them.
	RetiredRoots []string
}

// Workspace creates per-session plain directories under AO's managed root.
type Workspace struct {
	managedRoot  string
	retiredRoots []string
}

var _ ports.Workspace = (*Workspace)(nil)
var _ ports.WorkspaceObserver = (*Workspace)(nil)
var _ ports.WorkspaceReclaimer = (*Workspace)(nil)

// New validates ManagedRoot and returns a scratch workspace adapter.
func New(opts Options) (*Workspace, error) {
	if strings.TrimSpace(opts.ManagedRoot) == "" {
		return nil, errors.New("scratch workspace: ManagedRoot is required")
	}
	root, err := physicalAbs(opts.ManagedRoot)
	if err != nil {
		return nil, errors.Errorf("scratch workspace: managed root: %w", err)
	}
	if err := os.MkdirAll(root, 0o750); err != nil {
		return nil, errors.Errorf("scratch workspace: create managed root: %w", err)
	}
	w := &Workspace{managedRoot: filepath.Clean(root)}
	for _, retired := range opts.RetiredRoots {
		if strings.TrimSpace(retired) == "" {
			continue
		}
		abs, err := physicalAbs(retired)
		if err != nil {
			return nil, errors.Errorf("scratch workspace: retired root: %w", err)
		}
		w.retiredRoots = append(w.retiredRoots, filepath.Clean(abs))
	}
	return w, nil
}

// Create materializes a branchless scratch directory for one session.
func (w *Workspace) Create(_ context.Context, cfg ports.WorkspaceConfig) (ports.WorkspaceInfo, error) {
	path, err := w.managedPath(cfg)
	if err != nil {
		return ports.WorkspaceInfo{}, err
	}
	if exists, err := pathExistsNonEmpty(path); err != nil {
		return ports.WorkspaceInfo{}, err
	} else if exists {
		return ports.WorkspaceInfo{}, errors.Errorf("scratch workspace: path %q already contains files: %w", path, ports.ErrWorkspaceDirty)
	}
	if err := os.MkdirAll(path, 0o750); err != nil {
		return ports.WorkspaceInfo{}, errors.Errorf("scratch workspace: create %q: %w", path, err)
	}
	return ports.WorkspaceInfo{Path: path, SessionID: cfg.SessionID, ProjectID: cfg.ProjectID}, nil
}

// Restore ensures the preserved scratch directory exists and returns it.
// For a path under a retired root (such as a former bot worker), Restore never
// creates a fresh empty directory: if the folder is already gone, its repo
// checkouts cannot be rebuilt and Restore fails explicitly.
func (w *Workspace) Restore(_ context.Context, cfg ports.WorkspaceConfig) (ports.WorkspaceInfo, error) {
	path, err := w.restorePath(cfg)
	if err != nil {
		return ports.WorkspaceInfo{}, err
	}
	if w.isRetiredPath(path) {
		info, statErr := os.Stat(path)
		if statErr != nil {
			if errors.Is(statErr, os.ErrNotExist) {
				return ports.WorkspaceInfo{}, errors.Errorf("scratch workspace: retired workspace %q no longer exists and cannot be rebuilt: %w", path, os.ErrNotExist)
			}
			return ports.WorkspaceInfo{}, errors.Errorf("scratch workspace: inspect retired workspace %q: %w", path, statErr)
		}
		if !info.IsDir() {
			return ports.WorkspaceInfo{}, errors.Errorf("scratch workspace: retired workspace %q is not a directory", path)
		}
		return ports.WorkspaceInfo{Path: path, SessionID: cfg.SessionID, ProjectID: cfg.ProjectID}, nil
	}
	if err := os.MkdirAll(path, 0o750); err != nil {
		return ports.WorkspaceInfo{}, errors.Errorf("scratch workspace: restore %q: %w", path, err)
	}
	return ports.WorkspaceInfo{Path: path, SessionID: cfg.SessionID, ProjectID: cfg.ProjectID}, nil
}

// Destroy removes a scratch directory that holds nothing but AO's own control
// files (see scanScratchContents). Anything else is treated as dirty user work
// and preserved.
func (w *Workspace) Destroy(ctx context.Context, info ports.WorkspaceInfo) error {
	_, err := w.destroy(ctx, info)
	return err
}

// DestroyReclaim is Destroy plus the reclaim outcome. os.Remove is tolerated on
// a missing path, so a scratch directory that was already gone tears down
// without error while releasing nothing; callers counting reclaimed workspaces
// need that separated from a real removal.
func (w *Workspace) DestroyReclaim(ctx context.Context, info ports.WorkspaceInfo) (ports.WorkspaceReclaim, error) {
	return w.destroy(ctx, info)
}

func (w *Workspace) destroy(_ context.Context, info ports.WorkspaceInfo) (ports.WorkspaceReclaim, error) {
	path, err := w.validateRecordedPath(info.Path)
	if err != nil {
		return ports.WorkspaceReclaimAlreadyAbsent, err
	}
	// Only a definite absence counts as already-absent; any other stat failure
	// stays on the removed path so an unknown is never reported as "nothing to
	// do".
	reclaim := ports.WorkspaceReclaimRemoved
	if _, statErr := os.Lstat(path); errors.Is(statErr, os.ErrNotExist) {
		reclaim = ports.WorkspaceReclaimAlreadyAbsent
	}
	contents, err := scanScratchContents(path, info.ReleaseAgentState, w.isRetiredPath(path))
	if err != nil {
		return reclaim, err
	}
	if contents.userWork {
		return reclaim, errors.Errorf("scratch workspace: preserve non-empty %q: %w", path, ports.ErrWorkspaceDirty)
	}
	if err := contents.remove(path); err != nil {
		return reclaim, err
	}
	return reclaim, nil
}

// scratchContents is what a scratch directory holds, split the way git splits
// a project worktree: AO's own control files, which never block teardown, and
// anything else, which is user work.
type scratchContents struct {
	userWork bool
	// files are AO-owned non-directory entries, each with what it was when
	// scanned, so an entry replaced after the scan is preserved.
	files []managedFile
	// dirs are every directory under the root, AO's or not, parents before
	// children. Each is removed only once it is empty.
	dirs []string
}

type managedFile struct {
	path     string
	info     fs.FileInfo
	verified string
}

const botRecord = ".ao-owned.json"

func readBotFile(path string) (managedFile, bool) {
	const limit = 64 * 1024
	entry, err := os.Lstat(path)
	if err != nil || !entry.Mode().IsRegular() {
		return managedFile{}, false
	}
	f, err := os.OpenFile(path, os.O_RDONLY|botFileOpenFlags, 0) //nolint:gosec // only fixed names in the validated workspace are read
	if err != nil {
		return managedFile{}, false
	}
	defer func() { _ = f.Close() }()
	info, err := f.Stat()
	if err != nil || !info.Mode().IsRegular() || !os.SameFile(entry, info) {
		return managedFile{}, false
	}
	data, err := io.ReadAll(io.LimitReader(f, limit+1))
	if err != nil || len(data) > limit {
		return managedFile{}, false
	}
	return managedFile{path: path, info: info, verified: string(data)}, true
}

type botOwnership struct {
	record        managedFile
	Repos         []string `json:"repos"`
	Files         []string `json:"files"`
	ReposFile     bool     `json:"reposFile,omitempty"`
	ObjectiveFile bool     `json:"objectiveFile,omitempty"`
}

func readBotOwnership(root string) *botOwnership {
	record, ok := readBotFile(filepath.Join(root, botRecord))
	raw := record.verified
	var owned botOwnership
	if !ok || json.Unmarshal([]byte(raw), &owned) != nil || owned.Repos == nil || owned.Files == nil {
		return nil
	}
	// Match the retired writer's exact encoding, rejecting extra or duplicate keys.
	encoded, err := json.Marshal(owned)
	if err != nil || string(encoded) != raw {
		return nil
	}
	owned.record = record
	return &owned
}

func (o *botOwnership) homeFile(path string) (managedFile, bool) {
	if o == nil {
		return managedFile{}, false
	}
	if path == o.record.path {
		return o.record, true
	}
	file, ok := readBotFile(path)
	if !ok {
		return managedFile{}, false
	}
	switch filepath.Base(path) {
	case "REPOS.md":
		return file, o.ReposFile && strings.HasPrefix(file.verified, "# Repos\n\nOrchestrator keeps this list current. Do not edit it.\n")
	case "OBJECTIVE.md":
		return file, o.ObjectiveFile && strings.HasPrefix(file.verified, "# Objective\n\n") &&
			strings.Contains(file.verified, "\nOrchestrator keeps this file current. Do not edit it.\n")
	}
	return managedFile{}, false
}

// scanScratchContents classifies everything under root. Agent adapters write
// their hook config beside a self-ignoring .gitignore carrying AO's sentinel,
// so a project worktree's git status never sees it. Scratch has no git index,
// so the names such a .gitignore lists, and AO's Copilot profiles, are read
// directly, with the parser the session Files surfaces use. A listed directory
// is AO's whole, except one holding an agent's restorable conversation
// (hookutil.IsRestorableStateDir), which keeps the folder once it has files
// unless releaseAgentState says the session is being deleted.
// Everything else, a symlink or a folder the user ran git init in included,
// is user work.
func scanScratchContents(root string, releaseAgentState, retired bool) (scratchContents, error) {
	var contents scratchContents
	if _, err := os.Lstat(root); errors.Is(err, os.ErrNotExist) {
		return contents, nil
	}
	var bot *botOwnership
	if retired {
		bot = readBotOwnership(root)
	}
	managedByDir := map[string]hookutil.ManagedNames{}
	// managedDirs maps each directory inside an AO-listed one to whether it
	// sits in a restorable state directory.
	managedDirs := map[string]bool{}
	err := filepath.WalkDir(root, func(fullPath string, entry fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if fullPath == root {
			return nil
		}
		dir := filepath.Dir(fullPath)
		name := entry.Name()
		if retired && name == ".git" || bot != nil && dir == root && slices.Contains(bot.Repos, name) {
			contents.userWork = true
			return filepath.SkipAll
		}
		if retired && dir == root {
			switch name {
			case botRecord, "REPOS.md", "OBJECTIVE.md":
				if file, ok := bot.homeFile(fullPath); ok && entry.Type().IsRegular() {
					contents.files = append(contents.files, file)
					return nil
				}
				contents.userWork = true
				return filepath.SkipAll
			}
		}
		state, insideManaged := managedDirs[dir]
		if !insideManaged {
			managed, ok := managedByDir[dir]
			if !ok {
				managed = hookutil.ManagedNamesIn(dir)
				managedByDir[dir] = managed
			}
			if managed.Match(name) {
				insideManaged = true
				if entry.IsDir() {
					rel, err := filepath.Rel(root, fullPath)
					if err != nil {
						return err
					}
					state = !releaseAgentState && hookutil.IsRestorableStateDir(rel)
				}
			}
		}
		if insideManaged {
			if entry.IsDir() {
				managedDirs[fullPath] = state
				contents.dirs = append(contents.dirs, fullPath)
				return nil
			}
			if state {
				contents.userWork = true
				return filepath.SkipAll
			}
			return contents.addFile(fullPath)
		}
		if entry.IsDir() {
			contents.dirs = append(contents.dirs, fullPath)
			return nil
		}
		if aoManagedCopilotProfile(root, fullPath, entry) {
			return contents.addFile(fullPath)
		}
		contents.userWork = true
		return filepath.SkipAll
	})
	if err != nil {
		return scratchContents{}, errors.Errorf("scratch workspace: inspect %q: %w", root, err)
	}
	return contents, nil
}

func (c *scratchContents) addFile(fullPath string) error {
	info, err := os.Lstat(fullPath)
	if err != nil {
		return err
	}
	c.files = append(c.files, managedFile{path: fullPath, info: info})
	return nil
}

// remove deletes the AO files the scan saw, then each directory only if it is
// empty; nothing is removed recursively. A file that appeared after the scan,
// even inside a directory AO lists, leaves its directory non-empty, and an AO
// entry replaced after the scan is left in place; either is kept and reported
// as dirty rather than deleted. Ownership markers go last, so a failed removal
// leaves what they claim recognisable to the next attempt.
func (c scratchContents) remove(root string) error {
	ordered := make([]managedFile, 0, len(c.files))
	var markers []managedFile
	for _, file := range c.files {
		isBotRecord := file.verified != "" && file.path == filepath.Join(root, botRecord)
		if filepath.Base(file.path) == ".gitignore" || isBotRecord {
			markers = append(markers, file)
			continue
		}
		ordered = append(ordered, file)
	}
	for _, file := range append(ordered, markers...) {
		current, err := os.Lstat(file.path)
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil {
			return errors.Errorf("scratch workspace: inspect AO file %q: %w", file.path, err)
		}
		if !os.SameFile(current, file.info) || current.Mode().Type() != file.info.Mode().Type() {
			return errors.Errorf("scratch workspace: preserve replaced %q: %w", file.path, ports.ErrWorkspaceDirty)
		}
		if file.verified != "" {
			fresh, ok := readBotFile(file.path)
			if !ok || !os.SameFile(fresh.info, file.info) || fresh.verified != file.verified {
				return errors.Errorf("scratch workspace: preserve changed %q: %w", file.path, ports.ErrWorkspaceDirty)
			}
		}
		if err := os.Remove(file.path); err != nil && !errors.Is(err, os.ErrNotExist) {
			return errors.Errorf("scratch workspace: remove AO file %q: %w", file.path, err)
		}
	}
	// Children before parents, the root last.
	dirs := append([]string{root}, c.dirs...)
	for i := len(dirs) - 1; i >= 0; i-- {
		current, err := os.Lstat(dirs[i])
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil {
			return errors.Errorf("scratch workspace: inspect %q: %w", dirs[i], err)
		}
		if !current.IsDir() {
			// Replaced by a file or symlink after the scan: not ours to remove.
			return errors.Errorf("scratch workspace: preserve replaced %q: %w", dirs[i], ports.ErrWorkspaceDirty)
		}
		err = os.Remove(dirs[i])
		if err == nil || errors.Is(err, os.ErrNotExist) {
			continue
		}
		if nonEmpty, _ := pathExistsNonEmpty(dirs[i]); nonEmpty {
			return errors.Errorf("scratch workspace: preserve non-empty %q: %w", dirs[i], ports.ErrWorkspaceDirty)
		}
		return errors.Errorf("scratch workspace: remove empty %q: %w", dirs[i], err)
	}
	return nil
}

// aoManagedCopilotProfile reports AO's Copilot agent profile, which a project
// worktree hides through .git/info/exclude and which carries its own marker.
func aoManagedCopilotProfile(root, fullPath string, entry fs.DirEntry) bool {
	rel, err := filepath.Rel(root, filepath.Dir(fullPath))
	if err != nil || filepath.ToSlash(rel) != ".github/agents" {
		return false
	}
	name := entry.Name()
	if !strings.HasPrefix(name, "ao-") || !strings.HasSuffix(name, ".agent.md") {
		return false
	}
	content, ok := hookutil.ReadMarkerFile(fullPath)
	return ok && strings.Contains(content, hookutil.CopilotAgentProfileSentinel)
}

// ForceDestroy intentionally follows Destroy semantics for scratch. Normal AO
// paths must never force-delete non-empty scratch work.
func (w *Workspace) ForceDestroy(ctx context.Context, info ports.WorkspaceInfo) error {
	return w.Destroy(ctx, info)
}

// StashUncommitted is a no-op for scratch because there is no git object store.
func (w *Workspace) StashUncommitted(context.Context, ports.WorkspaceInfo) (string, error) {
	return "", nil
}

// ApplyPreserved is a no-op unless a caller incorrectly supplies a git ref.
func (w *Workspace) ApplyPreserved(_ context.Context, _ ports.WorkspaceInfo, ref string) error {
	if strings.TrimSpace(ref) != "" {
		return errors.New("scratch workspace: preserved refs are not supported")
	}
	return nil
}

// AddExclude is a no-op for scratch because scratch workspaces are plain
// directories with no git status or commit surface.
func (w *Workspace) AddExclude(context.Context, ports.WorkspaceInfo, ...string) error {
	return nil
}

// ObserveWorkspace validates the managed path and returns a path-only
// observation. Scratch projects intentionally have no fabricated Git facts.
func (w *Workspace) ObserveWorkspace(_ context.Context, info ports.WorkspaceInfo) (ports.WorkspaceObservation, error) {
	path, err := w.validateRecordedPath(info.Path)
	if err != nil {
		return ports.WorkspaceObservation{}, err
	}
	return ports.WorkspaceObservation{Path: path}, nil
}

func (w *Workspace) managedPath(cfg ports.WorkspaceConfig) (string, error) {
	if cfg.SessionID == "" {
		return "", errors.New("scratch workspace: session id is required")
	}
	if err := validatePathComponent("session id", string(cfg.SessionID)); err != nil {
		return "", err
	}
	if cfg.ProjectID == "" {
		return w.validateManagedPath(filepath.Join(w.managedRoot, "standalone", "sessions", string(cfg.SessionID)))
	}
	if err := validatePathComponent("project id", string(cfg.ProjectID)); err != nil {
		return "", err
	}
	roleDir := "workers"
	if cfg.Kind == domain.KindOrchestrator {
		roleDir = "orchestrators"
	}
	return w.validateManagedPath(filepath.Join(w.managedRoot, string(cfg.ProjectID), roleDir, string(cfg.SessionID)))
}

func (w *Workspace) restorePath(cfg ports.WorkspaceConfig) (string, error) {
	if strings.TrimSpace(cfg.Path) != "" {
		return w.validateRecordedPath(filepath.Clean(cfg.Path))
	}
	return w.managedPath(cfg)
}

func validatePathComponent(name, value string) error {
	if strings.TrimSpace(value) == "" {
		return errors.Errorf("scratch workspace: %s is required", name)
	}
	if strings.ContainsAny(value, `/\`) || value == "." || value == ".." {
		return errors.Errorf("scratch workspace: %s %q must not contain path separators or traversal components", name, value)
	}
	return nil
}

// validateRecordedPath checks a path a session already recorded: inside the
// managed root, or strictly inside a retired root.
func (w *Workspace) validateRecordedPath(path string) (string, error) {
	physical, err := w.validateManagedPath(path)
	if err == nil || !errors.Is(err, ports.ErrWorkspaceUnsafePath) || len(w.retiredRoots) == 0 || !filepath.IsAbs(path) {
		return physical, err
	}
	resolved, resolveErr := physicalAbs(filepath.Clean(path))
	if resolveErr != nil {
		return "", err
	}
	for _, root := range w.retiredRoots {
		if inside, insideErr := pathWithin(root, resolved); insideErr == nil && inside && !samePath(resolved, root) {
			return resolved, nil
		}
	}
	return "", err
}

func (w *Workspace) isRetiredPath(path string) bool {
	for _, root := range w.retiredRoots {
		if inside, err := pathWithin(root, path); err == nil && inside && !samePath(path, root) {
			return true
		}
	}
	return false
}

func (w *Workspace) validateManagedPath(path string) (string, error) {
	if strings.TrimSpace(path) == "" {
		return "", errors.Errorf("scratch workspace: empty path: %w", ports.ErrWorkspaceUnsafePath)
	}
	if !filepath.IsAbs(path) {
		return "", errors.Errorf("scratch workspace: %q is not absolute: %w", path, ports.ErrWorkspaceUnsafePath)
	}
	clean := filepath.Clean(path)
	physical, err := physicalAbs(clean)
	if err != nil {
		return "", errors.Errorf("scratch workspace: resolve path %q: %w", path, err)
	}
	inside, err := pathWithin(w.managedRoot, physical)
	if err != nil {
		return "", err
	}
	if !inside || samePath(physical, w.managedRoot) {
		return "", errors.Errorf("scratch workspace: path %q is outside managed root %q: %w", physical, w.managedRoot, ports.ErrWorkspaceUnsafePath)
	}
	return physical, nil
}

func pathExistsNonEmpty(path string) (bool, error) {
	entries, err := os.ReadDir(path)
	if err == nil {
		return len(entries) > 0, nil
	}
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	return false, errors.Errorf("scratch workspace: inspect %q: %w", path, err)
}

func physicalAbs(path string) (string, error) {
	abs, err := filepath.Abs(path)
	if err != nil {
		return "", err
	}
	abs = filepath.Clean(abs)
	if resolved, err := filepath.EvalSymlinks(abs); err == nil {
		return filepath.Clean(resolved), nil
	}
	parent := filepath.Dir(abs)
	base := filepath.Base(abs)
	for parent != "." && parent != string(os.PathSeparator) {
		if resolved, err := filepath.EvalSymlinks(parent); err == nil {
			return filepath.Join(resolved, base), nil
		}
		base = filepath.Join(filepath.Base(parent), base)
		parent = filepath.Dir(parent)
	}
	if resolved, err := filepath.EvalSymlinks(parent); err == nil {
		return filepath.Join(resolved, base), nil
	}
	return abs, nil
}

func pathWithin(root, path string) (bool, error) {
	rel, err := filepath.Rel(root, path)
	if err != nil {
		return false, errors.Errorf("scratch workspace: compare paths: %w", err)
	}
	return rel == "." || (rel != "" && rel != ".." && !strings.HasPrefix(rel, ".."+string(os.PathSeparator))), nil
}

func samePath(a, b string) bool {
	if strings.EqualFold(a, b) {
		return true
	}
	return a == b
}
