package cli

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"syscall"

	"github.com/google/uuid"

	"github.com/aoagents/agent-orchestrator/backend/pkg/messagefiles"
)

type daemonBody struct {
	data   []byte
	files  []messagefiles.File
	opened []*os.File
}

func (b *daemonBody) close() {
	for _, f := range b.opened {
		_ = f.Close()
	}
}

func (b *daemonBody) openFile(ctx context.Context, path string) error {
	info, err := os.Lstat(path)
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() || info.Size() == 0 {
		return usageError{errors.New("expected a non-empty regular file, not a symlink, directory or device")}
	}
	resolved, err := filepath.EvalSymlinks(path)
	if err != nil {
		return err
	}
	if filepath.Clean(path) != resolved {
		return usageError{errors.New("symlinks are not supported")}
	}
	file, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NONBLOCK, 0)
	if err != nil {
		return err
	}
	b.opened = append(b.opened, file)
	actual, err := file.Stat()
	if err != nil {
		return err
	}
	if !os.SameFile(info, actual) || !actual.Mode().IsRegular() || actual.Size() != info.Size() {
		return errors.New("file changed while opening")
	}
	hash := sha256.New()
	if _, err := io.CopyN(hash, messagefiles.WithContext(ctx, file), actual.Size()); err != nil {
		return err
	}
	b.files = append(b.files, messagefiles.File{Name: filepath.Base(path), Size: actual.Size(), SHA256: hex.EncodeToString(hash.Sum(nil))})
	return nil
}

func (b *daemonBody) reader() (io.Reader, string, int64, error) {
	if b == nil || b.data == nil {
		return http.NoBody, "", 0, nil
	}
	if len(b.files) == 0 {
		return bytes.NewReader(b.data), "application/json", int64(len(b.data)), nil
	}
	readers := make([]io.Reader, len(b.files))
	for i, f := range b.opened {
		readers[i] = io.NewSectionReader(f, 0, b.files[i].Size)
	}
	return messagefiles.Encode(b.data, b.files, readers)
}

func (c *commandContext) postMessage(ctx context.Context, path string, body, out any, paths []string, handle string) error {
	if len(paths) == 0 || c.dryRun {
		if path == "sessions" {
			return c.postSetupJSON(ctx, path, body, out)
		}
		return c.postJSON(ctx, path, body, out)
	}
	if len(paths) > messagefiles.MaxFiles {
		return usageError{fmt.Errorf("%q: at most %d attachments", paths[messagefiles.MaxFiles], messagefiles.MaxFiles)}
	}
	data, err := json.Marshal(body)
	if err != nil {
		return err
	}
	upload := &daemonBody{data: data}
	defer upload.close()
	for _, path := range paths {
		if err := upload.openFile(ctx, path); err != nil {
			return fmt.Errorf("--attach %q: %w", path, err)
		}
	}
	if err := messagefiles.Validate(upload.files); err != nil {
		return usageError{err}
	}
	headers := map[string]string{"X-AO-Attachment-Upload": "1"}
	if c.onCloud() && !c.daemonHosted() {
		msg, ok := body.(sendAPIRequest)
		if !ok {
			return cloudRefusal("file attachments are not supported yet for this command on Orchestrator Cloud")
		}
		id := strings.TrimSuffix(strings.TrimPrefix(path, "sessions/"), "/send")
		if strings.Contains(id, "/") {
			return errors.New("invalid session")
		}
		upload.data, _ = json.Marshal(map[string]string{"text": msg.Message})
		err = c.cloudCall(ctx, http.MethodPost, "/sessions/"+id+"/messages", upload, handle, nil)
	} else {
		err = c.doJSONPathWithHeadersAndTimeout(ctx, http.MethodPost, "/api/v1/"+path, upload, out, headers, 0)
	}
	if err == nil {
		return nil
	}
	var refused apiResponseError
	if errors.As(err, &refused) {
		switch refused.ErrorBody.Code {
		case "INVALID_JSON", "INVALID_REQUEST", "GRANT_TARGET_UNREADABLE", "CLOUD_UPDATE_PENDING", "NOT_AVAILABLE_IN_CLOUD", "invalid_request":
			return fmt.Errorf("file attachments are not supported yet by this destination or the request is invalid: %w", err)
		}
		if refused.StatusCode < 500 {
			return err
		}
	}
	return fmt.Errorf("upload %q: %w. Retry with the same files and --client-message-id %s", paths, err, handle)
}

func deliveryHandle(value string, files []string) string {
	if value == "" && len(files) > 0 {
		return uuid.NewString()
	}
	return value
}
