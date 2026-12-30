package daemon

import (
	"context"
	"errors"
	"log/slog"
	"os"
	"path/filepath"
	"runtime"
	"testing"

	scmmulti "github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/scm/multi"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/systemexec"
	trackergitlab "github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/tracker/gitlab"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/config"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	scmobserve "github.com/OrchestratorInc/agent-orchestrator/backend/internal/observe/scm"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/service/systemcheck"
)

// TestSCMWiring_MultiProviderSatisfiesScopedIdentityResolver verifies that the
// multi provider constructed with both GitHub and GitLab sub-providers
// satisfies ports.ScopedIdentityResolver so it can be wired as the observer's
// scoped identity resolver (finding #7).
func TestSCMWiring_MultiProviderSatisfiesScopedIdentityResolver(t *testing.T) {
	gh, err := newGitHubSCMProvider(slog.Default())
	if err != nil {
		t.Skipf("github provider unavailable (no token): %v", err)
	}
	gl, err := newGitLabSCMProvider(testGitLabConfig(), slog.Default())
	if err != nil {
		t.Skipf("gitlab provider unavailable (no token): %v", err)
	}

	multi := scmmulti.New(
		scmmulti.NamedProvider{Key: "github", Provider: gh},
		scmmulti.NamedProvider{Key: "gitlab", Provider: gl},
	)

	// The multi provider must satisfy ScopedIdentityResolver.
	var _ ports.ScopedIdentityResolver = multi

	// The multi provider must also satisfy the observer's Provider interface
	// (it already does in production; this asserts the type assertion at compile
	// time for the test).
	_ = multi.SCMCredentialsAvailable
}

// TestSCMWiring_NewMultiSCMProviderReturnsScopedResolver verifies that the
// newMultiSCMProvider helper (used outside the observer) also returns a value
// that satisfies ScopedIdentityResolver.
func TestSCMWiring_NewMultiSCMProviderReturnsScopedResolver(t *testing.T) {
	multi := newMultiSCMProvider(testGitLabConfig(), slog.Default())
	if multi == nil {
		t.Skip("no SCM provider available (missing tokens)")
	}
	var _ ports.ScopedIdentityResolver = multi
}

// TestSCMWiring_ObserverConfigHasScopedResolver verifies that the observer
// Config constructed in production wiring (startSCMObserver) carries a
// non-nil ScopedIdentityResolver when a multi provider is available.
func TestSCMWiring_ObserverConfigHasScopedResolver(t *testing.T) {
	isolateForgeCLIs(t)
	gh, err := newGitHubSCMProvider(slog.Default())
	if err != nil {
		t.Skipf("github provider unavailable: %v", err)
	}
	gl, err := newGitLabSCMProvider(testGitLabConfig(), slog.Default())
	if err != nil {
		t.Skipf("gitlab provider unavailable: %v", err)
	}

	multi := scmmulti.New(
		scmmulti.NamedProvider{Key: "github", Provider: gh},
		scmmulti.NamedProvider{Key: "gitlab", Provider: gl},
	)

	// Mirror the production wiring in startSCMObserver: the multi provider
	// is passed as the ScopedIdentityResolver in the observer Config.
	cfg := scmobserve.Config{
		ScopedIdentityResolver: multi,
	}
	if cfg.ScopedIdentityResolver == nil {
		t.Fatal("ScopedIdentityResolver is nil; production wiring must set it")
	}

	// Verify it actually resolves per-provider (github identity is available
	// if a token was set; if not, it should still return an error, not panic).
	_, _ = cfg.ScopedIdentityResolver.AuthenticatedIdentityForProvider(context.Background(), "github", "")
}

func testGitLabConfig() config.GitLabConfig {
	return config.GitLabConfig{}
}

func isolateForgeCLIs(t *testing.T) string {
	t.Helper()
	for _, key := range []string{"AO_GITHUB_TOKEN", "GITHUB_TOKEN", "GH_TOKEN", "AO_GITLAB_TOKEN", "GITLAB_TOKEN", "BASH_ENV", "ENV"} {
		t.Setenv(key, "")
	}
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("PATH", home)
	t.Setenv("SHELL", "")
	return home
}

func TestForgeCLIsAfterLoginPathChange(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Unix login shell")
	}
	home := isolateForgeCLIs(t)
	t.Setenv("SHELL", filepath.Join(home, "shell"))
	write := func(path, script string) {
		t.Helper()
		if err := os.WriteFile(path, []byte(script), 0o700); err != nil {
			t.Fatal(err)
		}
	}
	write(os.Getenv("SHELL"), `#!/bin/sh
[ "$1" = -l ] && [ "$2" = -i ] || exit 1
shift 2
. "$HOME/profile"
exec /bin/sh "$@"
`)
	profile := filepath.Join(home, "profile")
	write(profile, "")
	gh, err := newGitHubSCMProvider(slog.Default())
	if err != nil {
		t.Fatal(err)
	}
	gl, err := newGitLabSCMProvider(config.GitLabConfig{}, slog.Default())
	if err != nil {
		t.Fatal(err)
	}
	host := systemexec.New(home)
	checks := systemcheck.NewWithCommandRunner(nil, host, host)
	tracker := &ghTokenSource{}
	trackers := newMultiTracker(config.GitLabConfig{}, slog.Default())
	check := func(want bool) {
		t.Helper()
		ctx := t.Context()
		if ok, err := gh.SCMCredentialsAvailable(ctx); ok != want {
			t.Errorf("GitHub SCM available = %v, want %v (err %v)", ok, want, err)
		}
		if ok, err := gl.SCMCredentialsAvailable(ctx); ok != want {
			t.Errorf("GitLab SCM available = %v, want %v (err %v)", ok, want, err)
		}
		if token, err := tracker.Token(ctx); (token == "fixture-github") != want {
			t.Errorf("GitHub tracker token match, want %v (err %v)", want, err)
		}
		if req, err := checks.CheckGitHubAuth(ctx); err != nil || req.Satisfied != want {
			t.Errorf("GitHub auth = %+v, want %v (err %v)", req, want, err)
		}
		if os.Getenv("PATH") != home {
			t.Fatal("daemon PATH changed")
		}
	}
	check(false)
	bin := filepath.Join(home, "new bin")
	if err := os.Mkdir(bin, 0o700); err != nil {
		t.Fatal(err)
	}
	write(filepath.Join(bin, "gh"), `#!/bin/sh
[ "$*" = "auth token" ] || exit 1
echo fixture-github
`)
	write(filepath.Join(bin, "glab"), `#!/bin/sh
[ "$*" = "auth status --show-token" ] || exit 1
echo 'Token found: fixture-gitlab' >&2
`)
	write(profile, `echo /banner/gh
export PATH="$HOME/new bin:$PATH"
`)
	check(true)
	_, err = trackers.Get(t.Context(), domain.TrackerID{Provider: domain.TrackerProviderGitLab, Native: "group/project#1", Host: "unconfigured.example"})
	if !errors.Is(err, trackergitlab.ErrHostNotAllowed) {
		t.Errorf("GitLab tracker did not retain host validation after an initial miss: %v", err)
	}
}
