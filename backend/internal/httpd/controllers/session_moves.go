package controllers

import (
	"context"
	"net/http"
	"net/url"
	"slices"
	"strconv"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apispec"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/envelope"
	projectsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/project"
	sessionsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/session"
	"github.com/aoagents/agent-orchestrator/backend/internal/sessionmove"
)

// SessionMover moves sessions between this machine and AO Cloud.
type SessionMover interface {
	PreviewMove(ctx context.Context, id domain.SessionID, repositories bool, limits sessionsvc.MoveTranscriptLimits) (sessionsvc.MovePreview, error)
	ExportMove(ctx context.Context, id domain.SessionID, in sessionsvc.MoveExportInput) (sessionsvc.MoveExport, error)
	MoveTranscript(ctx context.Context, id domain.SessionID, limits sessionsvc.MoveTranscriptLimits) (sessionsvc.MoveTranscript, error)
	MoveArtifacts(ctx context.Context, id domain.SessionID) ([]domain.SessionArtifactFile, error)
	ImportMove(ctx context.Context, in sessionsvc.MoveImportInput) (sessionsvc.MoveImportOutcome, error)
	MoveTargets(ctx context.Context, repoKeys []string, branch string) ([]sessionsvc.MoveTarget, error)
	CloneForMove(ctx context.Context, moveID string, in projectsvc.CloneInput) (project projectsvc.Project, ended bool, err error)
	MoveProgress(moveID string) []sessionsvc.MoveRepositoryProgress
	CompleteMove(ctx context.Context, id domain.SessionID, in sessionsvc.MoveCompleteInput) (domain.Session, error)
	AbandonMove(ctx context.Context, id domain.SessionID, moveID string) (bool, error)
	CancelMove(ctx context.Context, id domain.SessionID, moveID string) error
	CancelMoveHere(ctx context.Context, moveID string) error
}

// maxMoveImportBodyBytes bounds a move/import body, whose transcript is a
// base64 gzip of at most CloudTranscriptMaxBytes unzipped.
const maxMoveImportBodyBytes = 2 * sessionsvc.CloudTranscriptMaxBytes

// maxMoveRequestBodyBytes bounds the other move bodies, which hold a few ids.
const maxMoveRequestBodyBytes = 64 << 10

// SessionMovesController serves the routes the app calls to move a session:
// export and complete for a move to AO Cloud, clone and import for a move from it.
type SessionMovesController struct {
	Svc    SessionMover
	HostID string
}

// Register mounts the session move routes.
func (c *SessionMovesController) Register(r chi.Router) {
	r.Get("/sessions/{sessionId}/move/preview", c.preview)
	r.Post("/sessions/{sessionId}/move/export", c.export)
	r.Get("/sessions/{sessionId}/move/transcript", c.transcript)
	r.Get("/sessions/{sessionId}/move/artifacts", c.artifacts)
	r.Get("/sessions/move/targets", c.targets)
	r.Post("/sessions/move/clone", c.clone)
	r.Get("/sessions/move/progress", c.progress)
	r.Post("/sessions/move/import", c.importMove)
	r.Post("/sessions/{sessionId}/move/complete", c.complete)
	r.Post("/sessions/{sessionId}/move/abandon", c.abandon)
	r.Post("/sessions/{sessionId}/move/cancel", c.cancel)
	r.Post("/sessions/move/cancel", c.cancelHere)
}

func moveTranscriptLimits(r *http.Request) sessionsvc.MoveTranscriptLimits {
	q := r.URL.Query()
	raw, _ := strconv.ParseInt(q.Get("maxTranscriptBytes"), 10, 64)
	upload, _ := strconv.ParseInt(q.Get("maxTranscriptUploadBytes"), 10, 64)
	return sessionsvc.MoveTranscriptLimits{MaxBytes: raw, MaxUploadBytes: upload}
}

func (c *SessionMovesController) preview(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "GET", "/api/v1/sessions/{sessionId}/move/preview")
		return
	}
	out, err := c.Svc.PreviewMove(r.Context(), sessionID(r), r.URL.Query().Get("repositories") == "true", moveTranscriptLimits(r))
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	changes := make([]MoveChange, 0, len(out.Changes))
	addChanges := func(repository string, list []sessionmove.Change) {
		for _, ch := range list {
			changes = append(changes, MoveChange{Path: ch.Path, Status: moveChangeStatus(ch.Status), Untracked: ch.Untracked, Repository: repository})
		}
	}
	addChanges("", out.Changes)
	var repositories []MovePreviewRepo
	for _, repo := range out.Repositories {
		addChanges(repo.Directory, repo.Changes)
		repositories = append(repositories, MovePreviewRepo{
			RepoKey: repo.RepoKey, URL: repo.URL, Directory: repo.Directory, Main: repo.Main, DefaultBranch: repo.DefaultBranch, Changed: repo.Changed,
		})
	}
	envelope.WriteJSON(w, http.StatusOK, MovePreviewResponse{
		Branch: out.Branch, DefaultBranch: out.DefaultBranch, Changes: changes, Repositories: repositories, Withheld: out.Withheld,
		Transcript: MoveTranscriptInfo{ImagesOmitted: out.Transcript.ImagesOmitted, Bytes: out.Transcript.Bytes, Subagents: out.Transcript.Subagents, Unavailable: out.Transcript.Unavailable, SidecarUnavailable: out.Transcript.SidecarUnavailable},
		Artifacts:  out.Artifacts, Cancellable: true,
	})
}

func (c *SessionMovesController) transcript(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "GET", "/api/v1/sessions/{sessionId}/move/transcript")
		return
	}
	out, err := c.Svc.MoveTranscript(r.Context(), sessionID(r), moveTranscriptLimits(r))
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	if r.Header.Get("Accept") == "application/octet-stream" {
		h := w.Header()
		h.Set("Content-Type", "application/octet-stream")
		h.Set("Content-Length", strconv.Itoa(len(out.Gzip)+len(out.SidecarGzip)))
		h.Set("X-AO-Agent-Session-ID", url.PathEscape(out.AgentSessionID))
		h.Set("X-AO-Transcript-Bytes", strconv.Itoa(len(out.Gzip)))
		h.Set("X-AO-Sidecar-Bytes", strconv.Itoa(len(out.SidecarGzip)))
		h.Set("X-AO-Images-Omitted", strconv.Itoa(out.ImagesOmitted))
		h.Set("X-AO-Sidecar-Omitted", out.SidecarOmitted)
		h.Add("Access-Control-Expose-Headers", "X-AO-Agent-Session-ID, X-AO-Transcript-Bytes, X-AO-Sidecar-Bytes, X-AO-Images-Omitted, X-AO-Sidecar-Omitted")
		if _, err := w.Write(out.Gzip); err == nil && len(out.SidecarGzip) > 0 {
			_, _ = w.Write(out.SidecarGzip)
		}
		return
	}
	envelope.WriteJSON(w, http.StatusOK, MoveTranscriptResponse{ImagesOmitted: out.ImagesOmitted, AgentSessionID: out.AgentSessionID, TranscriptGzip: out.Gzip, SidecarGzip: out.SidecarGzip, SidecarOmitted: out.SidecarOmitted})
}

func (c *SessionMovesController) artifacts(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "GET", "/api/v1/sessions/{sessionId}/move/artifacts")
		return
	}
	files, err := c.Svc.MoveArtifacts(r.Context(), sessionID(r))
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	out := MoveArtifactsResponse{Files: make([]MoveArtifactFile, 0, len(files))}
	for _, file := range files {
		out.Files = append(out.Files, MoveArtifactFile{Path: file.Path, Size: file.Size, ModifiedAt: file.UpdatedAt, Registered: file.Registered})
	}
	envelope.WriteJSON(w, http.StatusOK, out)
}

// moveChangeStatus names git's diff status letter.
func moveChangeStatus(status byte) string {
	switch status {
	case 'A':
		return "added"
	case 'D':
		return "deleted"
	default:
		return "modified"
	}
}

func (c *SessionMovesController) export(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "POST", "/api/v1/sessions/{sessionId}/move/export")
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, maxMoveRequestBodyBytes)
	var in MoveExportRequest
	if err := decodeJSON(r, &in); err != nil {
		writeInvalidJSON(w, r)
		return
	}
	out, err := c.Svc.ExportMove(r.Context(), sessionID(r), sessionsvc.MoveExportInput{
		MoveID: in.MoveID, SourceLabel: in.SourceLabel, ArtifactsCopied: in.ArtifactsCopied, Repositories: in.Repositories,
	})
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, MoveExportResponse{
		Manifest: out.Manifest, HandoffNote: out.HandoffNote, Changes: out.Changes, Submodules: out.Submodules, Artifacts: out.Artifacts,
	})
}

func (c *SessionMovesController) targets(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "GET", "/api/v1/sessions/move/targets")
		return
	}
	repoKeys, branch := r.URL.Query()["repoKey"], r.URL.Query().Get("branch")
	if len(repoKeys) == 0 || slices.Contains(repoKeys, "") || branch == "" {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation", "MOVE_TARGETS_INVALID", "repoKey and branch are required", nil)
		return
	}
	targets, err := c.Svc.MoveTargets(r.Context(), repoKeys, branch)
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	out := MoveTargetsResponse{Targets: []MoveTargetView{}, Repositories: true, Cancellable: true}
	for _, target := range targets {
		view := MoveTargetView{ProjectID: target.Project.ID, Name: target.Project.DisplayName, Path: target.Project.Path}
		if target.Refusal != nil {
			view.Refusal = &MoveRefusal{Code: target.Refusal.Code, Message: target.Refusal.Message}
		}
		out.Targets = append(out.Targets, view)
	}
	envelope.WriteJSON(w, http.StatusOK, out)
}

func (c *SessionMovesController) clone(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "POST", "/api/v1/sessions/move/clone")
		return
	}
	var in MoveCloneRequest
	if err := decodeJSON(r, &in); err != nil {
		writeInvalidJSON(w, r)
		return
	}
	input := projectsvc.CloneInput{RemoteURL: in.RemoteURL, DestinationParent: in.DestinationParent, WorkspaceRemoteURLs: in.WorkspaceRemoteURLs}
	if in.Name != "" {
		input.Name = &in.Name
	}
	project, ended, err := c.Svc.CloneForMove(r.Context(), in.MoveID, input)
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	var out MoveCloneResponse
	if ended {
		out.ProjectID = string(project.ID)
	}
	envelope.WriteJSON(w, http.StatusOK, out)
}

func (c *SessionMovesController) progress(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "GET", "/api/v1/sessions/move/progress")
		return
	}
	out := MoveProgressResponse{Repositories: []MoveRepositoryProgress{}}
	for _, repo := range c.Svc.MoveProgress(r.URL.Query().Get("moveId")) {
		out.Repositories = append(out.Repositories, MoveRepositoryProgress{
			Repository: repo.Repository, Done: repo.Done, Phase: string(repo.Phase), Percent: repo.Percent, Bytes: repo.Bytes, Attempt: repo.Attempt,
		})
	}
	envelope.WriteJSON(w, http.StatusOK, out)
}

func (c *SessionMovesController) importMove(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "POST", "/api/v1/sessions/move/import")
		return
	}
	if r.ContentLength > maxMoveImportBodyBytes {
		writeInvalidJSON(w, r)
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, maxMoveImportBodyBytes)
	var in MoveImportRequest
	if err := decodeJSON(r, &in); err != nil {
		writeInvalidJSON(w, r)
		return
	}
	input := sessionsvc.MoveImportInput{
		ProjectID: domain.ProjectID(in.ProjectID), MoveID: in.MoveID, Manifest: in.Manifest, HandoffNote: in.HandoffNote,
	}
	if t := in.Transcript; t != nil {
		input.Transcript = &sessionsvc.MoveImportTranscript{AgentSessionID: t.AgentSessionID, ProjectDir: t.ProjectDir, Gzip: t.TranscriptGzip, SidecarGzip: t.SidecarGzip}
	}
	for _, file := range in.Artifacts {
		input.Artifacts = append(input.Artifacts, sessionsvc.MoveImportArtifact{Path: file.Path, Registered: file.Registered})
	}
	out, err := c.Svc.ImportMove(r.Context(), input)
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, MoveImportResponse{Session: sessionView(r, c.HostID, out.Session), Warnings: out.Warnings, ConversationIncomplete: out.ConversationIncomplete, ArtifactsMissing: out.ArtifactsMissing})
}

func (c *SessionMovesController) complete(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "POST", "/api/v1/sessions/{sessionId}/move/complete")
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, maxMoveRequestBodyBytes)
	var in MoveCompleteRequest
	if err := decodeJSON(r, &in); err != nil {
		writeInvalidJSON(w, r)
		return
	}
	sess, err := c.Svc.CompleteMove(r.Context(), sessionID(r), sessionsvc.MoveCompleteInput{Destination: domain.SessionMove{
		MoveID: in.MoveID, OrgID: in.OrgID, SessionID: in.SessionID,
	}})
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, MoveCompleteResponse{Session: sessionView(r, c.HostID, sess)})
}

func (c *SessionMovesController) abandon(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "POST", "/api/v1/sessions/{sessionId}/move/abandon")
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, maxMoveRequestBodyBytes)
	var in MoveAbandonRequest
	if err := decodeJSON(r, &in); err != nil {
		writeInvalidJSON(w, r)
		return
	}
	ended, err := c.Svc.AbandonMove(r.Context(), sessionID(r), in.MoveID)
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, MoveAbandonResponse{Ended: ended})
}

func (c *SessionMovesController) cancel(w http.ResponseWriter, r *http.Request) {
	c.cancelWith(w, r, "/api/v1/sessions/{sessionId}/move/cancel", func(moveID string) error {
		return c.Svc.CancelMove(r.Context(), sessionID(r), moveID)
	})
}

func (c *SessionMovesController) cancelHere(w http.ResponseWriter, r *http.Request) {
	c.cancelWith(w, r, "/api/v1/sessions/move/cancel", func(moveID string) error {
		return c.Svc.CancelMoveHere(r.Context(), moveID)
	})
}

func (c *SessionMovesController) cancelWith(w http.ResponseWriter, r *http.Request, path string, cancel func(moveID string) error) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "POST", path)
		return
	}
	var in MoveCancelRequest
	if err := decodeJSON(r, &in); err != nil {
		writeInvalidJSON(w, r)
		return
	}
	if err := cancel(in.MoveID); err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func writeInvalidJSON(w http.ResponseWriter, r *http.Request) {
	envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_JSON", "Invalid JSON body", nil)
}
