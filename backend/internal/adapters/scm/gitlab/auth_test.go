package gitlab

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors/errorstest"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

func TestParseGLabTokenLine(t *testing.T) {
	tests := []struct {
		name   string
		output string
		want   string
	}{
		{
			name: "real glab output with checkmark",
			output: "Hostname: gitlab.com\n" +
				"✓ Token found: glpat-xxxxxxxxxxxxxxxx\n" +
				"Api Protocol: https\n",
			want: "glpat-xxxxxxxxxxxxxxxx",
		},
		{
			name:   "plain Token: prefix without checkmark",
			output: "Token: glpat-yyyy\n",
			want:   "glpat-yyyy",
		},
		{
			name:   "token line with trailing whitespace",
			output: "✓ Token found: glpat-yyy  \n",
			want:   "glpat-yyy",
		},
		{
			name:   "token line with extra spaces after colon",
			output: "Token:    glpat-spaced\n",
			want:   "glpat-spaced",
		},
		{
			name:   "no token line",
			output: "Hostname: gitlab.com\nApi Protocol: https\n",
			want:   "",
		},
		{
			name:   "empty token value",
			output: "✓ Token found: \n",
			want:   "",
		},
		{
			name:   "empty output",
			output: "",
			want:   "",
		},
		{
			name: "token not on first line",
			output: "Api Protocol: https\n" +
				"Hostname: gitlab.com\n" +
				"✓ Token found: glpat-zzz\n",
			want: "glpat-zzz",
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got := parseGLabTokenLine(tt.output)
			if got != tt.want {
				t.Fatalf("parseGLabTokenLine() = %q, want %q", got, tt.want)
			}
		})
	}
}

func TestGLabTokenSourceUsesInjectedHook(t *testing.T) {
	calls := 0
	src := &GLabTokenSource{
		GLab: func(ctx context.Context) (string, error) {
			calls++
			return "glpat-from-hook\n", nil
		},
		TokenTTL: time.Hour,
	}
	tok, err := src.Token(context.Background())
	if err != nil {
		t.Fatalf("Token: %v", err)
	}
	if tok != "glpat-from-hook" {
		t.Fatalf("token = %q, want glpat-from-hook", tok)
	}
	// Second call must use the cache (no new shell-out).
	tok2, err := src.Token(context.Background())
	if err != nil {
		t.Fatalf("Token (cached): %v", err)
	}
	if tok2 != "glpat-from-hook" {
		t.Fatalf("cached token = %q", tok2)
	}
	if calls != 1 {
		t.Fatalf("hook called %d times, want 1 (cached)", calls)
	}
}

func TestGLabTokenSourceRejectsEmptyOutput(t *testing.T) {
	src := &GLabTokenSource{
		GLab: func(ctx context.Context) (string, error) {
			return "", nil
		},
	}
	_, err := src.Token(context.Background())
	if !errors.Is(err, ErrNoToken) {
		t.Fatalf("err = %v, want ErrNoToken", err)
	}
}

func TestGLabTokenSourcePropagatesNonNoTokenError(t *testing.T) {
	boom := errors.New("boom")
	src := &GLabTokenSource{
		GLab: func(ctx context.Context) (string, error) {
			return "", boom
		},
	}
	_, err := src.Token(context.Background())
	if !errors.Is(err, boom) {
		t.Fatalf("err = %v, want boom", err)
	}
}

func TestGLabTokenSourceInvalidateClearsCache(t *testing.T) {
	calls := 0
	src := &GLabTokenSource{
		GLab: func(ctx context.Context) (string, error) {
			calls++
			return "glpat-aaa\n", nil
		},
		TokenTTL: time.Hour,
	}
	if _, err := src.Token(context.Background()); err != nil {
		t.Fatal(err)
	}
	src.InvalidateToken()
	if _, err := src.Token(context.Background()); err != nil {
		t.Fatal(err)
	}
	if calls != 2 {
		t.Fatalf("hook called %d times, want 2 (cache invalidated)", calls)
	}
}

// TestGLabTokenSourceParsesHookOutput verifies that the GLab hook returns
// just the parsed token (same as glabAuthToken would), not the raw status block.
func TestGLabTokenSourceParsesHookOutput(t *testing.T) {
	src := &GLabTokenSource{
		GLab: func(ctx context.Context) (string, error) {
			// The real glabAuthToken parses `glab auth status --show-token` output
			// and returns just the token. The injected hook mirrors that contract.
			return "glpat-parsed\n", nil
		},
		TokenTTL: time.Hour,
	}
	tok, err := src.Token(context.Background())
	if err != nil {
		t.Fatalf("Token: %v", err)
	}
	if tok != "glpat-parsed" {
		t.Fatalf("token = %q, want glpat-parsed", tok)
	}
}

func TestErrorOriginStack(t *testing.T) {
	_, err := (&Provider{}).CommitChecksGuard(context.Background(), ports.SCMRepo{}, "", "")
	for _, sentinel := range []error{ErrNotFound, ErrAuthFailed, ErrRateLimited, ErrNoToken, ErrPaginationURLRejected, ErrHostNotAllowed} {
		errorstest.RequireStackless(t, sentinel)
	}
	if !errors.Is(err, ErrNotFound) {
		t.Fatalf("not-found sentinel lost: %v", err)
	}
	errorstest.RequireOriginStack(t, err, "adapters/scm/gitlab")
}

func TestGLabAuthTokenSurvivesHelperHoldingOutput(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("the stand-in glab is a shell script")
	}
	for _, tc := range []struct {
		name, script, want string
		cancel             bool
	}{
		{name: "glab exits", script: "sleep 30 &\necho 'Token: glpat-test'\n", want: "glpat-test"},
		{name: "glab hangs until the daemon stops", script: "touch \"$0.started\"\nsleep 30\n", cancel: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			glab := filepath.Join(t.TempDir(), "glab")
			if err := os.WriteFile(glab, []byte("#!/bin/sh\n"+tc.script), 0o700); err != nil { //nolint:gosec // The stand-in must be executable.
				t.Fatal(err)
			}
			t.Setenv("PATH", filepath.Dir(glab)+string(os.PathListSeparator)+os.Getenv("PATH"))
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			type result struct {
				token string
				err   error
			}
			done := make(chan result, 1)
			go func() {
				token, err := glabAuthToken(ctx)
				done <- result{token, err}
			}()
			if tc.cancel {
				for deadline := time.Now().Add(5 * time.Second); ; time.Sleep(10 * time.Millisecond) {
					if _, err := os.Stat(glab + ".started"); err == nil {
						break
					}
					if time.Now().After(deadline) {
						t.Fatal("glab did not start")
					}
				}
				cancel()
			}
			select {
			case got := <-done:
				if got.token != tc.want || errors.Is(got.err, context.Canceled) != tc.cancel {
					t.Fatalf("glabAuthToken = %q, %v", got.token, got.err)
				}
			case <-time.After(5 * time.Second):
				t.Fatal("lookup did not return while a helper held glab's output")
			}
		})
	}
}
