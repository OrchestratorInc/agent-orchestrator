package controllers

import (
	"context"
	"io"
	"net/http"
	"os"
	"strings"

	"github.com/go-chi/chi/v5"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/hostcall"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/apispec"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/envelope"
	sessionsvc "github.com/OrchestratorInc/agent-orchestrator/backend/internal/service/session"
	sessionmanager "github.com/OrchestratorInc/agent-orchestrator/backend/internal/session_manager"
)

// sessionTransferService moves sessions between machines. It is optional so
// focused SessionService fakes need not implement it.
type sessionTransferService interface {
	PrepareTransfer(ctx context.Context, id domain.SessionID, transferID, sourceLabel string, dest domain.SessionTransferDestination, stopTurn bool) (domain.SessionTransfer, error)
	CancelReceive(ctx context.Context, transferID string) error
	CancelTransfer(ctx context.Context, id domain.SessionID, transferID string) error
	TransferArchivePath(id domain.SessionID, transferID string) (string, error)
	StoreTransferArchive(transferID string, r io.Reader) error
	ReceiveTransfer(ctx context.Context, projectID domain.ProjectID, t domain.SessionTransfer) (domain.Session, bool, []string, error)
	CommitTransfer(ctx context.Context, id domain.SessionID, transferID string, dest domain.SessionTransferDestination) (domain.SessionMovedTo, error)
	SessionMovedTo(ctx context.Context, id domain.SessionID) (domain.SessionMovedTo, bool, error)
}

// hostMoveService runs a move to another computer from this daemon.
type hostMoveService interface {
	StartHostMove(ctx context.Context, id domain.SessionID, in sessionsvc.HostMoveRequest) (sessionsvc.HostMoveStatus, error)
	HostMove(id domain.SessionID) (sessionsvc.HostMoveStatus, bool)
	CancelHostMove(ctx context.Context, id domain.SessionID, transferID string) error
}

// StartHostMoveRequest is the body of POST /sessions/{sessionId}/move.
type StartHostMoveRequest struct {
	Destination hostcall.Host    `json:"destination" description:"The computer to move to: its host ID, name, address, and a token it accepts. The token is kept for this move only and never returned."`
	ProjectID   domain.ProjectID `json:"projectId" description:"The destination's project for this repository."`
	TransferID  string           `json:"transferId,omitempty" maxLength:"64" description:"Names the move; empty picks one. Moving again to the same computer finishes an unfinished move."`
	StopTurn    bool             `json:"stopTurn,omitempty" description:"End a turn in progress instead of refusing."`
	AfterTurn   bool             `json:"afterTurn,omitempty" description:"Wait for a turn in progress to end, then move."`
}

// projectMoveService moves a project's sessions to another computer from this daemon.
type projectMoveService interface {
	StartProjectMove(ctx context.Context, projectID domain.ProjectID, in sessionsvc.ProjectMoveRequest) (sessionsvc.ProjectMoveStatus, error)
	ProjectMove(projectID domain.ProjectID) (sessionsvc.ProjectMoveStatus, bool)
}

// StartProjectMoveRequest is the body of POST /projects/{id}/move.
type StartProjectMoveRequest struct {
	Destination     hostcall.Host    `json:"destination" description:"The computer to move to: its host ID, name, address, and a token it accepts. The token is kept for this move only and never returned."`
	ProjectID       domain.ProjectID `json:"projectId" description:"The destination's project for this repository."`
	CallerSessionID domain.SessionID `json:"callerSessionId,omitempty" description:"The session that asked, which moves when its turn ends instead of being stopped."`
}

// ProjectMoveResponse reports a project move.
type ProjectMoveResponse struct {
	Move sessionsvc.ProjectMoveStatus `json:"move"`
}

// moveRequestService keeps an agent's ask to move its session.
type moveRequestService interface {
	RequestMove(ctx context.Context, id domain.SessionID, req sessionsvc.MoveRequest) (sessionsvc.MoveRequest, error)
	PendingMoveRequest(id domain.SessionID) (sessionsvc.MoveRequest, bool)
	ClearMoveRequest(id domain.SessionID)
}

// RequestMoveBody is the body of POST /sessions/{sessionId}/move-request.
type RequestMoveBody struct {
	Host   string `json:"host,omitempty" maxLength:"200" description:"The computer the agent suggests, by the name the user gave."`
	Reason string `json:"reason,omitempty" maxLength:"2000" description:"Why, in a line the user reads on the card."`
}

// MoveRequestResponse reports an agent's open ask to move its session.
type MoveRequestResponse struct {
	Request sessionsvc.MoveRequest `json:"request"`
}

// CancelHostMoveQuery limits a cancel to the move the caller shows.
type CancelHostMoveQuery struct {
	TransferID string `query:"transferId,omitempty" description:"Cancel only this move; a later one is left alone."`
}

// HostMoveResponse reports a move this daemon runs.
type HostMoveResponse struct {
	Move sessionsvc.HostMoveStatus `json:"move"`
}

// TransferIDParam names a transfer in a route.
type TransferIDParam struct {
	TransferID string `path:"transferId" description:"Transfer identifier chosen by the client."`
}

// PrepareTransferRequest is the body of POST /sessions/{sessionId}/transfer/prepare.
type PrepareTransferRequest struct {
	TransferID  string                            `json:"transferId" minLength:"8" maxLength:"64"`
	SourceLabel string                            `json:"sourceLabel" maxLength:"200" description:"This machine's name as the user sees it, for the destination's note; empty uses its hostname."`
	Destination domain.SessionTransferDestination `json:"destination" description:"The machine the session is moving to; sessionId is not known yet."`
	StopTurn    bool                              `json:"stopTurn,omitempty" description:"End a turn in progress instead of refusing with TRANSFER_AGENT_BUSY."`
}

// CancelTransferRequest is the body of POST /sessions/{sessionId}/transfer/cancel.
type CancelTransferRequest struct {
	TransferID string `json:"transferId" minLength:"8" maxLength:"64"`
}

// CancelTransferResponse confirms a cancelled move.
type CancelTransferResponse struct {
	OK bool `json:"ok"`
}

// SessionTransferResponse returns a prepared transfer.
type SessionTransferResponse struct {
	Transfer domain.SessionTransfer `json:"transfer"`
}

// ReceiveTransferRequest is the body of POST /sessions/transfer/receive.
type ReceiveTransferRequest struct {
	ProjectID domain.ProjectID       `json:"projectId"`
	Transfer  domain.SessionTransfer `json:"transfer"`
}

// ReceiveTransferResponse returns the session continuing a transfer.
type ReceiveTransferResponse struct {
	Session  SessionView `json:"session"`
	Warnings []string    `json:"warnings"`
	Resumed  bool        `json:"resumed" description:"True when the agent resumed its moved conversation; false when it started from the handoff note."`
	// QueuedMessages is how many of the transfer's queued messages this daemon took on.
	QueuedMessages int `json:"queuedMessages,omitempty" description:"How many of the transfer's queued messages this daemon took on; an older daemon omits it and delivers none."`
}

// CommitTransferRequest is the body of POST /sessions/{sessionId}/transfer/commit.
type CommitTransferRequest struct {
	TransferID  string                            `json:"transferId" minLength:"8" maxLength:"64"`
	Destination domain.SessionTransferDestination `json:"destination"`
}

// CommitTransferResponse reports where the moved session continues.
type CommitTransferResponse struct {
	MovedTo domain.SessionMovedTo `json:"movedTo"`
}

// SessionTransferStateResponse reports where a session moved, or is being moved.
type SessionTransferStateResponse struct {
	MovedTo *domain.SessionMovedTo `json:"movedTo,omitempty"`
	// Pending is a move that was prepared but not finished; its sessionId is empty.
	Pending *domain.SessionMovedTo `json:"pending,omitempty" description:"A move that was prepared but not finished. Resume is refused until it is finished or cancelled."`
}

func (c *SessionsController) transferService(w http.ResponseWriter, r *http.Request, method, path string) (sessionTransferService, bool) {
	svc, ok := c.Svc.(sessionTransferService)
	if c.Svc == nil || !ok {
		apispec.NotImplemented(w, r, method, path)
		return nil, false
	}
	return svc, true
}

func (c *SessionsController) prepareTransfer(w http.ResponseWriter, r *http.Request) {
	svc, ok := c.transferService(w, r, "POST", "/api/v1/sessions/{sessionId}/transfer/prepare")
	if !ok {
		return
	}
	var in PrepareTransferRequest
	if err := decodeJSON(r, &in); err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_JSON", "Invalid JSON body", nil)
		return
	}
	t, err := svc.PrepareTransfer(r.Context(), sessionID(r), strings.TrimSpace(in.TransferID), in.SourceLabel, in.Destination, in.StopTurn)
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, SessionTransferResponse{Transfer: t})
}

func (c *SessionsController) transferArchive(w http.ResponseWriter, r *http.Request) {
	svc, ok := c.transferService(w, r, "GET", "/api/v1/sessions/{sessionId}/transfer/{transferId}/archive")
	if !ok {
		return
	}
	path, err := svc.TransferArchivePath(sessionID(r), chi.URLParam(r, "transferId"))
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	f, err := os.Open(path)
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	defer func() { _ = f.Close() }()
	info, err := f.Stat()
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	w.Header().Set("Content-Type", "application/x-tar")
	http.ServeContent(w, r, "transfer.tar", info.ModTime(), f)
}

func (c *SessionsController) putTransferArchive(w http.ResponseWriter, r *http.Request) {
	svc, ok := c.transferService(w, r, "PUT", "/api/v1/sessions/transfer/{transferId}/archive")
	if !ok {
		return
	}
	body := http.MaxBytesReader(w, r.Body, sessionmanager.MaxTransferArchiveBytes)
	if err := svc.StoreTransferArchive(chi.URLParam(r, "transferId"), body); err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (c *SessionsController) cancelReceive(w http.ResponseWriter, r *http.Request) {
	svc, ok := c.transferService(w, r, "POST", "/api/v1/sessions/transfer/{transferId}/cancel")
	if !ok {
		return
	}
	if err := svc.CancelReceive(r.Context(), chi.URLParam(r, "transferId")); err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (c *SessionsController) receiveTransfer(w http.ResponseWriter, r *http.Request) {
	svc, ok := c.transferService(w, r, "POST", "/api/v1/sessions/transfer/receive")
	if !ok {
		return
	}
	var in ReceiveTransferRequest
	if err := decodeJSON(r, &in); err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_JSON", "Invalid JSON body", nil)
		return
	}
	// An orchestrator moves without a branch; a worker needs one.
	if in.ProjectID == "" || in.Transfer.TransferID == "" || in.Transfer.HeadSHA == "" ||
		(in.Transfer.Branch == "") != (in.Transfer.Kind == domain.KindOrchestrator) {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "TRANSFER_INCOMPLETE", "projectId, transfer.transferId, transfer.branch and transfer.headSha are required", nil)
		return
	}
	sess, resumed, warnings, err := svc.ReceiveTransfer(r.Context(), in.ProjectID, in.Transfer)
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	if warnings == nil {
		warnings = []string{}
	}
	envelope.WriteJSON(w, http.StatusOK, ReceiveTransferResponse{Session: sessionView(r, c.HostID, sess), Warnings: warnings, Resumed: resumed, QueuedMessages: len(in.Transfer.QueuedMessages)})
}

func (c *SessionsController) commitTransfer(w http.ResponseWriter, r *http.Request) {
	svc, ok := c.transferService(w, r, "POST", "/api/v1/sessions/{sessionId}/transfer/commit")
	if !ok {
		return
	}
	var in CommitTransferRequest
	if err := decodeJSON(r, &in); err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_JSON", "Invalid JSON body", nil)
		return
	}
	moved, err := svc.CommitTransfer(r.Context(), sessionID(r), strings.TrimSpace(in.TransferID), in.Destination)
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, CommitTransferResponse{MovedTo: moved})
}

func (c *SessionsController) cancelTransfer(w http.ResponseWriter, r *http.Request) {
	svc, ok := c.transferService(w, r, "POST", "/api/v1/sessions/{sessionId}/transfer/cancel")
	if !ok {
		return
	}
	var in CancelTransferRequest
	if err := decodeJSON(r, &in); err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_JSON", "Invalid JSON body", nil)
		return
	}
	if err := svc.CancelTransfer(r.Context(), sessionID(r), strings.TrimSpace(in.TransferID)); err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, CancelTransferResponse{OK: true})
}

func (c *SessionsController) transferState(w http.ResponseWriter, r *http.Request) {
	svc, ok := c.transferService(w, r, "GET", "/api/v1/sessions/{sessionId}/transfer")
	if !ok {
		return
	}
	moved, found, err := svc.SessionMovedTo(r.Context(), sessionID(r))
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	var resp SessionTransferStateResponse
	switch {
	case found && moved.Pending():
		resp.Pending = &moved
	case found:
		resp.MovedTo = &moved
	}
	envelope.WriteJSON(w, http.StatusOK, resp)
}

func (c *SessionsController) hostMoves(w http.ResponseWriter, r *http.Request, method string) (hostMoveService, bool) {
	svc, ok := c.Svc.(hostMoveService)
	if c.Svc == nil || !ok {
		apispec.NotImplemented(w, r, method, "/api/v1/sessions/{sessionId}/move")
		return nil, false
	}
	return svc, true
}

func (c *SessionsController) startHostMove(w http.ResponseWriter, r *http.Request) {
	svc, ok := c.hostMoves(w, r, "POST")
	if !ok {
		return
	}
	var in StartHostMoveRequest
	if err := decodeJSON(r, &in); err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_JSON", "Invalid JSON body", nil)
		return
	}
	move, err := svc.StartHostMove(r.Context(), sessionID(r), sessionsvc.HostMoveRequest{
		Destination: in.Destination, ProjectID: in.ProjectID, TransferID: strings.TrimSpace(in.TransferID), StopTurn: in.StopTurn, AfterTurn: in.AfterTurn,
	})
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusAccepted, HostMoveResponse{Move: move})
}

func (c *SessionsController) getHostMove(w http.ResponseWriter, r *http.Request) {
	svc, ok := c.hostMoves(w, r, "GET")
	if !ok {
		return
	}
	move, found := svc.HostMove(sessionID(r))
	if !found {
		envelope.WriteAPIError(w, r, http.StatusNotFound, "not_found", "NO_MOVE", "This session has no move run by this computer.", nil)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, HostMoveResponse{Move: move})
}

func (c *SessionsController) cancelHostMove(w http.ResponseWriter, r *http.Request) {
	svc, ok := c.hostMoves(w, r, "DELETE")
	if !ok {
		return
	}
	if err := svc.CancelHostMove(r.Context(), sessionID(r), r.URL.Query().Get("transferId")); err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, CancelTransferResponse{OK: true})
}

func (c *SessionsController) projectMoves(w http.ResponseWriter, r *http.Request, method string) (projectMoveService, bool) {
	svc, ok := c.Svc.(projectMoveService)
	if c.Svc == nil || !ok {
		apispec.NotImplemented(w, r, method, "/api/v1/projects/{id}/move")
		return nil, false
	}
	return svc, true
}

func (c *SessionsController) startProjectMove(w http.ResponseWriter, r *http.Request) {
	svc, ok := c.projectMoves(w, r, "POST")
	if !ok {
		return
	}
	var in StartProjectMoveRequest
	if err := decodeJSON(r, &in); err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_JSON", "Invalid JSON body", nil)
		return
	}
	move, err := svc.StartProjectMove(r.Context(), projectID(r), sessionsvc.ProjectMoveRequest{
		Destination: in.Destination, ProjectID: in.ProjectID, CallerSessionID: in.CallerSessionID,
	})
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusAccepted, ProjectMoveResponse{Move: move})
}

func (c *SessionsController) getProjectMove(w http.ResponseWriter, r *http.Request) {
	svc, ok := c.projectMoves(w, r, "GET")
	if !ok {
		return
	}
	move, found := svc.ProjectMove(projectID(r))
	if !found {
		envelope.WriteAPIError(w, r, http.StatusNotFound, "not_found", "NO_MOVE", "This project has no move run by this computer.", nil)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, ProjectMoveResponse{Move: move})
}

func (c *SessionsController) moveRequests(w http.ResponseWriter, r *http.Request, method string) (moveRequestService, bool) {
	svc, ok := c.Svc.(moveRequestService)
	if c.Svc == nil || !ok {
		apispec.NotImplemented(w, r, method, "/api/v1/sessions/{sessionId}/move-request")
		return nil, false
	}
	return svc, true
}

func (c *SessionsController) requestMove(w http.ResponseWriter, r *http.Request) {
	svc, ok := c.moveRequests(w, r, "POST")
	if !ok {
		return
	}
	var in RequestMoveBody
	if err := decodeJSON(r, &in); err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_JSON", "Invalid JSON body", nil)
		return
	}
	req, err := svc.RequestMove(r.Context(), sessionID(r), sessionsvc.MoveRequest{Host: in.Host, Reason: in.Reason})
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, MoveRequestResponse{Request: req})
}

func (c *SessionsController) getMoveRequest(w http.ResponseWriter, r *http.Request) {
	svc, ok := c.moveRequests(w, r, "GET")
	if !ok {
		return
	}
	req, found := svc.PendingMoveRequest(sessionID(r))
	if !found {
		envelope.WriteAPIError(w, r, http.StatusNotFound, "not_found", "NO_MOVE_REQUEST", "The agent has not asked to move this session.", nil)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, MoveRequestResponse{Request: req})
}

func (c *SessionsController) clearMoveRequest(w http.ResponseWriter, r *http.Request) {
	svc, ok := c.moveRequests(w, r, "DELETE")
	if !ok {
		return
	}
	svc.ClearMoveRequest(sessionID(r))
	envelope.WriteJSON(w, http.StatusOK, CancelTransferResponse{OK: true})
}
