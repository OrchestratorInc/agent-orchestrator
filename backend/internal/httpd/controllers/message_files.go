package controllers

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"fmt"
	"io"
	"net/http"

	"github.com/aoagents/agent-orchestrator/backend/internal/attachmentstore"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/envelope"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/pkg/messagefiles"
)

type messageFilesKey struct{}

// WithMessageFiles exposes the command JSON to the usual access checks and leaves the file parts unread.
func WithMessageFiles(r *http.Request) (*http.Request, error) {
	bundle, err := messagefiles.Open(r)
	if err != nil {
		return nil, err
	}
	r = r.WithContext(context.WithValue(r.Context(), messageFilesKey{}, bundle))
	r.Body = io.NopCloser(bytes.NewReader(bundle.Request))
	r.ContentLength = int64(len(bundle.Request))
	r.Header.Set("Content-Type", "application/json")
	return r, nil
}

func receiveMessageFiles(w http.ResponseWriter, r *http.Request, store *attachmentstore.Store, handle string, mixed bool) ([]ports.SpawnAttachment, bool) {
	bundle, ok := r.Context().Value(messageFilesKey{}).(*messagefiles.Bundle)
	if !ok {
		return nil, true
	}
	if mixed || handle == "" || !validClientRequestID(handle) || store == nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation", "INVALID_FILE_REQUEST", "File uploads require a delivery handle and cannot be combined with inline attachments or recovery", nil)
		return nil, false
	}
	var files []ports.SpawnAttachment
	remaining := int64(maxConversationImagesBytes)
	err := bundle.Receive(func(f messagefiles.File, src io.Reader) error {
		upload, size, err := store.Upload(r.Context(), src)
		if err != nil {
			return err
		}
		input, invalid := decodeAttachment(AttachmentInput{MimeType: f.MIME(), UploadID: upload}, 0)
		if invalid != nil {
			return errors.New(invalid.message)
		}
		digest := sha256.Sum256([]byte(fmt.Sprintf("%s:%d:%s:%s", handle, len(files), f.SHA256, f.Name)))
		input.Fingerprint = hex.EncodeToString(digest[:16])
		if size <= min(maxConversationImageBytes, remaining) {
			switch f.MIME() {
			case "image/png", "image/jpeg", "image/gif", "image/webp", "image/bmp":
				file, _, err := store.OpenUpload(r.Context(), upload)
				if err != nil {
					return err
				}
				defer func() { _ = file.Close() }()
				data, err := io.ReadAll(io.LimitReader(file, size))
				if err != nil {
					return err
				}
				if http.DetectContentType(data) == f.MIME() {
					input.Image = &ports.ChatContent{Type: "image", MIMEType: f.MIME(), Data: base64.StdEncoding.EncodeToString(data), Name: f.Name, StagedImage: true}
					remaining -= size
				}
			}
		}
		files = append(files, input)
		return nil
	})
	if err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation", "ATTACHMENT_FAILED", err.Error(), nil)
		return nil, false
	}
	return files, true
}

func (c *SessionsController) stageMessageFiles(w http.ResponseWriter, r *http.Request, handle string, mixed bool, text *string) ([]ports.ChatContent, bool) {
	files, ok := receiveMessageFiles(w, r, c.Attachments, handle, mixed)
	if !ok || len(files) == 0 {
		return nil, ok
	}
	refs, err := c.Svc.StageAttachments(r.Context(), sessionID(r), files)
	if err != nil {
		writeAttachmentWriteError(w, r, err)
		return nil, false
	}
	*text = attachmentstore.AppendReferences(*text, refs)
	return ports.AttachmentImages(files), true
}
