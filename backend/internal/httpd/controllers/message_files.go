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
	"sync/atomic"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/attachmentstore"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/envelope"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/pkg/messagefiles"
)

type messageFilesKey struct{}

// WithMessageFiles exposes the command JSON to the usual access checks and leaves the file parts unread.
func WithMessageFiles(rc *http.ResponseController, r *http.Request) (*http.Request, error) {
	// A slow stream must not reserve disk beyond the lifetime of the
	// earliest pending upload in this batch.
	// Bound command metadata separately, before the project check for
	// scoped spawns. Only an authorized command can start reading files.
	start := time.Now()
	stream := &idleDeadlineReader{rc: rc, body: r.Body, idle: uploadIdleTimeout, until: start.Add(time.Minute)}
	r.Body = io.NopCloser(stream)
	bundle, err := messagefiles.Open(r)
	if err != nil {
		return nil, err
	}
	stream.until = start.Add(attachmentstore.UploadTTL)
	r = r.WithContext(context.WithValue(r.Context(), messageFilesKey{}, bundle))
	r.Body = io.NopCloser(bytes.NewReader(bundle.Request))
	r.ContentLength = int64(len(bundle.Request))
	r.Header.Set("Content-Type", "application/json")
	return r, nil
}

// A background spawn projects its canonical files after the HTTP response.
// Keep its disk reservation until the last staging owner finishes.
type uploadSpace struct {
	owners  atomic.Int32
	release func()
}

func (s *uploadSpace) retain() func() {
	s.owners.Add(1)
	return s.done
}

func (s *uploadSpace) done() {
	if s.owners.Add(-1) == 0 {
		s.release()
	}
}

func receiveMessageFiles(w http.ResponseWriter, r *http.Request, store *attachmentstore.Store, handle string, mixed bool) ([]ports.SpawnAttachment, *uploadSpace, bool) {
	bundle, ok := r.Context().Value(messageFilesKey{}).(*messagefiles.Bundle)
	if !ok {
		return nil, nil, true
	}
	if mixed || handle == "" || !validClientRequestID(handle) || store == nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation", "INVALID_FILE_REQUEST", "File uploads require a delivery handle and cannot be combined with inline attachments or recovery", nil)
		return nil, nil, false
	}
	var sizes []int64
	var names []string
	for _, f := range bundle.Files {
		sizes = append(sizes, f.Size)
		names = append(names, f.Name)
	}
	release, err := store.ReserveUpload(r.Context(), sizes)
	if err != nil {
		envelope.WriteAPIError(w, r, http.StatusInsufficientStorage, "storage", "ATTACHMENT_FAILED", fmt.Sprintf("%q: %v", names, err), nil)
		return nil, nil, false
	}
	var pending []string
	var files []ports.SpawnAttachment
	remaining := int64(maxConversationImagesBytes)
	err = bundle.Receive(r.Context(), func(f messagefiles.File, src io.Reader) error {
		upload, size, err := store.Upload(r.Context(), src)
		if err != nil {
			return err
		}
		pending = append(pending, upload)
		input, invalid := decodeAttachment(AttachmentInput{MimeType: f.MIME(), UploadID: upload}, 0)
		if invalid != nil {
			return errors.New(invalid.message)
		}
		digest := sha256.Sum256([]byte(fmt.Sprintf("%q:%q:%d:%s:%s", sessionID(r), handle, len(files), f.SHA256, f.Name)))
		input.Fingerprint = hex.EncodeToString(digest[:16])
		input.OriginalName = f.Name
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
		defer release()
		for _, upload := range pending {
			store.DiscardUpload(context.WithoutCancel(r.Context()), upload)
		}
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation", "ATTACHMENT_FAILED", err.Error(), nil)
		return nil, nil, false
	}
	space := &uploadSpace{release: release}
	space.owners.Store(1)
	return files, space, true
}

func (c *SessionsController) stageMessageFiles(w http.ResponseWriter, r *http.Request, handle string, mixed bool, text *string) ([]ports.ChatContent, func(), bool) {
	files, space, ok := receiveMessageFiles(w, r, c.Attachments, handle, mixed)
	if !ok || len(files) == 0 {
		return nil, nil, ok
	}
	defer space.done()
	defer func() {
		for _, file := range files {
			c.Attachments.DiscardUpload(context.WithoutCancel(r.Context()), file.Upload)
		}
	}()
	unlock, err := c.Attachments.LockDelivery(r.Context(), sessionID(r), handle)
	if err != nil {
		writeAttachmentWriteError(w, r, err)
		return nil, nil, false
	}
	refs, err := c.Svc.StageAttachments(r.Context(), sessionID(r), files)
	if err != nil {
		unlock()
		writeAttachmentWriteError(w, r, err)
		return nil, nil, false
	}
	*text = attachmentstore.AppendReferences(*text, refs, ports.AttachmentNames(files)...)
	for i := range files {
		if files[i].Image != nil && i < len(refs) {
			files[i].Image.StagedPath = refs[i]
		}
	}
	release := func() {
		defer unlock()
		// Chat acceptance commits the leases in the message transaction.
		// Only uncommitted projections can be reclaimed here.
		if drafts, ok := c.Svc.(draftAttachmentService); ok {
			_, _ = drafts.UpdateAttachmentLeases(context.WithoutCancel(r.Context()), sessionID(r), refs, nil)
		}
	}
	return ports.AttachmentImages(files), release, true
}
