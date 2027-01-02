package project

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/apierr"
)

func TestCloneRepositoryNameDecodesURLPathOnce(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name string
		url  string
		want string
	}{
		{name: "space", url: "file:///tmp/my%20repo.git", want: "my repo"},
		{name: "path separator", url: "https://github.com/acme/nested%2Frepo.git", want: "repo"},
		{name: "escaped percent", url: "file:///tmp/literal%252Frepo.git", want: "literal%2Frepo"},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()

			got, err := cloneRepositoryName(tt.url)
			if err != nil {
				t.Fatalf("cloneRepositoryName(%q) returned error: %v", tt.url, err)
			}
			if got != tt.want {
				t.Fatalf("cloneRepositoryName(%q) = %q, want %q", tt.url, got, tt.want)
			}
		})
	}
}

func TestCloneRepositoryNameRejectsMalformedEscape(t *testing.T) {
	t.Parallel()

	if _, err := cloneRepositoryName("file:///tmp/bad%ZZ.git"); err == nil {
		t.Fatal("cloneRepositoryName() accepted a malformed URL escape")
	}
}

func TestNormalizeCloneURL(t *testing.T) {
	for _, tt := range []struct{ input, want string }{
		{"https://github.com/acme/repo", "https://github.com/acme/repo.git"},
		{" https://github.com/acme/repo/ ", "https://github.com/acme/repo.git"},
		{"https://github.com/acme/repo#readme", "https://github.com/acme/repo.git"},
		{"https://github.com/acme/repo.git", "https://github.com/acme/repo.git"},
		{"git@github.com:acme/repo.git", "git@github.com:acme/repo.git"},
		{"https://git.example.com/repo", "https://git.example.com/repo"},
		{"https://github.com/acme/repo?token=secret", "https://github.com/acme/repo?token=secret"},
		{"https://user:secret@github.com/acme/repo", "https://user:secret@github.com/acme/repo"},
		{"https://github.com/acme/repo/tree/main", "https://github.com/acme/repo/tree/main"},
	} {
		if got := normalizeCloneURL(tt.input); got != tt.want {
			t.Errorf("normalizeCloneURL(%q) = %q, want %q", tt.input, got, tt.want)
		}
	}
}

func TestTransientCloneFailure(t *testing.T) {
	for _, tt := range []struct {
		output string
		want   bool
	}{
		{"fatal: unable to access 'https://example.test': Could not resolve host: example.test", true},
		{"fatal: early EOF", true},
		{"error: RPC failed; HTTP 503", true},
		{"fatal: Authentication failed", false},
		{"Permission denied (publickey). Connection reset", false},
		{"fatal: destination path already exists", false},
	} {
		if got := transientCloneFailure(tt.output); got != tt.want {
			t.Errorf("transientCloneFailure(%q) = %v, want %v", tt.output, got, tt.want)
		}
	}
}

func TestPublishCloneRetriesSharingViolationOnly(t *testing.T) {
	oldRename, oldStat, oldRetryable, oldBackoff := renameClone, statClone, cloneRenameRetryable, cloneRenameBackoff
	t.Cleanup(func() {
		renameClone, statClone, cloneRenameRetryable, cloneRenameBackoff = oldRename, oldStat, oldRetryable, oldBackoff
	})
	sharing := errors.New("sharing violation")
	cloneRenameRetryable = func(err error) bool { return errors.Is(err, sharing) }

	parent := t.TempDir()
	from := filepath.Join(parent, "staged")
	to := filepath.Join(parent, "repo")
	if err := os.Mkdir(from, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(from, "ready"), []byte("ok"), 0o644); err != nil {
		t.Fatal(err)
	}
	calls := 0
	renameClone = func(oldpath, newpath string) error {
		calls++
		if calls == 1 {
			return sharing
		}
		return os.Rename(oldpath, newpath)
	}
	if err := publishPreparedClone(context.Background(), from, to); err != nil {
		t.Fatal(err)
	}
	if calls != 2 {
		t.Fatalf("renames = %d, want 2", calls)
	}
	if _, err := os.Stat(filepath.Join(to, "ready")); err != nil {
		t.Fatalf("published clone: %v", err)
	}
	if _, err := os.Stat(from); !os.IsNotExist(err) {
		t.Fatalf("staging still present: %v", err)
	}

	deniedFrom := filepath.Join(parent, "denied-staged")
	deniedTo := filepath.Join(parent, "denied-repo")
	if err := os.Mkdir(deniedFrom, 0o755); err != nil {
		t.Fatal(err)
	}
	denied := 0
	renameClone = func(string, string) error {
		denied++
		return os.ErrPermission
	}
	if err := publishPreparedClone(context.Background(), deniedFrom, deniedTo); !errors.Is(err, os.ErrPermission) || denied != 1 {
		t.Fatalf("access denied: err=%v calls=%d, want one unretried permission error", err, denied)
	}
	if _, err := os.Stat(deniedFrom); err != nil {
		t.Fatalf("access denied discarded the clone: %v", err)
	}

	ctx, cancel := context.WithCancel(context.Background())
	blocked := 0
	renameClone = func(string, string) error {
		blocked++
		cancel()
		return sharing
	}
	start := time.Now()
	err := publishPreparedClone(ctx, deniedFrom, filepath.Join(parent, "cancelled-repo"))
	if !errors.Is(err, context.Canceled) || blocked != 1 || time.Since(start) > 200*time.Millisecond {
		t.Fatalf("cancelled publish: err=%v calls=%d elapsed=%s", err, blocked, time.Since(start))
	}

	cloneRenameBackoff = 0
	for i := 0; i < 30; i++ {
		readyCtx, readyCancel := context.WithCancel(context.Background())
		readyCalls := 0
		renameClone = func(string, string) error {
			readyCalls++
			readyCancel()
			return sharing
		}
		readyErr := publishPreparedClone(readyCtx, deniedFrom, filepath.Join(parent, "ready-cancel"))
		readyCancel()
		if !errors.Is(readyErr, context.Canceled) || readyCalls != 1 {
			t.Fatalf("cancelled wait %d: err=%v calls=%d, want one rename then cancellation", i, readyErr, readyCalls)
		}
	}

	statClone = func(string) (os.FileInfo, error) { return nil, os.ErrPermission }
	inspected := 0
	renameClone = func(string, string) error {
		inspected++
		return nil
	}
	inspectErr := publishPreparedClone(context.Background(), deniedFrom, filepath.Join(parent, "hidden-repo"))
	if !errors.Is(inspectErr, errCloneDestinationUnavailable) || inspected != 0 {
		t.Fatalf("destination inspect: err=%v renames=%d, want an unavailable destination and no rename", inspectErr, inspected)
	}
	wantPublishCode(t, publishCloneError(inspectErr, filepath.Join(parent, "hidden-repo")), "CLONE_DESTINATION_UNAVAILABLE")
	wantPublishCode(t, publishCloneError(os.ErrPermission, filepath.Join(parent, "hidden-repo")), "CLONE_DESTINATION_EXISTS")
}

func wantPublishCode(t *testing.T, err error, code string) {
	t.Helper()
	var got *apierr.Error
	if !errors.As(err, &got) || got.Code != code {
		t.Fatalf("publish error = %v, want code %s", err, code)
	}
}
