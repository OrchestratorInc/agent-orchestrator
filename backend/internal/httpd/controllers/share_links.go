package controllers

import (
	"context"
	"maps"
	"net/http"
	"slices"

	"github.com/go-chi/chi/v5"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/apispec"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/envelope"
	sessionsvc "github.com/OrchestratorInc/agent-orchestrator/backend/internal/service/session"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/sessionartifacts"
	"github.com/OrchestratorInc/agent-orchestrator/backend/pkg/sharepage"
)

const (
	shareLinksPath       = "/api/v1/share-links"
	sessionShareLinks    = "/api/v1/sessions/{sessionId}/share-links"
	snapshotShareRecPath = artifactSnapshotPath + "/share-record"
)

type missingSharedFileFinder interface {
	MissingSharedFiles(ctx context.Context, id domain.SessionID, keys []string) ([]string, error)
}

var _ missingSharedFileFinder = (*sessionsvc.Service)(nil)

func (c *SessionsController) registerShareLinkRoutes(r chi.Router) {
	r.Get("/share-links", c.listShareLinks)
	r.Get("/sessions/{sessionId}/share-links", c.listSessionShareLinks)
	r.Put("/share-links", c.setShareLink)
	r.Post("/share-links/access", c.setShareLinkAccess)
	r.Post("/share-links/adopt", c.adoptShareLink)
	r.Post("/share-links/sync", c.syncShareLinks)
	r.Delete("/share-links/{shareId}", c.forgetShareLink)
	r.Post("/sessions/{sessionId}/artifact-snapshots/{snapshotId}/share-record", c.recordSnapshotShare)
}

func (c *SessionsController) shareLinksReady(w http.ResponseWriter, r *http.Request, method, path string) bool {
	if c.ShareLinks == nil {
		apispec.NotImplemented(w, r, method, path)
		return false
	}
	return true
}

func writeShareLinkError(w http.ResponseWriter, r *http.Request, err error) {
	if errors.Is(err, sessionartifacts.ErrInvalidShareRecord) {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_SHARE_RECORD", err.Error(), nil)
		return
	}
	envelope.WriteError(w, r, err)
}

func badShareLinkBody(w http.ResponseWriter, r *http.Request) {
	envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_JSON", "Invalid JSON body", nil)
}

func (c *SessionsController) listShareLinks(w http.ResponseWriter, r *http.Request) {
	if !c.shareLinksReady(w, r, http.MethodGet, shareLinksPath) {
		return
	}
	records, generation, err := c.ShareLinks.Records()
	writeShareLinks(w, r, records, nil, generation, err)
}

func (c *SessionsController) listSessionShareLinks(w http.ResponseWriter, r *http.Request) {
	if !c.shareLinksReady(w, r, http.MethodGet, sessionShareLinks) {
		return
	}
	records, generation, err := c.ShareLinks.SessionRecords(sessionID(r))
	var missing []string
	if finder, ok := c.Svc.(missingSharedFileFinder); ok && err == nil && len(records) > 0 {
		missing, err = finder.MissingSharedFiles(r.Context(), sessionID(r), slices.Collect(maps.Keys(records)))
	}
	writeShareLinks(w, r, records, missing, generation, err)
}

func writeShareLinks(w http.ResponseWriter, r *http.Request, records map[string]sessionartifacts.ShareRecord, missing []string, generation uint64, err error) {
	if err != nil {
		writeShareLinkError(w, r, err)
		return
	}
	out := ShareLinksResponse{Records: make(map[string]ShareLinkRecord, len(records)), MissingFiles: missing, Generation: generation}
	for key, record := range records {
		out.Records[key] = ShareLinkRecord(record)
	}
	envelope.WriteJSON(w, http.StatusOK, out)
}

func (c *SessionsController) setShareLink(w http.ResponseWriter, r *http.Request) {
	if !c.shareLinksReady(w, r, http.MethodPut, shareLinksPath) {
		return
	}
	var in SetShareLinkRequest
	if err := decodeJSON(r, &in); err != nil {
		badShareLinkBody(w, r)
		return
	}
	if err := c.ShareLinks.Replace(in.Key, in.From, sessionartifacts.ShareRecord(in.Record)); err != nil {
		writeShareLinkError(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (c *SessionsController) setShareLinkAccess(w http.ResponseWriter, r *http.Request) {
	if !c.shareLinksReady(w, r, http.MethodPost, shareLinksPath+"/access") {
		return
	}
	var in ShareLinkAccessRequest
	if err := decodeJSON(r, &in); err != nil {
		badShareLinkBody(w, r)
		return
	}
	if err := c.ShareLinks.SetAccess(in.ShareID, in.Access); err != nil {
		writeShareLinkError(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (c *SessionsController) adoptShareLink(w http.ResponseWriter, r *http.Request) {
	if !c.shareLinksReady(w, r, http.MethodPost, shareLinksPath+"/adopt") {
		return
	}
	var in AdoptShareLinkRequest
	if err := decodeJSON(r, &in); err != nil {
		badShareLinkBody(w, r)
		return
	}
	if err := c.ShareLinks.Adopt(in.To, in.From); err != nil {
		writeShareLinkError(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (c *SessionsController) syncShareLinks(w http.ResponseWriter, r *http.Request) {
	if !c.shareLinksReady(w, r, http.MethodPost, shareLinksPath+"/sync") {
		return
	}
	var in SyncShareLinksRequest
	if err := decodeJSON(r, &in); err != nil || in.BaseURL == "" {
		badShareLinkBody(w, r)
		return
	}
	active := make([]sessionartifacts.ShareLinkState, len(in.Links))
	for i, link := range in.Links {
		active[i] = sessionartifacts.ShareLinkState(link)
	}
	if err := c.ShareLinks.Sync(in.BaseURL, active, in.Since); err != nil {
		writeShareLinkError(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (c *SessionsController) forgetShareLink(w http.ResponseWriter, r *http.Request) {
	if !c.shareLinksReady(w, r, http.MethodDelete, shareLinksPath+"/{shareId}") {
		return
	}
	if err := c.ShareLinks.Forget(chi.URLParam(r, "shareId")); err != nil {
		writeShareLinkError(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (c *SessionsController) recordSnapshotShare(w http.ResponseWriter, r *http.Request) {
	if c.Snapshots == nil || c.ShareLinks == nil {
		apispec.NotImplemented(w, r, http.MethodPost, snapshotShareRecPath)
		return
	}
	var in RecordSnapshotShareRequest
	if err := decodeJSON(r, &in); err != nil || in.BaseURL == "" {
		badShareLinkBody(w, r)
		return
	}
	session := string(sessionID(r))
	view, err := c.Snapshots.Get(session, snapshotID(r))
	if err != nil {
		writeSnapshotError(w, r, err)
		return
	}
	key := sessionartifacts.ShareRecordKey(in.BaseURL, session, view.Path)
	byPath := key
	if in.ArtifactID != "" {
		key = sessionartifacts.ArtifactRecordKey(in.BaseURL, session, in.ArtifactID)
	}
	record := sessionartifacts.ShareRecord{ShareID: in.ShareID, Fingerprint: view.Fingerprint, URL: in.URL, Access: in.Access}
	if in.PageFiles && sharepage.IsPage(view.Name) {
		record.PageFiles = view.PageVersions
	}
	if err := c.ShareLinks.Replace(key, byPath, record); err != nil {
		writeShareLinkError(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
