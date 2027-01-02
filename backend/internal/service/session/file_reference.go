package session

import (
	"context"
	"io"
	"strings"
	"unicode/utf8"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
	previewutil "github.com/OrchestratorInc/agent-orchestrator/backend/internal/preview"
	"github.com/OrchestratorInc/agent-orchestrator/backend/pkg/workspacereader"
)

// FileReferenceResolution is derived on demand. Captured code is never rewritten.
type FileReferenceResolution struct {
	State         string `json:"state" enum:"unchanged,changed,unavailable,moved"`
	Reason        string `json:"reason,omitempty"`
	Path          string `json:"path,omitempty"`
	Line          int    `json:"line,omitempty"`
	EndLine       int    `json:"endLine,omitempty"`
	Side          string `json:"side,omitempty"`
	OldLineOffset int    `json:"oldLineOffset,omitempty"`
	NewLineOffset int    `json:"newLineOffset,omitempty"`
}

// ResolveFileReference checks source availability without modifying captured context.
func (s *Service) ResolveFileReference(ctx context.Context, id domain.SessionID, ref ports.ChatFileReference) (FileReferenceResolution, error) {
	if err := ports.ValidateChatFileReference(ref); err != nil {
		return FileReferenceResolution{}, apierr.Invalid("CHAT_FILE_REFERENCE_INVALID", err.Error(), nil)
	}
	if ref.SessionID != string(id) {
		return FileReferenceResolution{}, apierr.Invalid("CHAT_FILE_REFERENCE_INVALID", "file reference belongs to another session", nil)
	}
	if ref.Truncated {
		return FileReferenceResolution{State: "unavailable", Reason: "truncated"}, nil
	}
	// An explicitly identified PR snapshot must still be the associated comparison.
	if ref.Source.Kind == "pull_request" && ref.Source.Snapshot != "" {
		prs, err := s.store.ListPRsBySession(ctx, id)
		if err != nil {
			return FileReferenceResolution{State: "unavailable"}, nil //nolint:nilerr // Source lookup failures are advisory; captured context remains usable.
		}
		found := false
		for _, pr := range prs {
			if pr.Number == ref.Source.Number && (ref.Source.URL == "" || strings.EqualFold(ref.Source.URL, pr.URL)) {
				// The viewer records its head SHA. Accept the older qualified form too.
				found = ref.Source.Snapshot == pr.HeadSHA || ref.Source.Snapshot == pr.BaseSHA+":"+pr.HeadSHA
				break
			}
		}
		if !found {
			return FileReferenceResolution{State: "unavailable", Reason: "snapshot_changed"}, nil
		}
	}
	readSource := func(side WorkspaceFileBlobSide) (WorkspaceFileRevision, error) {
		switch ref.Source.Kind {
		case "artifact":
			root, err := s.ArtifactLocation(ctx, id)
			if err != nil {
				return WorkspaceFileRevision{}, err
			}
			f, _, _, err := previewutil.OpenWorkspaceFile(root, ref.Path)
			if err != nil {
				return WorkspaceFileRevision{}, err
			}
			defer func() { _ = f.Close() }()
			data, err := io.ReadAll(io.LimitReader(f, 256*1024+1))
			if err != nil {
				return WorkspaceFileRevision{}, err
			}
			return WorkspaceFileRevision{Exists: true, Content: string(data), Binary: !utf8.Valid(data), Truncated: len(data) > 256*1024}, nil
		case "pull_request":
			if ref.CommitSHA != "" {
				return s.GetPRFileRevisionAtCommit(ctx, id, ref.Source.Number, ref.Source.URL, ref.Path, side, ref.CommitSHA)
			}
			return s.GetPRFileRevision(ctx, id, ref.Source.Number, ref.Source.URL, ref.Path, side)
		default:
			if ref.CommitSHA != "" {
				return s.GetWorkspaceSelectionFileRevision(ctx, id, WorkspaceSelectionRevisionInput{Path: ref.Path, Side: side, Scope: WorkspaceDiffCommitted, CommitSHA: ref.CommitSHA})
			}
			return s.GetWorkspaceFileRevision(ctx, id, ref.Path, WorkspaceDiffScope(ref.Scope), side, "", "")
		}
	}
	read := memoizeFileReferenceRead(func() string { return ref.Path }, readSource)
	result := resolveCapturedFileRows(ref, read)
	// Follow only the exact previous-path identity reported by Git, never a filename guess.
	if ref.Source.Kind == "workspace" && ref.CommitSHA == "" {
		current, currentErr := read(WorkspaceBlobAfter)
		if currentErr == nil && current.Exists {
			return s.verifyFileReferenceDiff(ctx, id, ref, result, read), nil
		}
		manifest, err := s.GetWorkspaceManifest(ctx, id)
		if err == nil {
			candidate := ""
			for _, file := range manifest.Files {
				if file.PreviousPath == ref.Path {
					if candidate != "" {
						candidate = ""
						break
					}
					candidate = file.Path
				}
			}
			if candidate != "" {
				ref.Path = candidate
				relocated := resolveCapturedFileRows(ref, read)
				// A historical before revision may match even when its current
				// path disappeared. Check the destination through the viewer service.
				if _, openErr := s.GetWorkspaceFile(ctx, id, candidate, WorkspaceFileSection(ref.Scope)); openErr != nil {
					return FileReferenceResolution{State: "unavailable"}, nil //nolint:nilerr // Source access errors become advisory states; captured context remains usable.
				}
				if relocated.State == "unchanged" || relocated.State == "moved" {
					relocated.State = "moved"
					relocated.Reason = "renamed"
					return s.verifyFileReferenceDiff(ctx, id, ref, relocated, read), nil
				}
				if relocated.State == "changed" {
					// Git established the new identity even though the selection no
					// longer has a verified range. Open this path without highlighting.
					relocated.Path = candidate
					return relocated, nil
				}
			}
		}
		if result.State != "unavailable" {
			if _, openErr := s.GetWorkspaceFile(ctx, id, ref.Path, WorkspaceFileSection(ref.Scope)); openErr != nil {
				return FileReferenceResolution{State: "unavailable"}, nil //nolint:nilerr // Missing viewer sources are advisory, not send errors.
			}
		}
	}
	return s.verifyFileReferenceDiff(ctx, id, ref, result, read), nil
}

// Revision reads are bounded and shared only within this resolution request.
func memoizeFileReferenceRead(path func() string, readSource func(WorkspaceFileBlobSide) (WorkspaceFileRevision, error)) func(WorkspaceFileBlobSide) (WorkspaceFileRevision, error) {
	type sourceKey struct {
		path string
		side WorkspaceFileBlobSide
	}
	type sourceResult struct {
		revision WorkspaceFileRevision
		err      error
	}
	cache := map[sourceKey]sourceResult{}
	return func(side WorkspaceFileBlobSide) (WorkspaceFileRevision, error) {
		key := sourceKey{path(), side}
		if saved, ok := cache[key]; ok {
			return saved.revision, saved.err
		}
		revision, err := readSource(side)
		cache[key] = sourceResult{revision, err}
		return revision, err
	}
}

// A range is navigable only when its complete row sequence is still one
// continuous diff interval. Independent exact matches on each side are not enough.
func (s *Service) verifyFileReferenceDiff(ctx context.Context, id domain.SessionID, ref ports.ChatFileReference, result FileReferenceResolution, read func(WorkspaceFileBlobSide) (WorkspaceFileRevision, error)) FileReferenceResolution {
	if workspacereader.IsFileViewCapture(ref) || (result.State != "unchanged" && result.State != "moved") || ref.Source.Kind == "artifact" {
		return result
	}
	var patch string
	complete := false
	if ref.Source.Kind == "pull_request" {
		var detail WorkspaceFileDetail
		var err error
		if ref.CommitSHA != "" {
			detail, err = s.GetPRFileAtCommit(ctx, id, ref.Source.Number, ref.Source.URL, ref.Path, ref.CommitSHA)
		} else {
			detail, err = s.GetPRFile(ctx, id, ref.Source.Number, ref.Source.URL, ref.Path, &ref.PreviousPath)
		}
		patch, complete = detail.Diff, err == nil && !detail.DiffTruncated
	} else {
		scope := WorkspaceDiffScope(ref.Scope)
		if ref.CommitSHA != "" {
			scope = WorkspaceDiffCommitted
		}
		diffs, err := s.GetWorkspaceDiffs(ctx, id, WorkspaceDiffInput{Scope: scope, Paths: []string{ref.Path}, CommitSHA: ref.CommitSHA, ContextLines: 20})
		if err == nil && len(diffs.Groups) == 1 {
			group := diffs.Groups[0]
			patch, complete = group.Patch, !group.Truncated && len(group.Errors) == 0 && len(group.Deferred) == 0
		}
	}
	changed := FileReferenceResolution{State: "changed", Reason: "range_changed", Path: ref.Path}
	if !complete {
		return changed
	}
	before, beforeErr := read(WorkspaceBlobBefore)
	after, afterErr := read(WorkspaceBlobAfter)
	if beforeErr == nil && afterErr == nil {
		if verified, ok := workspacereader.ResolveCapturedDiffInterval(ref, workspacereader.Resolution(result), patch, capturedFileRevision(before), capturedFileRevision(after)); ok {
			return FileReferenceResolution(verified)
		}
	}
	return changed
}

func capturedFileRevision(revision WorkspaceFileRevision) workspacereader.Revision {
	return workspacereader.Revision{Exists: revision.Exists, Content: revision.Content, Binary: revision.Binary, Truncated: revision.Truncated}
}

func resolveCapturedFileRows(ref ports.ChatFileReference, read func(WorkspaceFileBlobSide) (WorkspaceFileRevision, error)) FileReferenceResolution {
	return FileReferenceResolution(workspacereader.ResolveCapturedFileRows(ref, func(side workspacereader.Side) (workspacereader.Revision, error) {
		revision, err := read(WorkspaceFileBlobSide(side))
		return capturedFileRevision(revision), err
	}))
}
