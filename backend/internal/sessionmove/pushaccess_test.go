package sessionmove

import (
	"errors"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"
)

func TestCheckPushAccessWritesNothing(t *testing.T) {
	f := newFixture(t)
	writeFile(t, filepath.Join(f.src, "src/b.go"), "package b // mine\n", 0o644)
	c, err := CaptureWorktree(t.Context(), CaptureOptions{Worktree: f.src})
	if err != nil {
		t.Fatal(err)
	}
	before := stateOf(t, f.src)
	if err := CheckPushAccess(t.Context(), f.src, c); err != nil {
		t.Fatalf("CheckPushAccess = %v, want nil", err)
	}
	if got := g(t, f.origin, "rev-parse", "refs/heads/feat/x"); got != f.c1 {
		t.Fatalf("dry run moved origin's feat/x to %s, want %s", got, f.c1)
	}
	if _, err := gitTry(f.origin, "cat-file", "-e", c.Tip()+"^{commit}"); err == nil {
		t.Fatal("dry run sent the WIP commit to origin")
	}
	if after := stateOf(t, f.src); after != before {
		t.Fatalf("dry run changed the source:\nbefore %+v\nafter  %+v", before, after)
	}
}

func TestCheckPushAccessRefusesWhenOriginIsAhead(t *testing.T) {
	f := newFixture(t)
	other := filepath.Join(f.tmp, "other")
	g(t, f.tmp, "clone", "-q", "--branch", "feat/x", f.origin, other)
	writeFile(t, filepath.Join(other, "README.md"), "someone else\n", 0o644)
	g(t, other, "commit", "-q", "-am", "someone else")
	g(t, other, "push", "-q", "origin", "feat/x")

	c, err := CaptureWorktree(t.Context(), CaptureOptions{Worktree: f.src})
	if err != nil {
		t.Fatal(err)
	}
	if err := CheckPushAccess(t.Context(), f.src, c); !errors.Is(err, ErrRemoteAhead) {
		t.Fatalf("CheckPushAccess = %v, want ErrRemoteAhead", err)
	}
}

// An origin that asks for credentials this machine does not have refuses the
// dry run as it would the push. The server is loopback-only and answers every
// request with 401, as GitHub does for a push without credentials.
func TestCheckPushAccessRefusesMissingCredentials(t *testing.T) {
	f := newFixture(t)
	origin := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("WWW-Authenticate", `Basic realm="origin"`)
		w.WriteHeader(http.StatusUnauthorized)
	}))
	t.Cleanup(origin.Close)
	// Only pushes go to the server; origin's branches stay readable locally.
	g(t, f.src, "remote", "set-url", "--push", "origin", origin.URL+"/acme/app.git")

	c, err := CaptureWorktree(t.Context(), CaptureOptions{Worktree: f.src})
	if err != nil {
		t.Fatal(err)
	}
	if err := CheckPushAccess(t.Context(), f.src, c); !errors.Is(err, ErrRemoteAuth) {
		t.Fatalf("CheckPushAccess = %v, want ErrRemoteAuth", err)
	}
}
