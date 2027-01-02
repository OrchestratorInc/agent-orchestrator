package attachmentstore

import (
	"bytes"
	"context"
	"errors"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
)

func TestMediaLinkOpenRemoveAndIsolation(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	st := New(dir)
	sess := domain.SessionID("proj-1")

	payload := []byte("\x89PNG\r\n\x1a\nfake-png-bytes")
	uploadID, size, err := st.Upload(ctx, bytes.NewReader(payload))
	if err != nil {
		t.Fatalf("Upload: %v", err)
	}
	if size != int64(len(payload)) {
		t.Fatalf("size = %d, want %d", size, len(payload))
	}

	f, info, err := st.OpenUpload(ctx, uploadID)
	if err != nil {
		t.Fatalf("OpenUpload: %v", err)
	}
	_ = f.Close()
	if info.Size() != int64(len(payload)) {
		t.Fatalf("OpenUpload size = %d, want %d", info.Size(), len(payload))
	}

	if err := st.LinkMediaUpload(ctx, sess, "m1.png", uploadID); err != nil {
		t.Fatalf("LinkMediaUpload: %v", err)
	}

	mf, minfo, err := st.OpenMedia(ctx, sess, "m1.png")
	if err != nil {
		t.Fatalf("OpenMedia: %v", err)
	}
	got, err := io.ReadAll(mf)
	_ = mf.Close()
	if err != nil {
		t.Fatalf("read media: %v", err)
	}
	if !bytes.Equal(got, payload) || minfo.Size() != int64(len(payload)) {
		t.Fatalf("media bytes mismatch: got %q", got)
	}

	// Media files must never be projected into a worktree.
	wt := t.TempDir()
	if _, err := st.MaterializeWorkspace(ctx, sess, wt, nil); err != nil {
		t.Fatalf("MaterializeWorkspace: %v", err)
	}
	if _, err := os.Stat(filepath.Join(wt, WorkspaceDir, "media-m1.png")); !os.IsNotExist(err) {
		t.Fatalf("media file leaked into worktree: err=%v", err)
	}

	// Reject traversal / unsupported extensions.
	for _, bad := range []string{"", "../m1.png", "m1", "m1.html", "m1.PNG", "a.b.png"} {
		if err := ValidateMediaID(bad); err == nil {
			t.Errorf("ValidateMediaID(%q) = nil, want error", bad)
		}
	}

	if err := st.RemoveMedia(ctx, sess, "m1.png"); err != nil {
		t.Fatalf("RemoveMedia: %v", err)
	}
	if _, _, err := st.OpenMedia(ctx, sess, "m1.png"); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("OpenMedia after remove = %v, want not exist", err)
	}
}
