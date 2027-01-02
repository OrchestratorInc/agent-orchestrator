package session

import (
	"container/list"
	"context"
	"slices"
	"strings"
	"sync"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/pkg/workspacereader"
)

const (
	// maxSelectionCommits caps how many commits one selection may tick.
	maxSelectionCommits = 250
	// commitSelectionCacheSize is how many resolved selections stay cached.
	commitSelectionCacheSize = 64
)

// WorkspaceCommitConflictReason says why ticked commits cannot be combined.
type WorkspaceCommitConflictReason = workspacereader.CommitConflictReason

// Workspace commit conflict reasons.
const (
	WorkspaceCommitConflict           = workspacereader.CommitConflict
	WorkspaceCommitUnsupportedHistory = workspacereader.CommitUnsupportedHistory
)

// WorkspaceCommitSelectionConflict identifies a commit that could not be replayed.
type WorkspaceCommitSelectionConflict = workspacereader.CommitSelectionConflict

// WorkspaceCommitSelection is a set of ticked commits, or a view's whole
// range, resolved to one (before, after) revision pair and its changed files.
// A selection that cannot be combined has no files and names its Conflict.
type WorkspaceCommitSelection struct {
	SessionID  domain.SessionID
	View       WorkspaceViewInfo
	Contiguous bool
	Combinable bool
	Conflict   *WorkspaceCommitSelectionConflict
	Files      []WorkspaceFileSummary
	Summary    WorkspaceSummary
	Truncated  bool
	// root, before and after are the revisions every read of the selection
	// uses. after is a commit, or a tree when non-adjacent runs were
	// combined. before is empty when the range is empty.
	root, before, after string
}

// WorkspaceSelectionRevisionInput reads one side of a file in a commit
// selection. CommitSHA is the legacy single-commit alias for CommitSHAs.
type WorkspaceSelectionRevisionInput struct {
	Snapshot         bool
	Path             string
	Side             WorkspaceFileBlobSide
	Scope            WorkspaceDiffScope
	View             WorkspaceView
	CommitSHA        string
	CommitSHAs       []string
	WorkspaceVersion string
	ExpectedRevision string
}

// checkedOut reports whether v selects the checked-out worktree.
func (v WorkspaceView) checkedOut() bool {
	return v.Branch == "" && v.PRNumber == 0 && v.SourceURL == ""
}

// GetWorkspaceCommitSelection resolves ticked commits of a view, or its whole
// range when shas is empty, to their combined changed files. A checked-out
// selection is fenced by workspaceVersion; a branch or pull request view by
// its expected SHAs.
func (s *Service) GetWorkspaceCommitSelection(ctx context.Context, id domain.SessionID, v WorkspaceView, shas []string, workspaceVersion string) (WorkspaceCommitSelection, error) {
	ctx, cancel := context.WithTimeout(ctx, workspaceReviewTimeout)
	defer cancel()
	shas, err := selectionCommitSHAs("", shas)
	if err != nil {
		return WorkspaceCommitSelection{}, err
	}
	selection, _, err := s.workspaceSelection(ctx, id, v, shas, workspaceVersion, false)
	if err != nil {
		return WorkspaceCommitSelection{}, err
	}
	selection.Files = slices.Clone(selection.Files)
	return selection, nil
}

// GetWorkspaceSelectionFileRevision reads one side of a file in a commit
// selection: the selection's before revision, or its after revision. Both
// are immutable, so the worktree is never read.
func (s *Service) GetWorkspaceSelectionFileRevision(ctx context.Context, id domain.SessionID, input WorkspaceSelectionRevisionInput) (WorkspaceFileRevision, error) {
	ctx, cancel := context.WithTimeout(ctx, workspaceReviewTimeout)
	defer cancel()
	shas, err := selectionCommitSHAs(input.CommitSHA, input.CommitSHAs)
	if err != nil {
		return WorkspaceFileRevision{}, err
	}
	if input.Scope != "" && input.Scope != WorkspaceDiffCommitted {
		return WorkspaceFileRevision{}, commitScopeRequired()
	}
	if input.Side != WorkspaceBlobBefore && input.Side != WorkspaceBlobAfter {
		return WorkspaceFileRevision{}, apierr.Invalid("INVALID_WORKSPACE_REVISION_SIDE", "side must be before or after", nil)
	}
	rel, err := cleanWorkspaceRelativePath(input.Path)
	if err != nil {
		return WorkspaceFileRevision{}, err
	}
	var selection WorkspaceCommitSelection
	var version string
	if input.Snapshot {
		selection, err = s.snapshotSelection(ctx, id, input)
		version = hashWorkspaceReviewValue(selection.root, selection.before, selection.after)
	} else {
		selection, version, err = s.workspaceSelection(ctx, id, input.View, shas, input.WorkspaceVersion, true)
	}
	if err != nil {
		return WorkspaceFileRevision{}, err
	}
	if !selection.Combinable {
		return WorkspaceFileRevision{}, commitsNotCombinable(selection.Conflict)
	}
	result := WorkspaceFileRevision{SessionID: id, Path: rel, Side: input.Side, WorkspaceVersion: version, Encoding: "utf-8"}
	if selection.after == "" {
		selection.after = selection.View.TipSHA
	}
	if selection.before == "" {
		selection.before = selection.after
	}
	if selection.after == "" {
		return result, nil
	}
	// A path outside the selection's files is unchanged, so both sides read
	// the same content.
	status, previous := WorkspaceFileUnmodified, ""
	for _, file := range selection.Files {
		if file.Path == rel {
			status, previous = file.Status, file.PreviousPath
			break
		}
	}
	spec := selection.after + ":" + rel
	if input.Side == WorkspaceBlobBefore {
		if status == WorkspaceFileAdded {
			return result, nil
		}
		path := rel
		if previous != "" {
			path = previous
		}
		spec = selection.before + ":" + path
	} else if status == WorkspaceFileDeleted {
		return result, nil
	}
	data, size, exists, truncated, err := readGitRevision(ctx, selection.root, spec)
	if err != nil {
		return WorkspaceFileRevision{}, err
	}
	return completeWorkspaceFileRevision(result, data, size, exists, truncated, input.ExpectedRevision)
}

// getSelectionDiffs is GetWorkspaceDiffs for a commit selection: one patch of
// the selection's before..after for the requested paths.
func (s *Service) getSelectionDiffs(ctx context.Context, id domain.SessionID, input WorkspaceDiffInput, shas []string) (WorkspaceDiffs, error) {
	paths := make([]string, 0, len(input.Paths))
	seen := map[string]struct{}{}
	for _, rawPath := range input.Paths {
		clean, err := cleanWorkspaceRelativePath(rawPath)
		if err != nil {
			return WorkspaceDiffs{}, err
		}
		if _, ok := seen[clean]; ok {
			continue
		}
		seen[clean] = struct{}{}
		paths = append(paths, clean)
	}
	selection, version, err := s.workspaceSelection(ctx, id, input.View, shas, input.WorkspaceVersion, true)
	if err != nil {
		return WorkspaceDiffs{}, err
	}
	if !selection.Combinable {
		return WorkspaceDiffs{}, commitsNotCombinable(selection.Conflict)
	}
	slices.Sort(paths)
	group := WorkspaceDiffGroup{IncludedPaths: paths}
	result := WorkspaceDiffs{SessionID: id, WorkspaceVersion: version, Groups: []WorkspaceDiffGroup{group}}
	if selection.before == "" {
		return result, nil
	}
	diffPaths := slices.Clone(paths)
	for _, file := range selection.Files {
		if _, ok := seen[file.Path]; ok && file.PreviousPath != "" {
			diffPaths = append(diffPaths, file.PreviousPath)
		}
	}
	slices.Sort(diffPaths)
	diffPaths = slices.Compact(diffPaths)
	patch, err := workspacereader.ReadGitPatch(ctx, workspaceGitReader(selection.root), workspacereader.GitPatchOptions{Revisions: []string{"--ignore-submodules=none", selection.before, selection.after}, Paths: diffPaths, ContextLines: input.ContextLines, IgnoreWhitespace: input.IgnoreWhitespace, Limit: maxWorkspaceDiffGroupBytes})
	if err != nil {
		// As in GetWorkspaceDiffs, a failed patch is reported on its group.
		result.Groups[0].Errors = []WorkspaceDiffError{{Code: "WORKSPACE_DIFF_FAILED", Message: "Unable to load this repository's diff"}}
		return result, nil //nolint:nilerr // The failure is carried on the group.
	}
	result.Groups[0].Patch, result.Groups[0].Truncated = patch.Text, patch.Truncated
	return result, nil
}

// workspaceSelection resolves a view and its ticked commits to a selection,
// with the workspaceVersion reads of it report. A checked-out selection
// reports, and is fenced by, the manifest version when withVersion is set or
// a version was sent; a view reports its revision pair's hash instead.
func (s *Service) workspaceSelection(ctx context.Context, id domain.SessionID, v WorkspaceView, shas []string, workspaceVersion string, withVersion bool) (WorkspaceCommitSelection, string, error) {
	var version string
	if v.checkedOut() && (withVersion || workspaceVersion != "") {
		current, err := s.workspaceDiffManifest(ctx, id, workspaceVersion)
		if err != nil {
			return WorkspaceCommitSelection{}, "", err
		}
		if workspaceVersion != "" && workspaceVersion != current.WorkspaceVersion {
			return WorkspaceCommitSelection{}, "", apierr.Conflict("WORKSPACE_SNAPSHOT_STALE", "Workspace changed while the commits were loading", map[string]any{"workspaceVersion": current.WorkspaceVersion})
		}
		version = current.WorkspaceVersion
	}
	view, err := s.resolveWorkspaceView(ctx, id, v)
	if err != nil {
		return WorkspaceCommitSelection{}, "", err
	}
	selection, err := s.commitSelection(ctx, view, shas)
	if err != nil {
		return WorkspaceCommitSelection{}, "", err
	}
	selection.SessionID = id
	selection.View = view.WorkspaceViewInfo
	if !v.checkedOut() {
		version = hashWorkspaceReviewValue(selection.root, selection.before, selection.after)
	}
	return selection, version, nil
}

// selectionCommitSHAs validates a selection's SHAs, trimmed and deduplicated
// in their given order. commitSHA is the legacy single-commit alias. Only a
// full SHA is accepted, so no unvalidated string reaches Git.
func selectionCommitSHAs(commitSHA string, shas []string) ([]string, error) {
	commitSHA = strings.TrimSpace(commitSHA)
	if commitSHA != "" {
		if len(shas) > 0 {
			return nil, apierr.Invalid("WORKSPACE_COMMIT_SELECTION_CONFLICT", "Send commitSha or commitShas, not both", nil)
		}
		shas = []string{commitSHA}
	}
	out := make([]string, 0, len(shas))
	seen := map[string]struct{}{}
	for _, raw := range shas {
		sha := strings.TrimSpace(raw)
		if sha == "" {
			continue
		}
		if _, ok := seen[sha]; ok {
			continue
		}
		if !fullCommitSHA.MatchString(sha) {
			return nil, apierr.Invalid("INVALID_WORKSPACE_COMMIT_SHA", "Commit SHAs must be full object names", nil)
		}
		seen[sha] = struct{}{}
		out = append(out, sha)
	}
	if len(out) > maxSelectionCommits {
		return nil, apierr.Invalid("WORKSPACE_COMMIT_SELECTION_TOO_LARGE", "Too many commits are selected", map[string]any{"limit": maxSelectionCommits})
	}
	return out, nil
}

func commitScopeRequired() error {
	return apierr.Invalid("WORKSPACE_COMMIT_SCOPE_REQUIRED", "Commits and other branches require the committed scope", nil)
}

func commitsNotCombinable(conflict *WorkspaceCommitSelectionConflict) error {
	details := map[string]any{}
	if conflict != nil {
		details = map[string]any{"commitSha": conflict.CommitSHA, "paths": conflict.Paths, "reason": string(conflict.Reason)}
	}
	return apierr.Conflict("WORKSPACE_COMMITS_NOT_COMBINABLE", "The selected commits cannot be combined", details)
}

// commitSelection is resolveCommitSelection behind the selection cache. Every
// key part is an immutable SHA or argument, so a cached entry never goes
// stale; a moved branch resolves to a new tip and so a new key.
func (s *Service) commitSelection(ctx context.Context, view resolvedWorkspaceView, shas []string) (WorkspaceCommitSelection, error) {
	if view.rangeBefore == "" || view.TipSHA == "" {
		return resolveCommitSelection(ctx, view, shas)
	}
	sorted := slices.Clone(shas)
	slices.Sort(sorted)
	key := strings.Join([]string{view.root, view.rangeBefore, view.TipSHA, strings.Join(view.logArgs, "\x01"), strings.Join(sorted, ",")}, "\x00")
	if selection, ok := s.commitSelections.get(key); ok {
		return selection, nil
	}
	selection, err := resolveCommitSelection(ctx, view, shas)
	if err != nil {
		return WorkspaceCommitSelection{}, err
	}
	s.commitSelections.put(key, selection)
	return selection, nil
}

func resolveCommitSelection(ctx context.Context, view resolvedWorkspaceView, shas []string) (WorkspaceCommitSelection, error) {
	core, err := workspacereader.SelectCommits(ctx, workspaceGitReader(view.root), workspacereader.CommitRange{Before: view.rangeBefore, Tip: view.TipSHA, LogArgs: view.logArgs, Recent: view.RangeMode == WorkspaceRangeRecent}, shas)
	if err != nil {
		var failure *workspacereader.SelectionError
		if errors.As(err, &failure) {
			switch failure.Code {
			case "WORKSPACE_COMMIT_NOT_FOUND":
				return WorkspaceCommitSelection{}, commitNotFound()
			case "WORKSPACE_COMMIT_SELECTION_TOO_LARGE":
				return WorkspaceCommitSelection{}, apierr.Invalid(failure.Code, "The selected commits are split into too many separate ranges", map[string]any{"limit": failure.Limit})
			case "empty_tree":
				return WorkspaceCommitSelection{}, errors.Errorf("resolve the empty tree in %s", view.root)
			}
		}
		return WorkspaceCommitSelection{}, errors.WithStack(err)
	}
	selection := WorkspaceCommitSelection{Contiguous: core.Contiguous, Combinable: core.Combinable, Conflict: core.Conflict, Files: []WorkspaceFileSummary{}, root: view.root, before: core.Before, after: core.After}
	if !core.Combinable || core.Before == "" {
		return selection, nil
	}
	files, truncated, err := selectionFiles(ctx, view.root, core.Before, core.After)
	if err != nil {
		return WorkspaceCommitSelection{}, err
	}
	selection.Files, selection.Truncated = files, truncated
	selection.Summary = workspaceSummaryFromFiles(files)
	return selection, nil
}

func commitNotFound() error {
	return apierr.NotFound("WORKSPACE_COMMIT_NOT_FOUND", "Commit is not available in this workspace comparison")
}

// selectionFiles lists the files changed between before and after. Sizes are
// read from after's tree, never the worktree, and nothing is editable.
func selectionFiles(ctx context.Context, root, before, after string) ([]WorkspaceFileSummary, bool, error) {
	changes, _, err := workspacereader.ReadGitChanges(ctx, workspaceGitReader(root), []string{"--ignore-submodules=none", before, after})
	if err != nil {
		return nil, false, err
	}
	paths := make([]string, 0, len(changes))
	for path := range changes {
		paths = append(paths, path)
	}
	slices.Sort(paths)
	truncated := len(paths) > maxWorkspaceFiles
	if truncated {
		paths = paths[:maxWorkspaceFiles]
	}
	present := make([]string, 0, len(paths))
	for _, path := range paths {
		if changes[path].Status != WorkspaceFileDeleted {
			present = append(present, changes[path].Object)
		}
	}
	sizes, err := workspacereader.ReadGitBlobSizes(ctx, workspaceGitReader(root), present)
	if err != nil {
		return nil, false, err
	}
	files := make([]WorkspaceFileSummary, 0, len(paths))
	next := 0
	for _, path := range paths {
		change := changes[path]
		size := int64(0)
		if change.Status != WorkspaceFileDeleted {
			size = sizes[next]
			next++
		}
		file := WorkspaceFileSummary{Path: path, PreviousPath: change.PreviousPath, Status: change.Status, Additions: change.Additions, Deletions: change.Deletions, Size: size, Binary: change.Status != WorkspaceFileDeleted && change.Binary}
		file.FileFingerprint = summaryFingerprint(file)
		files = append(files, file)
	}
	return files, truncated, nil
}

// commitSelectionCache is a small LRU of resolved selections. A nil cache
// caches nothing.
type commitSelectionCache struct {
	mu      sync.Mutex
	limit   int
	order   *list.List
	entries map[string]*list.Element
}

type commitSelectionEntry struct {
	key       string
	selection WorkspaceCommitSelection
}

func newCommitSelectionCache(limit int) *commitSelectionCache {
	return &commitSelectionCache{limit: limit, order: list.New(), entries: map[string]*list.Element{}}
}

func (c *commitSelectionCache) get(key string) (WorkspaceCommitSelection, bool) {
	if c == nil {
		return WorkspaceCommitSelection{}, false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	element, ok := c.entries[key]
	if !ok {
		return WorkspaceCommitSelection{}, false
	}
	c.order.MoveToFront(element)
	entry, _ := element.Value.(commitSelectionEntry)
	return entry.selection, true
}

func (c *commitSelectionCache) put(key string, selection WorkspaceCommitSelection) {
	if c == nil {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if element, ok := c.entries[key]; ok {
		element.Value = commitSelectionEntry{key: key, selection: selection}
		c.order.MoveToFront(element)
		return
	}
	c.entries[key] = c.order.PushFront(commitSelectionEntry{key: key, selection: selection})
	for c.order.Len() > c.limit {
		oldest := c.order.Back()
		entry, _ := oldest.Value.(commitSelectionEntry)
		delete(c.entries, entry.key)
		c.order.Remove(oldest)
	}
}

func (c *commitSelectionCache) len() int {
	if c == nil {
		return 0
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.order.Len()
}
