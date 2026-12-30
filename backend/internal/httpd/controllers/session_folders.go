package controllers

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apispec"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/envelope"
)

// SessionFolderService is the controller-facing session folder contract.
type SessionFolderService interface {
	List(ctx context.Context, projectID domain.ProjectID) ([]domain.SessionFolder, error)
	Create(ctx context.Context, projectID domain.ProjectID, name string, sessions []domain.SessionID) (domain.SessionFolder, bool, error)
	Rename(ctx context.Context, projectID domain.ProjectID, id, name string) (domain.SessionFolder, error)
	Delete(ctx context.Context, projectID domain.ProjectID, id string) error
	File(ctx context.Context, projectID domain.ProjectID, folderID string, sessions []domain.SessionID) error
	CheckCaller(ctx context.Context, projectID domain.ProjectID) error
}

// SessionFoldersController owns the session folder routes.
type SessionFoldersController struct {
	Svc SessionFolderService
}

// Register mounts session folder routes on r.
func (c *SessionFoldersController) Register(r chi.Router) {
	r.Get("/session-folders", c.list)
	r.Post("/projects/{id}/session-folders", c.create)
	r.Post("/projects/{id}/session-folders/assign", c.assign)
	r.Patch("/projects/{id}/session-folders/{folderId}", c.rename)
	r.Delete("/projects/{id}/session-folders/{folderId}", c.remove)
}

// CallerRefusal says why this caller may not make the request, or nil, without running it.
func (c *SessionFoldersController) CallerRefusal(r *http.Request) error {
	if c.Svc == nil || !strings.HasPrefix(chi.RouteContext(r.Context()).RoutePattern(), "/api/v1/projects/{id}/session-folders") {
		return nil
	}
	return c.Svc.CheckCaller(r.Context(), projectParam(r))
}

// SessionFolderIDParam names a session folder in the path.
type SessionFolderIDParam struct {
	FolderID string `path:"folderId" description:"Session folder id (fld_...)."`
}

// ListSessionFoldersQuery filters the folder list.
type ListSessionFoldersQuery struct {
	Project string `query:"project,omitempty" description:"Project id, or __standalone__ for standalone sessions. Omit for the folders of every project and of standalone sessions."`
}

// SessionFolderResponse is a folder of a project's sessions.
type SessionFolderResponse struct {
	ID        string `json:"id"`
	ProjectID string `json:"projectId" description:"Project id, or __standalone__ for a folder of standalone sessions."`
	Name      string `json:"name"`
	// SessionIDs also holds archived sessions, so a restored one is back in its folder.
	SessionIDs []string `json:"sessionIds" description:"Sessions in the folder, archived ones included."`
	CreatedBy  string   `json:"createdBy" enum:"user,agent"`
	// CreatedBySessionID is the agent session that made the folder.
	CreatedBySessionID string    `json:"createdBySessionId,omitempty"`
	CreatedAt          time.Time `json:"createdAt"`
}

// ListSessionFoldersResponse lists session folders, oldest first in each project.
type ListSessionFoldersResponse struct {
	Folders []SessionFolderResponse `json:"folders"`
}

// CreateSessionFolderRequest makes a folder and files sessions in it.
type CreateSessionFolderRequest struct {
	Name       string   `json:"name"`
	SessionIDs []string `json:"sessionIds,omitempty" description:"Worker sessions of the project to file in it."`
}

// CreateSessionFolderResponse is the folder with the requested name.
type CreateSessionFolderResponse struct {
	Folder SessionFolderResponse `json:"folder"`
	// Created is false when the project already had a folder with this name, which was used.
	Created bool `json:"created" description:"False when the project already had a folder with this name, which was used."`
}

// RenameSessionFolderRequest renames a folder.
type RenameSessionFolderRequest struct {
	Name string `json:"name"`
}

// SessionFolderEnvelope wraps one folder.
type SessionFolderEnvelope struct {
	Folder SessionFolderResponse `json:"folder"`
}

// AssignSessionFolderRequest moves sessions into a folder or out of any.
type AssignSessionFolderRequest struct {
	FolderID   string   `json:"folderId,omitempty" description:"Folder to move them into. Omit to take them out of any folder."`
	SessionIDs []string `json:"sessionIds" description:"Worker sessions of the project. All of them move, or none."`
}

func (c *SessionFoldersController) list(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "GET", "/api/v1/session-folders")
		return
	}
	folders, err := c.Svc.List(r.Context(), domain.ProjectID(r.URL.Query().Get("project")))
	if err != nil {
		envelope.WriteErrorWithCode(w, r, err, "SESSION_FOLDERS_FAILED", "Unable to list session folders")
		return
	}
	out := ListSessionFoldersResponse{Folders: make([]SessionFolderResponse, len(folders))}
	for i, f := range folders {
		out.Folders[i] = sessionFolderResponse(f)
	}
	envelope.WriteJSON(w, http.StatusOK, out)
}

func (c *SessionFoldersController) create(w http.ResponseWriter, r *http.Request) {
	var req CreateSessionFolderRequest
	if !c.decode(w, r, "/api/v1/projects/{id}/session-folders", &req) {
		return
	}
	folder, created, err := c.Svc.Create(r.Context(), projectParam(r), req.Name, sessionIDs(req.SessionIDs))
	if err != nil {
		envelope.WriteErrorWithCode(w, r, err, "SESSION_FOLDERS_FAILED", "Unable to create the folder")
		return
	}
	envelope.WriteJSON(w, http.StatusOK, CreateSessionFolderResponse{Folder: sessionFolderResponse(folder), Created: created})
}

func (c *SessionFoldersController) rename(w http.ResponseWriter, r *http.Request) {
	var req RenameSessionFolderRequest
	if !c.decode(w, r, "/api/v1/projects/{id}/session-folders/{folderId}", &req) {
		return
	}
	folder, err := c.Svc.Rename(r.Context(), projectParam(r), chi.URLParam(r, "folderId"), req.Name)
	if err != nil {
		envelope.WriteErrorWithCode(w, r, err, "SESSION_FOLDERS_FAILED", "Unable to rename the folder")
		return
	}
	envelope.WriteJSON(w, http.StatusOK, SessionFolderEnvelope{Folder: sessionFolderResponse(folder)})
}

func (c *SessionFoldersController) remove(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "DELETE", "/api/v1/projects/{id}/session-folders/{folderId}")
		return
	}
	if err := c.Svc.Delete(r.Context(), projectParam(r), chi.URLParam(r, "folderId")); err != nil {
		envelope.WriteErrorWithCode(w, r, err, "SESSION_FOLDERS_FAILED", "Unable to delete the folder")
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (c *SessionFoldersController) assign(w http.ResponseWriter, r *http.Request) {
	var req AssignSessionFolderRequest
	if !c.decode(w, r, "/api/v1/projects/{id}/session-folders/assign", &req) {
		return
	}
	if err := c.Svc.File(r.Context(), projectParam(r), req.FolderID, sessionIDs(req.SessionIDs)); err != nil {
		envelope.WriteErrorWithCode(w, r, err, "SESSION_FOLDERS_FAILED", "Unable to move the sessions")
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (c *SessionFoldersController) decode(w http.ResponseWriter, r *http.Request, path string, into any) bool {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, r.Method, path)
		return false
	}
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20))
	dec.DisallowUnknownFields()
	if err := dec.Decode(into); err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_JSON", "Invalid JSON body", nil)
		return false
	}
	return true
}

func projectParam(r *http.Request) domain.ProjectID { return domain.ProjectID(chi.URLParam(r, "id")) }

func sessionIDs(raw []string) []domain.SessionID {
	out := make([]domain.SessionID, len(raw))
	for i, id := range raw {
		out[i] = domain.SessionID(id)
	}
	return out
}

func sessionFolderResponse(f domain.SessionFolder) SessionFolderResponse {
	out := SessionFolderResponse{
		ID: f.ID, ProjectID: string(f.ProjectID), Name: f.Name, SessionIDs: make([]string, len(f.SessionIDs)),
		CreatedBy: "user", CreatedBySessionID: string(f.CreatedBy), CreatedAt: f.CreatedAt,
	}
	for i, id := range f.SessionIDs {
		out.SessionIDs[i] = string(id)
	}
	if f.CreatedBy != "" {
		out.CreatedBy = "agent"
	}
	return out
}
