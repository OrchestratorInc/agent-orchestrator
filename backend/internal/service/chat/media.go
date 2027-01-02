package chat

import (
	"bytes"
	"cmp"
	"context"
	"encoding/json"
	"fmt"
	"image"
	_ "image/gif"  // registers GIF for image.DecodeConfig
	_ "image/jpeg" // registers JPEG for image.DecodeConfig
	_ "image/png"  // registers PNG for image.DecodeConfig
	"io"
	"io/fs"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"strings"
	"syscall"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/attachmentstore"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/mediadetect"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/sessionartifacts"
)

const (
	// maxMediaImageBytes caps an inline photo posted by an agent.
	maxMediaImageBytes int64 = 50 << 20
	// maxMediaVideoBytes caps an inline video posted by an agent. Videos are
	// streamed to disk and served with HTTP Range requests.
	maxMediaVideoBytes int64 = 500 << 20

	maxMediaTitleRunes   = 200
	maxMediaCaptionRunes = 500
	maxMediaFilenameLen  = 255
)

// ErrMediaInvalid reports a media publish request the agent must fix.
var ErrMediaInvalid = errors.New("invalid media")

// ErrMediaNotFound reports a media id that names no stored photo or video.
var ErrMediaNotFound = errors.New("media not found")

// MediaFiles stores agent-posted inline photos and videos;
// *attachmentstore.Store satisfies it.
type MediaFiles interface {
	OpenUpload(ctx context.Context, uploadID string) (*os.File, fs.FileInfo, error)
	LinkMediaUpload(ctx context.Context, id domain.SessionID, mediaID, uploadID string) error
	PutMedia(ctx context.Context, id domain.SessionID, mediaID string, source io.Reader, maxBytes int64) error
	OpenMedia(ctx context.Context, id domain.SessionID, mediaID string) (*os.File, fs.FileInfo, error)
	RemoveMedia(ctx context.Context, id domain.SessionID, mediaID string) error
}

// MediaInput is a photo or video an agent posts inline in its chat thread.
// Exactly one of UploadID or Data must be set.
type MediaInput struct {
	UploadID string
	Data     []byte
	Title    string
	Caption  string
	Filename string
	Artifact bool
}

// MediaResult names the stored media file and the timeline row that shows it.
type MediaResult struct {
	MediaID       string
	ActivityID    string
	Kind          mediadetect.Kind
	MIMEType      string
	Bytes         int64
	Path          string
	ArtifactPath  string
	ArtifactError string
}

// PublishMedia validates a photo or video by its magic bytes, stores a durable
// canonical copy for the session, and posts it inline in the turn in flight.
func (s *Service) PublishMedia(ctx context.Context, id domain.SessionID, in MediaInput) (MediaResult, error) {
	if s.media == nil {
		return MediaResult{}, errors.New("media storage is not configured")
	}
	hasUpload := strings.TrimSpace(in.UploadID) != ""
	hasData := len(in.Data) > 0
	switch {
	case hasUpload && hasData:
		return MediaResult{}, errors.Errorf("%w: pass either uploadId or data, not both", ErrMediaInvalid)
	case !hasUpload && !hasData:
		return MediaResult{}, errors.Errorf("%w: uploadId or data is required", ErrMediaInvalid)
	}

	if _, err := s.requireChatSession(ctx, id); err != nil {
		return MediaResult{}, err
	}
	controller, err := s.Controller(id)
	if err != nil {
		return MediaResult{}, err
	}

	filename := sanitizeMediaFilename(in.Filename)
	var prefix []byte
	var size int64
	if hasUpload {
		uploadID := strings.TrimSpace(in.UploadID)
		file, info, openErr := s.media.OpenUpload(ctx, uploadID)
		if errors.Is(openErr, attachmentstore.ErrUploadNotFound) {
			return MediaResult{}, errors.Errorf("%w: upload %q was not found; upload the file again", ErrMediaInvalid, uploadID)
		}
		if openErr != nil {
			return MediaResult{}, errors.Errorf("open media upload: %w", openErr)
		}
		size = info.Size()
		prefix, err = io.ReadAll(io.LimitReader(file, mediadetect.SniffBytes))
		_ = file.Close()
		if err != nil {
			return MediaResult{}, errors.Errorf("read media upload header: %w", err)
		}
	} else {
		size = int64(len(in.Data))
		prefix = in.Data[:min(len(in.Data), mediadetect.SniffBytes)]
	}
	if size == 0 {
		return MediaResult{}, errors.Errorf("%w: the media file is empty", ErrMediaInvalid)
	}

	format, ok := mediadetect.Detect(prefix, filename)
	if !ok {
		return MediaResult{}, errors.Errorf("%w: unsupported media format; supported photos are PNG, JPEG, GIF, WebP, AVIF, BMP, ICO, SVG and supported videos are MP4, M4V, MOV, WebM (convert OGV to MP4 or WebM)", ErrMediaInvalid)
	}
	limit := maxMediaImageBytes
	if format.Kind == mediadetect.KindVideo {
		limit = maxMediaVideoBytes
	}
	if size > limit {
		return MediaResult{}, errors.Errorf("%w: %s is %d bytes; the limit is %d bytes", ErrMediaInvalid, format.Kind, size, limit)
	}

	title := trimRunes(strings.TrimSpace(in.Title), maxMediaTitleRunes)
	if title == "" {
		if filename != "" {
			title = trimRunes(filename, maxMediaTitleRunes)
		} else if format.Kind == mediadetect.KindVideo {
			title = "Video"
		} else {
			title = "Photo"
		}
	}
	caption := trimRunes(strings.TrimSpace(in.Caption), maxMediaCaptionRunes)

	mediaID := s.newID() + format.Ext
	if hasUpload {
		if err := s.media.LinkMediaUpload(ctx, id, mediaID, strings.TrimSpace(in.UploadID)); err != nil {
			if errors.Is(err, attachmentstore.ErrUploadNotFound) {
				return MediaResult{}, errors.Errorf("%w: upload %q was not found; upload the file again", ErrMediaInvalid, in.UploadID)
			}
			return MediaResult{}, errors.Errorf("store media: %w", err)
		}
	} else {
		if err := s.media.PutMedia(ctx, id, mediaID, bytes.NewReader(in.Data), limit); err != nil {
			return MediaResult{}, errors.Errorf("store media: %w", err)
		}
	}

	mediaPath := "/api/v1/sessions/" + url.PathEscape(string(id)) + "/media/" + url.PathEscape(mediaID)
	var dims mediaDimensions
	if format.Kind == mediadetect.KindImage {
		dims = s.storedImageDimensions(ctx, id, mediaID)
	} else {
		dims = s.storedVideoDimensions(ctx, id, mediaID)
	}
	activityID, turn, err := controller.recordMedia(ctx, mediaID, format, title, caption, filename, size, dims, mediaPath)
	if err != nil {
		if removeErr := s.media.RemoveMedia(context.WithoutCancel(ctx), id, mediaID); removeErr != nil {
			s.log.Warn("media cleanup failed", "session", id, "media", mediaID, "error", removeErr)
		}
		return MediaResult{}, err
	}

	result := MediaResult{
		MediaID:    mediaID,
		ActivityID: activityID,
		Kind:       format.Kind,
		MIMEType:   format.MIMEType,
		Bytes:      size,
		Path:       mediaPath,
	}
	// The media is already in the thread, so a failed artifact copy does not fail the publish.
	if in.Artifact {
		if artifact, saveErr := s.SaveMediaAsArtifact(ctx, id, mediaID, title); saveErr != nil {
			result.ArtifactError = saveErr.Error()
		} else {
			result.ArtifactPath = filepath.Join(artifact.Dir, artifact.Path)
			controller.markArtifactShown(turn, artifact.Path)
		}
	}
	return result, nil
}

// SaveMediaAsArtifact keeps a posted photo or video as a session artifact by
// streaming it into the session's artifact directory.
func (s *Service) SaveMediaAsArtifact(ctx context.Context, id domain.SessionID, mediaID, title string) (RenderArtifact, error) {
	if err := attachmentstore.ValidateMediaID(mediaID); err != nil {
		return RenderArtifact{}, ErrMediaNotFound
	}
	ext := strings.ToLower(path.Ext(mediaID))
	format, ok := mediadetect.FormatForExt(ext)
	if !ok {
		return RenderArtifact{}, ErrMediaNotFound
	}
	title = strings.TrimSpace(title)
	if n := len([]rune(title)); n == 0 || n > maxMediaTitleRunes {
		return RenderArtifact{}, errors.Errorf("%w: the title must be 1-%d characters", ErrMediaInvalid, maxMediaTitleRunes)
	}
	if s.media == nil {
		return RenderArtifact{}, errors.New("media storage is not configured")
	}
	record, err := s.requireChatSession(ctx, id)
	if err != nil {
		return RenderArtifact{}, err
	}
	src, srcInfo, err := s.media.OpenMedia(ctx, id, mediaID)
	if errors.Is(err, fs.ErrNotExist) {
		return RenderArtifact{}, ErrMediaNotFound
	}
	if err != nil {
		return RenderArtifact{}, errors.Errorf("open media: %w", err)
	}
	defer func() { _ = src.Close() }()

	dir := cmp.Or(record.Metadata.ArtifactDir, sessionartifacts.Dir(s.dataDir, id))
	if dir == "" {
		return RenderArtifact{}, errors.New("the session has no artifact directory")
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return RenderArtifact{}, errors.Errorf("create artifact directory: %w", err)
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		return RenderArtifact{}, errors.Errorf("open artifact directory: %w", err)
	}
	defer func() { _ = root.Close() }()

	stem := renderArtifactStem(stripMediaExtension(title, format.Ext))
	for n := 1; n <= maxRenderArtifactNames; n++ {
		name := stem + format.Ext
		if n > 1 {
			name = fmt.Sprintf("%s (%d)%s", stem, n, format.Ext)
		}
		artifact := RenderArtifact{Path: name, Name: name, Dir: dir}
		if sameFileContents(root, name, src, srcInfo.Size()) {
			return artifact, nil
		}
		if _, err := src.Seek(0, io.SeekStart); err != nil {
			return RenderArtifact{}, errors.Errorf("rewind media: %w", err)
		}
		dst, err := root.OpenFile(name, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
		if errors.Is(err, fs.ErrExist) {
			continue
		}
		if err != nil {
			return RenderArtifact{}, errors.Errorf("save media artifact: %w", err)
		}
		_, copyErr := io.Copy(dst, src)
		closeErr := dst.Close()
		if err := errors.Join(copyErr, closeErr); err != nil {
			_ = root.Remove(name)
			return RenderArtifact{}, errors.Errorf("save media artifact: %w", err)
		}
		if s.reconcileOutput != nil {
			if err := s.reconcileOutput(ctx, id); err != nil {
				s.log.Warn("media artifact saved; output type not updated", "session", id, "file", name, "error", err)
			}
		}
		return artifact, nil
	}
	return RenderArtifact{}, errors.Errorf("save media artifact: %s and the next %d names are taken", stem+format.Ext, maxRenderArtifactNames-1)
}

func sameFileContents(root *os.Root, name string, src *os.File, size int64) bool {
	existing, err := root.OpenFile(name, os.O_RDONLY|syscall.O_NONBLOCK, 0)
	if err != nil {
		return false
	}
	defer func() { _ = existing.Close() }()
	info, err := existing.Stat()
	if err != nil || !info.Mode().IsRegular() || info.Size() != size {
		return false
	}
	if _, err := src.Seek(0, io.SeekStart); err != nil {
		return false
	}
	limExisting := io.LimitReader(existing, size+1)
	limSrc := io.LimitReader(src, size+1)
	bufA := make([]byte, 32<<10)
	bufB := make([]byte, 32<<10)
	for {
		nA, errA := io.ReadFull(limExisting, bufA)
		nB, errB := io.ReadFull(limSrc, bufB)
		if nA != nB || !bytes.Equal(bufA[:nA], bufB[:nB]) {
			return false
		}
		doneA := errA == io.EOF || errA == io.ErrUnexpectedEOF
		doneB := errB == io.EOF || errB == io.ErrUnexpectedEOF
		if doneA && doneB {
			return true
		}
		if errA != nil || errB != nil {
			return false
		}
	}
}

func (c *Controller) recordMedia(
	ctx context.Context,
	mediaID string,
	format mediadetect.Format,
	title, caption, filename string,
	size int64,
	dims mediaDimensions,
	mediaPath string,
) (string, string, error) {
	c.sendMu.Lock()
	defer c.sendMu.Unlock()
	providerTurnID, ok := c.awaitAcknowledgedTurn(ctx)
	if !ok {
		return "", "", ErrNoActiveTurn
	}
	activityID := c.newID()
	media := map[string]any{
		"id":       mediaID,
		"kind":     string(format.Kind),
		"mimeType": format.MIMEType,
		"title":    title,
		"bytes":    size,
		"path":     mediaPath,
	}
	if caption != "" {
		media["caption"] = caption
	}
	if filename != "" {
		media["filename"] = filename
	}
	if dims.Width > 0 && dims.Height > 0 {
		media["width"] = dims.Width
		media["height"] = dims.Height
	}
	detail, err := json.Marshal(map[string]any{"event": "media", "media": media})
	if err != nil {
		return "", "", errors.Errorf("encode media detail: %w", err)
	}
	if err := c.store.UpsertActivity(ctx, c.conversation.ID, providerTurnID, domain.ConversationActivity{
		ID:             activityID,
		Kind:           domain.ActivityKindSystem,
		Status:         domain.ActivityStatusCompleted,
		Summary:        title,
		Detail:         detail,
		ProviderItemID: "media:" + mediaID,
	}, c.now()); err != nil {
		return "", "", errors.Errorf("record media on turn %s: %w", providerTurnID, err)
	}
	return activityID, providerTurnID, nil
}

// mediaDimensions is a posted photo's or video's size in pixels; zero when unknown.
type mediaDimensions struct {
	Width, Height int
}

// maxMediaHeaderBytes bounds how much of a stored photo is read to find its
// size. A JPEG's size follows its metadata segments, which stay well under this.
const maxMediaHeaderBytes = 4 << 20

// storedImageDimensions reads a stored photo's pixel size from its header so
// the thread can hold the photo's box while the file loads. Formats the
// standard library does not decode (WebP, AVIF, BMP, ICO, SVG) and unreadable
// headers report zero, and the thread falls back to a fixed placeholder.
func (s *Service) storedImageDimensions(ctx context.Context, id domain.SessionID, mediaID string) mediaDimensions {
	file, _, err := s.media.OpenMedia(ctx, id, mediaID)
	if err != nil {
		return mediaDimensions{}
	}
	defer func() { _ = file.Close() }()
	config, _, err := image.DecodeConfig(io.LimitReader(file, maxMediaHeaderBytes))
	if err != nil || config.Width <= 0 || config.Height <= 0 {
		return mediaDimensions{}
	}
	return mediaDimensions{Width: config.Width, Height: config.Height}
}

// storedVideoDimensions reads a stored MP4 or QuickTime video's display size
// from its track header, so the thread holds the player at the video's shape
// before any of the file loads. WebM and unreadable headers report zero, and
// the thread falls back to a 16:9 placeholder until the player reads it.
func (s *Service) storedVideoDimensions(ctx context.Context, id domain.SessionID, mediaID string) mediaDimensions {
	file, info, err := s.media.OpenMedia(ctx, id, mediaID)
	if err != nil {
		return mediaDimensions{}
	}
	defer func() { _ = file.Close() }()
	width, height, ok := mediadetect.VideoSize(file, info.Size())
	if !ok {
		return mediaDimensions{}
	}
	return mediaDimensions{Width: width, Height: height}
}

func trimRunes(s string, maxRunes int) string {
	if runes := []rune(s); len(runes) > maxRunes {
		return string(runes[:maxRunes])
	}
	return s
}

func sanitizeMediaFilename(raw string) string {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return ""
	}
	// Accept either slash style so Windows paths sent by a caller still reduce
	// to their file name.
	raw = strings.ReplaceAll(raw, `\`, `/`)
	base := strings.TrimSpace(path.Base(raw))
	if base == "" || base == "." || base == "/" {
		return ""
	}
	if len(base) > maxMediaFilenameLen {
		base = base[:maxMediaFilenameLen]
	}
	return base
}

func stripMediaExtension(title, canonicalExt string) string {
	ext := strings.ToLower(path.Ext(title))
	if ext == canonicalExt || (canonicalExt == ".jpg" && ext == ".jpeg") || (canonicalExt == ".mp4" && ext == ".m4v") {
		if trimmed := strings.TrimSpace(title[:len(title)-len(ext)]); trimmed != "" {
			return trimmed
		}
	}
	return title
}
