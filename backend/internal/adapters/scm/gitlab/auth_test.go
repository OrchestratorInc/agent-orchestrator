package gitlab

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors/errorstest"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/processalive"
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

// TestMain lets a copy of this test binary stand in for glab on every platform.
func TestMain(m *testing.M) {
	role, dir := os.Getenv("AO_TEST_GLAB"), os.Getenv("AO_TEST_GLAB_DIR")
	if role == "" {
		os.Exit(m.Run())
	}
	if role != "helper" {
		helper := exec.Command(os.Args[0])
		helper.Env = append(os.Environ(), "AO_TEST_GLAB=helper")
		helper.Stdout, helper.Stderr = os.Stdout, os.Stderr
		if helper.Start() != nil {
			os.Exit(1)
		}
		_ = os.WriteFile(filepath.Join(dir, "helper"), []byte(strconv.Itoa(helper.Process.Pid)), 0o600)
		if role == "exits" {
			_, _ = os.Stderr.WriteString("Token: glpat-test\n")
			os.Exit(0)
		}
	}
	for range 3000 { // At most 30 seconds, so a failed test leaves nothing behind.
		if _, err := os.Stat(filepath.Join(dir, "release")); err == nil {
			_ = os.WriteFile(filepath.Join(dir, role+"-released"), nil, 0o600)
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	os.Exit(0)
}

func TestGLabAuthTokenDoesNotWaitForHelperHoldingOutput(t *testing.T) {
	self, err := os.ReadFile(os.Args[0])
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		role, want string
		stop       bool
	}{
		{role: "exits", want: "glpat-test"},
		{role: "hangs", stop: true},
	} {
		t.Run(tc.role, func(t *testing.T) {
			dir := t.TempDir()
			name := "glab"
			if runtime.GOOS == "windows" {
				name += ".exe"
			}
			if err := os.WriteFile(filepath.Join(dir, name), self, 0o700); err != nil { //nolint:gosec // The stand-in must be executable.
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = os.WriteFile(filepath.Join(dir, "release"), nil, 0o600) })
			t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
			t.Setenv("AO_TEST_GLAB", tc.role)
			t.Setenv("AO_TEST_GLAB_DIR", dir)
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
			helper := 0
			for deadline := time.Now().Add(10 * time.Second); helper == 0; time.Sleep(10 * time.Millisecond) {
				data, _ := os.ReadFile(filepath.Join(dir, "helper"))
				helper, _ = strconv.Atoi(string(data))
				if time.Now().After(deadline) {
					t.Fatal("glab did not start")
				}
			}
			if tc.stop {
				cancel() // The daemon is stopping.
			}
			select {
			case got := <-done:
				if got.token != tc.want || errors.Is(got.err, context.Canceled) != tc.stop {
					t.Fatalf("glabAuthToken = %q, %v", got.token, got.err)
				}
			case <-time.After(10 * time.Second):
				t.Fatal("lookup did not return while a helper held glab's output")
			}
			// A helper glab left running on purpose lives on; a stopped lookup takes its helpers along.
			if !tc.stop {
				if err := os.WriteFile(filepath.Join(dir, "release"), nil, 0o600); err != nil {
					t.Fatal(err)
				}
			}
			for deadline := time.Now().Add(5 * time.Second); ; time.Sleep(10 * time.Millisecond) {
				_, err := os.Stat(filepath.Join(dir, "helper-released"))
				if tc.stop && !processalive.Alive(helper) || !tc.stop && err == nil {
					break
				}
				if time.Now().After(deadline) {
					t.Fatalf("after the lookup, helper alive = %v, answered = %v", processalive.Alive(helper), err == nil)
				}
			}
		})
	}
}
