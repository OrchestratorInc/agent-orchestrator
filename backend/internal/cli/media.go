package cli

import (
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"strings"

	"github.com/spf13/cobra"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/mcpserver"
)

func newMediaCommand(ctx *commandContext) *cobra.Command {
	var title string
	var caption string
	var artifact bool
	cmd := &cobra.Command{
		Use:   "media <file>",
		Short: "Post a photo or video inline in this chat session's thread",
		Long: "Post a local photo or video file inline in the current chat session's thread,\n" +
			"directly above your final reply. Run it before writing that reply, and let the\n" +
			"reply add to the media rather than introduce or repeat it.\n\n" +
			"Supported photos: PNG, JPEG, GIF, WebP, AVIF, BMP, ICO, SVG (up to 50 MiB).\n" +
			"Supported videos: MP4, M4V, MOV, WebM (up to 500 MiB; convert OGV to MP4 or WebM before posting).\n" +
			"Orchestrator stores its own durable copy, so files under $TMPDIR work and\n" +
			"remain visible after cleanup. Chat sessions only: in a terminal session use\n" +
			"`ao preview <file>` instead.",
		Example: `  ao media "$TMPDIR/screenshot.png" --caption "After fixing sidebar alignment"
  ao media "$TMPDIR/demo.mp4" --title "Login flow"`,
		Args: usageArgs(cobra.ExactArgs(1)),
		RunE: func(cmd *cobra.Command, args []string) error {
			return ctx.publishMedia(cmd, args[0], title, caption, artifact)
		},
	}
	cmd.Flags().StringVar(&title, "title", "", "optional short title for the photo or video (defaults to the file name)")
	cmd.Flags().StringVar(&caption, "caption", "", "optional caption shown underneath the photo or video")
	cmd.Flags().BoolVar(&artifact, "artifact", false, "also keep the photo or video as a session artifact; only when the user asks to keep it")
	return markJSON(cmd)
}

func mediaSessionID() (string, error) {
	sessionID := strings.TrimSpace(os.Getenv("AO_SESSION_ID"))
	if sessionID == "" {
		return "", usageError{errors.New("ao media must run inside an Orchestrator chat session (AO_SESSION_ID is not set)")}
	}
	return sessionID, nil
}

func (c *commandContext) publishMedia(cmd *cobra.Command, rawPath, title, caption string, artifact bool) error {
	sessionID, err := mediaSessionID()
	if err != nil {
		return err
	}
	file, _, _, err := mcpserver.OpenAndValidateMediaFile(rawPath)
	if err != nil {
		return usageError{err}
	}
	defer func() { _ = file.Close() }()

	var upload mcpserver.AttachmentUploadResponse
	if err := c.postStream(cmd.Context(), "attachment-uploads", file, "application/octet-stream", &upload); err != nil {
		return err
	}
	var resp mcpserver.MediaResponse
	mediaPath := "sessions/" + url.PathEscape(sessionID) + "/media"
	if err := c.postJSON(cmd.Context(), mediaPath, mcpserver.MediaRequest{
		UploadID: upload.UploadID,
		Title:    title,
		Caption:  caption,
		Filename: filepath.Base(strings.TrimSpace(rawPath)),
		Artifact: artifact,
	}, &resp); err != nil {
		return err
	}
	if c.json {
		return writeJSON(cmd.OutOrStdout(), resp)
	}
	if _, err := fmt.Fprintln(cmd.OutOrStdout(), mcpserver.ShownMediaText(resp.MediaID, resp.Kind)); err != nil {
		return err
	}
	line := mcpserver.MediaArtifactLine(resp)
	if line == "" {
		return nil
	}
	out := cmd.OutOrStdout()
	if resp.ArtifactError != "" {
		out = cmd.ErrOrStderr()
	}
	_, err = fmt.Fprintln(out, line)
	return err
}
