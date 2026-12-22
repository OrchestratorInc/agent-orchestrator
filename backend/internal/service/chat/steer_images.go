package chat

import (
	"bytes"
	"context"
	"encoding/base64"
	"io"
	"regexp"
	"slices"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/attachmentstore"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

var workspaceAttachmentPath = regexp.MustCompile(regexp.QuoteMeta(attachmentstore.WorkspaceDir) + `/[A-Za-z0-9._-]+`)

// deliverSteer sends guidance, and sends its images again as workspace files
// when the agent refuses image blocks mid-turn. That refusal means nothing was
// delivered. It returns the message the agent was given.
func (c *Controller) deliverSteer(
	ctx context.Context,
	steerer ports.ChatSteerer,
	turn string,
	msg ports.ChatUserMessage,
) (ports.ChatTurnRef, ports.ChatUserMessage, error) {
	ref, err := steerer.Steer(ctx, turn, msg)
	if !errors.Is(err, ports.ErrChatSteerContentUnsupported) {
		return ref, msg, err
	}
	asFiles, ok, fileErr := c.steerImagesAsFiles(ctx, msg)
	if fileErr != nil {
		c.log.Warn("chat: steered images could not be written to the workspace", "session", c.sessionID, "err", fileErr)
	}
	if fileErr != nil || !ok {
		return ref, msg, err
	}
	ref, err = steerer.Steer(ctx, turn, asFiles)
	return ref, asFiles, err
}

func (c *Controller) steerImagesAsFiles(ctx context.Context, msg ports.ChatUserMessage) (ports.ChatUserMessage, bool, error) {
	if len(msg.Content) == 0 || c.workspaceDir == "" || c.dataDir == "" {
		return msg, false, nil
	}
	images := make([][]byte, 0, len(msg.Content))
	for _, content := range msg.Content {
		if content.Type != "image" {
			return msg, false, nil
		}
		data, err := base64.StdEncoding.DecodeString(content.Data)
		if err != nil {
			return msg, false, errors.Errorf("decode steered image: %w", err)
		}
		images = append(images, data)
	}
	store := attachmentstore.New(c.dataDir)
	paths := c.listedAttachments(ctx, store, msg.Text, images)
	if slices.Contains(paths, "") {
		for i, data := range images {
			if paths[i] != "" {
				continue
			}
			path, err := store.PutImage(ctx, c.sessionID, c.workspaceDir, msg.Content[i].MIMEType, data)
			if err != nil {
				return msg, false, err
			}
			paths[i] = path
		}
		msg.Text += "\n\nAttached files (read these files in the workspace):\n- " + strings.Join(paths, "\n- ")
	}
	msg.Content = nil
	return msg, true, nil
}

// listedAttachments returns, for each image, the workspace file the text already
// names it by, or an empty path.
func (c *Controller) listedAttachments(ctx context.Context, store *attachmentstore.Store, text string, images [][]byte) []string {
	paths := make([]string, len(images))
	for _, path := range workspaceAttachmentPath.FindAllString(text, -1) {
		name, ok := attachmentstore.NameFromWorkspacePath(path)
		if !ok {
			continue
		}
		file, info, err := store.Open(ctx, c.sessionID, name)
		if err != nil {
			continue
		}
		var data []byte
		if slices.ContainsFunc(images, func(image []byte) bool { return int64(len(image)) == info.Size() }) {
			data, err = io.ReadAll(file)
		}
		_ = file.Close()
		if err != nil || data == nil {
			continue
		}
		for i, image := range images {
			if paths[i] == "" && bytes.Equal(image, data) {
				paths[i] = path
			}
		}
	}
	return paths
}
