package controllers

import (
	"context"
	"encoding/base64"
	"net/http"
	"path"
	"strings"

	"github.com/go-chi/chi/v5"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/attachmentstore"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/apispec"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/envelope"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/mediadetect"
	chatsvc "github.com/OrchestratorInc/agent-orchestrator/backend/internal/service/chat"
)

const (
	publishMediaPath  = "/api/v1/sessions/{sessionId}/media"
	mediaFilePath     = "/api/v1/sessions/{sessionId}/media/{mediaId}"
	mediaArtifactPath = "/api/v1/sessions/{sessionId}/media/{mediaId}/artifact"

	// Media files are never executed as scripts even if opened directly in a
	// browser tab (for example, an SVG photo).
	mediaContentSecurityPolicy = "sandbox; default-src 'none'"

	// Posted media is immutable under its ID; see mediaFile.
	mediaCacheControl = "private, max-age=31536000, immutable"

	mediaNeedsChatMessage = "ao media works only in chat sessions; in a terminal session, open the file with ao preview <file>"
)

var (
	_ mediaPublisher     = (*chatsvc.Service)(nil)
	_ mediaArtifactSaver = (*chatsvc.Service)(nil)
)

type mediaPublisher interface {
	PublishMedia(context.Context, domain.SessionID, chatsvc.MediaInput) (chatsvc.MediaResult, error)
}

type mediaArtifactSaver interface {
	SaveMediaAsArtifact(ctx context.Context, id domain.SessionID, mediaID, title string) (chatsvc.RenderArtifact, error)
}

func (c *ConversationsController) publishMedia(w http.ResponseWriter, r *http.Request) {
	svc, ok := c.Svc.(mediaPublisher)
	if !ok {
		apispec.NotImplemented(w, r, http.MethodPost, publishMediaPath)
		return
	}
	var req PublishMediaRequest
	if !decodeConversationBody(w, r, &req) {
		return
	}
	var raw []byte
	if req.Data != "" {
		decoded, err := base64.StdEncoding.DecodeString(req.Data)
		if err != nil {
			envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation", "MEDIA_INVALID", "invalid base64 data", nil)
			return
		}
		raw = decoded
	}
	result, err := svc.PublishMedia(r.Context(), sessionID(r), chatsvc.MediaInput{
		UploadID: req.UploadID,
		Data:     raw,
		Title:    req.Title,
		Caption:  req.Caption,
		Filename: req.Filename,
		Artifact: req.Artifact,
	})
	switch {
	case err == nil:
		envelope.WriteJSON(w, http.StatusCreated, PublishMediaResponse{
			MediaID:       result.MediaID,
			ActivityID:    result.ActivityID,
			Kind:          string(result.Kind),
			MimeType:      result.MIMEType,
			Bytes:         result.Bytes,
			Path:          result.Path,
			ArtifactPath:  result.ArtifactPath,
			ArtifactError: result.ArtifactError,
		})
	case errors.Is(err, chatsvc.ErrMediaInvalid):
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation", "MEDIA_INVALID", err.Error(), nil)
	case errors.Is(err, chatsvc.ErrNoActiveTurn):
		envelope.WriteAPIError(w, r, http.StatusConflict, "conflict", "MEDIA_NO_ACTIVE_TURN",
			"media is posted in the turn the agent is running, and no turn is in flight", nil)
	case errors.Is(err, chatsvc.ErrNotChatMode):
		envelope.WriteAPIError(w, r, http.StatusConflict, "conflict", "SESSION_MODE_MISMATCH", mediaNeedsChatMessage, nil)
	default:
		writeConversationError(w, r, err)
	}
}

func (c *ConversationsController) saveMediaArtifact(w http.ResponseWriter, r *http.Request) {
	svc, ok := c.Svc.(mediaArtifactSaver)
	if !ok {
		apispec.NotImplemented(w, r, http.MethodPost, mediaArtifactPath)
		return
	}
	var req SaveMediaArtifactRequest
	if !decodeConversationBody(w, r, &req) {
		return
	}
	result, err := svc.SaveMediaAsArtifact(r.Context(), sessionID(r), chi.URLParam(r, "mediaId"), req.Title)
	if err == nil {
		err = c.keepSavedArtifact(r.Context(), sessionID(r), result.Path)
	}
	switch {
	case err == nil:
		envelope.WriteJSON(w, http.StatusCreated, SaveMediaArtifactResponse{Path: result.Path, Name: result.Name})
	case errors.Is(err, chatsvc.ErrMediaNotFound):
		envelope.WriteAPIError(w, r, http.StatusNotFound, "not_found", "MEDIA_NOT_FOUND", "media not found", nil)
	case errors.Is(err, chatsvc.ErrMediaInvalid):
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation", "MEDIA_INVALID", err.Error(), nil)
	case errors.Is(err, chatsvc.ErrNotChatMode):
		envelope.WriteAPIError(w, r, http.StatusConflict, "conflict", "SESSION_MODE_MISMATCH", mediaNeedsChatMessage, nil)
	default:
		writeConversationError(w, r, err)
	}
}

func (c *ConversationsController) mediaFile(w http.ResponseWriter, r *http.Request) {
	if c.Renders == nil {
		apispec.NotImplemented(w, r, http.MethodGet, mediaFilePath)
		return
	}
	mediaID := chi.URLParam(r, "mediaId")
	if err := attachmentstore.ValidateMediaID(mediaID); err != nil {
		envelope.WriteAPIError(w, r, http.StatusNotFound, "not_found", "MEDIA_NOT_FOUND", "media not found", nil)
		return
	}
	format, ok := mediadetect.FormatForExt(strings.ToLower(path.Ext(mediaID)))
	if !ok {
		envelope.WriteAPIError(w, r, http.StatusNotFound, "not_found", "MEDIA_NOT_FOUND", "media not found", nil)
		return
	}
	etag := "media-" + mediaID
	// Only short-circuit If-None-Match when no Range is requested so partial
	// video streaming stays standard.
	if r.Header.Get("Range") == "" && etagMatches(r.Header.Values("If-None-Match"), `"`+etag+`"`) {
		setMediaHeaders(w.Header(), etag)
		w.WriteHeader(http.StatusNotModified)
		return
	}
	file, info, err := c.Renders.OpenMedia(r.Context(), sessionID(r), mediaID)
	if err != nil {
		envelope.WriteAPIError(w, r, http.StatusNotFound, "not_found", "MEDIA_NOT_FOUND", "media not found", nil)
		return
	}
	defer func() { _ = file.Close() }()

	setMediaHeaders(w.Header(), etag)
	w.Header().Set("Content-Type", format.MIMEType)
	http.ServeContent(w, r, mediaID, info.ModTime(), file)
}

// setMediaHeaders is setSandboxHeaders with a long cache life. A media ID names
// one posted file that is never rewritten, so a player's range requests are
// answered from Chromium's cache instead of each waiting on the daemon, and a
// 304 must not shorten the cached copy's life back to no-cache.
func setMediaHeaders(h http.Header, etag string) {
	setSandboxHeaders(h, mediaContentSecurityPolicy, etag)
	h.Set("Cache-Control", mediaCacheControl)
}
