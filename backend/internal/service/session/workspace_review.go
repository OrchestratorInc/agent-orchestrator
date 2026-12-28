package session

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"math"
	"os"
	"sort"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"golang.org/x/text/unicode/norm"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
)

const (
	maxWorkspaceDiffPaths      = 100
	maxWorkspaceDiffGroupBytes = 2 * 1024 * 1024
	maxWorkspaceRevisionBytes  = 2 * 1024 * 1024
	maxWorkspaceSearchResults  = 100
	maxGitlinkDiffBytes        = 64 * 1024
	workspaceReviewTimeout     = 15 * time.Second
)

// WorkspaceDiffScope selects the two revisions used by the review APIs.
type WorkspaceDiffScope string

// Supported workspace comparison scopes.
const (
	WorkspaceDiffCombined    WorkspaceDiffScope = "combined"
	WorkspaceDiffUncommitted WorkspaceDiffScope = "uncommitted"
	WorkspaceDiffCommitted   WorkspaceDiffScope = "committed"
	WorkspaceDiffStaged      WorkspaceDiffScope = "staged"
	WorkspaceDiffUnstaged    WorkspaceDiffScope = "unstaged"
	WorkspaceDiffUntracked   WorkspaceDiffScope = "untracked"
)

// WorkspaceDiffInput requests a bounded set of patches from one comparison
// scope. A branch or pull request View, CommitSHAs, or the legacy single
// CommitSHA select commits instead, and require the committed scope.
type WorkspaceDiffInput struct {
	Scope            WorkspaceDiffScope
	Paths            []string
	ContextLines     int
	IgnoreWhitespace bool
	WorkspaceVersion string
	CommitSHA        string
	View             WorkspaceView
	CommitSHAs       []string
}

// WorkspaceDiffDeferred identifies a file intentionally omitted from a patch group.
type WorkspaceDiffDeferred struct {
	Path   string
	Reason string
}

// WorkspaceDiffGroup is one repository-local unified patch.
type WorkspaceDiffGroup struct {
	Repository    string
	Patch         string
	Truncated     bool
	IncludedPaths []string
	Deferred      []WorkspaceDiffDeferred
	Errors        []WorkspaceDiffError
}

// WorkspaceDiffError is a redacted repository-local failure.
type WorkspaceDiffError struct {
	Code    string
	Message string
}

// WorkspaceDiffs is the grouped response consumed by virtualized review surfaces.
type WorkspaceDiffs struct {
	SessionID        domain.SessionID
	WorkspaceVersion string
	Groups           []WorkspaceDiffGroup
}

// WorkspaceFileRevision is one text-capable side of a comparison.
type WorkspaceFileRevision struct {
	SessionID        domain.SessionID
	Path             string
	Side             WorkspaceFileBlobSide
	Revision         string
	WorkspaceVersion string
	MediaType        string
	Encoding         string
	Size             int64
	Exists           bool
	Binary           bool
	Truncated        bool
	Content          string
}

// WorkspaceFileSearchResult is one path match in the complete workspace tree.
type WorkspaceFileSearchResult struct {
	Path            string
	Status          WorkspaceFileStatus
	Size            int64
	Binary          bool
	FileFingerprint string
}

// WorkspaceFileSearch is a bounded, cursor-paginated path search result.
type WorkspaceFileSearch struct {
	SessionID  domain.SessionID
	Query      string
	Results    []WorkspaceFileSearchResult
	NextCursor string
	Truncated  bool
}

func normalizeWorkspaceDiffScope(scope WorkspaceDiffScope) (WorkspaceDiffScope, error) {
	if scope == "" {
		return WorkspaceDiffCombined, nil
	}
	switch scope {
	case WorkspaceDiffCombined, WorkspaceDiffUncommitted, WorkspaceDiffCommitted, WorkspaceDiffStaged, WorkspaceDiffUnstaged, WorkspaceDiffUntracked:
		return scope, nil
	default:
		return "", apierr.Invalid("INVALID_WORKSPACE_DIFF_SCOPE", "scope must be combined, uncommitted, committed, staged, unstaged, or untracked", nil)
	}
}

func summaryFingerprint(file WorkspaceFileSummary) string {
	return hashWorkspaceReviewValue(file.Path, file.PreviousPath, string(file.Status), strconv.Itoa(file.Additions), strconv.Itoa(file.Deletions), strconv.FormatInt(file.Size, 10), strconv.FormatBool(file.Binary))
}

func finalizeWorkspaceFiles(files WorkspaceFiles) WorkspaceFiles {
	for i := range files.Files {
		files.Files[i].Editable = workspaceFileEditable(files.Files[i].Size, files.Files[i].Binary, files.Files[i].Status == WorkspaceFileDeleted)
		files.Files[i].FileFingerprint = summaryFingerprint(files.Files[i])
	}
	sections := []*[]WorkspaceFileSummary{&files.Sections.Uncommitted, &files.Sections.Staged, &files.Sections.Unstaged, &files.Sections.Untracked, &files.Sections.Committed}
	for _, section := range sections {
		for i := range *section {
			(*section)[i].Editable = workspaceFileEditable((*section)[i].Size, (*section)[i].Binary, (*section)[i].Status == WorkspaceFileDeleted)
			(*section)[i].FileFingerprint = summaryFingerprint((*section)[i])
		}
	}
	for commitIndex := range files.Commits {
		for fileIndex := range files.Commits[commitIndex].Files {
			file := &files.Commits[commitIndex].Files[fileIndex]
			// A commit review is an immutable historical snapshot. Editing remains
			// available from working-tree scopes, never from a selected commit.
			file.Editable = false
			file.FileFingerprint = summaryFingerprint(*file)
		}
	}
	parts := []string{string(files.SessionID), files.CompareBaseSHA, files.CompareBaseRef, string(files.CompareMode), strconv.FormatBool(files.Truncated)}
	for _, file := range files.Files {
		if file.Status != WorkspaceFileUnmodified {
			parts = append(parts, file.FileFingerprint)
		}
	}
	for _, section := range sections {
		for _, file := range *section {
			parts = append(parts, file.FileFingerprint)
		}
	}
	files.WorkspaceVersion = hashWorkspaceReviewValue(parts...)
	return files
}

func finalizeWorkspaceManifest(manifest WorkspaceManifest) WorkspaceManifest {
	for i := range manifest.Files {
		manifest.Files[i].Editable = workspaceFileEditable(manifest.Files[i].Size, manifest.Files[i].Binary, manifest.Files[i].Status == WorkspaceFileDeleted)
		manifest.Files[i].FileFingerprint = summaryFingerprint(manifest.Files[i])
	}
	sections := []*[]WorkspaceFileSummary{&manifest.Sections.Uncommitted, &manifest.Sections.Staged, &manifest.Sections.Unstaged, &manifest.Sections.Untracked, &manifest.Sections.Committed}
	for _, section := range sections {
		for i := range *section {
			(*section)[i].Editable = workspaceFileEditable((*section)[i].Size, (*section)[i].Binary, (*section)[i].Status == WorkspaceFileDeleted)
			(*section)[i].FileFingerprint = summaryFingerprint((*section)[i])
		}
	}
	parts := []string{string(manifest.SessionID), manifest.CompareBaseSHA, manifest.CompareBaseRef, string(manifest.CompareMode), strconv.FormatBool(manifest.Truncated)}
	for _, file := range manifest.Files {
		parts = append(parts, file.FileFingerprint)
	}
	for _, section := range sections {
		for _, file := range *section {
			parts = append(parts, file.FileFingerprint)
		}
	}
	manifest.WorkspaceVersion = hashWorkspaceReviewValue(parts...)
	return manifest
}

func finalizeWorkspaceFileDetail(detail WorkspaceFileDetail) WorkspaceFileDetail {
	detail.Editable = workspaceFileEditable(detail.Size, detail.Binary, detail.Deleted) && !detail.ContentTruncated
	detail.FileFingerprint = hashWorkspaceReviewValue(detail.Path, detail.PreviousPath, string(detail.Status), detail.Content, detail.Diff, strconv.FormatInt(detail.Size, 10), strconv.FormatBool(detail.Binary), strconv.FormatBool(detail.Deleted))
	// Binary bytes are omitted from the detail, so track same-size file rewrites by mtime.
	if detail.Binary && !detail.fileModTime.IsZero() {
		detail.FileFingerprint = hashWorkspaceReviewValue(detail.FileFingerprint, strconv.FormatInt(detail.fileModTime.UnixNano(), 10))
	}
	detail.WorkspaceVersion = hashWorkspaceReviewValue(string(detail.SessionID), detail.CompareBaseSHA, detail.CompareBaseRef, detail.FileFingerprint)
	return detail
}

func hashWorkspaceReviewValue(parts ...string) string {
	h := sha256.New()
	for _, part := range parts {
		_, _ = io.WriteString(h, strconv.Itoa(len(part)))
		_, _ = io.WriteString(h, ":")
		_, _ = io.WriteString(h, part)
	}
	return hex.EncodeToString(h.Sum(nil))
}

type workspaceDiffTargetGroup struct {
	root    string
	prefix  string
	base    string
	targets []workspaceFileTarget
}

// GetWorkspaceDiffs returns one bounded unified patch per repository. The
// response deliberately remains renderer-agnostic.
func (s *Service) GetWorkspaceDiffs(ctx context.Context, id domain.SessionID, input WorkspaceDiffInput) (WorkspaceDiffs, error) {
	ctx, cancel := context.WithTimeout(ctx, workspaceReviewTimeout)
	defer cancel()
	scope, err := normalizeWorkspaceDiffScope(input.Scope)
	if err != nil {
		return WorkspaceDiffs{}, err
	}
	if len(input.Paths) == 0 {
		return WorkspaceDiffs{}, apierr.Invalid("WORKSPACE_DIFF_PATHS_REQUIRED", "at least one path is required", nil)
	}
	if len(input.Paths) > maxWorkspaceDiffPaths {
		return WorkspaceDiffs{}, apierr.Invalid("WORKSPACE_DIFF_TOO_MANY_PATHS", "too many paths requested", map[string]any{"limit": maxWorkspaceDiffPaths})
	}
	if input.ContextLines < 0 || input.ContextLines > 20 {
		return WorkspaceDiffs{}, apierr.Invalid("INVALID_WORKSPACE_DIFF_CONTEXT", "contextLines must be between 0 and 20", nil)
	}
	if !input.View.checkedOut() || strings.TrimSpace(input.CommitSHA) != "" || len(input.CommitSHAs) > 0 {
		shas, err := selectionCommitSHAs(input.CommitSHA, input.CommitSHAs)
		if err != nil {
			return WorkspaceDiffs{}, err
		}
		if scope != WorkspaceDiffCommitted {
			return WorkspaceDiffs{}, commitScopeRequired()
		}
		return s.getSelectionDiffs(ctx, id, input, shas)
	}
	current, err := s.workspaceDiffManifest(ctx, id, input.WorkspaceVersion)
	if err != nil {
		return WorkspaceDiffs{}, err
	}
	if input.WorkspaceVersion != "" && input.WorkspaceVersion != current.WorkspaceVersion {
		return WorkspaceDiffs{}, apierr.Conflict("WORKSPACE_SNAPSHOT_STALE", "Workspace changed while the diff was loading", map[string]any{"workspaceVersion": current.WorkspaceVersion})
	}

	groupsByKey := map[string]*workspaceDiffTargetGroup{}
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
		target, err := s.resolveWorkspaceFileTarget(ctx, id, clean)
		if err != nil {
			return WorkspaceDiffs{}, err
		}
		key := target.root + "\x00" + target.prefix + "\x00" + target.compare.gitBase()
		group := groupsByKey[key]
		if group == nil {
			group = &workspaceDiffTargetGroup{root: target.root, prefix: target.prefix, base: target.compare.gitBase()}
			groupsByKey[key] = group
		}
		group.targets = append(group.targets, target)
	}

	keys := make([]string, 0, len(groupsByKey))
	for key := range groupsByKey {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	result := WorkspaceDiffs{SessionID: id, WorkspaceVersion: current.WorkspaceVersion, Groups: make([]WorkspaceDiffGroup, 0, len(keys))}
	for _, key := range keys {
		group, err := workspaceDiffGroup(ctx, groupsByKey[key], scope, input.ContextLines, input.IgnoreWhitespace)
		if err != nil {
			group.Repository = groupsByKey[key].prefix
			group.Errors = []WorkspaceDiffError{{Code: "WORKSPACE_DIFF_FAILED", Message: "Unable to load this repository's diff"}}
		}
		result.Groups = append(result.Groups, group)
	}
	return result, nil
}

func workspaceDiffGroup(ctx context.Context, targetGroup *workspaceDiffTargetGroup, scope WorkspaceDiffScope, contextLines int, ignoreWhitespace bool) (WorkspaceDiffGroup, error) {
	group := WorkspaceDiffGroup{Repository: targetGroup.prefix}
	for _, target := range targetGroup.targets {
		group.IncludedPaths = append(group.IncludedPaths, joinWorkspaceRelative(target.prefix, target.rel))
	}
	sort.Strings(group.IncludedPaths)

	if targetGroup.targets[0].scratch || scope == WorkspaceDiffUntracked {
		var patch strings.Builder
		for _, target := range targetGroup.targets {
			if err := appendSyntheticAddedPatch(&group, &patch, target); err != nil {
				return WorkspaceDiffGroup{}, err
			}
		}
		group.Patch, group.Truncated = truncateUTF8(patch.String(), maxWorkspaceDiffGroupBytes)
		return group, nil
	}

	// git diff never reports an untracked file, so the scopes that end at the
	// worktree have to synthesize its added-file patch the same way
	// GetWorkspaceFile already does. Without this the path returns a successful
	// but patchless group and the review pane has no diff to render for it.
	var untrackedPatch strings.Builder
	tracked := make([]workspaceFileTarget, 0, len(targetGroup.targets))
	for _, target := range targetGroup.targets {
		if !untrackedWorkingTarget(target, scope) {
			tracked = append(tracked, target)
			continue
		}
		if err := appendSyntheticAddedPatch(&group, &untrackedPatch, target); err != nil {
			return WorkspaceDiffGroup{}, err
		}
	}
	if len(tracked) == 0 {
		group.Patch, group.Truncated = truncateUTF8(untrackedPatch.String(), maxWorkspaceDiffGroupBytes)
		return group, nil
	}

	args := []string{"diff", "--no-ext-diff", "--no-textconv", "--find-renames", fmt.Sprintf("--unified=%d", contextLines)}
	if ignoreWhitespace {
		args = append(args, "--ignore-all-space")
	}
	switch scope {
	case WorkspaceDiffStaged:
		args = append(args, "--cached")
	case WorkspaceDiffUnstaged:
	case WorkspaceDiffUncommitted:
		args = append(args, headRevOrEmptyTree(ctx, targetGroup.root))
	case WorkspaceDiffCommitted:
		args = append(args, targetGroup.base, "HEAD")
	default:
		args = append(args, targetGroup.base)
	}
	args = append(args, "--")
	paths := map[string]struct{}{}
	for _, target := range tracked {
		paths[target.rel] = struct{}{}
		if previous := target.changes.previous[target.rel]; previous != "" {
			paths[previous] = struct{}{}
		}
	}
	orderedPaths := make([]string, 0, len(paths))
	for rel := range paths {
		orderedPaths = append(orderedPaths, rel)
	}
	sort.Strings(orderedPaths)
	args = append(args, orderedPaths...)
	out, truncated, err := gitWorkspaceOutputCapped(ctx, targetGroup.root, maxWorkspaceDiffGroupBytes, args...)
	if err != nil {
		return WorkspaceDiffGroup{}, err
	}
	// git's own output stays first so the group cap still drops synthesized
	// untracked content before anything git already reported.
	group.Patch, group.Truncated = truncateUTF8(out+untrackedPatch.String(), maxWorkspaceDiffGroupBytes)
	group.Truncated = group.Truncated || truncated
	return group, nil
}

// untrackedWorkingTarget reports whether target is a working-tree file git's
// diff machinery cannot see for this scope. The combined, uncommitted, and
// unstaged scopes end at the worktree, where an untracked file is a genuine
// addition (git status lists it beside unstaged changes); the staged and
// committed scopes have no untracked side by definition.
func untrackedWorkingTarget(target workspaceFileTarget, scope WorkspaceDiffScope) bool {
	if scope != WorkspaceDiffCombined && scope != WorkspaceDiffUncommitted && scope != WorkspaceDiffUnstaged {
		return false
	}
	_, ok := target.changes.untracked[target.rel]
	return ok
}

// appendSyntheticAddedPatch writes target's working-tree content to patch as an
// added-file diff, or records on group why it was left out instead.
func appendSyntheticAddedPatch(group *WorkspaceDiffGroup, patch *strings.Builder, target workspaceFileTarget) error {
	file, info, err := confinedWorkspaceFile(target.root, target.rel)
	if err != nil {
		return err
	}
	displayPath := joinWorkspaceRelative(target.prefix, target.rel)
	if info.Size() > maxWorkspaceRevisionBytes {
		group.Deferred = append(group.Deferred, WorkspaceDiffDeferred{Path: displayPath, Reason: "oversized"})
		return nil
	}
	content, binary, _, err := readWorkspaceTextFile(file, maxWorkspaceRevisionBytes)
	if err != nil {
		return err
	}
	if binary {
		group.Deferred = append(group.Deferred, WorkspaceDiffDeferred{Path: displayPath, Reason: "binary"})
		return nil
	}
	patch.WriteString(syntheticAddedFileDiff(target.rel, content))
	return nil
}

// GetWorkspaceFileRevision returns a comparison side for diff expansion and
// complete-file viewing. Missing sides are represented explicitly.
func (s *Service) GetWorkspaceFileRevision(ctx context.Context, id domain.SessionID, rawPath string, scope WorkspaceDiffScope, side WorkspaceFileBlobSide, workspaceVersion, expectedRevision string) (WorkspaceFileRevision, error) {
	ctx, cancel := context.WithTimeout(ctx, workspaceReviewTimeout)
	defer cancel()
	resolvedScope, err := normalizeWorkspaceDiffScope(scope)
	if err != nil {
		return WorkspaceFileRevision{}, err
	}
	if side != WorkspaceBlobBefore && side != WorkspaceBlobAfter {
		return WorkspaceFileRevision{}, apierr.Invalid("INVALID_WORKSPACE_REVISION_SIDE", "side must be before or after", nil)
	}
	// Unversioned live text reads are independent of Git comparison metadata.
	// Snapshot-fenced and historical reads retain the complete validation path.
	fastWorktree := side == WorkspaceBlobAfter && workspaceVersion == "" && (resolvedScope == WorkspaceDiffCombined || resolvedScope == WorkspaceDiffUncommitted || resolvedScope == WorkspaceDiffUnstaged || resolvedScope == WorkspaceDiffUntracked)
	target, err := s.resolveWorkspaceFileTargetWithCompare(ctx, id, rawPath, !fastWorktree)
	if err != nil {
		return WorkspaceFileRevision{}, err
	}
	var current WorkspaceManifest
	if !fastWorktree {
		current, err = s.workspaceDiffManifest(ctx, id, workspaceVersion)
		if err != nil {
			return WorkspaceFileRevision{}, err
		}
	}
	if workspaceVersion != "" && workspaceVersion != current.WorkspaceVersion {
		return WorkspaceFileRevision{}, apierr.Conflict("WORKSPACE_SNAPSHOT_STALE", "Workspace changed while the file revision was loading", map[string]any{"workspaceVersion": current.WorkspaceVersion})
	}
	result := WorkspaceFileRevision{SessionID: id, Path: joinWorkspaceRelative(target.prefix, target.rel), Side: side, WorkspaceVersion: current.WorkspaceVersion, Encoding: "utf-8"}
	var data []byte
	var size int64
	var exists, truncated bool
	if fastWorktree {
		data, size, exists, truncated, err = readWorktreeRevision(ctx, target.root, target.rel)
	} else {
		data, size, exists, truncated, err = workspaceRevisionBytes(ctx, target, resolvedScope, side)
	}
	if err != nil {
		return WorkspaceFileRevision{}, err
	}
	return completeWorkspaceFileRevision(result, data, size, exists, truncated, expectedRevision)
}

// completeWorkspaceFileRevision fills result from one read side, fenced by
// expectedRevision.
func completeWorkspaceFileRevision(result WorkspaceFileRevision, data []byte, size int64, exists, truncated bool, expectedRevision string) (WorkspaceFileRevision, error) {
	result.Size = size
	result.Exists = exists
	result.Truncated = truncated
	if !exists || truncated {
		return result, nil
	}
	result.Revision = hashWorkspaceReviewValue(string(data))
	if expectedRevision != "" && expectedRevision != result.Revision {
		return WorkspaceFileRevision{}, apierr.Conflict("WORKSPACE_REVISION_STALE", "File changed while it was being loaded", map[string]any{"revision": result.Revision})
	}
	result.MediaType = "text/plain"
	result.Binary = isBinary(data) || !utf8.Valid(data)
	if !result.Binary {
		result.Content = string(data)
	}
	return result, nil
}

func workspaceRevisionBytes(ctx context.Context, target workspaceFileTarget, scope WorkspaceDiffScope, side WorkspaceFileBlobSide) ([]byte, int64, bool, bool, error) {
	if target.scratch {
		if side == WorkspaceBlobBefore {
			return nil, 0, false, false, nil
		}
		return readWorktreeRevision(ctx, target.root, target.rel)
	}
	status, previous, err := scopedWorkspaceFileStatus(ctx, target, scope)
	if err != nil {
		return nil, 0, false, false, err
	}
	beforePath := target.rel
	if previous != "" {
		beforePath = previous
	}
	if side == WorkspaceBlobBefore && status == WorkspaceFileAdded {
		return nil, 0, false, false, nil
	}
	if side == WorkspaceBlobAfter && status == WorkspaceFileDeleted {
		return nil, 0, false, false, nil
	}

	var spec string
	switch scope {
	case WorkspaceDiffStaged:
		if side == WorkspaceBlobBefore {
			spec = "HEAD:" + beforePath
		} else {
			spec = ":" + target.rel
		}
	case WorkspaceDiffUnstaged:
		if side == WorkspaceBlobBefore {
			spec = ":" + beforePath
		} else {
			return readWorktreeRevision(ctx, target.root, target.rel)
		}
	case WorkspaceDiffUncommitted:
		if side == WorkspaceBlobBefore {
			spec = "HEAD:" + beforePath
		} else {
			return readWorktreeRevision(ctx, target.root, target.rel)
		}
	case WorkspaceDiffCommitted:
		if side == WorkspaceBlobBefore {
			spec = target.compare.gitBase() + ":" + beforePath
		} else {
			spec = "HEAD:" + target.rel
		}
	case WorkspaceDiffUntracked:
		if side == WorkspaceBlobBefore {
			return nil, 0, false, false, nil
		}
		return readWorktreeRevision(ctx, target.root, target.rel)
	default:
		if side == WorkspaceBlobBefore {
			spec = target.compare.gitBase() + ":" + beforePath
		} else {
			return readWorktreeRevision(ctx, target.root, target.rel)
		}
	}
	return readGitRevision(ctx, target.root, spec)
}

func scopedWorkspaceFileStatus(ctx context.Context, target workspaceFileTarget, scope WorkspaceDiffScope) (WorkspaceFileStatus, string, error) {
	if scope == WorkspaceDiffCombined {
		status := target.changes.statuses[target.rel]
		if status == "" {
			status = WorkspaceFileUnmodified
		}
		return status, target.changes.previous[target.rel], nil
	}
	if scope == WorkspaceDiffUntracked {
		if _, ok := target.changes.untracked[target.rel]; ok {
			return WorkspaceFileAdded, "", nil
		}
		return WorkspaceFileUnmodified, "", nil
	}
	if untrackedWorkingTarget(target, scope) {
		return WorkspaceFileAdded, "", nil
	}
	var args []string
	switch scope {
	case WorkspaceDiffStaged:
		args = []string{"--cached"}
	case WorkspaceDiffUnstaged:
		args = nil
	case WorkspaceDiffUncommitted:
		args = []string{headRevOrEmptyTree(ctx, target.root)}
	case WorkspaceDiffCommitted:
		args = []string{target.compare.gitBase(), "HEAD"}
	}
	statuses, previous, err := workspaceDiffNameStatus(ctx, target.root, args...)
	if err != nil {
		return "", "", err
	}
	status := statuses[target.rel]
	if status == "" {
		status = WorkspaceFileUnmodified
	}
	return status, previous[target.rel], nil
}

func readWorktreeRevision(ctx context.Context, root, rel string) ([]byte, int64, bool, bool, error) {
	file, info, err := confinedWorkspaceFile(root, rel)
	if err != nil {
		var apiError *apierr.Error
		if errors.As(err, &apiError) && apiError.Code == "WORKSPACE_FILE_NOT_FOUND" {
			return nil, 0, false, false, nil
		}
		if errors.As(err, &apiError) && apiError.Code == "WORKSPACE_PATH_IS_DIRECTORY" {
			data, ok, linkErr := worktreeGitlinkRevision(ctx, root, rel)
			if ok {
				return data, int64(len(data)), true, false, nil
			}
			if linkErr != nil {
				return nil, 0, false, false, linkErr
			}
		}
		return nil, 0, false, false, err
	}
	if info.Size() > maxWorkspaceRevisionBytes {
		return nil, info.Size(), true, true, nil
	}
	handle, err := os.Open(file)
	if err != nil {
		return nil, 0, false, false, apierr.NotFound("WORKSPACE_FILE_NOT_FOUND", "Workspace file not found")
	}
	defer func() { _ = handle.Close() }()
	data, err := io.ReadAll(io.LimitReader(handle, maxWorkspaceRevisionBytes+1))
	if err != nil {
		return nil, 0, false, false, err
	}
	return data, int64(len(data)), true, len(data) > maxWorkspaceRevisionBytes, nil
}

func readGitRevision(ctx context.Context, root, spec string) ([]byte, int64, bool, bool, error) {
	absent := func(err error) ([]byte, int64, bool, bool, error) {
		if retryableGitRead(err) {
			return nil, 0, false, false, err
		}
		return nil, 0, false, false, nil
	}
	entry, found, err := readGitEntry(ctx, root, spec)
	if err != nil || !found {
		return absent(err)
	}
	if entry.kind == "commit" {
		data := []byte("Subproject commit " + entry.object + "\n")
		return data, int64(len(data)), true, false, nil
	}
	if entry.kind != "blob" {
		return absent(nil)
	}
	if entry.size == "" {
		if entry.size, err = gitWorkspaceOutput(ctx, root, "cat-file", "-s", entry.object); err != nil {
			return absent(err)
		}
	}
	size, err := strconv.ParseInt(strings.TrimSpace(entry.size), 10, 64)
	if err != nil {
		return nil, 0, false, false, errors.Errorf("parse workspace revision size: %w", err)
	}
	if size > maxWorkspaceRevisionBytes {
		return nil, size, true, true, nil
	}
	out, err := gitWorkspaceOutput(ctx, root, "cat-file", "blob", entry.object)
	if err != nil {
		return absent(err)
	}
	return []byte(out), size, true, false, nil
}

// workspaceSearchKey canonicalizes before lowercasing (which can treat
// equivalent spellings differently) and recomposes any combining sequences
// produced by lowercasing. The key is only used for comparison, never as a path.
func workspaceSearchKey(value string) string {
	return norm.NFC.String(strings.ToLower(norm.NFC.String(value)))
}

// gitEntry is a tree or index entry; the index does not record a size.
type gitEntry struct{ kind, object, size string }

// readGitEntry finds the entry at exactly spec's path, never one below it.
func readGitEntry(ctx context.Context, root, spec string) (gitEntry, bool, error) {
	rev, path, _ := strings.Cut(spec, ":")
	if path == "" {
		return gitEntry{}, false, nil
	}
	args := []string{"--literal-pathspecs", "ls-tree", "-l", "-z", "--full-tree", rev, "--", path}
	if rev == "" {
		args = []string{"--literal-pathspecs", "ls-files", "-s", "-z", "--full-name", "--", path}
	}
	out, err := gitWorkspaceOutput(ctx, root, args...)
	if err != nil {
		return gitEntry{}, false, err
	}
	meta, name, _ := strings.Cut(strings.TrimSuffix(out, "\x00"), "\t")
	fields := strings.Fields(meta)
	switch {
	case name != path:
		return gitEntry{}, false, nil
	case rev != "" && len(fields) == 4:
		return gitEntry{kind: fields[1], object: fields[2], size: fields[3]}, true, nil
	case rev == "" && len(fields) == 3 && fields[2] == "0":
		kind := "blob"
		if fields[0] == "160000" {
			kind = "commit"
		}
		return gitEntry{kind: kind, object: fields[1]}, true, nil
	default:
		return gitEntry{}, false, nil
	}
}

// worktreeGitlinkRevision is the pointer git diff prints for a submodule's working tree.
func worktreeGitlinkRevision(ctx context.Context, root, rel string) ([]byte, bool, error) {
	entry, found, err := readGitEntry(ctx, root, ":"+rel)
	if !found || entry.kind != "commit" {
		if retryableGitRead(err) {
			return nil, false, err
		}
		return nil, false, nil
	}
	emptyTree, err := workspaceEmptyTree(ctx, root)
	if err != nil {
		return nil, false, err
	}
	// Against the empty tree the pointer always prints, even if the index changes meanwhile.
	out, _, err := gitWorkspaceOutputCapped(ctx, root, maxGitlinkDiffBytes, "--literal-pathspecs", "diff", "--raw", "--patch", "-z", "--no-ext-diff", "--no-textconv", "--no-color", "--submodule=short", "--ignore-submodules=untracked", emptyTree, "--", rel)
	if err != nil {
		return nil, false, err
	}
	record, rest, _ := strings.Cut(out, "\x00")
	path, patch, _ := strings.Cut(rest, "\x00")
	if !strings.HasPrefix(record, ":000000 160000 ") || path != rel {
		return nil, false, nil
	}
	for _, line := range strings.Split(patch, "\n") {
		if strings.HasPrefix(line, "+Subproject commit ") {
			return []byte(line[1:] + "\n"), true, nil
		}
	}
	return nil, false, nil
}

// retryableGitRead reports a Git failure that says nothing about the path.
func retryableGitRead(err error) bool {
	var apiError *apierr.Error
	return errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) ||
		(errors.As(err, &apiError) && apiError.Code == "WORKSPACE_GIT_BUSY")
}

// SearchWorkspaceFiles performs a bounded case-insensitive path search over
// AO's existing confined all-files read model.
func (s *Service) SearchWorkspaceFiles(ctx context.Context, id domain.SessionID, query, cursor string, limit int) (WorkspaceFileSearch, error) {
	query = strings.TrimSpace(query)
	if query == "" {
		return WorkspaceFileSearch{}, apierr.Invalid("WORKSPACE_SEARCH_QUERY_REQUIRED", "query is required", nil)
	}
	if limit <= 0 {
		limit = 50
	}
	if limit > maxWorkspaceSearchResults {
		limit = maxWorkspaceSearchResults
	}
	offset := 0
	if cursor != "" {
		parsed, err := strconv.Atoi(cursor)
		if err != nil || parsed < 0 {
			return WorkspaceFileSearch{}, apierr.Invalid("INVALID_WORKSPACE_SEARCH_CURSOR", "cursor is invalid", nil)
		}
		offset = parsed
	}
	rec, sources, scratch, err := s.workspacePathSources(ctx, id)
	if err != nil {
		return WorkspaceFileSearch{}, err
	}
	needle := workspaceSearchKey(query)
	matchesPath := func(path string) bool {
		return strings.Contains(workspaceSearchKey(path), needle)
	}
	var matches []string
	var truncated bool
	var scratchFiles map[string]WorkspaceFileSummary
	if scratch {
		files, scratchTruncated, err := scratchWorkspaceFiles(ctx, rec.Metadata.WorkspacePath)
		if err != nil {
			return WorkspaceFileSearch{}, err
		}
		scratchFiles = make(map[string]WorkspaceFileSummary, len(files))
		for _, file := range finalizeWorkspaceFiles(WorkspaceFiles{Files: files}).Files {
			if matchesPath(file.Path) {
				scratchFiles[file.Path] = file
				matches = append(matches, file.Path)
			}
		}
		truncated = scratchTruncated
	} else if matches, truncated, err = s.workspaceSourcePaths(ctx, id, sources, math.MaxInt, true, matchesPath); err != nil {
		return WorkspaceFileSearch{}, err
	}
	if offset > len(matches) {
		offset = len(matches)
	}
	end := offset + limit
	if end > len(matches) {
		end = len(matches)
	}
	results := make([]WorkspaceFileSearchResult, 0, end-offset)
	for _, path := range matches[offset:end] {
		file, ok := scratchFiles[path]
		if !ok {
			if file, err = s.workspaceSourceFileSummary(ctx, id, sources, path); err != nil {
				return WorkspaceFileSearch{}, err
			}
		}
		results = append(results, WorkspaceFileSearchResult{Path: file.Path, Status: file.Status, Size: file.Size, Binary: file.Binary, FileFingerprint: file.FileFingerprint})
	}
	result := WorkspaceFileSearch{SessionID: id, Query: query, Results: results, Truncated: truncated}
	if end < len(matches) {
		result.NextCursor = strconv.Itoa(end)
	}
	return result, nil
}
