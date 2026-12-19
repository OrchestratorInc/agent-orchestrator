package mcpserver

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"io/fs"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"syscall"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"

	"github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/mediadetect"
)

// Limits for inline photos and videos posted into a chat thread.
const (
	MaxMediaImageBytes int64 = 50 << 20
	MaxMediaVideoBytes int64 = 500 << 20
)

// AttachmentUploadResponse is the response from POST /api/v1/attachment-uploads.
type AttachmentUploadResponse struct {
	UploadID string `json:"uploadId"`
	Bytes    int64  `json:"bytes"`
}

// MediaRequest posts a streamed photo or video into a chat session's thread.
type MediaRequest struct {
	UploadID string `json:"uploadId"`
	Title    string `json:"title,omitempty"`
	Caption  string `json:"caption,omitempty"`
	Filename string `json:"filename,omitempty"`
	Artifact bool   `json:"artifact,omitempty"`
}

// MediaResponse names the posted photo or video and any artifact kept.
type MediaResponse struct {
	MediaID       string `json:"mediaId"`
	ActivityID    string `json:"activityId"`
	Kind          string `json:"kind"`
	MimeType      string `json:"mimeType"`
	Bytes         int64  `json:"bytes"`
	Path          string `json:"path"`
	ArtifactPath  string `json:"artifactPath"`
	ArtifactError string `json:"artifactError"`
}

// OpenAndValidateMediaFile opens rawPath without blocking (refusing FIFOs and
// non-regular files), verifies it is a supported photo or video from its magic
// bytes, enforces the size limit, and rewinds the file to offset 0 for upload.
func OpenAndValidateMediaFile(rawPath string) (*os.File, fs.FileInfo, mediadetect.Format, error) {
	p := strings.TrimSpace(rawPath)
	if p == "" {
		return nil, nil, mediadetect.Format{}, errors.New("path is required")
	}
	info, err := os.Stat(p)
	if err != nil {
		return nil, nil, mediadetect.Format{}, errors.Errorf("read %s: %w", p, err)
	}
	if !info.Mode().IsRegular() {
		return nil, nil, mediadetect.Format{}, errors.Errorf("%s is not a regular file", p)
	}
	if info.Size() == 0 {
		return nil, nil, mediadetect.Format{}, errors.Errorf("%s is empty", p)
	}

	file, err := os.OpenFile(p, os.O_RDONLY|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, nil, mediadetect.Format{}, errors.Errorf("open %s: %w", p, err)
	}
	openInfo, err := file.Stat()
	if err != nil || !openInfo.Mode().IsRegular() {
		_ = file.Close()
		return nil, nil, mediadetect.Format{}, errors.Errorf("%s is not a regular file", p)
	}
	if openInfo.Size() == 0 {
		_ = file.Close()
		return nil, nil, mediadetect.Format{}, errors.Errorf("%s is empty", p)
	}

	prefix, err := io.ReadAll(io.LimitReader(file, mediadetect.SniffBytes))
	if err != nil {
		_ = file.Close()
		return nil, nil, mediadetect.Format{}, errors.Errorf("read %s: %w", p, err)
	}
	format, ok := mediadetect.Detect(prefix, filepath.Base(p))
	if !ok {
		_ = file.Close()
		return nil, nil, mediadetect.Format{}, errors.Errorf("%s is not a supported photo or video; supported photos are PNG, JPEG, GIF, WebP, AVIF, BMP, ICO, SVG and supported videos are MP4, M4V, MOV, WebM (convert OGV to MP4 or WebM)", p)
	}
	limit := MaxMediaImageBytes
	if format.Kind == mediadetect.KindVideo {
		limit = MaxMediaVideoBytes
	}
	if openInfo.Size() > limit {
		_ = file.Close()
		return nil, nil, mediadetect.Format{}, errors.Errorf("%s is %.1f MiB; the limit for a %s is %.0f MiB",
			p, float64(openInfo.Size())/(1<<20), format.Kind, float64(limit)/(1<<20))
	}
	if _, err := file.Seek(0, io.SeekStart); err != nil {
		_ = file.Close()
		return nil, nil, mediadetect.Format{}, errors.Errorf("rewind %s: %w", p, err)
	}
	return file, openInfo, format, nil
}

// ShownMediaText tells the agent its photo or video is on screen.
func ShownMediaText(mediaID, kind string) string {
	noun := "photo"
	if kind == string(mediadetect.KindVideo) {
		noun = "video"
	}
	return fmt.Sprintf("Shown above your reply (media %s). Do not describe the %s; add only what it does not say.", mediaID, noun)
}

// MediaArtifactLine reports where a media publish kept the file as an artifact.
func MediaArtifactLine(resp MediaResponse) string {
	return ArtifactLine(RenderResponse{ArtifactPath: resp.ArtifactPath, ArtifactError: resp.ArtifactError})
}

type mediaPostArgs struct {
	Path     string `json:"path"`
	Title    string `json:"title"`
	Caption  string `json:"caption"`
	Artifact bool   `json:"artifact"`
}

func (s *server) callMediaPost(ctx context.Context, req *mcp.CallToolRequest) (*mcp.CallToolResult, error) {
	var args mediaPostArgs
	if len(req.Params.Arguments) > 0 {
		if err := json.Unmarshal(req.Params.Arguments, &args); err != nil {
			return mcpToolError(errors.Errorf("invalid arguments: %w", err)), nil
		}
	}
	sessionID := strings.TrimSpace(os.Getenv("AO_SESSION_ID"))
	if sessionID == "" {
		return mcpToolError(errors.New("ao mcp must run inside an Orchestrator chat session (AO_SESSION_ID is not set)")), nil
	}
	uploader, ok := s.daemon.(streamDaemon)
	if !ok {
		return mcpToolError(errors.New("daemon client does not support media uploads")), nil
	}
	file, _, _, err := OpenAndValidateMediaFile(args.Path)
	if err != nil {
		return mcpToolError(err), nil
	}
	defer func() { _ = file.Close() }()

	var upload AttachmentUploadResponse
	if err := uploader.PostStream(ctx, "attachment-uploads", file, "application/octet-stream", &upload); err != nil {
		return mcpToolError(err), nil
	}
	var resp MediaResponse
	mediaPath := "sessions/" + url.PathEscape(sessionID) + "/media"
	err = s.daemon.PostJSON(ctx, mediaPath, MediaRequest{
		UploadID: upload.UploadID,
		Title:    args.Title,
		Caption:  args.Caption,
		Filename: filepath.Base(strings.TrimSpace(args.Path)),
		Artifact: args.Artifact,
	}, &resp)
	if err != nil {
		return mcpToolError(err), nil
	}
	text := ShownMediaText(resp.MediaID, resp.Kind)
	if line := MediaArtifactLine(resp); line != "" {
		text += "\n" + line
	}
	return &mcp.CallToolResult{Content: []mcp.Content{mcpText(text)}}, nil
}

var mediaPostTool = &mcp.Tool{
	Name:  "media_post",
	Title: "Post media",
	Description: "Posts a local photo or video file inline into this chat thread directly above your final reply. " +
		"Photos (PNG, JPEG, GIF, WebP, AVIF, BMP, ICO, SVG, up to 50 MiB) appear inline and expand to full size on click. " +
		"Videos (MP4, M4V, MOV, WebM, up to 500 MiB) play inline with playback controls and seeking; convert OGV to MP4 or WebM before posting. " +
		"Orchestrator keeps its own copy, so temporary files (for example under $TMPDIR) work and remain visible. " +
		"Call this before writing your reply; do not describe what the reader can already see, and say only what it leaves out.",
	InputSchema: map[string]any{
		"type": "object",
		"properties": map[string]any{
			"path": map[string]any{
				"type": "string", "minLength": 1,
				"description": "Path to a local photo or video file on this computer.",
			},
			"title": map[string]any{
				"type": "string", "maxLength": 200,
				"description": "Optional short title for the photo or video; defaults to the file name.",
			},
			"caption": map[string]any{
				"type": "string", "maxLength": 500,
				"description": "Optional caption displayed underneath the photo or video.",
			},
			"artifact": map[string]any{
				"type": "boolean",
				"description": "Also keep the photo or video as a session artifact, a deliverable the user keeps. " +
					"Set it only when the user asks to keep the file, then run ao artifact add on the path this returns.",
			},
		},
		"required": []string{"path"},
	},
	Annotations: &mcp.ToolAnnotations{
		Title: "Post media", ReadOnlyHint: false, DestructiveHint: boolPtr(false), IdempotentHint: false, OpenWorldHint: boolPtr(false),
	},
}
