package controllers

import (
	"bytes"
	"cmp"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"io/fs"
	"mime"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/attachmentstore"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apispec"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/envelope"
	"github.com/aoagents/agent-orchestrator/backend/internal/imagethumb"
	previewutil "github.com/aoagents/agent-orchestrator/backend/internal/preview"
	"github.com/aoagents/agent-orchestrator/backend/internal/renderpage"
	"github.com/aoagents/agent-orchestrator/backend/internal/sessionartifacts"
	"github.com/aoagents/agent-orchestrator/backend/internal/workspacewatch"
)

const (
	artifactFilePath  = "/api/v1/sessions/{sessionId}/artifact-files/*"
	artifactFilesPath = "/api/v1/sessions/{sessionId}/artifact-files"
	// Not under artifact-files/, where it would shadow a file named "events".
	artifactEventsPath = "/api/v1/sessions/{sessionId}/artifact-events"
	// artifactRegistrationsPath is the only way a path gets registered as a
	// deliverable: it is what ao artifact add calls.
	artifactRegistrationsPath = "/api/v1/sessions/{sessionId}/artifact-registrations"
)

// artifactFile serves a file from the session's artifact directory in the
// render sandbox, so the chat thread can frame an HTML artifact the way it
// frames a render. A page gets the theme bootstrap; the files next to it
// (images, CSS) load through this same route. Only regular files inside the
// directory are served: os.Root refuses ".." and symlinks that leave it.
func (c *SessionsController) artifactFile(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, r.Method, artifactFilePath)
		return
	}
	rec, _, err := c.artifactRecord(r.Context(), sessionID(r))
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	asset, _, err := wildcardPath(r)
	if err != nil {
		writeArtifactFileNotFound(w, r)
		return
	}
	if edge, ok := imagethumb.ClampEdge(thumbnailEdge(r)); ok && r.Header.Get("Range") == "" && serveArtifactThumbnail(w, r, renderContentSecurityPolicy, rec.Metadata.ArtifactDir, asset, edge) {
		return
	}
	serveArtifactFile(w, r, renderContentSecurityPolicy, rec.Metadata.ArtifactDir, asset)
}

var artifactThumbnails = imagethumb.New(2)

var thumbnailExtensions = map[string]bool{".png": true, ".jpg": true, ".jpeg": true, ".jfif": true, ".gif": true, ".webp": true}

func thumbnailEdge(r *http.Request) int {
	edge, err := strconv.Atoi(r.URL.Query().Get("thumb"))
	if err != nil {
		return 0
	}
	return edge
}

// serveArtifactThumbnail answers with asset scaled to fit edge, and false when
// the original should be served instead.
func serveArtifactThumbnail(w http.ResponseWriter, r *http.Request, csp, root, asset string, edge int) bool {
	file, info, clean, err := previewutil.OpenWorkspaceFile(root, asset)
	if err != nil {
		return false
	}
	defer func() { _ = file.Close() }()
	if !thumbnailExtensions[strings.ToLower(path.Ext(clean))] {
		return false
	}
	etag := fmt.Sprintf("%d-%d-thumb%d", info.Size(), info.ModTime().UnixNano(), edge)
	w.Header().Set("Access-Control-Expose-Headers", fileExposedHeaders)
	if notModified(w, r, csp, etag) {
		return true
	}
	key := root + "\x00" + clean + "\x00" + etag
	thumb, ok, err := artifactThumbnails.Make(r.Context(), key, edge, file)
	if err != nil || !ok {
		w.Header().Del("Access-Control-Expose-Headers")
		return false
	}
	serveSandboxed(w, r, csp, thumb.Data, thumb.ContentType, etag)
	return true
}

// wildcardPath returns the route's "*" tail unescaped. chi matches the escaped
// path whenever the request carried a non-default escape, as a page's link to
// "chart (1).png" or Turbopack's "%40swc" chunk names do; escaped is that
// tail as sent then, and empty otherwise.
func wildcardPath(r *http.Request) (tail, escaped string, err error) {
	tail = chi.URLParam(r, "*")
	if r.URL.RawPath == "" {
		return tail, "", nil
	}
	escaped = tail
	tail, err = url.PathUnescape(escaped)
	return tail, escaped, err
}

// serveArtifactFile serves asset from the artifact directory root in the
// sandbox csp names: a page with the theme bootstrap, anything else as it is.
// Only regular files inside root are served: os.Root refuses ".." and
// symlinks that leave it.
func serveArtifactFile(w http.ResponseWriter, r *http.Request, csp, root, asset string) {
	file, info, clean, err := previewutil.OpenWorkspaceFile(root, asset)
	if err != nil {
		writeArtifactFileNotFound(w, r)
		return
	}
	defer func() { _ = file.Close() }()
	// An artifact can change, so its tag is its size and modification time
	// (and, for a page, the bootstrap version), known before any read.
	ext := strings.ToLower(path.Ext(clean))
	isPage := ext == ".html" || ext == ".htm"
	if isPage && info.Size() > attachmentstore.MaxFileBytes {
		writeArtifactFileNotFound(w, r)
		return
	}
	tag := fmt.Sprintf("%d-%d", info.Size(), info.ModTime().UnixNano())
	etag := tag
	if isPage {
		tag = renderpage.Version + "-" + tag
		etag = pageTag(r, tag)
	}
	w.Header().Set("Access-Control-Expose-Headers", fileExposedHeaders)
	if r.Header.Get("Range") == "" && notModified(w, r, csp, etag) {
		return
	}
	if !isPage {
		contentType := fileContentType(ext)
		if contentType == "" {
			contentType = "application/octet-stream"
		}
		setSandboxHeaders(w.Header(), csp, etag)
		w.Header().Set("Content-Type", contentType)
		http.ServeContent(w, r, info.Name(), info.ModTime(), file)
		return
	}
	// Capped again in the read: the file can grow after the stat.
	data, err := io.ReadAll(io.LimitReader(file, attachmentstore.MaxFileBytes+1))
	if err != nil {
		envelope.WriteError(w, r, errors.Errorf("read artifact file: %w", err))
		return
	}
	if len(data) > attachmentstore.MaxFileBytes {
		writeArtifactFileNotFound(w, r)
		return
	}
	serveSandboxedPage(w, r, csp, data, tag)
}

const fileExposedHeaders = "ETag, Content-Length, Content-Range, Accept-Ranges"

// The operating system's MIME table lacks or misnames some of these.
var mediaContentTypes = map[string]string{
	".aac":  "audio/aac",
	".flac": "audio/flac",
	".jfif": "image/jpeg",
	".m4a":  "audio/mp4",
	".m4v":  "video/mp4",
	".mkv":  "video/x-matroska",
	".mov":  "video/quicktime",
	".mp3":  "audio/mpeg",
	".mp4":  "video/mp4",
	".ogg":  "audio/ogg",
	".ogv":  "video/ogg",
	".opus": "audio/ogg",
	".wav":  "audio/wav",
	".webm": "video/webm",
}

// fileContentType is the Content-Type of a file named with ext, or "".
func fileContentType(ext string) string {
	return cmp.Or(mediaContentTypes[strings.ToLower(ext)], mime.TypeByExtension(ext))
}

// streamArtifactChanges tells a client viewing a session's artifacts that a
// file in its artifact directory changed, so an open view rereads it instead
// of showing what it opened with. Each event is only an invalidation edge: a
// burst of writes coalesces, and the client rereads through the usual routes.
func (c *SessionsController) streamArtifactChanges(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, http.MethodGet, artifactEventsPath)
		return
	}
	flusher, ok := w.(http.Flusher)
	if !ok {
		envelope.WriteAPIError(w, r, http.StatusInternalServerError, "internal", "SSE_UNSUPPORTED", "Streaming is not supported by this server", nil)
		return
	}
	sess, err := c.Svc.Get(r.Context(), sessionID(r))
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	dir := sess.Metadata.ArtifactDir
	if info, statErr := os.Stat(dir); dir == "" || statErr != nil || !info.IsDir() {
		envelope.WriteAPIError(w, r, http.StatusNotFound, "not_found", "ARTIFACT_DIR_NOT_FOUND", "artifact directory not found", nil)
		return
	}
	changes, err := workspacewatch.WatchSkipping(r.Context(), dir, sessionartifacts.Skips)
	if err != nil {
		envelope.WriteError(w, r, errors.Errorf("watch artifact directory: %w", err))
		return
	}

	h := w.Header()
	h.Set("Content-Type", "text/event-stream; charset=utf-8")
	h.Set("Cache-Control", "no-cache")
	h.Set("Connection", "keep-alive")
	h.Set("X-Accel-Buffering", "no")
	w.WriteHeader(http.StatusOK)
	// The watch cannot report a write made before it existed, so a client
	// rereads once on ready.
	if _, err := fmt.Fprint(w, "event: ready\ndata: {}\n\n"); err != nil {
		return
	}
	flusher.Flush()

	keepAlive := time.NewTicker(15 * time.Second)
	defer keepAlive.Stop()
	for {
		select {
		case <-r.Context().Done():
			return
		case _, ok := <-changes:
			if !ok {
				return
			}
			if _, err := fmt.Fprint(w, "event: artifacts_changed\ndata: {}\n\n"); err != nil {
				return
			}
			flusher.Flush()
		case <-keepAlive.C:
			if _, err := fmt.Fprint(w, "event: heartbeat\ndata: {}\n\n"); err != nil {
				return
			}
			flusher.Flush()
		}
	}
}

func writeArtifactFileNotFound(w http.ResponseWriter, r *http.Request) {
	envelope.WriteAPIError(w, r, http.StatusNotFound, "not_found", "ARTIFACT_FILE_NOT_FOUND", "artifact file not found", nil)
}

// deleteArtifactFile removes one listed file from the session's artifact
// directory along with its kept versions, and returns the session with its refreshed artifact list.
func (c *SessionsController) deleteArtifactFile(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, http.MethodDelete, artifactFilesPath)
		return
	}
	sess, kept, err := c.artifactSession(r.Context(), sessionID(r))
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	clean, ok := previewutil.CleanWorkspacePath(r.URL.Query().Get("path"))
	if !ok || !listsArtifactFile(sess.ArtifactFiles, clean) {
		writeArtifactFileNotFound(w, r)
		return
	}
	c.PlaybackCopies.Delete(sess.Metadata.ArtifactDir, clean)
	if err := removeArtifactFile(sess.Metadata.ArtifactDir, clean); err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			writeArtifactFileNotFound(w, r)
			return
		}
		envelope.WriteError(w, r, errors.Errorf("delete artifact file: %w", err))
		return
	}
	if kept {
		c.forgetKeptArtifact(w, r, sess, clean)
		return
	}
	if c.ArtifactVersions != nil {
		if err := c.ArtifactVersions.DeleteArtifact(r.Context(), sess.SessionRecord, clean); err != nil {
			envelope.WriteError(w, r, errors.Errorf("delete artifact: %w", err))
			return
		}
	} else if err := c.Svc.UnregisterArtifact(r.Context(), sess.ID, clean); err != nil {
		envelope.WriteError(w, r, errors.Errorf("unregister artifact: %w", err))
		return
	}
	updated, err := c.Svc.Get(r.Context(), sessionID(r))
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, SessionResponse{Session: sessionView(r, c.HostID, updated)})
}

// registerArtifacts registers files in the session's artifact directory as its
// deliverables.
func (c *SessionsController) registerArtifacts(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, http.MethodPost, artifactRegistrationsPath)
		return
	}
	var in RegisterArtifactsRequest
	if err := decodeJSON(r, &in); err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_JSON", "Invalid JSON body", nil)
		return
	}
	if len(in.Paths) == 0 || len(in.Paths) > domain.MaxArtifactRegistrationPaths {
		envelope.WriteError(w, r, apierr.Invalid("INVALID_ARTIFACT_PATHS", fmt.Sprintf("paths must list 1 to %d paths", domain.MaxArtifactRegistrationPaths), nil))
		return
	}
	caller := sessionID(r)
	owner, side := caller, false
	if c.SideChats != nil {
		if parent, ok := c.SideChats.SideArtifactSession(caller); ok {
			owner, side = parent, true
		}
	}
	result, err := c.Svc.RegisterArtifacts(r.Context(), owner, in.WorkingDir, in.Paths)
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	if side {
		c.SideChats.ClaimSideArtifacts(r.Context(), caller, result.Registered)
	}
	envelope.WriteJSON(w, http.StatusOK, RegisterArtifactsResponse{
		Registered:     result.Registered,
		OtherFiles:     result.OtherFiles,
		OtherRootFiles: result.OtherRootFiles,
	})
}

func listsArtifactFile(files []domain.SessionArtifactFile, relPath string) bool {
	for _, file := range files {
		if file.Path == relPath {
			return true
		}
	}
	return false
}

// removeArtifactFile removes a regular file beneath dir. os.Root refuses ".."
// and symlinks that leave dir; a symlink itself is never removed.
func removeArtifactFile(dir, relPath string) error {
	if dir == "" {
		return fs.ErrNotExist
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		return err
	}
	defer func() { _ = root.Close() }()
	name := filepath.FromSlash(relPath)
	info, err := root.Lstat(name)
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() {
		return fs.ErrNotExist
	}
	return root.Remove(name)
}

// artifactEditMu serialises artifact writes so two saves cannot both pass the
// fingerprint check against the same content. saveArtifactContent and
// restoreArtifactContent hold it.
var artifactEditMu sync.Mutex

// artifactTempWritten, when set, runs after a save's temporary file is
// written and before the last check. Tests use it to write in between.
var artifactTempWritten func()

// updateArtifactFile replaces the content of one listed artifact file when
// the file still holds the content the edit started from.
func (c *SessionsController) updateArtifactFile(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, http.MethodPut, artifactFilesPath)
		return
	}
	var in UpdateArtifactFileRequest
	if err := decodeJSON(r, &in); err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_JSON", "Invalid JSON body", nil)
		return
	}
	expected := strings.TrimSpace(in.ExpectedFileFingerprint)
	if expected == "" {
		envelope.WriteError(w, r, apierr.Invalid("ARTIFACT_FILE_FINGERPRINT_REQUIRED", "expectedFileFingerprint is required", nil))
		return
	}
	if len(in.Content) > attachmentstore.MaxFileBytes {
		envelope.WriteError(w, r, apierr.Invalid("ARTIFACT_FILE_TOO_LARGE", "File is too large to edit", map[string]any{"limitBytes": attachmentstore.MaxFileBytes}))
		return
	}
	if !utf8.ValidString(in.Content) || strings.ContainsRune(in.Content, 0) {
		envelope.WriteError(w, r, apierr.Invalid("ARTIFACT_FILE_BINARY", "Only UTF-8 text files can be edited", nil))
		return
	}
	sess, err := c.Svc.Get(r.Context(), sessionID(r))
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	clean, ok := previewutil.CleanWorkspacePath(in.Path)
	if !ok || !listsArtifactFile(sess.ArtifactFiles, clean) {
		writeArtifactFileNotFound(w, r)
		return
	}
	if err := c.saveArtifactContent(r.Context(), sess.SessionRecord, clean, expected, []byte(in.Content)); err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			writeArtifactFileNotFound(w, r)
			return
		}
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, ArtifactFileResponse{
		Path:            clean,
		Size:            int64(len(in.Content)),
		FileFingerprint: artifactFingerprint([]byte(in.Content)),
	})
}

// artifactFingerprint is the hex SHA-256 of an artifact's content.
func artifactFingerprint(content []byte) string {
	sum := sha256.Sum256(content)
	return hex.EncodeToString(sum[:])
}

// writeArtifactFile replaces a regular file beneath dir with content when its
// current content hashes to expected. The content goes to a temporary file
// beside it that is then renamed over it, so a failed save leaves the
// original intact. The hash is checked again right before the rename, and
// callers hold artifactEditMu over both checks and the rename. os.Root
// refuses ".." and symlinks that leave dir; a symlink itself is never written.
func writeArtifactFile(dir, relPath, expected string, content []byte) error {
	if dir == "" {
		return fs.ErrNotExist
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		return err
	}
	defer func() { _ = root.Close() }()
	name := filepath.FromSlash(relPath)
	info, err := root.Lstat(name)
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() {
		return fs.ErrNotExist
	}
	current, err := readArtifactFile(root, name)
	if err != nil {
		return errors.Errorf("read artifact file: %w", err)
	}
	if artifactFingerprint(current) != expected {
		return apierr.Conflict("ARTIFACT_FILE_STALE", "File changed while it was being edited", map[string]any{"fileFingerprint": artifactFingerprint(current)})
	}
	if bytes.Equal(current, content) {
		return nil
	}
	temp, err := writeArtifactTemp(root, name, info.Mode().Perm(), content)
	if err != nil {
		return errors.Errorf("write artifact file: %w", err)
	}
	if artifactTempWritten != nil {
		artifactTempWritten()
	}
	// An agent may have written the file while the temporary copy was being
	// written and synced. Check again right before the rename so that write
	// is never replaced unseen.
	again, err := readArtifactFile(root, name)
	if err != nil {
		_ = root.Remove(temp)
		return errors.Errorf("read artifact file: %w", err)
	}
	if fingerprint := artifactFingerprint(again); fingerprint != expected {
		_ = root.Remove(temp)
		return apierr.Conflict("ARTIFACT_FILE_STALE", "File changed while it was being edited", map[string]any{"fileFingerprint": fingerprint})
	}
	if err := root.Rename(temp, name); err != nil {
		_ = root.Remove(temp)
		return errors.Errorf("write artifact file: %w", err)
	}
	return nil
}

func readArtifactFile(root *os.Root, name string) ([]byte, error) {
	file, err := root.Open(name)
	if err != nil {
		return nil, err
	}
	defer func() { _ = file.Close() }()
	return io.ReadAll(io.LimitReader(file, attachmentstore.MaxFileBytes+1))
}

// writeArtifactTemp writes content to a new hidden file beside name, with
// name's permissions, and returns its root-relative path. The file is
// removed again if the write fails.
func writeArtifactTemp(root *os.Root, name string, perm fs.FileMode, content []byte) (string, error) {
	suffix := make([]byte, 8)
	if _, err := rand.Read(suffix); err != nil {
		return "", err
	}
	temp := filepath.Join(filepath.Dir(name), "._ao-save-"+hex.EncodeToString(suffix))
	file, err := root.OpenFile(temp, os.O_WRONLY|os.O_CREATE|os.O_EXCL, perm)
	if err != nil {
		return "", err
	}
	_, err = file.Write(content)
	if err == nil {
		err = file.Sync()
	}
	if closeErr := file.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		_ = root.Remove(temp)
		return "", err
	}
	return temp, nil
}

// forgetKeptArtifact finishes deleting a file kept with a deleted session and
// answers with what is left of it: no files once the last one is gone.
func (c *SessionsController) forgetKeptArtifact(w http.ResponseWriter, r *http.Request, sess domain.Session, clean string) {
	svc, ok := c.Svc.(keptArtifactsService)
	if ok {
		if err := svc.ForgetKeptArtifact(r.Context(), sess.ID, clean); err != nil {
			envelope.WriteError(w, r, errors.Errorf("forget kept artifact: %w", err))
			return
		}
	}
	updated, _, err := c.artifactSession(r.Context(), sess.ID)
	if err != nil {
		updated = sess
		updated.ArtifactFiles = nil
	}
	envelope.WriteJSON(w, http.StatusOK, SessionResponse{Session: sessionView(r, c.HostID, updated)})
}
