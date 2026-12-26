package attachmentstore

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestSweepDraftFilesKeepsFilesStillWaiting(t *testing.T) {
	ctx, dir := context.Background(), t.TempDir()
	store, now := New(dir), time.Now()
	for name, age := range map[string]time.Duration{"attachment-old.png": DraftFileTTL + time.Hour, "attachment-waiting.png": DraftFileTTL - time.Hour} {
		if err := store.PutCanonical(ctx, DraftFilesID, name, []byte("x")); err != nil {
			t.Fatal(err)
		}
		at := now.Add(-age)
		if err := os.Chtimes(filepath.Join(dir, "attachments", string(DraftFilesID), name), at, at); err != nil {
			t.Fatal(err)
		}
	}
	store.SweepDraftFiles(ctx, now)
	for name, want := range map[string]bool{"attachment-old.png": false, "attachment-waiting.png": true} {
		if got, err := store.Exists(ctx, DraftFilesID, name); err != nil || got != want {
			t.Errorf("%s kept = %v, %v; want %v", name, got, err, want)
		}
	}
}
