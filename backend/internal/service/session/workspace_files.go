package session

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"runtime"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"golang.org/x/sync/errgroup"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/hookutil"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/observe/sentryobs"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	aoprocess "github.com/aoagents/agent-orchestrator/backend/internal/process"
)

const (
	maxWorkspaceFiles     = 5000
	maxWorkspaceFileBytes = 256 * 1024
	maxWorkspaceDiffBytes = 512 * 1024
	// AO's agent adapters write this marker into self-ignoring .gitignore
	// files beside their workspace-local control files. Scratch workspaces have
	// no Git index to hide that infrastructure from the review surfaces, so the
	// filesystem readers honor the same ownership marker directly.
	aoManagedGitignoreSentinel = hookutil.GitignoreSentinel
	// Copilot profiles are ignored through .git/info/exclude in project
	// worktrees, but standalone workspaces have no Git metadata. The profile
	// carries its own ownership marker so scratch readers can hide it directly.
	aoManagedCopilotProfileSentinel = hookutil.CopilotAgentProfileSentinel
	// maxWorkspaceImageBytes caps a single image revision streamed to the diff
	// viewer. Anything larger is refused rather than buffered.
	maxWorkspaceImageBytes = 16 * 1024 * 1024
	// maxCommitLogCommits caps a Commits menu to its newest commits. GitHub's
	// pull request commits API stops at the same 250.
	maxCommitLogCommits = 250
	// maxCommitLogBytes caps each of a Commits menu's two git log passes, so a
	// huge commit cannot become an unbounded in-memory buffer.
	maxCommitLogBytes = 2 * 1024 * 1024
)

// WorkspaceFileStatus describes a session-worktree file relative to its compare base.
type WorkspaceFileStatus string

// Workspace file status values reported by the session workspace browser.
const (
	WorkspaceFileUnmodified WorkspaceFileStatus = "unmodified"
	WorkspaceFileModified   WorkspaceFileStatus = "modified"
	WorkspaceFileAdded      WorkspaceFileStatus = "added"
	WorkspaceFileDeleted    WorkspaceFileStatus = "deleted"
	WorkspaceFileRenamed    WorkspaceFileStatus = "renamed"
)

// WorkspaceCompareMode describes the Git revision used for workspace diffs.
type WorkspaceCompareMode string

const (
	// WorkspaceCompareBase means diffs are against the session's recorded base.
	WorkspaceCompareBase WorkspaceCompareMode = "base"
	// WorkspaceCompareHeadFallback means AO could not resolve a base and used the
	// previous HEAD-only behavior.
	WorkspaceCompareHeadFallback WorkspaceCompareMode = "head_fallback"
)

// WorkspaceFiles is the read model for the session workspace file browser.
type WorkspaceFiles struct {
	SessionID        domain.SessionID
	WorkspaceVersion string
	CompareBaseSHA   string
	CompareBaseRef   string
	CompareMode      WorkspaceCompareMode
	Files            []WorkspaceFileSummary
	Truncated        bool
	// Sections splits the same working tree into git-state groups (staged,
	// unstaged, untracked, committed-since-base), independent of the
	// base..worktree Files list above. Only populated for single-repo
	// sessions; workspace-project (multi-repo) and scratch sessions fill only
	// Uncommitted.
	Sections WorkspaceFileSections
	// Commits are the commits between the compare base and HEAD, newest first.
	Commits []CommitSummary
	// CommitsTruncated means older commits were left out of Commits.
	CommitsTruncated bool
	// Summary aggregates Files (excluding unmodified entries) into totals for
	// the panel header.
	Summary WorkspaceSummary
	// Degraded means the primary file list was returned but optional Git state
	// enrichment could not be collected. Callers should keep the file list and
	// offer a retry for sections/commit metadata.
	Degraded     bool
	DegradedCode string
	// Ahead and Behind are commit counts against the branch's upstream (or
	// origin/<branch> when no upstream is configured). Nil when neither can
	// be resolved — that means "no push/pull data," not an error.
	Ahead  *int
	Behind *int
}

// WorkspaceFileSections groups the session worktree's changed files by git
// state: uncommitted (worktree vs HEAD, untracked files included), staged
// (index vs HEAD), unstaged (worktree vs index), untracked, and committed
// (HEAD vs the compare base). A partially staged file can appear in both
// Staged and Unstaged, but only once in Uncommitted.
type WorkspaceFileSections struct {
	Uncommitted []WorkspaceFileSummary
	Staged      []WorkspaceFileSummary
	Unstaged    []WorkspaceFileSummary
	Untracked   []WorkspaceFileSummary
	Committed   []WorkspaceFileSummary
}

// WorkspaceFileSection identifies which of WorkspaceFileSections a
// GetWorkspaceFile request's diff should be scoped to. A partially staged
// file has independent staged and unstaged diffs, so the caller must say
// which one it opened.
type WorkspaceFileSection string

// Git-state sections a workspace file row can belong to.
const (
	WorkspaceFileSectionUncommitted WorkspaceFileSection = "uncommitted"
	WorkspaceFileSectionStaged      WorkspaceFileSection = "staged"
	WorkspaceFileSectionUnstaged    WorkspaceFileSection = "unstaged"
	WorkspaceFileSectionUntracked   WorkspaceFileSection = "untracked"
	WorkspaceFileSectionCommitted   WorkspaceFileSection = "committed"
)

// CommitSummary is one commit between the compare base and HEAD.
type CommitSummary struct {
	SHA       string
	Subject   string
	Author    string
	Timestamp time.Time
	Files     []WorkspaceFileSummary
}

// WorkspaceSummary aggregates the base..worktree diff into totals.
type WorkspaceSummary struct {
	Files     int
	Additions int
	Deletions int
}

// WorkspaceManifest is the latency-sensitive workspace review read model.
// Unlike WorkspaceFiles it contains only changed files and omits complete
// repository inventory and commit-history enrichment. WorkspaceVersion is
// deliberately identical to the compatible WorkspaceFiles snapshot so the
// existing detail, revision, and batch-diff endpoints can fence requests
// against either read model during migration.
type WorkspaceManifest struct {
	SessionID        domain.SessionID
	WorkspaceVersion string
	CompareBaseSHA   string
	CompareBaseRef   string
	CompareMode      WorkspaceCompareMode
	Files            []WorkspaceFileSummary
	Sections         WorkspaceFileSections
	Summary          WorkspaceSummary
	Truncated        bool
	Stale            bool
	Refreshing       bool
	Degraded         bool
	DegradedCode     string
}

// WorkspaceHistory is the non-critical commit metadata loaded after the
// latency-sensitive manifest. It deliberately avoids enumerating every file
// in the repository.
type WorkspaceHistory struct {
	SessionID domain.SessionID
	// View describes whose history this is: the checked-out worktree, another
	// local branch, or a pull request that is not checked out.
	View             WorkspaceViewInfo
	Commits          []CommitSummary
	CommitsTruncated bool
	// RangeSummary totals the view's whole range (All commits). Only branch and
	// pull request views fill it; the checked-out view sums its committed
	// section instead.
	RangeSummary *WorkspaceSummary
	// Ahead and Behind are only filled for the checked-out view.
	Ahead  *int
	Behind *int
}

// WorkspaceFileSummary is one file row in the session workspace browser.
type WorkspaceFileSummary struct {
	Path            string
	PreviousPath    string
	Status          WorkspaceFileStatus
	Additions       int
	Deletions       int
	Size            int64
	Binary          bool
	Editable        bool
	FileFingerprint string
}

// WorkspaceFileDetail is the selected file's current content and diff.
type WorkspaceFileDetail struct {
	SessionID          domain.SessionID
	Path               string
	PreviousPath       string
	Status             WorkspaceFileStatus
	Additions          int
	Deletions          int
	Size               int64
	Binary             bool
	Deleted            bool
	Editable           bool
	ImageMediaType     string
	Content            string
	ContentTruncated   bool
	Diff               string
	DiffTruncated      bool
	WorkspaceTruncated bool
	CompareBaseSHA     string
	CompareBaseRef     string
	CompareMode        WorkspaceCompareMode
	WorkspaceVersion   string
	FileFingerprint    string
	Historical         bool
	fileModTime        time.Time
}

// UpdateWorkspaceFileInput replaces one existing text file. The fingerprint is
// required so a UI edit cannot silently overwrite a newer agent-authored copy.
type UpdateWorkspaceFileInput struct {
	Path                    string
	Content                 string
	ExpectedFileFingerprint string
}

// WorkspaceWatchPaths returns every worktree that contributes files to a
// session workspace read model. Workspace projects include child repositories
// that are deliberately ignored by the parent Git repository.
func (s *Service) WorkspaceWatchPaths(ctx context.Context, id domain.SessionID) ([]string, error) {
	rec, err := s.sessionWorkspaceRecord(ctx, id)
	if err != nil {
		return nil, err
	}
	paths := []string{rec.Metadata.WorkspacePath}
	seen := map[string]struct{}{filepath.Clean(rec.Metadata.WorkspacePath): {}}
	rows, err := s.store.ListSessionWorktrees(ctx, id)
	if err != nil {
		return nil, errors.Errorf("list workspace project rows: %w", err)
	}
	for _, row := range rows {
		workspacePath := strings.TrimSpace(row.WorktreePath)
		if workspacePath == "" {
			continue
		}
		workspacePath = filepath.Clean(workspacePath)
		if _, ok := seen[workspacePath]; ok {
			continue
		}
		info, statErr := os.Stat(workspacePath)
		if statErr != nil || !info.IsDir() {
			continue
		}
		seen[workspacePath] = struct{}{}
		paths = append(paths, workspacePath)
	}
	return paths, nil
}

// InvalidateWorkspaceCache purges cached compare-base and git-status data for
// a session when the workspace SSE filesystem watcher observes a change.
// Callers sharing an in-flight load may still receive its uncached snapshot;
// the first request after that load completes recomputes the data.
func (s *Service) InvalidateWorkspaceCache(id domain.SessionID) {
	s.workspaceCache.invalidateSession(id)
	if s.workspaceManifests.markStale(id) {
		s.refreshWorkspaceManifestInBackground(id)
	}
}

// ListWorkspaceFiles returns all tracked and untracked, non-ignored files in a
// session worktree, annotated with their current git status against the
// session's recorded base when available.
func (s *Service) ListWorkspaceFiles(ctx context.Context, id domain.SessionID) (WorkspaceFiles, error) {
	rec, err := s.sessionWorkspaceRecord(ctx, id)
	if err != nil {
		return WorkspaceFiles{}, err
	}
	project, projectOK, err := s.sessionProject(ctx, rec)
	if err != nil {
		return WorkspaceFiles{}, err
	}
	projectKind := domain.ProjectKindSingleRepo
	if isStandaloneScratchWorkspace(rec) {
		projectKind = domain.ProjectKindScratch
	}
	if projectOK {
		projectKind = project.Kind.WithDefault()
	}
	if projectKind == domain.ProjectKindScratch {
		files, truncated, err := scratchWorkspaceFiles(rec.Metadata.WorkspacePath)
		if err != nil {
			return WorkspaceFiles{}, err
		}
		// Every scratch file is uncommitted: there is no Git history to compare.
		return finalizeWorkspaceFiles(WorkspaceFiles{SessionID: id, Files: files, Sections: WorkspaceFileSections{Uncommitted: slices.Clone(files)}, Truncated: truncated}), nil
	}
	if projectKind == domain.ProjectKindWorkspace {
		result, err := s.listWorkspaceProjectFiles(ctx, rec, project)
		if err != nil {
			return WorkspaceFiles{}, err
		}
		return finalizeWorkspaceFiles(result), nil
	}
	prs, err := s.workspaceComparePRs(ctx, rec.ID)
	if err != nil {
		return WorkspaceFiles{}, err
	}
	resolve := func(rctx context.Context) workspaceCompareTarget {
		return resolveWorkspaceCompare(rctx, rec.Metadata.WorkspacePath, rec.Metadata.DiffBaseSHA, rec.Metadata.DiffBaseRef, defaultBranchForProject(project, projectOK), prs)
	}
	files, truncated, compare, err := s.workspaceFileSummariesCached(ctx, id, rec.Metadata.WorkspacePath, "", nil, resolve)
	if err != nil {
		return WorkspaceFiles{}, err
	}
	sort.Slice(files, func(i, j int) bool { return files[i].Path < files[j].Path })
	sections, commits, ahead, behind, err := workspaceGitState(ctx, rec.Metadata.WorkspacePath, compare.gitBase())
	if err != nil {
		if errors.Is(err, ports.ErrWorkspaceRepoUnavailable) {
			return WorkspaceFiles{}, err
		}
		return finalizeWorkspaceFiles(WorkspaceFiles{
			SessionID:      id,
			CompareBaseSHA: compare.BaseSHA,
			CompareBaseRef: compare.BaseRef,
			CompareMode:    compare.Mode,
			Files:          files,
			Truncated:      truncated,
			Summary:        workspaceSummaryFromFiles(files),
			Degraded:       true,
			DegradedCode:   workspaceDegradedCode(err),
		}), nil
	}
	return finalizeWorkspaceFiles(WorkspaceFiles{
		SessionID:        id,
		CompareBaseSHA:   compare.BaseSHA,
		CompareBaseRef:   compare.BaseRef,
		CompareMode:      compare.Mode,
		Files:            files,
		Truncated:        truncated,
		Sections:         sections,
		Commits:          commits.list,
		CommitsTruncated: commits.truncated,
		Summary:          workspaceSummaryFromFiles(files),
		Ahead:            ahead,
		Behind:           behind,
	}), nil
}

// GetWorkspaceHistory loads commit and upstream metadata without paying for
// the legacy all-files inventory used by the full workspace browser. The zero
// view reads the checked-out worktree; a branch or pull request view reads
// that view's revisions only.
func (s *Service) GetWorkspaceHistory(ctx context.Context, id domain.SessionID, view WorkspaceView) (WorkspaceHistory, error) {
	resolved, err := s.resolveWorkspaceView(ctx, id, view)
	if err != nil {
		return WorkspaceHistory{}, err
	}
	if resolved.Kind != WorkspaceViewCheckedOut {
		return workspaceViewHistory(ctx, id, resolved)
	}
	if resolved.root == "" {
		return WorkspaceHistory{SessionID: id, View: resolved.WorkspaceViewInfo, Commits: []CommitSummary{}}, nil
	}
	var commits workspaceCommits
	var ahead, behind *int
	g, gctx := errgroup.WithContext(ctx)
	if resolved.rangeBefore != "" {
		g.Go(func() (err error) {
			commits.list, commits.truncated, err = gitCommitLog(gctx, resolved.root, resolved.rangeBefore)
			return err
		})
	}
	g.Go(func() error {
		ahead, behind = gitAheadBehind(gctx, resolved.root)
		return nil
	})
	if err := g.Wait(); err != nil {
		return WorkspaceHistory{}, err
	}
	if commits.list == nil {
		commits.list = []CommitSummary{}
	}
	return WorkspaceHistory{SessionID: id, View: resolved.WorkspaceViewInfo, Commits: commits.list, CommitsTruncated: commits.truncated, Ahead: ahead, Behind: behind}, nil
}

func workspaceDegradedCode(err error) string {
	var apiErr *apierr.Error
	if errors.As(err, &apiErr) && apiErr.Code != "" {
		return apiErr.Code
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return "WORKSPACE_GIT_TIMEOUT"
	}
	return "WORKSPACE_GIT_STATE_UNAVAILABLE"
}

// GetWorkspaceFile returns one session-worktree file's current text content and
// the git diff for that path. Binary or deleted files omit content. section
// scopes the diff to the git-state section the caller opened the file from
// (see WorkspaceFileSection) since a partially staged file's staged and
// unstaged changes are different diffs.
func (s *Service) GetWorkspaceFile(ctx context.Context, id domain.SessionID, rawPath string, section WorkspaceFileSection) (WorkspaceFileDetail, error) {
	target, err := s.resolveWorkspaceFileTarget(ctx, id, rawPath)
	if err != nil {
		return WorkspaceFileDetail{}, err
	}
	if target.scratch {
		detail, err := scratchWorkspaceFile(target.root, id, target.rel)
		return finalizeWorkspaceFileDetail(detail), err
	}
	detail, err := workspaceFileDetail(ctx, id, target.root, target.prefix, target.rel, section, target.compare, target.changes)
	return finalizeWorkspaceFileDetail(detail), err
}

// GetWorkspaceFileAtCommit returns the immutable file snapshot and patch for
// one commit that belongs to the session's compare-base..HEAD range.
func (s *Service) GetWorkspaceFileAtCommit(ctx context.Context, id domain.SessionID, rawPath, commitSHA string) (WorkspaceFileDetail, error) {
	current, err := s.ListWorkspaceFiles(ctx, id)
	if err != nil {
		return WorkspaceFileDetail{}, err
	}
	commit, err := workspaceCommit(current, commitSHA)
	if err != nil {
		return WorkspaceFileDetail{}, err
	}
	target, err := s.resolveWorkspaceFileTarget(ctx, id, rawPath)
	if err != nil {
		return WorkspaceFileDetail{}, err
	}
	wantedPath := joinWorkspaceRelative(target.prefix, target.rel)
	var summary *WorkspaceFileSummary
	for i := range commit.Files {
		if commit.Files[i].Path == wantedPath {
			summary = &commit.Files[i]
			break
		}
	}
	if summary == nil {
		return WorkspaceFileDetail{}, apierr.NotFound("WORKSPACE_COMMIT_FILE_NOT_FOUND", "File was not changed by this commit")
	}
	detail, err := workspaceCommitFileDetail(ctx, id, target.root, target.prefix, target.rel, commit.SHA, *summary)
	if err != nil {
		return WorkspaceFileDetail{}, err
	}
	detail = finalizeWorkspaceFileDetail(detail)
	// A selected commit is historical even when its after-side path still
	// exists in the current worktree. Never present it as directly editable.
	detail.Editable = false
	detail.WorkspaceVersion = current.WorkspaceVersion
	return detail, nil
}

// UpdateWorkspaceFile replaces one existing, bounded UTF-8 workspace file and
// returns its refreshed detail. It deliberately does not create or delete
// paths; those remain agent/editor workflows rather than implicit viewer side
// effects.
func (s *Service) UpdateWorkspaceFile(ctx context.Context, id domain.SessionID, input UpdateWorkspaceFileInput) (WorkspaceFileDetail, error) {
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

	current, err := s.GetWorkspaceFile(ctx, id, input.Path, "")
	if err != nil {
		return WorkspaceFileDetail{}, err
	}
	if current.Deleted {
		return WorkspaceFileDetail{}, apierr.Conflict("WORKSPACE_FILE_DELETED", "Deleted files cannot be edited", nil)
	}
	if current.Binary || current.ContentTruncated {
		return WorkspaceFileDetail{}, apierr.Invalid("WORKSPACE_FILE_NOT_EDITABLE", "Only complete text files can be edited", nil)
	}
	if current.FileFingerprint != input.ExpectedFileFingerprint {
		return WorkspaceFileDetail{}, apierr.Conflict("WORKSPACE_FILE_STALE", "File changed while it was being edited", map[string]any{"fileFingerprint": current.FileFingerprint})
	}

	target, err := s.resolveWorkspaceFileTarget(ctx, id, input.Path)
	if err != nil {
		return WorkspaceFileDetail{}, err
	}
	fileName, info, err := confinedWorkspaceFile(target.root, target.rel)
	if err != nil {
		return WorkspaceFileDetail{}, err
	}
	latest, err := os.ReadFile(fileName)
	if err != nil {
		return WorkspaceFileDetail{}, apierr.NotFound("WORKSPACE_FILE_NOT_FOUND", "Workspace file not found")
	}
	if string(latest) != current.Content {
		return WorkspaceFileDetail{}, apierr.Conflict("WORKSPACE_FILE_STALE", "File changed while it was being edited", nil)
	}
	if err := os.WriteFile(fileName, []byte(input.Content), info.Mode().Perm()); err != nil {
		return WorkspaceFileDetail{}, errors.Errorf("write workspace file: %w", err)
	}
	s.InvalidateWorkspaceCache(id)
	return s.GetWorkspaceFile(ctx, id, input.Path, "")
}

func workspaceFileEditable(size int64, binary, deleted bool) bool {
	return !binary && !deleted && size <= maxWorkspaceFileBytes
}

// workspaceFileTarget is one resolved workspace path: the worktree that owns
// it, the display prefix the path carries in a workspace project, and the
// compare base and change set that worktree is diffed against.
type workspaceFileTarget struct {
	root    string
	prefix  string
	rel     string
	compare workspaceCompareTarget
	changes workspaceChangeSet
	scratch bool
}

// resolveWorkspaceFileTarget maps a request path onto the worktree that owns it
// and that worktree's compare state. Shared by the file detail read model and
// the raw blob route so both resolve a path the same way.
func (s *Service) resolveWorkspaceFileTarget(ctx context.Context, id domain.SessionID, rawPath string) (workspaceFileTarget, error) {
	return s.resolveWorkspaceFileTargetWithCompare(ctx, id, rawPath, true)
}

// Plain working-tree reads need path confinement, not a repository-wide Git scan.
func (s *Service) resolveWorkspaceFileTargetWithCompare(ctx context.Context, id domain.SessionID, rawPath string, withCompare bool) (workspaceFileTarget, error) {
	rec, err := s.sessionWorkspaceRecord(ctx, id)
	if err != nil {
		return workspaceFileTarget{}, err
	}
	rel, err := cleanWorkspaceRelativePath(rawPath)
	if err != nil {
		return workspaceFileTarget{}, err
	}
	project, projectOK, err := s.sessionProject(ctx, rec)
	if err != nil {
		return workspaceFileTarget{}, err
	}
	projectKind := domain.ProjectKindSingleRepo
	if isStandaloneScratchWorkspace(rec) {
		projectKind = domain.ProjectKindScratch
	}
	if projectOK {
		projectKind = project.Kind.WithDefault()
	}
	if projectKind == domain.ProjectKindScratch {
		return workspaceFileTarget{root: rec.Metadata.WorkspacePath, rel: rel, scratch: true}, nil
	}
	if projectKind == domain.ProjectKindWorkspace {
		return s.resolveWorkspaceProjectFileTarget(ctx, rec, project, rel, withCompare)
	}
	if !withCompare {
		return workspaceFileTarget{root: rec.Metadata.WorkspacePath, rel: rel}, nil
	}
	prs, err := s.workspaceComparePRs(ctx, rec.ID)
	if err != nil {
		return workspaceFileTarget{}, err
	}
	resolve := func(rctx context.Context) workspaceCompareTarget {
		return resolveWorkspaceCompare(rctx, rec.Metadata.WorkspacePath, rec.Metadata.DiffBaseSHA, rec.Metadata.DiffBaseRef, defaultBranchForProject(project, projectOK), prs)
	}
	compare, changes, err := s.resolveWorkspaceChanges(ctx, id, rec.Metadata.WorkspacePath, resolve)
	if err != nil {
		return workspaceFileTarget{}, err
	}
	return workspaceFileTarget{root: rec.Metadata.WorkspacePath, rel: rel, compare: compare, changes: changes}, nil
}

// WorkspaceFileBlobSide selects which revision of a workspace file to read.
type WorkspaceFileBlobSide string

const (
	// WorkspaceBlobBefore is the file as it exists in the compare base.
	WorkspaceBlobBefore WorkspaceFileBlobSide = "before"
	// WorkspaceBlobAfter is the file as it exists in the session worktree.
	WorkspaceBlobAfter WorkspaceFileBlobSide = "after"
)

// WorkspaceFileBlob is one revision of a workspace file's raw bytes.
type WorkspaceFileBlob struct {
	Path      string
	Side      WorkspaceFileBlobSide
	MediaType string
	Data      []byte
}

// GetWorkspaceFileBlob returns the raw bytes of one side of a workspace file so
// the diff viewer can render an image change. Only image media types are
// served: text content already travels in the file detail response, and the
// diff viewer is this route's only consumer.
func (s *Service) GetWorkspaceFileBlob(ctx context.Context, id domain.SessionID, rawPath string, side WorkspaceFileBlobSide) (WorkspaceFileBlob, error) {
	if side != WorkspaceBlobBefore && side != WorkspaceBlobAfter {
		return WorkspaceFileBlob{}, apierr.Invalid("INVALID_WORKSPACE_BLOB_SIDE", "side must be before or after", nil)
	}
	target, err := s.resolveWorkspaceFileTarget(ctx, id, rawPath)
	if err != nil {
		return WorkspaceFileBlob{}, err
	}
	mediaType := workspaceImageMediaType(target.rel)
	if mediaType == "" {
		return WorkspaceFileBlob{}, apierr.Invalid("UNSUPPORTED_WORKSPACE_BLOB", "workspace blobs are only served for image files", nil)
	}
	blob := WorkspaceFileBlob{
		Path:      joinWorkspaceRelative(target.prefix, target.rel),
		Side:      side,
		MediaType: mediaType,
	}
	status := target.changes.statuses[target.rel]
	if side == WorkspaceBlobAfter {
		if status == WorkspaceFileDeleted {
			return WorkspaceFileBlob{}, apierr.NotFound("WORKSPACE_BLOB_NOT_FOUND", "File does not exist in the session worktree")
		}
		data, err := readWorkspaceFileBytes(target.root, target.rel, maxWorkspaceImageBytes)
		if err != nil {
			return WorkspaceFileBlob{}, err
		}
		blob.Data = data
		return blob, nil
	}
	if target.scratch || status == WorkspaceFileAdded {
		return WorkspaceFileBlob{}, apierr.NotFound("WORKSPACE_BLOB_NOT_FOUND", "File does not exist in the compare base")
	}
	basePath := target.rel
	if status == WorkspaceFileRenamed {
		if previous := target.changes.previous[target.rel]; previous != "" {
			basePath = previous
		}
	}
	// A rename can change the extension, so type the historical bytes by the path
	// they are read from rather than the worktree path. The controller sends
	// nosniff, so a mismatched media type makes the browser refuse to render.
	baseMediaType := workspaceImageMediaType(basePath)
	if baseMediaType == "" {
		return WorkspaceFileBlob{}, apierr.Invalid("UNSUPPORTED_WORKSPACE_BLOB", "workspace blobs are only served for image files", nil)
	}
	blob.MediaType = baseMediaType
	data, err := gitWorkspaceBlob(ctx, target.root, target.compare.gitBase(), basePath, maxWorkspaceImageBytes)
	if err != nil {
		return WorkspaceFileBlob{}, err
	}
	blob.Data = data
	return blob, nil
}

// workspaceImageMediaTypes are the raster formats the diff viewer previews.
// SVG is deliberately absent: it is a text file, so it keeps its line diff.
var workspaceImageMediaTypes = map[string]string{
	".apng": "image/apng",
	".avif": "image/avif",
	".bmp":  "image/bmp",
	".gif":  "image/gif",
	".ico":  "image/x-icon",
	".jpeg": "image/jpeg",
	".jpg":  "image/jpeg",
	".png":  "image/png",
	".webp": "image/webp",
}

// workspaceImageMediaType reports the image media type for a path, or "" when
// the extension is not a previewable image.
func workspaceImageMediaType(rel string) string {
	// The name keeps its spaces; only the extension lookup ignores them.
	return workspaceImageMediaTypes[strings.ToLower(strings.TrimSpace(path.Ext(rel)))]
}

// workspaceImageDetailMediaType reports the media type the diff viewer should
// preview a file with. A file that still has readable text keeps its line diff,
// so only binary (or deleted, where nothing is left to read) paths qualify.
func workspaceImageDetailMediaType(rel string, binary, deleted bool) string {
	if !binary && !deleted {
		return ""
	}
	return workspaceImageMediaType(rel)
}

// readWorkspaceFileBytes reads a workspace file whole, refusing anything past
// limit instead of buffering it.
func readWorkspaceFileBytes(root, rel string, limit int64) ([]byte, error) {
	file, info, err := confinedWorkspaceFile(root, rel)
	if err != nil {
		return nil, err
	}
	if info.Size() > limit {
		return nil, apierr.Invalid("WORKSPACE_BLOB_TOO_LARGE", "File is too large to preview", map[string]any{"limitBytes": limit})
	}
	data, err := os.ReadFile(file)
	if err != nil {
		return nil, apierr.NotFound("WORKSPACE_FILE_NOT_FOUND", "Workspace file not found")
	}
	return data, nil
}

// gitWorkspaceBlob reads one path out of a revision. The object size is asked
// for first so an oversized blob is refused rather than buffered, matching how
// readWorkspaceFileBytes stats the worktree copy before reading it.
func gitWorkspaceBlob(ctx context.Context, root, rev, rel string, limit int64) ([]byte, error) {
	spec := rev + ":" + rel
	sizeOut, err := gitWorkspaceOutput(ctx, root, "cat-file", "-s", spec)
	if err != nil {
		return nil, apierr.NotFound("WORKSPACE_BLOB_NOT_FOUND", "File does not exist in the compare base")
	}
	size, err := strconv.ParseInt(strings.TrimSpace(sizeOut), 10, 64)
	if err != nil {
		return nil, apierr.NotFound("WORKSPACE_BLOB_NOT_FOUND", "File does not exist in the compare base")
	}
	if size > limit {
		return nil, apierr.Invalid("WORKSPACE_BLOB_TOO_LARGE", "File is too large to preview", map[string]any{"limitBytes": limit})
	}
	out, err := gitWorkspaceOutput(ctx, root, "cat-file", "blob", spec)
	if err != nil {
		return nil, apierr.NotFound("WORKSPACE_BLOB_NOT_FOUND", "File does not exist in the compare base")
	}
	return []byte(out), nil
}

func (s *Service) sessionWorkspaceRecord(ctx context.Context, id domain.SessionID) (domain.SessionRecord, error) {
	rec, ok, err := s.store.GetSession(ctx, id)
	if err != nil {
		return domain.SessionRecord{}, errors.Errorf("get %s: %w", id, err)
	}
	if !ok {
		return domain.SessionRecord{}, apierr.NotFound("SESSION_NOT_FOUND", "Unknown session")
	}
	// Renewed before the path check: the page polls while the worktree is
	// still being created, and that wait must not use up its lifetime.
	s.renewTaskPreparation(rec)
	if strings.TrimSpace(rec.Metadata.WorkspacePath) == "" {
		return domain.SessionRecord{}, apierr.NotFound("SESSION_WORKSPACE_NOT_FOUND", "Session workspace not found")
	}
	info, err := os.Stat(rec.Metadata.WorkspacePath)
	if err != nil || !info.IsDir() {
		return domain.SessionRecord{}, apierr.NotFound("SESSION_WORKSPACE_NOT_FOUND", "Session workspace not found")
	}
	return rec, nil
}

func (s *Service) sessionProject(ctx context.Context, rec domain.SessionRecord) (domain.ProjectRecord, bool, error) {
	if s.store == nil || rec.ProjectID == "" {
		return domain.ProjectRecord{}, false, nil
	}
	project, ok, err := s.store.GetProject(ctx, string(rec.ProjectID))
	if err != nil {
		return domain.ProjectRecord{}, false, errors.Errorf("get project %s: %w", rec.ProjectID, err)
	}
	return project, ok, nil
}

func defaultBranchForProject(project domain.ProjectRecord, ok bool) string {
	if !ok {
		return ""
	}
	return project.Config.WorktreeBaseBranch()
}

type workspaceCompareTarget struct {
	BaseSHA string
	BaseRef string
	Mode    WorkspaceCompareMode
}

func (c workspaceCompareTarget) gitBase() string {
	if c.Mode == WorkspaceCompareBase && strings.TrimSpace(c.BaseSHA) != "" {
		return c.BaseSHA
	}
	return "HEAD"
}

func (s *Service) workspaceComparePRs(ctx context.Context, id domain.SessionID) ([]domain.PullRequest, error) {
	if s.store == nil {
		return nil, nil
	}
	prs, err := s.store.ListPRsBySession(ctx, id)
	if err != nil {
		return nil, errors.Errorf("list PRs for compare base: %w", err)
	}
	return prs, nil
}

func resolveWorkspaceCompare(ctx context.Context, root, recordedSHA, recordedRef, defaultBranch string, prs []domain.PullRequest) workspaceCompareTarget {
	recordedSHA = strings.TrimSpace(recordedSHA)
	recordedRef = strings.TrimSpace(recordedRef)

	// The best available local candidate: the live, ref-derived merge base
	// (e.g. origin/main) when it resolves, else the session's spawn-time
	// recorded base. Both are re-derived through git merge-base — never used
	// as a raw revision — so a rewritten or unrelated commit can't become the
	// diff base outright.
	var localTarget *workspaceCompareTarget
	if recordedRef != "" && recordedRef != "HEAD" {
		for _, ref := range workspaceBaseRefCandidates(recordedRef) {
			if sha, ok := mergeBaseCandidate(ctx, root, ref); ok {
				target := workspaceCompareTarget{BaseSHA: sha, BaseRef: ref, Mode: WorkspaceCompareBase}
				localTarget = &target
				break
			}
		}
	}
	if localTarget == nil {
		if sha, ok := mergeBaseCandidate(ctx, root, recordedSHA); ok {
			target := workspaceCompareTarget{BaseSHA: sha, BaseRef: recordedRef, Mode: WorkspaceCompareBase}
			localTarget = &target
		}
	}

	// The provider PR's own, independently-synced base. A local
	// remote-tracking ref can go stale (AO never fetches a session
	// worktree), so this can be more advanced than the local candidate above
	// — but it's equally re-derived through merge-base rather than trusted as
	// a raw revision, since pr.BaseSHA is the target branch's current tip,
	// not necessarily an ancestor of HEAD.
	var prTarget *workspaceCompareTarget
	var prHeadSHA string
	if pr, ok := selectWorkspaceComparePR(prs, defaultBranch); ok {
		if sha, ok := mergeBaseCandidate(ctx, root, pr.BaseSHA); ok {
			target := workspaceCompareTarget{BaseSHA: sha, BaseRef: strings.TrimSpace(pr.TargetBranch), Mode: WorkspaceCompareBase}
			prTarget = &target
			prHeadSHA = strings.TrimSpace(pr.HeadSHA)
		}
	}

	switch {
	case localTarget != nil && prTarget != nil:
		if localTarget.BaseSHA == prTarget.BaseSHA {
			return *localTarget
		}
		if gitIsAncestor(ctx, root, localTarget.BaseSHA, prTarget.BaseSHA) {
			return *prTarget // PR candidate is the more advanced descendant.
		}
		if gitIsAncestor(ctx, root, prTarget.BaseSHA, localTarget.BaseSHA) {
			return *localTarget // Local candidate is the more advanced descendant.
		}
		// Neither candidate is an ancestor of the other — divergent
		// histories, e.g. the target branch was force-pushed to a
		// replacement line. Only trust the PR snapshot when it describes the
		// exact commit the Files tab is displaying; otherwise a stale
		// snapshot could silently outrank a valid local candidate.
		if head, ok := gitRevision(ctx, root, "HEAD"); ok && prHeadSHA != "" && prHeadSHA == head {
			return *prTarget
		}
		return *localTarget
	case prTarget != nil:
		return *prTarget
	case localTarget != nil:
		return *localTarget
	}

	for _, ref := range workspaceBaseRefCandidates(defaultBranch) {
		if sha, ok := gitMergeBase(ctx, root, ref); ok {
			return workspaceCompareTarget{BaseSHA: sha, BaseRef: ref, Mode: WorkspaceCompareBase}
		}
	}
	return workspaceCompareTarget{Mode: WorkspaceCompareHeadFallback}
}

func resolveWorkspaceProjectCompare(ctx context.Context, root, recordedSHA, recordedRef string) workspaceCompareTarget {
	recordedRef = workspaceDefaultBranch(recordedRef)
	for _, ref := range workspaceBaseRefCandidates(recordedRef) {
		if sha, ok := gitMergeBase(ctx, root, ref); ok {
			return workspaceCompareTarget{BaseSHA: sha, BaseRef: ref, Mode: WorkspaceCompareBase}
		}
	}
	recordedSHA = strings.TrimSpace(recordedSHA)
	if recordedSHA != "" && gitCommitExists(ctx, root, recordedSHA) {
		return workspaceCompareTarget{BaseSHA: recordedSHA, BaseRef: recordedRef, Mode: WorkspaceCompareBase}
	}
	return workspaceCompareTarget{Mode: WorkspaceCompareHeadFallback}
}

func workspaceBaseRefCandidates(defaultBranch string) []string {
	defaultBranch = workspaceDefaultBranch(defaultBranch)
	if defaultBranch == "" {
		return nil
	}
	seen := map[string]struct{}{}
	var refs []string
	add := func(ref string) {
		ref = strings.TrimSpace(ref)
		if ref == "" {
			return
		}
		if _, ok := seen[ref]; ok {
			return
		}
		seen[ref] = struct{}{}
		refs = append(refs, ref)
	}
	if !strings.HasPrefix(defaultBranch, "origin/") && !strings.HasPrefix(defaultBranch, "refs/") {
		add("origin/" + defaultBranch)
		add("refs/remotes/origin/" + defaultBranch)
	}
	add(defaultBranch)
	return refs
}

func workspaceDefaultBranch(defaultBranch string) string {
	defaultBranch = strings.TrimSpace(defaultBranch)
	if defaultBranch == domain.DefaultBranchAuto {
		return ""
	}
	return defaultBranch
}

func selectWorkspaceComparePR(prs []domain.PullRequest, defaultBranch string) (domain.PullRequest, bool) {
	if len(prs) == 0 {
		return domain.PullRequest{}, false
	}
	defaultBranch = strings.TrimSpace(defaultBranch)
	candidates := append([]domain.PullRequest(nil), prs...)
	sort.SliceStable(candidates, func(i, j int) bool {
		leftDefault := prTargetsDefaultBranch(candidates[i], defaultBranch)
		rightDefault := prTargetsDefaultBranch(candidates[j], defaultBranch)
		if leftDefault != rightDefault {
			return leftDefault
		}
		leftOpen := !candidates[i].Merged && !candidates[i].Closed
		rightOpen := !candidates[j].Merged && !candidates[j].Closed
		if leftOpen != rightOpen {
			return leftOpen
		}
		leftCreated := candidates[i].CreatedAtProvider
		rightCreated := candidates[j].CreatedAtProvider
		if !leftCreated.IsZero() && !rightCreated.IsZero() && !leftCreated.Equal(rightCreated) {
			return leftCreated.Before(rightCreated)
		}
		if candidates[i].Number != candidates[j].Number {
			if candidates[i].Number == 0 {
				return false
			}
			if candidates[j].Number == 0 {
				return true
			}
			return candidates[i].Number < candidates[j].Number
		}
		return candidates[i].URL < candidates[j].URL
	})
	for _, pr := range candidates {
		if strings.TrimSpace(pr.BaseSHA) != "" {
			return pr, true
		}
	}
	return domain.PullRequest{}, false
}

func prTargetsDefaultBranch(pr domain.PullRequest, defaultBranch string) bool {
	target := strings.TrimSpace(pr.TargetBranch)
	if target == "" || defaultBranch == "" {
		return false
	}
	if target == defaultBranch {
		return true
	}
	if !strings.HasPrefix(defaultBranch, "origin/") && !strings.HasPrefix(defaultBranch, "refs/") {
		return target == "origin/"+defaultBranch || target == "refs/heads/"+defaultBranch || target == "refs/remotes/origin/"+defaultBranch
	}
	return false
}

func gitCommitExists(ctx context.Context, root, rev string) bool {
	_, err := gitWorkspaceOutput(ctx, root, "cat-file", "-e", rev+"^{commit}")
	return err == nil
}

func gitMergeBase(ctx context.Context, root, ref string) (string, bool) {
	return gitMergeBaseOf(ctx, root, "HEAD", ref)
}

// gitMergeBaseOf is gitMergeBase for two arbitrary revisions rather than
// HEAD and one, so a view that is not checked out can find its own base.
func gitMergeBaseOf(ctx context.Context, root, a, b string) (string, bool) {
	out, err := gitWorkspaceOutput(ctx, root, "merge-base", a, b)
	if err != nil {
		return "", false
	}
	sha := strings.TrimSpace(out)
	return sha, sha != ""
}

// gitIsAncestor reports whether ancestor is reachable from descendant
// (including ancestor == descendant).
func gitIsAncestor(ctx context.Context, root, ancestor, descendant string) bool {
	_, err := gitWorkspaceOutput(ctx, root, "merge-base", "--is-ancestor", ancestor, descendant)
	return err == nil
}

// mergeBaseCandidate validates a revision-derived compare-base candidate: the
// revision must exist locally and share a common ancestor with HEAD. It
// always returns the merge-base SHA, never the raw revision, so a rewritten
// or unrelated commit can never be used directly as a two-tree diff base.
func mergeBaseCandidate(ctx context.Context, root, revision string) (string, bool) {
	revision = strings.TrimSpace(revision)
	if revision == "" || !gitCommitExists(ctx, root, revision) {
		return "", false
	}
	return gitMergeBase(ctx, root, revision)
}

// gitRevision resolves rev to its full SHA, or ok=false if it cannot be
// resolved.
func gitRevision(ctx context.Context, root, rev string) (string, bool) {
	out, err := gitWorkspaceOutput(ctx, root, "rev-parse", "--verify", rev)
	if err != nil {
		return "", false
	}
	sha := strings.TrimSpace(out)
	return sha, sha != ""
}

func (s *Service) listWorkspaceProjectFiles(ctx context.Context, rec domain.SessionRecord, project domain.ProjectRecord) (WorkspaceFiles, error) {
	rows, err := s.workspaceProjectListingRows(ctx, rec, project)
	if err != nil {
		return WorkspaceFiles{}, errors.Errorf("list workspace project rows: %w", err)
	}
	if len(rows) == 0 {
		prs, err := s.workspaceComparePRs(ctx, rec.ID)
		if err != nil {
			return WorkspaceFiles{}, err
		}
		resolve := func(rctx context.Context) workspaceCompareTarget {
			return resolveWorkspaceCompare(rctx, rec.Metadata.WorkspacePath, rec.Metadata.DiffBaseSHA, rec.Metadata.DiffBaseRef, defaultBranchForProject(project, true), prs)
		}
		files, truncated, compare, err := s.workspaceFileSummariesCached(ctx, rec.ID, rec.Metadata.WorkspacePath, "", nil, resolve)
		if err != nil {
			return WorkspaceFiles{}, err
		}
		sort.Slice(files, func(i, j int) bool { return files[i].Path < files[j].Path })
		result := WorkspaceFiles{SessionID: rec.ID, CompareBaseSHA: compare.BaseSHA, CompareBaseRef: compare.BaseRef, CompareMode: compare.Mode, Files: files, Truncated: truncated}
		uncommitted, err := workspaceUncommittedFiles(ctx, rec.Metadata.WorkspacePath, "", nil)
		if err != nil {
			if errors.Is(err, ports.ErrWorkspaceRepoUnavailable) {
				return WorkspaceFiles{}, err
			}
			result.Degraded = true
			result.DegradedCode = workspaceDegradedCode(err)
			return result, nil
		}
		result.Sections.Uncommitted = uncommitted
		return result, nil
	}

	listing, err := workspaceProjectListingPrefixes(rec.Metadata.WorkspacePath, rows)
	if err != nil {
		return WorkspaceFiles{}, err
	}
	defaultBranch := defaultBranchForProject(project, true)
	var files, uncommitted []WorkspaceFileSummary
	var uncommittedErr error
	truncated := false
	compares := make([]workspaceCompareTarget, 0, len(rows))
	for _, row := range rows {
		if strings.TrimSpace(row.WorktreePath) == "" {
			continue
		}
		prefix, ok := listing.available[row.RepoName]
		if !ok {
			continue
		}
		exclude := []string(nil)
		if prefix == "" {
			exclude = listing.children
		}
		baseRef := row.BaseRef
		if strings.TrimSpace(baseRef) == "" {
			// Compatibility for sessions created before per-repository base refs
			// were persisted. New rows always use their adapter-resolved ref.
			baseRef = defaultBranch
		}
		resolve := func(rctx context.Context) workspaceCompareTarget {
			return resolveWorkspaceProjectCompare(rctx, row.WorktreePath, row.BaseSHA, baseRef)
		}
		repoFiles, repoTruncated, compare, err := s.workspaceFileSummariesCached(ctx, rec.ID, row.WorktreePath, prefix, exclude, resolve)
		if err != nil {
			return WorkspaceFiles{}, err
		}
		compares = append(compares, compare)
		files, truncated = appendWorkspaceFilesWithCap(files, repoFiles, truncated)
		truncated = truncated || repoTruncated
		if uncommittedErr == nil {
			var repoUncommitted []WorkspaceFileSummary
			repoUncommitted, uncommittedErr = workspaceUncommittedFiles(ctx, row.WorktreePath, prefix, exclude)
			uncommitted = append(uncommitted, repoUncommitted...)
		}
	}
	sort.Slice(files, func(i, j int) bool { return files[i].Path < files[j].Path })
	compare := aggregateWorkspaceCompare(compares)
	result := WorkspaceFiles{
		SessionID:      rec.ID,
		CompareBaseSHA: compare.BaseSHA,
		CompareBaseRef: compare.BaseRef,
		CompareMode:    compare.Mode,
		Files:          files,
		Truncated:      truncated,
	}
	if listing.partial {
		result.Degraded = true
		result.DegradedCode = workspaceChildRepoUnavailable
	}
	if uncommittedErr != nil {
		if errors.Is(uncommittedErr, ports.ErrWorkspaceRepoUnavailable) {
			return WorkspaceFiles{}, uncommittedErr
		}
		result.Degraded = true
		result.DegradedCode = workspaceDegradedCode(uncommittedErr)
		return result, nil
	}
	sort.Slice(uncommitted, func(i, j int) bool { return uncommitted[i].Path < uncommitted[j].Path })
	result.Sections.Uncommitted = uncommitted
	return result, nil
}

func (s *Service) resolveWorkspaceProjectFileTarget(ctx context.Context, rec domain.SessionRecord, project domain.ProjectRecord, rel string, withCompare bool) (workspaceFileTarget, error) {
	rows, err := s.workspaceProjectListingRows(ctx, rec, project)
	if err != nil {
		return workspaceFileTarget{}, errors.Errorf("list workspace project rows: %w", err)
	}
	if len(rows) == 0 {
		if !withCompare {
			return workspaceFileTarget{root: rec.Metadata.WorkspacePath, rel: rel}, nil
		}
		prs, err := s.workspaceComparePRs(ctx, rec.ID)
		if err != nil {
			return workspaceFileTarget{}, err
		}
		resolve := func(rctx context.Context) workspaceCompareTarget {
			return resolveWorkspaceCompare(rctx, rec.Metadata.WorkspacePath, rec.Metadata.DiffBaseSHA, rec.Metadata.DiffBaseRef, defaultBranchForProject(project, true), prs)
		}
		compare, changes, err := s.resolveWorkspaceChanges(ctx, rec.ID, rec.Metadata.WorkspacePath, resolve)
		if err != nil {
			return workspaceFileTarget{}, err
		}
		return workspaceFileTarget{root: rec.Metadata.WorkspacePath, rel: rel, compare: compare, changes: changes}, nil
	}
	listing, err := workspaceProjectListingPrefixes(rec.Metadata.WorkspacePath, rows)
	if err != nil {
		return workspaceFileTarget{}, err
	}
	row, prefix, repoRel, ok := workspaceProjectFileTarget(rec.Metadata.WorkspacePath, rows, rel)
	if !ok {
		return workspaceFileTarget{}, apierr.NotFound("WORKSPACE_FILE_NOT_FOUND", "Workspace file not found")
	}
	if _, available := listing.available[row.RepoName]; !available {
		return workspaceFileTarget{}, ports.ErrWorkspaceRepoUnavailable
	}
	if !withCompare {
		return workspaceFileTarget{root: row.WorktreePath, prefix: prefix, rel: repoRel}, nil
	}
	defaultBranch := defaultBranchForProject(project, true)
	baseRef := row.BaseRef
	if strings.TrimSpace(baseRef) == "" {
		baseRef = defaultBranch
	}
	resolve := func(rctx context.Context) workspaceCompareTarget {
		return resolveWorkspaceProjectCompare(rctx, row.WorktreePath, row.BaseSHA, baseRef)
	}
	compare, changes, err := s.resolveWorkspaceChanges(ctx, rec.ID, row.WorktreePath, resolve)
	if err != nil {
		return workspaceFileTarget{}, err
	}
	return workspaceFileTarget{root: row.WorktreePath, prefix: prefix, rel: repoRel, compare: compare, changes: changes}, nil
}

func appendWorkspaceFilesWithCap(files, repoFiles []WorkspaceFileSummary, truncated bool) ([]WorkspaceFileSummary, bool) {
	remaining := maxWorkspaceFiles - len(files)
	if remaining <= 0 {
		if len(repoFiles) > 0 {
			truncated = true
		}
		return files, truncated
	}
	if len(repoFiles) > remaining {
		files = append(files, repoFiles[:remaining]...)
		return files, true
	}
	return append(files, repoFiles...), truncated
}

// workspaceFileSummariesCached resolves the changed-file list for one
// worktree root, reusing a cached compare+status result when a recent
// ListWorkspaceFiles/GetWorkspaceFile call for the same session/root already
// computed it (see workspaceCache). On a cache miss it resolves the compare
// base, computes git status/diff/numstat, and lists working-tree files
// concurrently, since none of those git calls depend on each other.
func (s *Service) workspaceFileSummariesCached(
	ctx context.Context, id domain.SessionID, root, prefix string, excludePrefixes []string,
	resolve func(ctx context.Context) workspaceCompareTarget,
) ([]WorkspaceFileSummary, bool, workspaceCompareTarget, error) {
	var compare workspaceCompareTarget
	var changes workspaceChangeSet
	var lsParts []string
	g, gctx := errgroup.WithContext(ctx)
	g.Go(func() (err error) {
		compare, changes, err = s.resolveWorkspaceChanges(gctx, id, root, resolve)
		return err
	})
	g.Go(func() (err error) {
		lsParts, err = s.workspacePaths(gctx, id, root)
		return err
	})
	if err := g.Wait(); err != nil {
		return nil, false, workspaceCompareTarget{}, err
	}
	paths, truncated := mergeWorkspaceFilePaths(lsParts, changes.changedPaths())
	files := buildWorkspaceFileSummaries(root, prefix, excludePrefixes, paths, changes)
	return files, truncated, compare, nil
}

func buildWorkspaceFileSummaries(root, prefix string, excludePrefixes, paths []string, changes workspaceChangeSet) []WorkspaceFileSummary {
	files := make([]WorkspaceFileSummary, 0, len(paths))
	for _, rel := range paths {
		if workspacePathExcluded(rel, excludePrefixes) {
			continue
		}
		status := changes.statuses[rel]
		if status == "" {
			status = WorkspaceFileUnmodified
		}
		additions, deletions := changes.counts[rel][0], changes.counts[rel][1]
		size, binary := workspaceFileSizeAndBinary(root, rel, status)
		files = append(files, WorkspaceFileSummary{
			Path:         joinWorkspaceRelative(prefix, rel),
			PreviousPath: joinWorkspaceRelative(prefix, changes.previous[rel]),
			Status:       status,
			Additions:    additions,
			Deletions:    deletions,
			Size:         size,
			Binary:       binary,
		})
	}
	return files
}

// resolveWorkspaceChanges resolves the compare base and git status/diff maps
// for one worktree root, reusing a cached result from a recent list/detail
// call for the same session/root instead of re-running resolve+
// workspaceChangeMaps from scratch. On a cache miss, concurrent callers for
// the same (session, root) — e.g. "Expand All" firing GetWorkspaceFile for
// every changed file in the same instant — share a single in-flight
// resolve+workspaceChangeMaps call via singleflight instead of each spawning
// its own redundant set of git subprocesses.
func (s *Service) resolveWorkspaceChanges(
	ctx context.Context, id domain.SessionID, root string,
	resolve func(ctx context.Context) workspaceCompareTarget,
) (workspaceCompareTarget, workspaceChangeSet, error) {
	key := workspaceCacheKey{session: id, root: root}
	if cached, ok := s.workspaceCache.get(key); ok {
		return cached.compare, cached.changes, nil
	}
	v, err, _ := s.workspaceGroup.Do(key.String(), func() (any, error) {
		// A concurrent caller may have already populated the cache while this
		// call was queued behind the singleflight lock — re-check before
		// doing the work again.
		if cached, ok := s.workspaceCache.get(key); ok {
			return cached, nil
		}
		entry := s.workspaceCache.beginLoad(key)
		defer s.workspaceCache.finishLoad(key, entry, false)
		compare := resolve(ctx)
		changes, err := workspaceChangeMaps(ctx, root, compare.gitBase())
		if err != nil {
			return nil, err
		}
		*entry = workspaceCacheEntry{at: s.now(), compare: compare, changes: changes}
		s.workspaceCache.finishLoad(key, entry, true)
		return *entry, nil
	})
	if err != nil {
		return workspaceCompareTarget{}, workspaceChangeSet{}, err
	}
	entry, ok := v.(workspaceCacheEntry)
	if !ok {
		return workspaceCompareTarget{}, workspaceChangeSet{}, errors.Errorf("resolveWorkspaceChanges: unexpected singleflight result type %T", v)
	}
	return entry.compare, entry.changes, nil
}

func workspaceFileDetail(ctx context.Context, id domain.SessionID, root, prefix, rel string, section WorkspaceFileSection, compare workspaceCompareTarget, changes workspaceChangeSet) (WorkspaceFileDetail, error) {
	status := changes.statuses[rel]
	if status == "" {
		status = WorkspaceFileUnmodified
	}
	additions, deletions := changes.counts[rel][0], changes.counts[rel][1]
	previousPath := changes.previous[rel]
	detail := WorkspaceFileDetail{
		SessionID:      id,
		Path:           joinWorkspaceRelative(prefix, rel),
		PreviousPath:   joinWorkspaceRelative(prefix, previousPath),
		Status:         status,
		Additions:      additions,
		Deletions:      deletions,
		Deleted:        status == WorkspaceFileDeleted,
		CompareBaseSHA: compare.BaseSHA,
		CompareBaseRef: compare.BaseRef,
		CompareMode:    compare.Mode,
	}
	if !detail.Deleted {
		file, info, err := confinedWorkspaceFile(root, rel)
		if err != nil {
			return WorkspaceFileDetail{}, err
		}
		detail.Size = info.Size()
		detail.fileModTime = info.ModTime()
		content, binary, truncated, err := readWorkspaceTextFile(file, maxWorkspaceFileBytes)
		if err != nil {
			return WorkspaceFileDetail{}, err
		}
		detail.Binary = binary
		detail.ContentTruncated = truncated
		if !binary {
			detail.Content = content
		}
	}
	detail.ImageMediaType = workspaceImageDetailMediaType(rel, detail.Binary, detail.Deleted)
	_, untracked := changes.untracked[rel]
	diff, truncated, err := workspaceFileDiff(ctx, root, compare.gitBase(), rel, status, section, previousPath, detail.Content, detail.Binary, untracked)
	if err != nil {
		return WorkspaceFileDetail{}, err
	}
	detail.Diff = diff
	detail.DiffTruncated = truncated
	return detail, nil
}

func workspaceCommit(files WorkspaceFiles, rawSHA string) (CommitSummary, error) {
	sha := strings.TrimSpace(rawSHA)
	for _, commit := range files.Commits {
		if commit.SHA == sha {
			return commit, nil
		}
	}
	return CommitSummary{}, apierr.NotFound("WORKSPACE_COMMIT_NOT_FOUND", "Commit is not available in this workspace comparison")
}

func workspaceCommitFileDetail(ctx context.Context, id domain.SessionID, root, prefix, rel, commitSHA string, summary WorkspaceFileSummary) (WorkspaceFileDetail, error) {
	detail := WorkspaceFileDetail{
		SessionID:      id,
		Path:           joinWorkspaceRelative(prefix, rel),
		PreviousPath:   joinWorkspaceRelative(prefix, summary.PreviousPath),
		Status:         summary.Status,
		Additions:      summary.Additions,
		Deletions:      summary.Deletions,
		Deleted:        summary.Status == WorkspaceFileDeleted,
		CompareBaseSHA: commitSHA + "^",
		CompareBaseRef: commitSHA,
		CompareMode:    WorkspaceCompareBase,
		Historical:     true,
	}
	if !detail.Deleted {
		data, size, exists, truncated, err := readGitRevision(ctx, root, commitSHA+":"+rel)
		if err != nil {
			return WorkspaceFileDetail{}, err
		}
		if !exists {
			return WorkspaceFileDetail{}, apierr.NotFound("WORKSPACE_COMMIT_FILE_NOT_FOUND", "File does not exist in this commit")
		}
		detail.Size = size
		detail.ContentTruncated = truncated || size > maxWorkspaceFileBytes
		if !truncated {
			detail.Binary = isBinary(data) || !utf8.Valid(data)
			if !detail.Binary && !detail.ContentTruncated {
				detail.Content = string(data)
			}
		}
	}
	detail.ImageMediaType = workspaceImageDetailMediaType(rel, detail.Binary, detail.Deleted)
	args := []string{"diff", "--no-ext-diff", "--no-textconv", "--find-renames", "--unified=3", commitSHA + "^", commitSHA, "--"}
	if summary.Status == WorkspaceFileRenamed && summary.PreviousPath != "" {
		args = append(args, summary.PreviousPath)
	}
	args = append(args, rel)
	out, err := gitWorkspaceOutput(ctx, root, args...)
	if err != nil {
		return WorkspaceFileDetail{}, err
	}
	detail.Diff, detail.DiffTruncated = truncateUTF8(out, maxWorkspaceDiffBytes)
	return detail, nil
}

const workspaceChildRepoUnavailable = "WORKSPACE_CHILD_REPO_UNAVAILABLE"

type workspaceListingPrefixes struct {
	available map[string]string
	children  []string
	partial   bool
}

func (s *Service) workspaceProjectListingRows(ctx context.Context, rec domain.SessionRecord, project domain.ProjectRecord) ([]domain.SessionWorktreeRecord, error) {
	rows, err := s.store.ListSessionWorktrees(ctx, rec.ID)
	if err != nil {
		return nil, err
	}
	children, err := s.store.ListWorkspaceRepos(ctx, project.ID)
	if err != nil {
		return nil, err
	}
	if len(children) == 0 {
		return rows, nil
	}
	rows = slices.Clone(rows)
	if len(rows) == 0 {
		rows = append(rows, domain.SessionWorktreeRecord{
			RepoName: domain.RootWorkspaceRepoName, WorktreePath: rec.Metadata.WorkspacePath,
			BaseSHA: rec.Metadata.DiffBaseSHA, BaseRef: rec.Metadata.DiffBaseRef,
		})
	}
	known := make(map[string]bool, len(rows))
	for _, row := range rows {
		known[row.RepoName] = true
	}
	for _, child := range children {
		if child.GitStatus.WithDefault() != domain.GitStatusReady || known[child.Name] {
			continue
		}
		childPath := filepath.Join(rec.Metadata.WorkspacePath, filepath.FromSlash(child.RelativePath))
		if prefix, ok := workspaceProjectPrefix(rec.Metadata.WorkspacePath, childPath); !ok || prefix == "" {
			return nil, errors.Errorf("invalid registered child path %q", child.RelativePath)
		}
		rows = append(rows, domain.SessionWorktreeRecord{RepoName: child.Name, WorktreePath: childPath, State: "unavailable"})
	}
	return rows, nil
}

// Keep all registered child prefixes excluded from the parent, even when a
// linked worktree can no longer reach its owning repository.
func workspaceProjectListingPrefixes(root string, rows []domain.SessionWorktreeRecord) (workspaceListingPrefixes, error) {
	prefixes := workspaceProjectPrefixes(root, rows)
	listing := workspaceListingPrefixes{available: prefixes, children: nonEmptyWorkspacePrefixes(prefixes)}
	for _, row := range rows {
		prefix, ok := prefixes[row.RepoName]
		if !ok || row.State != "unavailable" && !workspaceRepoUnavailable(row.WorktreePath) {
			continue
		}
		if prefix == "" {
			return workspaceListingPrefixes{}, ports.ErrWorkspaceRepoUnavailable
		}
		delete(prefixes, row.RepoName)
		listing.partial = true
	}
	if listing.partial && len(prefixes) == 0 {
		return workspaceListingPrefixes{}, ports.ErrWorkspaceRepoUnavailable
	}
	return listing, nil
}

func workspaceProjectPrefixes(root string, rows []domain.SessionWorktreeRecord) map[string]string {
	prefixes := map[string]string{}
	for _, row := range rows {
		prefix, ok := workspaceProjectPrefix(root, row.WorktreePath)
		if !ok {
			continue
		}
		prefixes[row.RepoName] = prefix
	}
	return prefixes
}

func workspaceProjectPrefix(root, worktree string) (string, bool) {
	rootAbs, err := filepath.Abs(root)
	if err != nil {
		return "", false
	}
	worktreeAbs, err := filepath.Abs(worktree)
	if err != nil {
		return "", false
	}
	rel, err := filepath.Rel(rootAbs, worktreeAbs)
	if err != nil {
		return "", false
	}
	if rel == "." {
		return "", true
	}
	if rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return "", false
	}
	return filepath.ToSlash(rel), true
}

func nonEmptyWorkspacePrefixes(prefixes map[string]string) []string {
	out := make([]string, 0, len(prefixes))
	for _, prefix := range prefixes {
		if prefix != "" {
			out = append(out, prefix)
		}
	}
	sort.Slice(out, func(i, j int) bool { return len(out[i]) > len(out[j]) })
	return out
}

func workspaceProjectFileTarget(root string, rows []domain.SessionWorktreeRecord, rel string) (domain.SessionWorktreeRecord, string, string, bool) {
	var best domain.SessionWorktreeRecord
	bestPrefix := ""
	bestRel := rel
	found := false
	for _, row := range rows {
		prefix, ok := workspaceProjectPrefix(root, row.WorktreePath)
		if !ok {
			continue
		}
		if prefix == "" {
			if !found {
				best = row
				bestPrefix = ""
				bestRel = rel
				found = true
			}
			continue
		}
		if !strings.HasPrefix(rel, prefix+"/") {
			continue
		}
		if !found || len(prefix) > len(bestPrefix) {
			best = row
			bestPrefix = prefix
			bestRel = strings.TrimPrefix(rel, prefix+"/")
			found = true
		}
	}
	return best, bestPrefix, bestRel, found
}

func aggregateWorkspaceCompare(compares []workspaceCompareTarget) workspaceCompareTarget {
	if len(compares) == 0 {
		return workspaceCompareTarget{Mode: WorkspaceCompareHeadFallback}
	}
	baseFound := false
	fallbackFound := false
	baseSHA := ""
	baseRef := ""
	for _, compare := range compares {
		if compare.Mode != WorkspaceCompareBase {
			fallbackFound = true
			continue
		}
		if !baseFound {
			baseFound = true
			baseSHA = compare.BaseSHA
			baseRef = compare.BaseRef
			continue
		}
		if compare.BaseSHA != baseSHA {
			baseSHA = ""
		}
		if compare.BaseRef != baseRef {
			baseRef = ""
		}
	}
	if !baseFound {
		return workspaceCompareTarget{Mode: WorkspaceCompareHeadFallback}
	}
	if fallbackFound {
		baseSHA = ""
		baseRef = ""
	}
	return workspaceCompareTarget{BaseSHA: baseSHA, BaseRef: baseRef, Mode: WorkspaceCompareBase}
}

func workspacePathExcluded(rel string, prefixes []string) bool {
	for _, prefix := range prefixes {
		if prefix == "" {
			continue
		}
		if rel == prefix || strings.HasPrefix(rel, prefix+"/") {
			return true
		}
	}
	return false
}

func joinWorkspaceRelative(prefix, rel string) string {
	if rel == "" {
		return ""
	}
	if prefix == "" {
		return rel
	}
	return prefix + "/" + rel
}

func scratchWorkspaceFiles(root string) ([]WorkspaceFileSummary, bool, error) {
	rootResolved, err := resolvedWorkspaceRoot(root)
	if err != nil {
		return nil, false, err
	}
	managedByDir := make(map[string]hookutil.ManagedNames)
	var files []WorkspaceFileSummary
	truncated := false
	err = filepath.WalkDir(rootResolved, func(fullPath string, entry fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if fullPath == rootResolved {
			return nil
		}
		relPath, err := filepath.Rel(rootResolved, fullPath)
		if err != nil {
			return err
		}
		rel := filepath.ToSlash(relPath)
		if rel == ".git" || strings.HasPrefix(rel, ".git/") {
			if entry.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		dirPath := filepath.Dir(fullPath)
		managed, ok := managedByDir[dirPath]
		if !ok {
			managed = hookutil.ManagedNamesIn(dirPath)
			managedByDir[dirPath] = managed
		}
		if managed.Match(entry.Name()) {
			if entry.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		if entry.IsDir() {
			return nil
		}
		if scratchAOManagedCopilotProfile(path.Dir(rel), entry.Name(), fullPath) {
			return nil
		}
		info, include, err := scratchWorkspaceFileInfo(rootResolved, fullPath, entry)
		if err != nil {
			return err
		}
		if !include {
			return nil
		}
		if len(files) >= maxWorkspaceFiles {
			truncated = true
			return filepath.SkipAll
		}
		content, binary, sniffTruncated, err := readWorkspaceTextFile(fullPath, 8192)
		if err != nil {
			return err
		}
		// Every scratch file is new, so its additions are its line count, the
		// same figure GetWorkspaceFile reports when the file is opened. The
		// sniff already holds a small file whole; only larger text is reread.
		additions := 0
		if !binary {
			if sniffTruncated {
				additions, _ = countUntrackedTextLines(rootResolved, rel)
			} else {
				additions = textLineCount(content)
			}
		}
		files = append(files, WorkspaceFileSummary{
			Path:      rel,
			Status:    WorkspaceFileAdded,
			Additions: additions,
			Deletions: 0,
			Size:      info.Size(),
			Binary:    binary,
		})
		return nil
	})
	if err != nil {
		return nil, false, err
	}
	sort.Slice(files, func(i, j int) bool { return files[i].Path < files[j].Path })
	return files, truncated, nil
}

func scratchAOManagedCopilotProfile(dir, name, fullPath string) bool {
	if dir != ".github/agents" || !strings.HasPrefix(name, "ao-") || !strings.HasSuffix(name, ".agent.md") {
		return false
	}
	info, err := os.Lstat(fullPath)
	if err != nil || !info.Mode().IsRegular() {
		return false
	}
	content, binary, _, err := readWorkspaceTextFile(fullPath, 64*1024)
	return err == nil && !binary && strings.Contains(content, aoManagedCopilotProfileSentinel)
}

// scratchDirectoryOnlyAOManaged reports whether a directory contains control
// files but no user-visible file. This keeps an otherwise empty .kimi,
// .claude, or similar adapter directory from surviving as a misleading folder
// in the Files tree after its contents have been filtered.
func scratchDirectoryOnlyAOManaged(rootResolved, rel string) bool {
	// AO workspace metadata lives under hidden roots. Avoid recursively probing
	// ordinary scratch directories just to prove that they are user-visible.
	rootName := strings.SplitN(rel, "/", 2)[0]
	if !strings.HasPrefix(rootName, ".") {
		return false
	}
	hasManaged := false
	hasVisible := false
	visited := 0
	managedByDir := make(map[string]hookutil.ManagedNames)
	target := filepath.Join(rootResolved, filepath.FromSlash(rel))
	err := filepath.WalkDir(target, func(fullPath string, entry fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if fullPath != target {
			visited++
			if visited > maxWorkspaceFiles {
				hasVisible = true
				return filepath.SkipAll
			}
		}
		if entry.IsDir() {
			if entry.Name() == ".git" && fullPath != target {
				return filepath.SkipDir
			}
			return nil
		}
		pathRel, err := filepath.Rel(rootResolved, fullPath)
		if err != nil {
			return err
		}
		workspaceRel := filepath.ToSlash(pathRel)
		dirPath := filepath.Dir(fullPath)
		managed, ok := managedByDir[dirPath]
		if !ok {
			managed = hookutil.ManagedNamesIn(dirPath)
			managedByDir[dirPath] = managed
		}
		if managed.Match(entry.Name()) {
			hasManaged = true
			return nil
		}
		if scratchAOManagedCopilotProfile(path.Dir(workspaceRel), entry.Name(), fullPath) {
			hasManaged = true
			return nil
		}
		_, include, err := scratchWorkspaceFileInfo(rootResolved, fullPath, entry)
		if err != nil {
			return err
		}
		if include {
			hasVisible = true
			return filepath.SkipAll
		}
		return nil
	})
	return err == nil && hasManaged && !hasVisible
}

func isStandaloneScratchWorkspace(rec domain.SessionRecord) bool {
	return rec.IsStandalone() && rec.Kind == domain.KindWorker
}

func scratchWorkspaceFile(root string, id domain.SessionID, rel string) (WorkspaceFileDetail, error) {
	file, info, err := confinedWorkspaceFile(root, rel)
	if err != nil {
		return WorkspaceFileDetail{}, err
	}
	content, binary, truncated, err := readWorkspaceTextFile(file, maxWorkspaceFileBytes)
	if err != nil {
		return WorkspaceFileDetail{}, err
	}
	additions := 0
	if !binary {
		additions = textLineCount(content)
	}
	detail := WorkspaceFileDetail{
		SessionID:        id,
		Path:             rel,
		Status:           WorkspaceFileAdded,
		Additions:        additions,
		Deletions:        0,
		Size:             info.Size(),
		Binary:           binary,
		ContentTruncated: truncated,
		ImageMediaType:   workspaceImageDetailMediaType(rel, binary, false),
		fileModTime:      info.ModTime(),
	}
	if !binary {
		detail.Content = content
	}
	return detail, nil
}

func resolvedWorkspaceRoot(root string) (string, error) {
	rootAbs, err := filepath.Abs(root)
	if err != nil {
		return "", apierr.NotFound("SESSION_WORKSPACE_NOT_FOUND", "Session workspace not found")
	}
	rootResolved, err := resolvedFilesystemPath(rootAbs)
	if err != nil {
		return "", apierr.NotFound("SESSION_WORKSPACE_NOT_FOUND", "Session workspace not found")
	}
	info, err := os.Stat(rootResolved)
	if err != nil || !info.IsDir() {
		return "", apierr.NotFound("SESSION_WORKSPACE_NOT_FOUND", "Session workspace not found")
	}
	return rootResolved, nil
}

func scratchWorkspaceFileInfo(rootResolved, fullPath string, entry fs.DirEntry) (os.FileInfo, bool, error) {
	info, err := entry.Info()
	if err != nil {
		return nil, false, err
	}
	if info.Mode()&os.ModeSymlink == 0 {
		if !info.Mode().IsRegular() {
			return nil, false, nil
		}
		abs, err := filepath.Abs(fullPath)
		if err != nil {
			return nil, false, err
		}
		if !pathWithin(rootResolved, abs) {
			return nil, false, nil
		}
		return info, true, nil
	}
	targetInfo, ok := statScratchFileTarget(fullPath)
	if !ok {
		return nil, false, nil
	}
	resolved, ok := resolvedScratchPath(fullPath)
	if !ok {
		return nil, false, nil
	}
	if !pathWithin(rootResolved, resolved) {
		return nil, false, nil
	}
	return targetInfo, true, nil
}

func statScratchFileTarget(filePath string) (os.FileInfo, bool) {
	info, err := os.Stat(filePath)
	return info, err == nil && !info.IsDir()
}

func resolvedScratchPath(filePath string) (string, bool) {
	resolved, err := resolvedFilesystemPath(filePath)
	return resolved, err == nil
}

// gitLsFilesParts runs the `git ls-files` subprocess, kept separate from the
// (pure, no I/O) merge step in mergeWorkspaceFilePaths so callers can run it
// concurrently with other independent git calls (see workspaceFileSummariesCached).
func gitLsFilesParts(ctx context.Context, root string) ([]string, error) {
	out, err := gitWorkspaceOutput(ctx, root, "ls-files", "-z", "-co", "--exclude-standard")
	if err != nil {
		return nil, err
	}
	return splitNUL(out), nil
}

func mergeWorkspaceFilePaths(parts []string, extraPaths map[string]struct{}) ([]string, bool) {
	paths := make([]string, 0, len(parts))
	seen := map[string]struct{}{}
	truncated := false
	addPath := func(part string) {
		rel := filepath.ToSlash(part)
		if rel == "" {
			return
		}
		if _, ok := seen[rel]; ok {
			return
		}
		seen[rel] = struct{}{}
		if len(paths) >= maxWorkspaceFiles {
			truncated = true
			return
		}
		paths = append(paths, rel)
	}
	extra := make([]string, 0, len(extraPaths))
	for rel := range extraPaths {
		extra = append(extra, rel)
	}
	sort.Strings(extra)
	for _, rel := range extra {
		addPath(rel)
	}
	for _, part := range parts {
		addPath(part)
	}
	return paths, truncated
}

type workspaceChangeSet struct {
	statuses map[string]WorkspaceFileStatus
	counts   map[string][2]int
	previous map[string]string
	// untracked holds paths git diff's machinery doesn't know about relative
	// to base (status "??" from `git status`, absent from `git diff
	// --name-status`) — computed once here so workspaceFileDiff can tell
	// whether to synthesize a diff without its own extra git spawn.
	untracked map[string]struct{}
}

func (c workspaceChangeSet) changedPaths() map[string]struct{} {
	paths := map[string]struct{}{}
	for rel := range c.statuses {
		paths[rel] = struct{}{}
	}
	for rel := range c.counts {
		paths[rel] = struct{}{}
	}
	return paths
}

func workspaceChangeMaps(ctx context.Context, root, base string) (workspaceChangeSet, error) {
	var (
		diffStatuses, statusStatuses map[string]WorkspaceFileStatus
		diffPrevious, statusPrevious map[string]string
		counts                       map[string][2]int
	)
	g, gctx := errgroup.WithContext(ctx)
	g.Go(func() (err error) {
		if base == "HEAD" {
			// An unborn HEAD diffs against the empty tree instead of failing.
			base = headRevOrEmptyTree(gctx, root)
		}
		diffStatuses, diffPrevious, counts, err = workspaceDiffStats(gctx, root, base)
		return err
	})
	g.Go(func() (err error) {
		statusStatuses, statusPrevious, err = workspaceStatuses(gctx, root)
		return err
	})

	if err := g.Wait(); err != nil {
		return workspaceChangeSet{}, err
	}
	statuses := map[string]WorkspaceFileStatus{}
	previous := map[string]string{}
	for rel, status := range diffStatuses {
		statuses[rel] = status
	}
	for rel, prev := range diffPrevious {
		previous[rel] = prev
	}
	for rel, status := range statusStatuses {
		if _, ok := statuses[rel]; ok {
			continue
		}
		statuses[rel] = status
	}
	for rel, prev := range statusPrevious {
		if _, ok := previous[rel]; ok {
			continue
		}
		previous[rel] = prev
	}
	untracked := map[string]struct{}{}
	for rel, status := range statuses {
		if status != WorkspaceFileAdded {
			continue
		}
		// diffStatuses (git diff --name-status against base) is the correct
		// "does git diff machinery know this path" signal — unlike counts
		// (git diff --numstat), which deliberately omits binary files
		// ("-\t-\tpath") even when they ARE tracked relative to base, so
		// counts membership alone would misclassify a tracked binary Added
		// file as untracked.
		if _, ok := diffStatuses[rel]; ok {
			continue
		}
		untracked[rel] = struct{}{}
		if _, ok := counts[rel]; ok {
			continue
		}
		additions, ok := countUntrackedTextLines(root, rel)
		if ok {
			counts[rel] = [2]int{additions, 0}
		}
	}
	return workspaceChangeSet{statuses: statuses, counts: counts, previous: previous, untracked: untracked}, nil
}

// workspaceCommits is the commit list between base and HEAD, newest first,
// and whether older commits were left out of it.
type workspaceCommits struct {
	list      []CommitSummary
	truncated bool
}

// workspaceGitState computes the git-state sections, the commit list between
// base and HEAD, and ahead/behind counts for one worktree root. The four
// section diffs, the commit log, and the ahead/behind lookup are independent
// git subprocesses and run concurrently.
func workspaceGitState(ctx context.Context, root, base string) (WorkspaceFileSections, workspaceCommits, *int, *int, error) {
	var sections WorkspaceFileSections
	var uncommittedTracked []WorkspaceFileSummary
	var commits workspaceCommits
	var ahead, behind *int
	g, gctx := errgroup.WithContext(ctx)
	g.Go(func() (err error) {
		uncommittedTracked, err = workspaceUncommittedTracked(gctx, root)
		return err
	})
	g.Go(func() error {
		statuses, previous, counts, err := workspaceDiffStats(gctx, root, "--cached")
		if err != nil {
			return err
		}
		sections.Staged = buildSectionSummaries(root, statuses, counts, previous)
		return nil
	})
	g.Go(func() error {
		statuses, previous, counts, err := workspaceDiffStats(gctx, root)
		if err != nil {
			return err
		}
		sections.Unstaged = buildSectionSummaries(root, statuses, counts, previous)
		return nil
	})
	g.Go(func() error {
		paths, err := gitUntrackedFiles(gctx, root)
		if err != nil {
			return err
		}
		sections.Untracked = buildUntrackedSummaries(root, paths)
		return nil
	})
	if base = strings.TrimSpace(base); base != "" && base != "HEAD" {
		g.Go(func() error {
			statuses, previous, counts, err := workspaceDiffStats(gctx, root, base, "HEAD")
			if err != nil {
				return err
			}
			sections.Committed = buildSectionSummaries(root, statuses, counts, previous)
			return nil
		})
		g.Go(func() (err error) {
			commits.list, commits.truncated, err = gitCommitLog(gctx, root, base)
			return err
		})
	}
	g.Go(func() error {
		ahead, behind = gitAheadBehind(gctx, root)
		return nil
	})
	if err := g.Wait(); err != nil {
		return WorkspaceFileSections{}, workspaceCommits{}, nil, nil, err
	}
	sections.Uncommitted = mergeUncommittedFiles(uncommittedTracked, sections.Untracked)
	return sections, commits, ahead, behind, nil
}

// workspaceUncommittedTracked lists the tracked changes between HEAD and the
// worktree, staged or not, so a partially staged file is one row. HEAD is
// tried first so the common case costs one Git process; an unborn HEAD then
// diffs against the empty tree, which counts a staged new file's later
// worktree edits too.
func workspaceUncommittedTracked(ctx context.Context, root string) ([]WorkspaceFileSummary, error) {
	statuses, previous, counts, err := workspaceDiffStats(ctx, root, "HEAD")
	if err != nil {
		head := headRevOrEmptyTree(ctx, root)
		if head == "HEAD" {
			return nil, err
		}
		statuses, previous, counts, err = workspaceDiffStats(ctx, root, head)
		if err != nil {
			return nil, err
		}
	}
	return buildSectionSummaries(root, statuses, counts, previous), nil
}

// mergeUncommittedFiles combines tracked HEAD..worktree rows with untracked
// rows into one path-sorted Uncommitted section. Git keeps the two sets
// disjoint; should a path appear in both, the tracked row wins, as the
// combined change maps prefer git diff over git status.
func mergeUncommittedFiles(tracked, untracked []WorkspaceFileSummary) []WorkspaceFileSummary {
	files := make([]WorkspaceFileSummary, 0, len(tracked)+len(untracked))
	seen := make(map[string]struct{}, len(tracked))
	for _, file := range tracked {
		seen[file.Path] = struct{}{}
		files = append(files, file)
	}
	for _, file := range untracked {
		if _, ok := seen[file.Path]; !ok {
			files = append(files, file)
		}
	}
	sort.Slice(files, func(i, j int) bool { return files[i].Path < files[j].Path })
	return files
}

// workspaceUncommittedFiles computes one workspace-project worktree's
// Uncommitted section, with paths carrying the repository's display prefix.
// Workspace projects have no other sections, so this runs its own untracked
// listing instead of sharing workspaceGitSections' one.
func workspaceUncommittedFiles(ctx context.Context, root, prefix string, excludePrefixes []string) ([]WorkspaceFileSummary, error) {
	var tracked, untracked []WorkspaceFileSummary
	g, gctx := errgroup.WithContext(ctx)
	g.Go(func() (err error) {
		tracked, err = workspaceUncommittedTracked(gctx, root)
		return err
	})
	g.Go(func() error {
		paths, err := gitUntrackedFiles(gctx, root)
		if err != nil {
			return err
		}
		untracked = buildUntrackedSummaries(root, paths)
		return nil
	})
	if err := g.Wait(); err != nil {
		return nil, err
	}
	merged := mergeUncommittedFiles(tracked, untracked)
	files := make([]WorkspaceFileSummary, 0, len(merged))
	for _, file := range merged {
		if workspacePathExcluded(file.Path, excludePrefixes) {
			continue
		}
		file.Path = joinWorkspaceRelative(prefix, file.Path)
		file.PreviousPath = joinWorkspaceRelative(prefix, file.PreviousPath)
		files = append(files, file)
	}
	return files, nil
}

// workspaceEmptyTrees caches each repository's empty-tree object name, which
// depends only on the repository's immutable hash algorithm.
var workspaceEmptyTrees sync.Map

// workspaceEmptyTree names the empty tree in root's object format (SHA-1 or
// SHA-256). hash-object without -w computes the name and writes nothing; git
// resolves the empty tree without it existing in the object store.
func workspaceEmptyTree(ctx context.Context, root string) (string, bool) {
	if cached, ok := workspaceEmptyTrees.Load(root); ok {
		if tree, ok := cached.(string); ok {
			return tree, true
		}
	}
	out, err := gitWorkspaceOutput(ctx, root, "hash-object", "-t", "tree", os.DevNull)
	if err != nil {
		return "", false
	}
	tree := strings.TrimSpace(out)
	if tree == "" {
		return "", false
	}
	workspaceEmptyTrees.Store(root, tree)
	return tree, true
}

// headRevOrEmptyTree is the "before" side of the uncommitted scope: HEAD, or
// the empty tree while HEAD is unborn so every file in the worktree is an
// addition. It falls back to "HEAD" when neither resolves, which lets the
// caller's own Git command report the failure.
func headRevOrEmptyTree(ctx context.Context, root string) string {
	if _, ok := gitRevision(ctx, root, "HEAD"); ok {
		return "HEAD"
	}
	if tree, ok := workspaceEmptyTree(ctx, root); ok {
		return tree
	}
	return "HEAD"
}

// buildSectionSummaries turns a diff's name-status/numstat maps into sorted
// WorkspaceFileSummary rows.
func buildSectionSummaries(root string, statuses map[string]WorkspaceFileStatus, counts map[string][2]int, previous map[string]string) []WorkspaceFileSummary {
	paths := make([]string, 0, len(statuses))
	for rel := range statuses {
		paths = append(paths, rel)
	}
	sort.Strings(paths)
	files := make([]WorkspaceFileSummary, 0, len(paths))
	for _, rel := range paths {
		status := statuses[rel]
		additions, deletions := counts[rel][0], counts[rel][1]
		size, binary := workspaceFileSizeAndBinary(root, rel, status)
		files = append(files, WorkspaceFileSummary{
			Path:         rel,
			PreviousPath: previous[rel],
			Status:       status,
			Additions:    additions,
			Deletions:    deletions,
			Size:         size,
			Binary:       binary,
		})
	}
	return files
}

// buildUntrackedSummaries turns a set of untracked paths into sorted
// WorkspaceFileSummary rows, counting text lines the same way the base..
// worktree Files list treats an untracked added file.
func buildUntrackedSummaries(root string, paths []string) []WorkspaceFileSummary {
	sorted := append([]string(nil), paths...)
	sort.Strings(sorted)
	files := make([]WorkspaceFileSummary, 0, len(sorted))
	for _, rel := range sorted {
		rel = filepath.ToSlash(rel)
		additions, _ := countUntrackedTextLines(root, rel)
		size, binary := workspaceFileSizeAndBinary(root, rel, WorkspaceFileAdded)
		files = append(files, WorkspaceFileSummary{Path: rel, Status: WorkspaceFileAdded, Additions: additions, Size: size, Binary: binary})
	}
	return files
}

// workspaceSummaryFromFiles aggregates the base..worktree Files list
// (excluding unmodified entries) into panel-header totals.
func workspaceSummaryFromFiles(files []WorkspaceFileSummary) WorkspaceSummary {
	var summary WorkspaceSummary
	for _, file := range files {
		if file.Status == WorkspaceFileUnmodified {
			continue
		}
		summary.Files++
		summary.Additions += file.Additions
		summary.Deletions += file.Deletions
	}
	return summary
}

// gitUntrackedFiles lists untracked, non-ignored files in the worktree.
func gitUntrackedFiles(ctx context.Context, root string) ([]string, error) {
	out, err := gitWorkspaceOutput(ctx, root, "ls-files", "-z", "-o", "--exclude-standard")
	if err != nil {
		return nil, err
	}
	return splitNUL(out), nil
}

// gitCommitLog lists the commits reachable from HEAD but not base, newest
// first, up to maxCommitLogCommits of them. truncated reports that older
// commits were left out.
func gitCommitLog(ctx context.Context, root, base string) ([]CommitSummary, bool, error) {
	commits, changes, counts, truncated, err := gitCommitLogChanges(ctx, root, base+"..HEAD", maxCommitLogCommits, maxCommitLogBytes)
	if err != nil {
		return nil, false, err
	}
	for i := range commits {
		change := changes[commits[i].SHA]
		commits[i].Files = buildSectionSummaries(root, change.statuses, counts[commits[i].SHA], change.previous)
	}
	return commits, truncated, nil
}

// gitCommitLogChanges is gitCommitLogChangesArgs for one revision range.
func gitCommitLogChanges(ctx context.Context, root, revRange string, maxCommits, maxBytes int) ([]CommitSummary, map[string]commitChangeSet, map[string]map[string][2]int, bool, error) {
	return gitCommitLogChangesArgs(ctx, root, []string{revRange}, maxCommits, maxBytes)
}

// gitCommitLogChangesArgs lists up to maxCommits commits selected by revArgs
// (a range, or e.g. --first-parent and a tip), newest first, with each
// commit's name-status changes and numstat counts. Both are collected in two
// Git passes, rather than spawning Git once or twice for every commit, and
// each pass keeps at most maxBytes of output. A commit either fits whole in
// both passes or is left out, never listed with part of its files. truncated
// reports that older commits were left out.
func gitCommitLogChangesArgs(ctx context.Context, root string, revArgs []string, maxCommits, maxBytes int) ([]CommitSummary, map[string]commitChangeSet, map[string]map[string][2]int, bool, error) {
	// Reading one commit past the cap tells a full list from a truncated one.
	maxCount := "--max-count=" + strconv.Itoa(maxCommits+1)
	statusArgs := append([]string{"log", maxCount, "--encoding=UTF-8", "--format=%x1e%H%x1f%s%x1f%an%x1f%aI", "--name-status", "--find-renames", "-z"}, revArgs...)
	numstatArgs := append([]string{"log", maxCount, "--format=%x1e%H", "--numstat", "--find-renames", "-z"}, revArgs...)
	var statusOutput, numstatOutput string
	var statusCapped, numstatCapped bool
	g, gctx := errgroup.WithContext(ctx)
	g.Go(func() (err error) {
		statusOutput, statusCapped, err = gitWorkspaceOutputCapped(gctx, root, maxBytes, statusArgs...)
		return err
	})
	g.Go(func() (err error) {
		numstatOutput, numstatCapped, err = gitWorkspaceOutputCapped(gctx, root, maxBytes, numstatArgs...)
		return err
	})
	if err := g.Wait(); err != nil {
		return nil, nil, nil, false, err
	}
	commits, changes := parseCommitStatusLog(wholeCommitChunks(statusOutput, statusCapped))
	counts := parseCommitNumstatLog(wholeCommitChunks(numstatOutput, numstatCapped))
	truncated := statusCapped || numstatCapped
	if numstatCapped {
		// Past the numstat pass's last whole commit, text files would read as
		// binary for want of counts.
		for i, commit := range commits {
			if _, ok := counts[commit.SHA]; !ok {
				commits = commits[:i]
				break
			}
		}
	}
	if len(commits) > maxCommits {
		commits = commits[:maxCommits]
		truncated = true
	}
	return commits, changes, counts, truncated, nil
}

// wholeCommitChunks drops the commit a capped git log pass stopped partway
// through. Every commit's chunk starts with \x1e, so all output before the
// last one is whole.
func wholeCommitChunks(out string, capped bool) string {
	if !capped {
		return out
	}
	if end := strings.LastIndexByte(out, '\x1e'); end >= 0 {
		return out[:end]
	}
	return ""
}

type commitChangeSet struct {
	statuses map[string]WorkspaceFileStatus
	previous map[string]string
}

func parseCommitStatusLog(out string) ([]CommitSummary, map[string]commitChangeSet) {
	chunks := strings.Split(out, "\x1e")
	commits := make([]CommitSummary, 0, len(chunks)-1)
	changes := make(map[string]commitChangeSet, len(chunks)-1)
	for _, chunk := range chunks[1:] {
		headerEnd := strings.IndexByte(chunk, 0)
		if headerEnd < 0 {
			continue
		}
		fields := strings.Split(chunk[:headerEnd], "\x1f")
		if len(fields) < 4 {
			continue
		}
		timestamp, _ := time.Parse(time.RFC3339, fields[3])
		commit := CommitSummary{SHA: fields[0], Subject: fields[1], Author: fields[2], Timestamp: timestamp}
		statuses, previous := parseNameStatusOutput(strings.TrimLeft(chunk[headerEnd+1:], "\r\n"))
		commits = append(commits, commit)
		changes[commit.SHA] = commitChangeSet{statuses: statuses, previous: previous}
	}
	return commits, changes
}

func parseCommitNumstatLog(out string) map[string]map[string][2]int {
	result := map[string]map[string][2]int{}
	for _, chunk := range strings.Split(out, "\x1e")[1:] {
		headerEnd := strings.IndexByte(chunk, 0)
		if headerEnd < 0 {
			continue
		}
		sha := strings.TrimSpace(chunk[:headerEnd])
		if sha == "" {
			continue
		}
		result[sha] = parseNumstatOutput(strings.TrimLeft(chunk[headerEnd+1:], "\x00\r\n"))
	}
	return result
}

// gitAheadBehind reports HEAD's commit counts against its upstream, falling
// back to origin/<branch> when no upstream is configured. Both return values
// are nil when neither can be resolved (detached HEAD, no remote, git
// failure) — that means "no push/pull data," not an error worth propagating.
func gitAheadBehind(ctx context.Context, root string) (*int, *int) {
	ref, err := gitWorkspaceOutput(ctx, root, "rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}")
	upstream := strings.TrimSpace(ref)
	if err != nil || upstream == "" {
		branchOut, branchErr := gitWorkspaceOutput(ctx, root, "rev-parse", "--abbrev-ref", "HEAD")
		branch := strings.TrimSpace(branchOut)
		if branchErr != nil || branch == "" || branch == "HEAD" {
			return nil, nil
		}
		candidate := "origin/" + branch
		if !gitCommitExists(ctx, root, candidate) {
			return nil, nil
		}
		upstream = candidate
	}
	out, err := gitWorkspaceOutput(ctx, root, "rev-list", "--left-right", "--count", "HEAD..."+upstream)
	if err != nil {
		return nil, nil
	}
	fields := strings.Fields(strings.TrimSpace(out))
	if len(fields) != 2 {
		return nil, nil
	}
	aheadCount, aheadErr := strconv.Atoi(fields[0])
	behindCount, behindErr := strconv.Atoi(fields[1])
	if aheadErr != nil || behindErr != nil {
		return nil, nil
	}
	return &aheadCount, &behindCount
}

func workspaceStatuses(ctx context.Context, root string) (map[string]WorkspaceFileStatus, map[string]string, error) {
	out, err := gitWorkspaceOutput(ctx, root, "status", "--porcelain=v1", "-z", "--untracked-files=all")
	if err != nil {
		return nil, nil, err
	}
	parts := splitNUL(out)
	statuses := map[string]WorkspaceFileStatus{}
	previous := map[string]string{}
	for i := 0; i < len(parts); i++ {
		entry := parts[i]
		if len(entry) < 4 {
			continue
		}
		xy := entry[:2]
		rel := filepath.ToSlash(entry[3:])
		statuses[rel] = classifyWorkspaceStatus(xy)
		if strings.ContainsAny(xy, "RC") && i+1 < len(parts) {
			previous[rel] = filepath.ToSlash(parts[i+1])
			i++
		}
	}
	return statuses, previous, nil
}

func classifyWorkspaceStatus(xy string) WorkspaceFileStatus {
	switch {
	case xy == "??", strings.Contains(xy, "A"):
		return WorkspaceFileAdded
	case strings.ContainsAny(xy, "RC"):
		return WorkspaceFileRenamed
	case strings.Contains(xy, "D"):
		return WorkspaceFileDeleted
	case strings.ContainsAny(xy, "M"):
		return WorkspaceFileModified
	default:
		return WorkspaceFileModified
	}
}

// workspaceDiffStats obtains status, rename sources and line counts in one
// Git traversal. Separate name-status and numstat calls each rescan the worktree.
func workspaceDiffStats(ctx context.Context, root string, revArgs ...string) (map[string]WorkspaceFileStatus, map[string]string, map[string][2]int, error) {
	args := append([]string{"diff", "--raw", "--numstat", "--find-renames", "-z"}, revArgs...)
	args = append(args, "--")
	out, err := gitWorkspaceOutput(ctx, root, args...)
	if err != nil {
		return nil, nil, nil, err
	}
	parts := splitNUL(out)
	statuses := map[string]WorkspaceFileStatus{}
	previous := map[string]string{}
	index := 0
	for index < len(parts) && strings.HasPrefix(parts[index], ":") {
		fields := strings.Fields(parts[index])
		if len(fields) != 5 || index+1 >= len(parts) {
			return nil, nil, nil, errors.Errorf("invalid Git raw diff record")
		}
		code := fields[4]
		oldPath := filepath.ToSlash(parts[index+1])
		newPath := oldPath
		index += 2
		status := classifyNameStatus(code)
		if status == WorkspaceFileRenamed {
			if index >= len(parts) {
				return nil, nil, nil, errors.Errorf("invalid Git rename record")
			}
			newPath = filepath.ToSlash(parts[index])
			index++
			previous[newPath] = oldPath
		}
		statuses[newPath] = status
	}
	return statuses, previous, parseNumstatOutput(strings.Join(parts[index:], "\x00")), nil
}

// workspaceDiffNameStatus runs `git diff --name-status` with the given
// revision arguments (e.g. a single base for base..worktree, "--cached" for
// index..HEAD, or two revisions for a committed range) and parses the result.
func workspaceDiffNameStatus(ctx context.Context, root string, revArgs ...string) (map[string]WorkspaceFileStatus, map[string]string, error) {
	return workspaceDiffNameStatusPaths(ctx, root, revArgs, nil)
}

func workspaceDiffNameStatusPaths(ctx context.Context, root string, revArgs, paths []string) (map[string]WorkspaceFileStatus, map[string]string, error) {
	args := append([]string{"diff", "--name-status", "--find-renames", "-z"}, revArgs...)
	args = append(args, "--")
	args = append(args, paths...)
	out, err := gitWorkspaceOutput(ctx, root, args...)
	if err != nil {
		return nil, nil, err
	}
	statuses, previous := parseNameStatusOutput(out)
	return statuses, previous, nil
}

func parseNameStatusOutput(out string) (map[string]WorkspaceFileStatus, map[string]string) {
	parts := splitNUL(out)
	statuses := map[string]WorkspaceFileStatus{}
	previous := map[string]string{}
	for i := 0; i < len(parts); {
		statusCode, paths, next := parseGitStatusRecord(parts, i)
		i = next
		if statusCode == "" || len(paths) == 0 {
			continue
		}
		status := classifyNameStatus(statusCode)
		rel := filepath.ToSlash(paths[len(paths)-1])
		statuses[rel] = status
		if status == WorkspaceFileRenamed && len(paths) > 1 {
			previous[rel] = filepath.ToSlash(paths[0])
		}
	}
	return statuses, previous
}

func parseGitStatusRecord(parts []string, i int) (string, []string, int) {
	if i >= len(parts) {
		return "", nil, i + 1
	}
	token := parts[i]
	if fields := strings.Split(token, "\t"); len(fields) >= 2 {
		status := fields[0]
		if status == "" {
			return "", nil, i + 1
		}
		if strings.HasPrefix(status, "R") || strings.HasPrefix(status, "C") {
			if len(fields) >= 3 {
				return status, []string{fields[1], fields[2]}, i + 1
			}
			return status, fields[1:], i + 1
		}
		return status, []string{fields[1]}, i + 1
	}
	status := token
	if strings.HasPrefix(status, "R") || strings.HasPrefix(status, "C") {
		if i+2 >= len(parts) {
			return status, nil, len(parts)
		}
		return status, []string{parts[i+1], parts[i+2]}, i + 3
	}
	if i+1 >= len(parts) {
		return status, nil, len(parts)
	}
	return status, []string{parts[i+1]}, i + 2
}

func classifyNameStatus(status string) WorkspaceFileStatus {
	switch status[0] {
	case 'A':
		return WorkspaceFileAdded
	case 'D':
		return WorkspaceFileDeleted
	case 'R', 'C':
		return WorkspaceFileRenamed
	case 'M', 'T':
		return WorkspaceFileModified
	default:
		return WorkspaceFileModified
	}
}

// workspaceDiffNumstat runs `git diff --numstat` with the given revision
// arguments; see workspaceDiffNameStatus for the argument forms.
func workspaceDiffNumstat(ctx context.Context, root string, revArgs ...string) (map[string][2]int, error) {
	return workspaceDiffNumstatPaths(ctx, root, revArgs, nil)
}

func workspaceDiffNumstatPaths(ctx context.Context, root string, revArgs, paths []string) (map[string][2]int, error) {
	args := append([]string{"diff", "--numstat", "--find-renames", "-z"}, revArgs...)
	args = append(args, "--")
	args = append(args, paths...)
	out, err := gitWorkspaceOutput(ctx, root, args...)
	if err != nil {
		return nil, err
	}
	return parseNumstatOutput(out), nil
}

func parseNumstatOutput(out string) map[string][2]int {
	counts := map[string][2]int{}
	parts := splitNUL(out)
	for i := 0; i < len(parts); {
		fields := strings.SplitN(parts[i], "\t", 3)
		i++
		if len(fields) < 3 {
			continue
		}
		additions, addOK := parseNumstatField(fields[0])
		deletions, delOK := parseNumstatField(fields[1])
		if !addOK || !delOK {
			if fields[2] == "" && i+2 <= len(parts) {
				i += 2
			}
			continue
		}
		rel := fields[2]
		if rel == "" && i+2 <= len(parts) {
			rel = parts[i+1]
			i += 2
		}
		if rel == "" {
			continue
		}
		counts[filepath.ToSlash(rel)] = [2]int{additions, deletions}
	}
	return counts
}

func parseNumstatField(raw string) (int, bool) {
	if raw == "-" {
		return 0, false
	}
	n, err := strconv.Atoi(raw)
	return n, err == nil
}

func workspaceFileSizeAndBinary(root, rel string, status WorkspaceFileStatus) (int64, bool) {
	if status == WorkspaceFileDeleted {
		return 0, false
	}
	file, info, err := confinedWorkspaceFile(root, rel)
	if err != nil {
		return 0, false
	}
	_, binary, _, err := readWorkspaceTextFile(file, 8192)
	if err != nil {
		return info.Size(), false
	}
	return info.Size(), binary
}

func workspaceFileDiff(ctx context.Context, root, base, rel string, status WorkspaceFileStatus, section WorkspaceFileSection, previousPath, content string, binary, untracked bool) (string, bool, error) {
	if status == WorkspaceFileUnmodified {
		return "", false, nil
	}
	if status == WorkspaceFileAdded && untracked {
		if binary {
			return "", false, nil
		}
		diff := syntheticAddedFileDiff(rel, content)
		truncatedDiff, truncated := truncateUTF8(diff, maxWorkspaceDiffBytes)
		return truncatedDiff, truncated, nil
	}
	// staged mirrors the `--cached` diff sections.Staged is built from (index
	// vs HEAD); unstaged mirrors the bare diff sections.Unstaged is built from
	// (worktree vs index); uncommitted mirrors sections.Uncommitted (worktree
	// vs HEAD). Anything else falls back to base..worktree, the combined
	// change shown before per-section diffs existed.
	args := []string{"diff", "--no-ext-diff", "--no-textconv", "--find-renames", "--unified=3"}
	switch section {
	case WorkspaceFileSectionUncommitted:
		args = append(args, headRevOrEmptyTree(ctx, root))
	case WorkspaceFileSectionStaged:
		args = append(args, "--cached")
	case WorkspaceFileSectionUnstaged:
		// No revision arg: worktree vs index.
	default:
		args = append(args, base)
	}
	args = append(args, "--")
	if status == WorkspaceFileRenamed && previousPath != "" {
		args = append(args, previousPath)
	}
	args = append(args, rel)
	out, err := gitWorkspaceOutput(ctx, root, args...)
	if err != nil {
		return "", false, err
	}
	truncatedDiff, truncated := truncateUTF8(out, maxWorkspaceDiffBytes)
	return truncatedDiff, truncated, nil
}

func syntheticAddedFileDiff(rel, content string) string {
	lines := strings.SplitAfter(content, "\n")
	if len(lines) == 1 && lines[0] == "" {
		lines = nil
	}
	var b strings.Builder
	fmt.Fprintf(&b, "diff --git a/%s b/%s\n", rel, rel)
	b.WriteString("new file mode 100644\n")
	b.WriteString("--- /dev/null\n")
	fmt.Fprintf(&b, "+++ b/%s\n", rel)
	fmt.Fprintf(&b, "@@ -0,0 +1,%d @@\n", len(lines))
	for _, line := range lines {
		b.WriteByte('+')
		b.WriteString(line)
		if !strings.HasSuffix(line, "\n") {
			b.WriteByte('\n')
		}
	}
	return b.String()
}

func confinedWorkspaceFile(root, rel string) (string, os.FileInfo, error) {
	clean, err := cleanWorkspaceRelativePath(rel)
	if err != nil {
		return "", nil, err
	}
	rootAbs, err := filepath.Abs(root)
	if err != nil {
		return "", nil, apierr.NotFound("SESSION_WORKSPACE_NOT_FOUND", "Session workspace not found")
	}
	rootResolved, err := resolvedFilesystemPath(rootAbs)
	if err != nil {
		return "", nil, apierr.NotFound("SESSION_WORKSPACE_NOT_FOUND", "Session workspace not found")
	}
	rootInfo, err := os.Stat(rootResolved)
	if err != nil || !rootInfo.IsDir() {
		return "", nil, apierr.NotFound("SESSION_WORKSPACE_NOT_FOUND", "Session workspace not found")
	}
	target := filepath.Join(rootResolved, filepath.FromSlash(clean))
	targetAbs, err := filepath.Abs(target)
	if err != nil || !pathWithin(rootResolved, targetAbs) {
		return "", nil, apierr.Invalid("INVALID_WORKSPACE_PATH", "path escapes session workspace", nil)
	}
	resolved := rootResolved
	for _, part := range strings.Split(clean, "/") {
		resolved = filepath.Join(resolved, part)
		resolved, err = resolvedFilesystemPath(resolved)
		if err != nil {
			return "", nil, apierr.NotFound("WORKSPACE_FILE_NOT_FOUND", "Workspace file not found")
		}
		if !pathWithin(rootResolved, resolved) {
			return "", nil, apierr.Invalid("INVALID_WORKSPACE_PATH", "path escapes session workspace", nil)
		}
	}
	info, err := os.Stat(resolved)
	if err != nil {
		return "", nil, apierr.NotFound("WORKSPACE_FILE_NOT_FOUND", "Workspace file not found")
	}
	if info.IsDir() {
		return "", nil, apierr.Invalid("WORKSPACE_PATH_IS_DIRECTORY", "Workspace path is a directory", nil)
	}
	return resolved, info, nil
}

func cleanWorkspaceRelativePath(raw string) (string, error) {
	// Backslash is a path separator only on Windows. Everywhere else it is a
	// legal filename character, so folding it here makes a file named `a\b.txt`
	// unopenable — and worse, silently resolves it to `a/b.txt`, a different
	// file that may well exist.
	normalized := raw
	if runtime.GOOS == "windows" {
		normalized = strings.ReplaceAll(raw, "\\", "/")
	}
	// Spaces at either end are part of a real name (`notes.txt ` is not
	// `notes.txt`), so they are only checked, never trimmed.
	trimmed := strings.TrimSpace(normalized)
	if trimmed == "" || path.IsAbs(trimmed) || filepath.IsAbs(raw) || filepath.VolumeName(raw) != "" {
		return "", apierr.Invalid("INVALID_WORKSPACE_PATH", "workspace path must be relative", nil)
	}
	clean := path.Clean(normalized)
	if clean == "." || clean == ".." || strings.HasPrefix(clean, "../") {
		return "", apierr.Invalid("INVALID_WORKSPACE_PATH", "path escapes session workspace", nil)
	}
	return clean, nil
}

func pathWithin(root, target string) bool {
	rel, err := filepath.Rel(root, target)
	return err == nil && rel != "." && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}

func readWorkspaceTextFile(file string, limit int) (string, bool, bool, error) {
	handle, err := os.Open(file)
	if err != nil {
		return "", false, false, apierr.NotFound("WORKSPACE_FILE_NOT_FOUND", "Workspace file not found")
	}
	defer func() { _ = handle.Close() }()
	data, err := io.ReadAll(io.LimitReader(handle, int64(limit+1)))
	if err != nil {
		return "", false, false, err
	}
	truncated := len(data) > limit
	if truncated {
		data = data[:limit]
	}
	if bytes.IndexByte(data, 0) >= 0 {
		return "", true, truncated, nil
	}
	if !utf8.Valid(data) && truncated {
		// A bounded preview can end in the middle of a valid multi-byte rune.
		// Remove only that possible partial suffix; invalid UTF-8 elsewhere is
		// still classified as binary below.
		for trim := 1; trim < utf8.UTFMax && trim < len(data); trim++ {
			if candidate := data[:len(data)-trim]; utf8.Valid(candidate) {
				data = candidate
				break
			}
		}
	}
	if !utf8.Valid(data) {
		return "", true, truncated, nil
	}
	return string(data), false, truncated, nil
}

func isBinary(data []byte) bool {
	return bytes.IndexByte(data, 0) >= 0 || !utf8.Valid(data)
}

func countUntrackedTextLines(root, rel string) (int, bool) {
	file, _, err := confinedWorkspaceFile(root, rel)
	if err != nil {
		return 0, false
	}
	content, binary, _, err := readWorkspaceTextFile(file, maxWorkspaceFileBytes)
	if err != nil || binary {
		return 0, false
	}
	if content == "" {
		return 0, true
	}
	return textLineCount(content), true
}

func textLineCount(content string) int {
	if content == "" {
		return 0
	}
	return strings.Count(content, "\n") + btoi(!strings.HasSuffix(content, "\n"))
}

func truncateUTF8(in string, limit int) (string, bool) {
	if len(in) <= limit {
		return in, false
	}
	end := 0
	for i := range in {
		if i > limit {
			break
		}
		end = i
	}
	if end == 0 {
		end = limit
	}
	return in[:end], true
}

// workspaceGitCommand builds the non-interactive, hook-free Git command every
// workspace read runs, before any output handling.
func workspaceGitCommand(ctx context.Context, root string, args ...string) *exec.Cmd {
	globalArgs := make([]string, 0, 10+len(args))
	globalArgs = append(globalArgs, "--no-pager", "--no-optional-locks", "-c", "core.hooksPath="+os.DevNull, "-c", "diff.external=", "-c", "core.fsmonitor=false", "-C", root)
	cmd := aoprocess.CommandContext(ctx, "git", append(globalArgs, args...)...)
	cmd.Env = append(os.Environ(), "GIT_TERMINAL_PROMPT=0", "GCM_INTERACTIVE=Never")
	return cmd
}

func gitWorkspaceOutput(ctx context.Context, root string, args ...string) (string, error) {
	return gitWorkspaceOutputEnv(ctx, root, nil, args...)
}

// gitWorkspaceOutputEnv is gitWorkspaceOutput with extra environment entries,
// such as a scratch GIT_INDEX_FILE.
func gitWorkspaceOutputEnv(ctx context.Context, root string, env []string, args ...string) (string, error) {
	cmd := workspaceGitCommand(ctx, root, args...)
	cmd.Env = append(cmd.Env, env...)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	out, err := cmd.Output()
	if err != nil {
		detail := strings.TrimSpace(stderr.String())
		if stdout := strings.TrimSpace(string(out)); stdout != "" {
			if detail != "" {
				detail += ": "
			}
			detail += stdout
		}
		// A git command against a worktree whose owning repository has been
		// deleted from disk fails with an opaque exit-128 the caller can't act
		// on. Detect that single condition so the session read surface maps to
		// a clean 404 (PROJECT_FOLDER_MISSING) instead of a raw 500.
		if workspaceRepoUnavailable(root) {
			return "", errors.Errorf("git -C %s %s: %w", root, strings.Join(args, " "), ports.ErrWorkspaceRepoUnavailable)
		}
		return "", classifyWorkspaceGitError(ctx, root, strings.Join(args, "\x00"), err, detail)
	}
	noteWorkspaceGitReadOK(root, strings.Join(args, "\x00"))
	return string(out), nil
}

type cappedWorkspaceOutput struct {
	buffer    bytes.Buffer
	limit     int
	truncated bool
}

func (w *cappedWorkspaceOutput) Write(p []byte) (int, error) {
	written := len(p)
	remaining := w.limit - w.buffer.Len()
	if remaining > 0 {
		if remaining > len(p) {
			remaining = len(p)
		}
		_, _ = w.buffer.Write(p[:remaining])
	}
	if remaining < len(p) {
		w.truncated = true
	}
	return written, nil
}

// gitWorkspaceOutputCapped drains all output while retaining only a bounded
// prefix, preventing large diffs from becoming an unbounded in-memory buffer.
func gitWorkspaceOutputCapped(ctx context.Context, root string, limit int, args ...string) (string, bool, error) {
	cmd := workspaceGitCommand(ctx, root, args...)
	stdout := &cappedWorkspaceOutput{limit: limit}
	stderr := &cappedWorkspaceOutput{limit: 64 * 1024}
	cmd.Stdout = stdout
	cmd.Stderr = stderr
	if err := cmd.Run(); err != nil {
		if workspaceRepoUnavailable(root) {
			return "", false, errors.Errorf("workspace git command: %w", ports.ErrWorkspaceRepoUnavailable)
		}
		return "", false, classifyWorkspaceGitError(ctx, root, strings.Join(args, "\x00"), err, strings.TrimSpace(stderr.buffer.String()))
	}
	noteWorkspaceGitReadOK(root, strings.Join(args, "\x00"))
	return stdout.buffer.String(), stdout.truncated, nil
}

// classifyWorkspaceGitError keeps repository-read failures actionable at the
// HTTP boundary. The old code returned raw exec.ExitError values, which the
// envelope rendered as an indistinguishable INTERNAL_ERROR. Context deadlines
// remain discoverable by the envelope's transient mapper, while lock/contention
// failures are explicitly retryable.
func classifyWorkspaceGitError(ctx context.Context, root, operation string, err error, detail string) error {
	if ctx.Err() != nil {
		return ctx.Err()
	}
	lower := strings.ToLower(detail)
	for _, marker := range []string{
		"index.lock",
		"unable to create",
		"could not lock",
		"resource temporarily unavailable",
		"another git process",
	} {
		if strings.Contains(lower, marker) {
			return apierr.Unavailable("WORKSPACE_GIT_BUSY", "Workspace Git state is temporarily unavailable")
		}
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return context.DeadlineExceeded
	}
	failed := apierr.Internal("WORKSPACE_GIT_READ_FAILED", "Unable to read workspace Git state")
	if repeatedWorkspaceGitFailure(root, operation, err, detail) {
		return sentryobs.Repeat(failed)
	}
	return failed
}

// workspaceGitFailures holds each workspace root and operation's last reported
// failure state. The desktop polls these reads, so a repository stuck in one
// broken state answered every poll with a 500 and one Sentry event
// (AO-DAEMON-9: 13k events from 14 installs). A root reports once per state
// change; only a successful read of the same operation re-arms it. Separate
// operations and workspaces cannot re-arm each other.
type workspaceGitFailureKey struct{ root, operation string }

var workspaceGitFailures sync.Map

// repeatedWorkspaceGitFailure records root's failure state and reports
// whether it is the one already reported. The state stays in memory.
func repeatedWorkspaceGitFailure(root, operation string, err error, detail string) bool {
	code := -1
	var exitErr *exec.ExitError
	if errors.As(err, &exitErr) {
		code = exitErr.ExitCode()
	}
	firstLine, _, _ := strings.Cut(detail, "\n")
	state := strconv.Itoa(code) + "|" + firstLine
	previous, loaded := workspaceGitFailures.Swap(workspaceGitFailureKey{root, operation}, state)
	return loaded && previous == state
}

// noteWorkspaceGitReadOK re-arms reporting for root after a read succeeds.
func noteWorkspaceGitReadOK(root, operation string) {
	workspaceGitFailures.Delete(workspaceGitFailureKey{root, operation})
}

// workspaceRepoUnavailable reports whether a worktree root can no longer reach
// its owning repository on disk. A git worktree keeps a `.git` file at its
// root whose `gitdir:` line points at the owning repository's common git
// directory; when that repository has been deleted the pointed-to path no
// longer exists and git fails with "not a git repository". A plain checkout
// instead keeps its metadata in a `.git` directory at the root, whose absence
// is the equivalent signal. Only the genuinely-gone-repository case returns
// true; any other (available) repository reports false so the original git
// error keeps its existing semantics.
func workspaceRepoUnavailable(root string) bool {
	gitPath := filepath.Join(root, ".git")
	info, err := os.Stat(gitPath)
	if err != nil {
		return os.IsNotExist(err)
	}
	if !info.Mode().IsRegular() {
		return false
	}
	data, err := os.ReadFile(gitPath)
	if err != nil {
		return os.IsNotExist(err)
	}
	gitdir, ok := parseGitDirFile(string(data))
	if !ok {
		return false
	}
	if !filepath.IsAbs(gitdir) {
		gitdir = filepath.Join(root, gitdir)
	}
	info, err = os.Stat(gitdir)
	if err != nil || !info.IsDir() {
		return os.IsNotExist(err)
	}
	// A linked worktree's per-worktree gitdir can survive after the common
	// repository disappears. Git follows commondir and fails every read.
	// Resolve it relative to gitdir, including on Windows drive paths.
	commonFile, err := os.ReadFile(filepath.Join(gitdir, "commondir"))
	if err != nil {
		return false
	}
	commonDir := strings.TrimSpace(string(commonFile))
	if commonDir == "" {
		return false
	}
	if !filepath.IsAbs(commonDir) {
		commonDir = filepath.Join(gitdir, commonDir)
	}
	_, err = os.Stat(commonDir)
	return os.IsNotExist(err)
}

// parseGitDirFile extracts the path from a git worktree `.git` file's
// "gitdir: <path>" line.
func parseGitDirFile(content string) (string, bool) {
	for _, line := range strings.Split(content, "\n") {
		line = strings.TrimSpace(line)
		const prefix = "gitdir:"
		if strings.HasPrefix(line, prefix) {
			gitdir := strings.TrimSpace(strings.TrimPrefix(line, prefix))
			if gitdir != "" {
				return gitdir, true
			}
		}
	}
	return "", false
}

func splitNUL(out string) []string {
	raw := strings.TrimRight(out, "\x00")
	if raw == "" {
		return nil
	}
	return strings.Split(raw, "\x00")
}

func btoi(v bool) int {
	if v {
		return 1
	}
	return 0
}
