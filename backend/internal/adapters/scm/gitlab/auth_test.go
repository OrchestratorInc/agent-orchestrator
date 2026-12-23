package gitlab

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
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
			name: "glab 1.111+ keyring store line",
			output: "gitlab.com\n" +
				"  ✓ Logged in to gitlab.com as user\n" +
				"  ✓ Token found in operating system keyring: glpat-keyring123\n",
			want: "glpat-keyring123",
		},
		{
			name:   "glab 1.111+ config file store line",
			output: "✓ Token found in config file: glpat-config456\n",
			want:   "glpat-config456",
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
		{
			name:   "diagnostic error line mentioning Token is ignored",
			output: `{"message":"Token refresh failed: unauthorized"}` + "\n",
			want:   "",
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

func TestGLabAuthTokenClassification(t *testing.T) {
	t.Run("missing binary returns ErrNoToken", func(t *testing.T) {
		_, err := glabAuthTokenWith(context.Background(), func(context.Context) ([]byte, error) {
			return nil, exec.ErrNotFound
		}, func() string { return "glpat-should-not-use" })
		if !errors.Is(err, ErrNoToken) {
			t.Fatalf("err = %v, want ErrNoToken", err)
		}
	})

	t.Run("explicit unauthenticated output returns ErrNoToken", func(t *testing.T) {
		for _, msg := range []string{
			"You are not logged into any GitLab hosts\n",
			"No GitLab instances have been authenticated with glab.\n",
			"gitlab.com has not been authenticated with glab.\n",
		} {
			_, err := glabAuthTokenWith(context.Background(), func(context.Context) ([]byte, error) {
				return []byte(msg), errors.New("exit status 1")
			}, func() string { return "glpat-should-not-use" })
			if !errors.Is(err, ErrNoToken) {
				t.Fatalf("msg=%q err = %v, want ErrNoToken", msg, err)
			}
		}
	})

	t.Run("non-zero exit with token for another host does not leak across hosts", func(t *testing.T) {
		t.Setenv("GITLAB_HOST", "")
		t.Setenv("GLAB_HOST", "")
		t.Setenv("AO_GITLAB_ALLOWED_HOSTS", "")
		_, err := glabAuthTokenWith(context.Background(), func(context.Context) ([]byte, error) {
			return []byte("gitlab.internal\n  ✓ Token found: glpat-internal-only\ngitlab.com\n  x failed\n"), errors.New("exit status 1")
		}, nil)
		if err == nil || errors.Is(err, ErrNoToken) {
			t.Fatalf("expected retryable probe error, got %v", err)
		}
	})

	t.Run("self-managed host in AO_GITLAB_ALLOWED_HOSTS is found without GITLAB_HOST", func(t *testing.T) {
		t.Setenv("GITLAB_HOST", "")
		t.Setenv("GLAB_HOST", "")
		t.Setenv("AO_GITLAB_ALLOWED_HOSTS", "gitlab.internal")
		if args := glabAuthArgs(glabTargetHosts()); strings.Contains(strings.Join(args, " "), "--hostname") {
			t.Fatalf("expected --hostname to be omitted for multi-host probe, got %v", args)
		}
		tok, err := glabAuthTokenWith(context.Background(), func(context.Context) ([]byte, error) {
			return []byte("gitlab.internal\n  ✓ Logged in to gitlab.internal as user\n  ✓ Token found in operating system keyring: glpat-self-managed\n"), nil
		}, nil)
		if err != nil {
			t.Fatalf("unexpected err: %v", err)
		}
		if tok != "glpat-self-managed" {
			t.Fatalf("tok = %q, want glpat-self-managed", tok)
		}
	})

	t.Run("URL-form GITLAB_HOST matches normalized bare host in probe output", func(t *testing.T) {
		t.Setenv("GITLAB_HOST", "https://gitlab.internal:8443/sub")
		t.Setenv("GLAB_HOST", "")
		tok, err := glabAuthTokenWith(context.Background(), func(context.Context) ([]byte, error) {
			return []byte("gitlab.internal:8443\n  ✓ Logged in to gitlab.internal:8443 as user\n  ✓ Token found: glpat-url-host\n"), nil
		}, nil)
		if err != nil {
			t.Fatalf("unexpected err: %v", err)
		}
		if tok != "glpat-url-host" {
			t.Fatalf("tok = %q, want glpat-url-host", tok)
		}
	})

	t.Run("non-zero exit with token in output still yields token", func(t *testing.T) {
		tok, err := glabAuthTokenWith(context.Background(), func(context.Context) ([]byte, error) {
			return []byte("✓ Token found: glpat-from-stderr\n! another host failed"), errors.New("exit status 1")
		}, nil)
		if err != nil {
			t.Fatalf("unexpected err: %v", err)
		}
		if tok != "glpat-from-stderr" {
			t.Fatalf("tok = %q, want glpat-from-stderr", tok)
		}
	})

	t.Run("non-zero exit with 401 rejects revoked token without config fallback", func(t *testing.T) {
		t.Setenv("GITLAB_HOST", "")
		t.Setenv("GLAB_HOST", "")
		t.Setenv("AO_GITLAB_ALLOWED_HOSTS", "")
		_, err := glabAuthTokenWith(context.Background(), func(context.Context) ([]byte, error) {
			return []byte(
				"gitlab.com\n" +
					"  x gitlab.com: api call failed: GET https://gitlab.com/api/v4/user: 401 {message: 401 Unauthorized}\n" +
					"  ✓ Token found in operating system keyring: glpat-revoked\n",
			), errors.New("exit status 1")
		}, func() string { return "glpat-revoked-from-config" })
		if !errors.Is(err, ErrAuthFailed) {
			t.Fatalf("err = %v, want ErrAuthFailed", err)
		}
	})

	t.Run("port-bearing expired host heading does not taint valid gitlab.com token", func(t *testing.T) {
		t.Setenv("GITLAB_HOST", "")
		t.Setenv("GLAB_HOST", "")
		t.Setenv("AO_GITLAB_ALLOWED_HOSTS", "gitlab.internal:8443")
		tok, err := glabAuthTokenWith(context.Background(), func(context.Context) ([]byte, error) {
			return []byte(
				"gitlab.com\n" +
					"  ✓ Logged in to gitlab.com as user\n" +
					"  ✓ Token found in operating system keyring: glpat-public-ok\n" +
					"gitlab.internal:8443\n" +
					"  x gitlab.internal:8443: api call failed: GET https://gitlab.internal:8443/api/v4/user: 401 {message: 401 Unauthorized}\n" +
					"  ✓ Token found in operating system keyring: glpat-internal-expired\n",
			), errors.New("exit status 1")
		}, nil)
		if err != nil {
			t.Fatalf("unexpected err: %v", err)
		}
		if tok != "glpat-public-ok" {
			t.Fatalf("tok = %q, want glpat-public-ok", tok)
		}
	})

	t.Run("single-label host heading does not attribute token to previous host", func(t *testing.T) {
		t.Setenv("GITLAB_HOST", "")
		t.Setenv("GLAB_HOST", "")
		t.Setenv("AO_GITLAB_ALLOWED_HOSTS", "")
		_, err := glabAuthTokenWith(context.Background(), func(context.Context) ([]byte, error) {
			return []byte(
				"gitlab.com\n" +
					"  x gitlab.com: not authenticated\n" +
					"gitlab\n" +
					"  ✓ Token found: glpat-single-label\n",
			), errors.New("exit status 1")
		}, nil)
		if !errors.Is(err, ErrNoToken) {
			t.Fatalf("err = %v, want ErrNoToken", err)
		}
	})

	t.Run("transient probe timeout uses local config fallback", func(t *testing.T) {
		ctx, cancel := context.WithDeadline(context.Background(), time.Now().Add(-time.Second))
		defer cancel()
		tok, err := glabAuthTokenWith(ctx, func(context.Context) ([]byte, error) {
			return nil, context.DeadlineExceeded
		}, func() string { return "glpat-local-fallback" })
		if err != nil {
			t.Fatalf("unexpected err: %v", err)
		}
		if tok != "glpat-local-fallback" {
			t.Fatalf("tok = %q, want glpat-local-fallback", tok)
		}
	})

	t.Run("transient probe error without fallback returns retryable error without leaking output", func(t *testing.T) {
		_, err := glabAuthTokenWith(context.Background(), func(context.Context) ([]byte, error) {
			return []byte("glpat-sensitive-fragment"), errors.New("i/o timeout")
		}, nil)
		if err == nil {
			t.Fatal("expected error, got nil")
		}
		if errors.Is(err, ErrNoToken) {
			t.Fatalf("expected non-ErrNoToken retryable error, got %v", err)
		}
		if strings.Contains(err.Error(), "glpat-sensitive-fragment") {
			t.Fatalf("error leaked output: %v", err)
		}
	})
}

func TestReadGLabConfigToken(t *testing.T) {
	dir := t.TempDir()
	cfgPath := filepath.Join(dir, "config.yml")
	content := `hosts:
  gitlab.internal:
    oauth_token: glpat-internal-oauth
  gitlab.com:
    token: glpat-public-token
`
	if err := os.WriteFile(cfgPath, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}

	t.Setenv("GITLAB_HOST", "")
	t.Setenv("GLAB_HOST", "")
	if got := readGLabConfigToken(cfgPath); got != "glpat-public-token" {
		t.Fatalf("default host token = %q, want glpat-public-token", got)
	}

	t.Setenv("GITLAB_HOST", "gitlab.internal")
	if got := readGLabConfigToken(cfgPath); got != "glpat-internal-oauth" {
		t.Fatalf("GITLAB_HOST token = %q, want glpat-internal-oauth", got)
	}

	// Unmatched destination host must not fall back to another host's token.
	otherOnly := filepath.Join(dir, "other-only.yml")
	if err := os.WriteFile(otherOnly, []byte("hosts:\n  gitlab.internal:\n    token: glpat-internal\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("GITLAB_HOST", "")
	t.Setenv("GLAB_HOST", "")
	t.Setenv("AO_GITLAB_ALLOWED_HOSTS", "")
	if got := readGLabConfigToken(otherOnly); got != "" {
		t.Fatalf("unmatched host token = %q, want empty", got)
	}

	t.Setenv("AO_GITLAB_ALLOWED_HOSTS", "gitlab.internal")
	if got := readGLabConfigToken(otherOnly); got != "glpat-internal" {
		t.Fatalf("allowed self-managed host token = %q, want glpat-internal", got)
	}
	t.Setenv("AO_GITLAB_ALLOWED_HOSTS", "")

	// Oversized config files must be rejected rather than parsed from prefix.
	oversized := filepath.Join(dir, "oversized.yml")
	pad := strings.Repeat("a", maxGLabConfigBytes)
	if err := os.WriteFile(oversized, []byte("hosts:\n  gitlab.com:\n    token: "+pad+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if got := readGLabConfigToken(oversized); got != "" {
		t.Fatalf("oversized config token = %q, want empty", got)
	}

	// GLAB_CONFIG_DIR acts as an exclusive override.
	overrideDir := filepath.Join(dir, "override")
	t.Setenv("GLAB_CONFIG_DIR", overrideDir)
	if got := effectiveGLabConfigPath(); got != filepath.Join(overrideDir, "config.yml") {
		t.Fatalf("effectiveGLabConfigPath with GLAB_CONFIG_DIR = %q", got)
	}

	// Legacy ~/.config/glab-cli/config.yml takes precedence over XDG_CONFIG_HOME without merging.
	t.Setenv("GLAB_CONFIG_DIR", "")
	homeDir := filepath.Join(dir, "home")
	xdgDir := filepath.Join(dir, "xdg")
	legacyCfg := filepath.Join(homeDir, ".config", "glab-cli", "config.yml")
	xdgCfg := filepath.Join(xdgDir, "glab-cli", "config.yml")
	if err := os.MkdirAll(filepath.Dir(legacyCfg), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Dir(xdgCfg), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(legacyCfg, []byte("hosts:\n  gitlab.com:\n    token: glpat-legacy\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(xdgCfg, []byte("hosts:\n  gitlab.com:\n    token: glpat-xdg\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("GITLAB_HOST", "https://gitlab.internal/group")
	if got := readGLabConfigToken(cfgPath); got != "glpat-internal-oauth" {
		t.Fatalf("URL-form GITLAB_HOST token = %q, want glpat-internal-oauth", got)
	}
	t.Setenv("GITLAB_HOST", "")

	t.Setenv("HOME", homeDir)
	t.Setenv("USERPROFILE", homeDir)
	t.Setenv("XDG_CONFIG_HOME", xdgDir)
	if got := glabConfigToken(); got != "glpat-legacy" {
		t.Fatalf("glabConfigToken() = %q, want glpat-legacy", got)
	}
}
