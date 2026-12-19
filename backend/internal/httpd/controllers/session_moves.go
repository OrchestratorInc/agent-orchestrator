package controllers

import (
	"context"
	"net/http"
	"slices"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apispec"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/envelope"
	sessionsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/session"
	"github.com/aoagents/agent-orchestrator/backend/internal/sessionmove"
)

// SessionMover moves sessions between this machine and AO Cloud.
type SessionMover interface {
	PreviewMove(ctx context.Context, id domain.SessionID) (sessionsvc.MovePreview, error)
	MoveFitness(ctx context.Context, id domain.SessionID) (sessionsvc.MoveFitness, error)
	MoveFitnessBatch(ctx context.Context, ids []domain.SessionID) map[domain.SessionID]sessionsvc.MoveFitness
	ExportMove(ctx context.Context, id domain.SessionID, in sessionsvc.MoveExportInput) (sessionsvc.MoveExport, error)
	MoveTranscript(ctx context.Context, id domain.SessionID) (sessionsvc.MoveTranscript, error)
	ImportMove(ctx context.Context, in sessionsvc.MoveImportInput) (sessionsvc.MoveImportOutcome, error)
	MoveTargets(ctx context.Context, repoKey, branch string) ([]sessionsvc.MoveTarget, error)
	CompleteMove(ctx context.Context, id domain.SessionID, in sessionsvc.MoveCompleteInput) (domain.Session, error)
	AbandonMove(ctx context.Context, id domain.SessionID, moveID string) (bool, error)
}

// maxMoveImportBodyBytes bounds a move/import body, whose transcript is a
// base64 gzip of at most CloudTranscriptMaxBytes unzipped.
const maxMoveImportBodyBytes = 2 * sessionsvc.CloudTranscriptMaxBytes

// maxMoveRequestBodyBytes bounds the other move bodies, which hold a few ids.
const maxMoveRequestBodyBytes = 64 << 10

// SessionMovesController serves the routes the app calls to move a session:
// export and complete for a move to AO Cloud, import for a move from it.
type SessionMovesController struct {
	Svc    SessionMover
	HostID string
}

// Register mounts the session move routes.
func (c *SessionMovesController) Register(r chi.Router) {
	r.Get("/sessions/{sessionId}/move/preview", c.preview)
	r.Get("/sessions/{sessionId}/move/fitness", c.fitness)
	r.Post("/sessions/move/fitness", c.fitnessBatch)
	r.Post("/sessions/{sessionId}/move/export", c.export)
	r.Get("/sessions/{sessionId}/move/transcript", c.transcript)
	r.Get("/sessions/move/targets", c.targets)
	r.Post("/sessions/move/import", c.importMove)
	r.Post("/sessions/{sessionId}/move/complete", c.complete)
	r.Post("/sessions/{sessionId}/move/abandon", c.abandon)
}

func (c *SessionMovesController) preview(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "GET", "/api/v1/sessions/{sessionId}/move/preview")
		return
	}
	out, err := c.Svc.PreviewMove(r.Context(), sessionID(r))
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	changes := make([]MoveChange, 0, len(out.Changes))
	for _, ch := range out.Changes {
		changes = append(changes, MoveChange{Path: ch.Path, Status: moveChangeStatus(ch.Status), Untracked: ch.Untracked})
	}
	fitness := moveFitnessView(out.Fitness)
	envelope.WriteJSON(w, http.StatusOK, MovePreviewResponse{
		Branch: out.Branch, DefaultBranch: out.DefaultBranch, Changes: changes, Withheld: out.Withheld,
		Transcript: MoveTranscriptInfo{Bytes: out.Transcript.Bytes, Subagents: out.Transcript.Subagents, Unavailable: out.Transcript.Unavailable, SidecarUnavailable: out.Transcript.SidecarUnavailable},
		Fitness:    &fitness,
	})
}

func (c *SessionMovesController) fitness(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "GET", "/api/v1/sessions/{sessionId}/move/fitness")
		return
	}
	out, err := c.Svc.MoveFitness(r.Context(), sessionID(r))
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, moveFitnessView(out))
}

func (c *SessionMovesController) fitnessBatch(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "POST", "/api/v1/sessions/move/fitness")
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, maxMoveRequestBodyBytes)
	var in MoveFitnessBatchRequest
	if err := decodeJSON(r, &in); err != nil {
		writeInvalidJSON(w, r)
		return
	}
	if len(in.SessionIDs) == 0 || len(in.SessionIDs) > sessionsvc.MoveFitnessBatchMax {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation", "MOVE_FITNESS_INVALID", "sessionIds must name 1 to 100 sessions", nil)
		return
	}
	ids := make([]domain.SessionID, 0, len(in.SessionIDs))
	for _, id := range in.SessionIDs {
		if !slices.Contains(ids, domain.SessionID(id)) {
			ids = append(ids, domain.SessionID(id))
		}
	}
	results := c.Svc.MoveFitnessBatch(r.Context(), ids)
	out := MoveFitnessBatchResponse{Sessions: make([]MoveFitnessSessionView, 0, len(ids))}
	for _, id := range ids {
		out.Sessions = append(out.Sessions, MoveFitnessSessionView{SessionID: string(id), Fitness: moveFitnessView(results[id])})
	}
	envelope.WriteJSON(w, http.StatusOK, out)
}

// moveFitnessView is a check as the app reads it; a session missing from a
// batch's results is unknown.
func moveFitnessView(f sessionsvc.MoveFitness) MoveFitnessView {
	view := MoveFitnessView{Verdict: string(f.Verdict), Touches: f.Touches, Findings: make([]MoveFitnessFinding, 0, len(f.Findings))}
	if view.Verdict == "" {
		view.Verdict = string(sessionmove.FitnessUnknown)
	}
	if !f.CheckedAt.IsZero() {
		view.CheckedAt = f.CheckedAt.UTC().Format(time.RFC3339)
	}
	for _, finding := range f.Findings {
		evidence := make([]MoveFitnessEvidence, 0, len(finding.Evidence))
		for _, e := range finding.Evidence {
			evidence = append(evidence, MoveFitnessEvidence{Source: string(e.Source), Sample: e.Sample})
		}
		view.Findings = append(view.Findings, MoveFitnessFinding{
			Code: finding.Code, Severity: string(finding.Severity), Summary: finding.Summary, Evidence: evidence, Remedy: finding.Remedy,
		})
	}
	return view
}

func (c *SessionMovesController) transcript(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "GET", "/api/v1/sessions/{sessionId}/move/transcript")
		return
	}
	out, err := c.Svc.MoveTranscript(r.Context(), sessionID(r))
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, MoveTranscriptResponse{AgentSessionID: out.AgentSessionID, TranscriptGzip: out.Gzip, SidecarGzip: out.SidecarGzip, SidecarOmitted: out.SidecarOmitted})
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
		MoveID: in.MoveID, SourceLabel: in.SourceLabel,
	})
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, MoveExportResponse{
		Manifest: out.Manifest, HandoffNote: out.HandoffNote, Changes: out.Changes, Submodules: out.Submodules,
	})
}

func (c *SessionMovesController) targets(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "GET", "/api/v1/sessions/move/targets")
		return
	}
	repoKey, branch := r.URL.Query().Get("repoKey"), r.URL.Query().Get("branch")
	if repoKey == "" || branch == "" {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation", "MOVE_TARGETS_INVALID", "repoKey and branch are required", nil)
		return
	}
	targets, err := c.Svc.MoveTargets(r.Context(), repoKey, branch)
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	out := MoveTargetsResponse{Targets: []MoveTargetView{}}
	for _, target := range targets {
		view := MoveTargetView{ProjectID: target.Project.ID, Name: target.Project.DisplayName, Path: target.Project.Path}
		if target.Refusal != nil {
			view.Refusal = &MoveRefusal{Code: target.Refusal.Code, Message: target.Refusal.Message}
		}
		out.Targets = append(out.Targets, view)
	}
	envelope.WriteJSON(w, http.StatusOK, out)
}

func (c *SessionMovesController) importMove(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "POST", "/api/v1/sessions/move/import")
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
	out, err := c.Svc.ImportMove(r.Context(), input)
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, MoveImportResponse{Session: sessionView(r, c.HostID, out.Session), Warnings: out.Warnings, ConversationIncomplete: out.ConversationIncomplete})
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

func writeInvalidJSON(w http.ResponseWriter, r *http.Request) {
	envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_JSON", "Invalid JSON body", nil)
}
