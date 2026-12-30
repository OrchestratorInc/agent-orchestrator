package controllers

import (
	"io"
	"net/http"
	"net/url"
	"slices"
	"strings"

	"github.com/go-chi/chi/v5"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/apispec"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/envelope"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/receivedskills"
	"github.com/OrchestratorInc/agent-orchestrator/backend/pkg/skillbridge"
)

// ReceivedSkillsController takes the skills the user's other computers share
// with this one. The routes are no catalog action, so an agent token is
// refused, and a device with view only access can only read.
type ReceivedSkillsController struct{ Store *receivedskills.Store }

// Register mounts the routes.
func (c *ReceivedSkillsController) Register(r chi.Router) {
	r.Get("/received-skills/{device}", c.list)
	r.Delete("/received-skills/{device}", c.deleteAll)
	r.Put("/received-skills/{device}/{folder}", c.put)
	r.Delete("/received-skills/{device}/{folder}", c.delete)
}

func (c *ReceivedSkillsController) list(w http.ResponseWriter, r *http.Request) {
	if c.Store == nil {
		apispec.NotImplemented(w, r, "GET", "/api/v1/received-skills/{device}")
		return
	}
	skills, err := c.Store.List(r.Context(), chi.URLParam(r, "device"))
	if err != nil {
		writeReceivedSkillError(w, r, err)
		return
	}
	out := ReceivedSkillsResponse{Skills: []ReceivedSkillResponse{}}
	for _, skill := range skills {
		out.Skills = append(out.Skills, receivedSkillResponse(skill))
	}
	slices.SortFunc(out.Skills, func(a, b ReceivedSkillResponse) int { return strings.Compare(a.Folder, b.Folder) })
	envelope.WriteJSON(w, http.StatusOK, out)
}

func (c *ReceivedSkillsController) put(w http.ResponseWriter, r *http.Request) {
	if c.Store == nil {
		apispec.NotImplemented(w, r, "PUT", "/api/v1/received-skills/{device}/{folder}")
		return
	}
	folder, err := receivedSkillFolder(r)
	if err != nil {
		writeReceivedSkillError(w, r, err)
		return
	}
	device := chi.URLParam(r, "device")
	removals := c.Store.Removals(device)
	bundle, err := io.ReadAll(http.MaxBytesReader(w, r.Body, receivedskills.MaxBundleBytes))
	var tooLarge *http.MaxBytesError
	if errors.As(err, &tooLarge) {
		envelope.WriteAPIError(w, r, http.StatusRequestEntityTooLarge, "payload_too_large", "SKILL_TOO_LARGE", "the skill is too large", nil)
		return
	}
	if err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "SKILL_UNREADABLE", "the skill did not arrive whole", nil)
		return
	}
	skill, err := c.Store.Put(r.Context(), device, folder, r.Header.Get(localSkillHashHeader), bundle, removals)
	if err != nil {
		writeReceivedSkillError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, receivedSkillResponse(skill))
}

func (c *ReceivedSkillsController) delete(w http.ResponseWriter, r *http.Request) {
	if c.Store == nil {
		apispec.NotImplemented(w, r, "DELETE", "/api/v1/received-skills/{device}/{folder}")
		return
	}
	folder, err := receivedSkillFolder(r)
	if err == nil {
		err = c.Store.Delete(chi.URLParam(r, "device"), folder)
	}
	if err != nil {
		writeReceivedSkillError(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (c *ReceivedSkillsController) deleteAll(w http.ResponseWriter, r *http.Request) {
	if c.Store == nil {
		apispec.NotImplemented(w, r, "DELETE", "/api/v1/received-skills/{device}")
		return
	}
	if err := c.Store.DeleteAll(chi.URLParam(r, "device")); err != nil {
		writeReceivedSkillError(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// receivedSkillFolder decodes the folder when the router matched the escaped path.
func receivedSkillFolder(r *http.Request) (string, error) {
	folder := chi.URLParam(r, "folder")
	if r.URL.RawPath == "" {
		return folder, nil
	}
	unescaped, err := url.PathUnescape(folder)
	if err != nil {
		return "", receivedskills.ErrInvalidFolder
	}
	return unescaped, nil
}

func receivedSkillResponse(skill receivedskills.Skill) ReceivedSkillResponse {
	return ReceivedSkillResponse{Folder: skill.Folder, Name: skill.Name, Hash: skill.Hash, Bytes: skill.Bytes, Overridden: skill.Overridden}
}

func writeReceivedSkillError(w http.ResponseWriter, r *http.Request, err error) {
	for _, known := range []struct {
		err    error
		status int
		kind   string
		code   string
	}{
		{receivedskills.ErrInvalidDevice, http.StatusBadRequest, "validation", "SKILL_DEVICE_INVALID"},
		{receivedskills.ErrInvalidFolder, http.StatusBadRequest, "validation", "SKILL_FOLDER_INVALID"},
		{receivedskills.ErrReserved, http.StatusConflict, "conflict", "SKILL_NAME_RESERVED"},
		{receivedskills.ErrWithdrawn, http.StatusConflict, "conflict", "SKILL_WITHDRAWN"},
		{receivedskills.ErrFull, http.StatusRequestEntityTooLarge, "payload_too_large", "SKILL_LIBRARY_FULL"},
		{receivedskills.ErrHashMismatch, http.StatusUnprocessableEntity, "unprocessable", "SKILL_HASH_MISMATCH"},
		{skillbridge.ErrInvalidBundle, http.StatusUnprocessableEntity, "unprocessable", "SKILL_INVALID"},
	} {
		if errors.Is(err, known.err) {
			envelope.WriteAPIError(w, r, known.status, known.kind, known.code, err.Error(), nil)
			return
		}
	}
	envelope.WriteError(w, r, err)
}
