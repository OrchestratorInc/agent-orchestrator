package controllers

import (
	"net/http"

	"github.com/go-chi/chi/v5"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/artifactsnapshot"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/apispec"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/envelope"
)

// Snapshots of a session's artifact, prepared for a client that publishes it
// as a share link from elsewhere (the phone). The client holds the person's
// Cloud sign-in and makes every Cloud call; these routes only copy, hash and
// send the bytes to the presigned storage URLs it hands over. See package
// artifactsnapshot.
const (
	artifactSnapshotsPath = "/api/v1/sessions/{sessionId}/artifact-snapshots"
	artifactSnapshotPath  = "/api/v1/sessions/{sessionId}/artifact-snapshots/{snapshotId}"
)

func (c *SessionsController) registerArtifactSnapshotRoutes(r chi.Router) {
	r.Post("/sessions/{sessionId}/artifact-snapshots", c.prepareArtifactSnapshot)
	r.Get("/sessions/{sessionId}/artifact-snapshots/{snapshotId}", c.getArtifactSnapshot)
	r.Delete("/sessions/{sessionId}/artifact-snapshots/{snapshotId}", c.discardArtifactSnapshot)
	r.Post("/sessions/{sessionId}/artifact-snapshots/{snapshotId}/part-hashes", c.artifactSnapshotPartHashes)
	r.Post("/sessions/{sessionId}/artifact-snapshots/{snapshotId}/uploads", c.uploadArtifactSnapshot)
}

func snapshotID(r *http.Request) string { return chi.URLParam(r, "snapshotId") }

func (c *SessionsController) prepareArtifactSnapshot(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil || c.Snapshots == nil {
		apispec.NotImplemented(w, r, http.MethodPost, artifactSnapshotsPath)
		return
	}
	var in PrepareArtifactSnapshotRequest
	if err := decodeJSON(r, &in); err != nil || in.Path == "" {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_JSON", "A path is required", nil)
		return
	}
	sess, _, err := c.artifactSession(r.Context(), sessionID(r))
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	view, err := c.Snapshots.Prepare(r.Context(), string(sess.ID), sess.Metadata.ArtifactDir, in.Path)
	if err != nil {
		writeSnapshotError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusCreated, ArtifactSnapshotResponse{Snapshot: snapshotView(view)})
}

func (c *SessionsController) getArtifactSnapshot(w http.ResponseWriter, r *http.Request) {
	if c.Snapshots == nil {
		apispec.NotImplemented(w, r, http.MethodGet, artifactSnapshotPath)
		return
	}
	view, err := c.Snapshots.Get(string(sessionID(r)), snapshotID(r))
	if err != nil {
		writeSnapshotError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, ArtifactSnapshotResponse{Snapshot: snapshotView(view)})
}

func (c *SessionsController) discardArtifactSnapshot(w http.ResponseWriter, r *http.Request) {
	if c.Snapshots == nil {
		apispec.NotImplemented(w, r, http.MethodDelete, artifactSnapshotPath)
		return
	}
	if err := c.Snapshots.Discard(string(sessionID(r)), snapshotID(r)); err != nil {
		writeSnapshotError(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (c *SessionsController) artifactSnapshotPartHashes(w http.ResponseWriter, r *http.Request) {
	if c.Snapshots == nil {
		apispec.NotImplemented(w, r, http.MethodPost, artifactSnapshotPath+"/part-hashes")
		return
	}
	var in ArtifactSnapshotPartHashesRequest
	if err := decodeJSON(r, &in); err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_JSON", "Invalid JSON body", nil)
		return
	}
	hashes, err := c.Snapshots.PartHashes(r.Context(), string(sessionID(r)), snapshotID(r), in.File, in.PartSize)
	if err != nil {
		writeSnapshotError(w, r, err)
		return
	}
	out := ArtifactSnapshotPartHashesResponse{Parts: make([]ArtifactSnapshotPartHash, len(hashes))}
	for i, hash := range hashes {
		out.Parts[i] = ArtifactSnapshotPartHash{PartNumber: hash.PartNumber, SHA256: hash.SHA256}
	}
	envelope.WriteJSON(w, http.StatusOK, out)
}

func (c *SessionsController) uploadArtifactSnapshot(w http.ResponseWriter, r *http.Request) {
	if c.Snapshots == nil {
		apispec.NotImplemented(w, r, http.MethodPost, artifactSnapshotPath+"/uploads")
		return
	}
	var in UploadArtifactSnapshotRequest
	if err := decodeJSON(r, &in); err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_JSON", "Invalid JSON body", nil)
		return
	}
	parts := make([]artifactsnapshot.PresignedPart, len(in.Parts))
	for i, part := range in.Parts {
		parts[i] = artifactsnapshot.PresignedPart{PartNumber: part.PartNumber, Method: part.Method, URL: part.URL, Headers: part.Headers, Size: part.Size}
	}
	view, err := c.Snapshots.Upload(string(sessionID(r)), snapshotID(r), in.File, parts)
	if err != nil {
		writeSnapshotError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusAccepted, ArtifactSnapshotResponse{Snapshot: snapshotView(view)})
}

// snapshotErrors maps each snapshot error to its status, kind, code and message.
var snapshotErrors = []struct {
	err     error
	status  int
	kind    string
	code    string
	message string
}{
	{artifactsnapshot.ErrNotFound, http.StatusNotFound, "not_found", "ARTIFACT_SNAPSHOT_NOT_FOUND", "No such artifact file or snapshot"},
	{artifactsnapshot.ErrInvalid, http.StatusBadRequest, "bad_request", "ARTIFACT_NOT_PUBLISHABLE", "Only files in the session's artifacts folder can be shared"},
	{artifactsnapshot.ErrBadRequest, http.StatusBadRequest, "bad_request", "INVALID_SNAPSHOT_PARTS", "These parts do not fit the snapshot"},
	{artifactsnapshot.ErrTooLarge, http.StatusRequestEntityTooLarge, "bad_request", "ARTIFACT_TOO_LARGE", "This file is too large to share from here"},
	{artifactsnapshot.ErrChanged, http.StatusConflict, "conflict", "ARTIFACT_CHANGED", "The file changed while it was being prepared for sharing"},
	{artifactsnapshot.ErrBusy, http.StatusConflict, "conflict", "ARTIFACT_SNAPSHOT_BUSY", "Another share is in progress; try again in a moment"},
}

func writeSnapshotError(w http.ResponseWriter, r *http.Request, err error) {
	for _, known := range snapshotErrors {
		if errors.Is(err, known.err) {
			envelope.WriteAPIError(w, r, known.status, known.kind, known.code, known.message, nil)
			return
		}
	}
	envelope.WriteError(w, r, err)
}

func snapshotView(view artifactsnapshot.View) ArtifactSnapshot {
	out := ArtifactSnapshot{
		ID: view.ID, Path: view.Path, Name: view.Name, Size: view.Size, SHA256: view.SHA256, Fingerprint: view.Fingerprint,
		SentBytes: view.SentBytes, TotalBytes: view.TotalBytes,
		Files: []ArtifactSnapshotFile{}, Skipped: []ArtifactSnapshotSkip{}, Uploads: []ArtifactSnapshotUpload{},
	}
	for _, f := range view.Files {
		out.Files = append(out.Files, ArtifactSnapshotFile{Path: f.Path, ArtifactPath: f.ArtifactPath, Size: f.Size, SHA256: f.SHA256})
	}
	for _, skip := range view.Skipped {
		out.Skipped = append(out.Skipped, ArtifactSnapshotSkip{Reference: skip.Reference, Reason: skip.Reason})
	}
	for _, upload := range view.Uploads {
		parts := make([]ArtifactSnapshotPart, len(upload.Parts))
		for i, p := range upload.Parts {
			parts[i] = ArtifactSnapshotPart{PartNumber: p.PartNumber, State: p.State, ETag: p.ETag, Error: p.Error}
		}
		out.Uploads = append(out.Uploads, ArtifactSnapshotUpload{File: upload.File, PartSize: upload.PartSize, Parts: parts})
	}
	return out
}
