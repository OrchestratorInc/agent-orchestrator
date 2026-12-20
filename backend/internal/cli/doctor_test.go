package cli

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/registry"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

func TestDoctorChecksGitVersion(t *testing.T) {
	setConfigEnv(t)
	c := doctorContext(t, map[string]string{"git": "/bin/git"}, func(_ context.Context, name string, args ...string) ([]byte, error) {
		if name != "/bin/git" || len(args) != 1 || args[0] != "--version" {
			t.Fatalf("unexpected command: %s %v", name, args)
		}
		return []byte("git version 2.43.0\n"), nil
	})

	check := findDoctorCheck(t, c.runDoctor(context.Background()), "git")
	if check.Level != doctorPass || !strings.Contains(check.Message, "2.43.0") || !strings.Contains(check.Message, "supports worktrees") {
		t.Fatalf("git check = %+v, want PASS with version", check)
	}
}

func TestDoctorWarnsOnUnsupportedGitVersion(t *testing.T) {
	setConfigEnv(t)
	c := doctorContext(t, map[string]string{"git": "/bin/git"}, func(context.Context, string, ...string) ([]byte, error) {
		return []byte("git version 2.24.9\n"), nil
	})

	check := findDoctorCheck(t, c.runDoctor(context.Background()), "git")
	if check.Level != doctorWarn || !strings.Contains(check.Message, ">= 2.25.0") {
		t.Fatalf("git check = %+v, want WARN with minimum version", check)
	}
}

func TestDoctorFailsWhenGitMissing(t *testing.T) {
	setConfigEnv(t)
	c := doctorContext(t, map[string]string{}, nil)

	check := findDoctorCheck(t, c.runDoctor(context.Background()), "git")
	if check.Level != doctorFail {
		t.Fatalf("git check = %+v, want FAIL", check)
	}
}

func TestDoctorChecksTmuxVersion(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("ao doctor emits a conpty check on Windows, not tmux")
	}
	setConfigEnv(t)
	c := doctorContext(t, map[string]string{"git": "/bin/git", "tmux": "/bin/tmux"}, func(_ context.Context, name string, args ...string) ([]byte, error) {
		switch name {
		case "/bin/git":
			return []byte("git version 2.43.0\n"), nil
		case "/bin/tmux":
			if len(args) != 1 || args[0] != "-V" {
				t.Fatalf("unexpected tmux command: %s %v", name, args)
			}
			return []byte("tmux 3.3a\n"), nil
		default:
			t.Fatalf("unexpected command: %s %v", name, args)
			return nil, nil
		}
	})

	check := findDoctorCheck(t, c.runDoctor(context.Background()), "tmux")
	if check.Level != doctorPass || !strings.Contains(check.Message, "3.3a") || !strings.Contains(check.Message, "system for this ao process") {
		t.Fatalf("tmux check = %+v, want PASS with system source and version", check)
	}
}

func TestDoctorPrefersAndReportsConfiguredTmux(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("ao doctor emits a conpty check on Windows, not tmux")
	}
	setConfigEnv(t)
	bundled := filepath.Join(t.TempDir(), "resources", "tmux", "bin", "tmux")
	c := doctorContext(t, map[string]string{"git": "/bin/git", bundled: bundled, "tmux": "/bin/tmux"}, func(_ context.Context, name string, args ...string) ([]byte, error) {
		switch name {
		case "/bin/git":
			return []byte("git version 2.43.0\n"), nil
		case bundled:
			if len(args) != 1 || args[0] != "-V" {
				t.Fatalf("unexpected tmux command: %s %v", name, args)
			}
			return []byte("tmux 3.5a\n"), nil
		default:
			t.Fatalf("unexpected command: %s %v", name, args)
			return nil, nil
		}
	})
	t.Setenv("AO_TMUX_BINARY", bundled)

	check := findDoctorCheck(t, c.runDoctor(context.Background()), "tmux")
	if check.Level != doctorPass || !strings.Contains(check.Message, bundled) || !strings.Contains(check.Message, "configured for this ao process") || !strings.Contains(check.Message, "3.5a") {
		t.Fatalf("tmux check = %+v, want PASS with configured source and version", check)
	}
}

// TestDoctorChecksTmuxVersionFailsOnError covers the case where tmux is found
// but the version command fails.
func TestDoctorChecksTmuxVersionFailsOnError(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("ao doctor emits a conpty check on Windows, not tmux")
	}
	setConfigEnv(t)
	c := doctorContext(t, map[string]string{"git": "/bin/git", "tmux": "/bin/tmux"}, func(_ context.Context, name string, _ ...string) ([]byte, error) {
		if name == "/bin/git" {
			return []byte("git version 2.43.0\n"), nil
		}
		return nil, errors.New("exec: tmux: not found")
	})

	check := findDoctorCheck(t, c.runDoctor(context.Background()), "tmux")
	if check.Level != doctorFail {
		t.Fatalf("tmux check = %+v, want FAIL on version error", check)
	}
}

func TestDoctorWarnsWhenTmuxMissing(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("ao doctor emits a conpty check on Windows, not tmux")
	}
	setConfigEnv(t)
	c := doctorContext(t, map[string]string{"git": "/bin/git"}, func(context.Context, string, ...string) ([]byte, error) {
		return []byte("git version 2.43.0\n"), nil
	})

	check := findDoctorCheck(t, c.runDoctor(context.Background()), "tmux")
	if check.Level != doctorWarn {
		t.Fatalf("tmux check = %+v, want WARN", check)
	}
	if !strings.Contains(check.Message, "no configured, bundled, or system tmux found") {
		t.Fatalf("tmux check = %+v, want all lookup locations reported missing", check)
	}
}

// A headless daemon's PATH can lack Homebrew's bin directory; doctor must find
// the same Homebrew tmux the spawn gate accepts instead of reporting it missing.
func TestDoctorFindsHomebrewTmuxMissingFromPATH(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("only macOS probes package-manager tmux outside PATH")
	}
	setConfigEnv(t)
	const homebrewTmux = "/opt/homebrew/bin/tmux"
	c := doctorContext(t, map[string]string{"git": "/bin/git", homebrewTmux: homebrewTmux}, func(_ context.Context, name string, args ...string) ([]byte, error) {
		switch name {
		case "/bin/git":
			return []byte("git version 2.43.0\n"), nil
		case homebrewTmux:
			return []byte("tmux 3.5a\n"), nil
		default:
			t.Fatalf("unexpected command: %s %v", name, args)
			return nil, nil
		}
	})

	check := findDoctorCheck(t, c.runDoctor(context.Background()), "tmux")
	if check.Level != doctorPass || !strings.Contains(check.Message, homebrewTmux) || !strings.Contains(check.Message, "system for this ao process") {
		t.Fatalf("tmux check = %+v, want PASS with Homebrew tmux as system", check)
	}
}

func TestDoctorChecksHarnessVersions(t *testing.T) {
	setConfigEnv(t)
	cmdPath := map[string]string{
		"git":    "/bin/git",
		"claude": "/bin/claude",
		"codex":  "/bin/codex",
		"muse":   "/bin/muse",
		"tau":    "/bin/tau",
	}
	c := doctorContext(t, cmdPath, func(_ context.Context, name string, args ...string) ([]byte, error) {
		switch name {
		case "/bin/git":
			return []byte("git version 2.43.0\n"), nil
		case "/bin/claude", "/bin/codex", "/bin/muse", "/bin/tau":
			if len(args) == 1 && args[0] == "--version" {
				if name == "/bin/muse" {
					return []byte("Muse Code 0.1.0 (0.1.0-R708.1)\n"), nil
				}
				if name == "/bin/tau" {
					return []byte("tau 0.4.7\n"), nil
				}
				return []byte(strings.TrimPrefix(name, "/bin/") + " 1.2.3\n"), nil
			}
			// The codex launch-flag canary probes the same binary.
			if name == "/bin/codex" && len(args) > 0 && (args[0] == "--dangerously-bypass-hook-trust" || args[0] == "features") {
				return []byte("ok\n"), nil
			}
			t.Fatalf("unexpected harness command: %s %v", name, args)
			return nil, nil
		default:
			t.Fatalf("unexpected command: %s %v", name, args)
			return nil, nil
		}
	})

	checks := c.runDoctor(context.Background())
	for _, name := range []string{"claude-code", "codex", "muse", "tau"} {
		check := findDoctorCheck(t, checks, name)
		if check.Level != doctorPass || !strings.Contains(check.Message, "resolves to") {
			t.Fatalf("%s check = %+v, want PASS with path/version", name, check)
		}
	}
}

func TestDoctorWarnsOnIncompatibleTauVersion(t *testing.T) {
	setConfigEnv(t)
	c := doctorContext(t, map[string]string{"git": "/bin/git", "tau": "/bin/tau"}, func(_ context.Context, name string, args ...string) ([]byte, error) {
		switch name {
		case "/bin/git":
			return []byte("git version 2.43.0\n"), nil
		case "/bin/tau":
			if len(args) != 1 || args[0] != "--version" {
				t.Fatalf("unexpected tau command: %s %v", name, args)
			}
			return []byte("tau 0.4.6\n"), nil
		default:
			t.Fatalf("unexpected command: %s %v", name, args)
			return nil, nil
		}
	})

	check := findDoctorCheck(t, c.runDoctor(context.Background()), "tau")
	if check.Level != doctorWarn || !strings.Contains(check.Message, `reports "tau 0.4.6"`) || !strings.Contains(check.Message, "requires tau-ai 0.4.7 or newer") {
		t.Fatalf("tau check = %+v, want WARN with found and minimum versions", check)
	}
}

func TestDoctorRejectsUnrelatedMuseBinary(t *testing.T) {
	setConfigEnv(t)
	c := doctorContext(t, map[string]string{"git": "/bin/git", "muse": "/bin/muse"}, func(_ context.Context, name string, _ ...string) ([]byte, error) {
		if name == "/bin/git" {
			return []byte("git version 2.43.0\n"), nil
		}
		return []byte("unrelated muse 1.0\n"), nil
	})

	check := findDoctorCheck(t, c.runDoctor(context.Background()), "muse")
	if check.Level != doctorWarn || !strings.Contains(check.Message, "does not identify the expected CLI") {
		t.Fatalf("muse check = %+v, want WARN for unrelated binary", check)
	}
}

func TestDoctorWarnsWhenHarnessMissing(t *testing.T) {
	setConfigEnv(t)
	c := doctorContext(t, map[string]string{"git": "/bin/git"}, func(context.Context, string, ...string) ([]byte, error) {
		return []byte("git version 2.43.0\n"), nil
	})

	check := findDoctorCheck(t, c.runDoctor(context.Background()), "codex")
	if check.Level != doctorWarn || !strings.Contains(check.Message, "not found in PATH") {
		t.Fatalf("codex check = %+v, want WARN missing binary", check)
	}
}

// The daemon launches agents, so one it reports installed passes even when this
// shell's PATH has no binary for it, as with the built-in agent. An agent that
// neither finds still warns.
func TestDoctorTrustsDaemonForInstalledHarness(t *testing.T) {
	cfg := setConfigEnv(t)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/healthz":
			_, _ = fmt.Fprintf(w, `{"status":"ok","service":"agent-orchestrator-daemon","pid":%d}`, os.Getpid())
		case "/readyz":
			_, _ = fmt.Fprintf(w, `{"status":"ready","service":"agent-orchestrator-daemon","pid":%d}`, os.Getpid())
		case "/api/v1/agents/readiness/ensure":
			_, _ = io.WriteString(w, readinessAgentsJSON("unreal-agent", "installed", "unauthorized"))
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)

	c := doctorContext(t, map[string]string{"git": "/bin/git"}, func(context.Context, string, ...string) ([]byte, error) {
		return []byte("git version 2.43.0\n"), nil
	})
	c.deps.ProcessAlive = func(int) bool { return true }
	checks := c.runDoctor(context.Background())

	if check := findDoctorCheck(t, checks, "unreal-agent"); check.Level != doctorPass || !strings.Contains(check.Message, "installed according to the running daemon") {
		t.Fatalf("unreal-agent check = %+v, want PASS from the daemon's inventory", check)
	}
	if check := findDoctorCheck(t, checks, "codex"); check.Level != doctorWarn || !strings.Contains(check.Message, "not found in PATH") {
		t.Fatalf("codex check = %+v, want WARN missing binary", check)
	}
}

// When a ready daemon cannot give its agent list, doctor says so instead of
// presenting this shell's PATH as the whole answer.
func TestDoctorSaysWhenDaemonAgentListIsUnavailable(t *testing.T) {
	cfg := setConfigEnv(t)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/healthz":
			_, _ = fmt.Fprintf(w, `{"status":"ok","service":"agent-orchestrator-daemon","pid":%d}`, os.Getpid())
		case "/readyz":
			_, _ = fmt.Fprintf(w, `{"status":"ready","service":"agent-orchestrator-daemon","pid":%d}`, os.Getpid())
		default:
			http.Error(w, `{"error":"internal","code":"AGENTS_FAILED","message":"agent list failed"}`, http.StatusInternalServerError)
		}
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)

	c := doctorContext(t, map[string]string{"git": "/bin/git"}, func(context.Context, string, ...string) ([]byte, error) {
		return []byte("git version 2.43.0\n"), nil
	})
	c.deps.ProcessAlive = func(int) bool { return true }
	checks := c.runDoctor(context.Background())

	if check := findDoctorCheck(t, checks, "agent-inventory"); check.Level != doctorWarn || !strings.Contains(check.Message, "this shell's PATH only") {
		t.Fatalf("agent-inventory check = %+v, want WARN naming the fallback", check)
	}
	if check := findDoctorCheck(t, checks, "unreal-agent"); check.Level != doctorWarn {
		t.Fatalf("unreal-agent check = %+v, want the PATH fallback", check)
	}
}

func TestDoctorWarnsWhenHarnessVersionFails(t *testing.T) {
	setConfigEnv(t)
	c := doctorContext(t, map[string]string{"git": "/bin/git", "codex": "/bin/codex"}, func(_ context.Context, name string, _ ...string) ([]byte, error) {
		if name == "/bin/git" {
			return []byte("git version 2.43.0\n"), nil
		}
		return nil, errors.New("boom")
	})

	check := findDoctorCheck(t, c.runDoctor(context.Background()), "codex")
	if check.Level != doctorWarn || !strings.Contains(check.Message, "failed") {
		t.Fatalf("codex check = %+v, want WARN version failure", check)
	}
}

func TestDoctorChecksGitHubTokenFromEnv(t *testing.T) {
	setConfigEnv(t)
	srv := githubDoctorServer(t, http.StatusOK, `{"login":"octocat"}`, "repo, read:org")
	c := doctorContext(t, map[string]string{"git": "/bin/git"}, func(context.Context, string, ...string) ([]byte, error) {
		return []byte("git version 2.43.0\n"), nil
	})
	t.Setenv("AO_GITHUB_TOKEN", "env-token")
	c.deps.HTTPClient = srv.Client()
	c.deps.DoctorGitHubRESTBase = srv.URL

	check := findDoctorCheck(t, c.runDoctor(context.Background()), "github-token")
	if check.Level != doctorPass || !strings.Contains(check.Message, "AO_GITHUB_TOKEN") || !strings.Contains(check.Message, "repo, read:org") {
		t.Fatalf("github-token check = %+v, want PASS with source and scopes", check)
	}
}

func TestDoctorChecksGitHubTokenFromGHCLI(t *testing.T) {
	setConfigEnv(t)
	srv := githubDoctorServer(t, http.StatusOK, `{"login":"octocat"}`, "")
	c := doctorContext(t, map[string]string{"git": "/bin/git", "gh": "/bin/gh"}, func(_ context.Context, name string, args ...string) ([]byte, error) {
		if name == "/bin/gh" {
			if len(args) != 2 || args[0] != "auth" || args[1] != "token" {
				t.Fatalf("unexpected gh command: %s %v", name, args)
			}
			return []byte("gh-token\n"), nil
		}
		return []byte("git version 2.43.0\n"), nil
	})
	c.deps.HTTPClient = srv.Client()
	c.deps.DoctorGitHubRESTBase = srv.URL

	check := findDoctorCheck(t, c.runDoctor(context.Background()), "github-token")
	if check.Level != doctorPass || !strings.Contains(check.Message, "gh token valid") {
		t.Fatalf("github-token check = %+v, want PASS from gh", check)
	}
}

func TestDoctorWarnsWhenGitHubTokenMissing(t *testing.T) {
	setConfigEnv(t)
	c := doctorContext(t, map[string]string{"git": "/bin/git"}, func(context.Context, string, ...string) ([]byte, error) {
		return []byte("git version 2.43.0\n"), nil
	})

	check := findDoctorCheck(t, c.runDoctor(context.Background()), "github-token")
	if check.Level != doctorWarn || !strings.Contains(check.Message, "no GitHub token found") {
		t.Fatalf("github-token check = %+v, want WARN missing token", check)
	}
}

func TestDoctorFailsExpiredGitHubToken(t *testing.T) {
	setConfigEnv(t)
	srv := githubDoctorServer(t, http.StatusUnauthorized, `{"message":"Bad credentials"}`, "")
	c := doctorContext(t, map[string]string{"git": "/bin/git"}, func(context.Context, string, ...string) ([]byte, error) {
		return []byte("git version 2.43.0\n"), nil
	})
	t.Setenv("GITHUB_TOKEN", "expired-token")
	c.deps.HTTPClient = srv.Client()
	c.deps.DoctorGitHubRESTBase = srv.URL

	check := findDoctorCheck(t, c.runDoctor(context.Background()), "github-token")
	if check.Level != doctorFail || !strings.Contains(check.Message, "HTTP 401") {
		t.Fatalf("github-token check = %+v, want FAIL rejected token", check)
	}
}

func TestDoctorChecksGitLabTokenFromEnv(t *testing.T) {
	setConfigEnv(t)
	srv := gitlabDoctorServer(t, http.StatusOK, `{"username":"gitlab-user"}`)
	c := doctorContext(t, map[string]string{"git": "/bin/git"}, func(context.Context, string, ...string) ([]byte, error) {
		return []byte("git version 2.43.0\n"), nil
	})
	t.Setenv("AO_GITLAB_TOKEN", "env-token")
	c.deps.HTTPClient = srv.Client()
	c.deps.DoctorGitLabRESTBase = srv.URL

	check := findDoctorCheck(t, c.runDoctor(context.Background()), "gitlab-token")
	if check.Level != doctorPass || !strings.Contains(check.Message, "AO_GITLAB_TOKEN") || !strings.Contains(check.Message, "gitlab-user") {
		t.Fatalf("gitlab-token check = %+v, want PASS with source and username", check)
	}
}

func TestDoctorChecksGitLabTokenFromEnvGitLabToken(t *testing.T) {
	setConfigEnv(t)
	srv := gitlabDoctorServer(t, http.StatusOK, `{"username":"gitlab-user"}`)
	c := doctorContext(t, map[string]string{"git": "/bin/git"}, func(context.Context, string, ...string) ([]byte, error) {
		return []byte("git version 2.43.0\n"), nil
	})
	t.Setenv("GITLAB_TOKEN", "env-token-2")
	c.deps.HTTPClient = srv.Client()
	c.deps.DoctorGitLabRESTBase = srv.URL

	check := findDoctorCheck(t, c.runDoctor(context.Background()), "gitlab-token")
	if check.Level != doctorPass || !strings.Contains(check.Message, "GITLAB_TOKEN") {
		t.Fatalf("gitlab-token check = %+v, want PASS from GITLAB_TOKEN", check)
	}
}

func TestDoctorChecksGitLabTokenFromGLab(t *testing.T) {
	setConfigEnv(t)
	srv := gitlabDoctorServer(t, http.StatusOK, `{"username":"glab-user"}`)
	c := doctorContext(t, map[string]string{"git": "/bin/git", "glab": "/bin/glab"}, func(_ context.Context, name string, args ...string) ([]byte, error) {
		if name == "/bin/glab" {
			if len(args) != 3 || args[0] != "auth" || args[1] != "status" || args[2] != "--show-token" {
				t.Fatalf("unexpected glab command: %s %v", name, args)
			}
			return []byte("Hostname: gitlab.com\n✓ Token found: glpat-token123\n"), nil
		}
		return []byte("git version 2.43.0\n"), nil
	})
	c.deps.HTTPClient = srv.Client()
	c.deps.DoctorGitLabRESTBase = srv.URL

	check := findDoctorCheck(t, c.runDoctor(context.Background()), "gitlab-token")
	if check.Level != doctorPass || !strings.Contains(check.Message, "glab token valid") || !strings.Contains(check.Message, "glab-user") {
		t.Fatalf("gitlab-token check = %+v, want PASS from glab", check)
	}
}

func TestDoctorWarnsWhenGitLabTokenMissing(t *testing.T) {
	setConfigEnv(t)
	c := doctorContext(t, map[string]string{"git": "/bin/git"}, func(context.Context, string, ...string) ([]byte, error) {
		return []byte("git version 2.43.0\n"), nil
	})

	check := findDoctorCheck(t, c.runDoctor(context.Background()), "gitlab-token")
	if check.Level != doctorWarn || !strings.Contains(check.Message, "no GitLab token found") {
		t.Fatalf("gitlab-token check = %+v, want WARN missing token", check)
	}
}

func TestDoctorFailsExpiredGitLabToken(t *testing.T) {
	setConfigEnv(t)
	srv := gitlabDoctorServer(t, http.StatusUnauthorized, `{"message":"401 Unauthorized"}`)
	c := doctorContext(t, map[string]string{"git": "/bin/git"}, func(context.Context, string, ...string) ([]byte, error) {
		return []byte("git version 2.43.0\n"), nil
	})
	t.Setenv("GITLAB_TOKEN", "expired-token")
	c.deps.HTTPClient = srv.Client()
	c.deps.DoctorGitLabRESTBase = srv.URL

	check := findDoctorCheck(t, c.runDoctor(context.Background()), "gitlab-token")
	if check.Level != doctorFail || !strings.Contains(check.Message, "HTTP 401") {
		t.Fatalf("gitlab-token check = %+v, want FAIL rejected token", check)
	}
}

// TestDoctorWithoutAllowlistProbesDefaultGitLabOnly covers the unchanged
// default: no AO_GITLAB_ALLOWED_HOSTS means one gitlab.com check, no host
// derivation.
func TestDoctorWithoutAllowlistProbesDefaultGitLabOnly(t *testing.T) {
	setConfigEnv(t)
	srv := gitlabDoctorServer(t, http.StatusOK, `{"username":"gitlab-user"}`)
	c := doctorContext(t, map[string]string{"git": "/bin/git"}, func(context.Context, string, ...string) ([]byte, error) {
		return []byte("git version 2.43.0\n"), nil
	})
	t.Setenv("AO_GITLAB_TOKEN", "env-token")
	c.deps.HTTPClient = srv.Client()
	c.deps.DoctorGitLabRESTBase = srv.URL
	c.deps.DoctorGitLabHostRESTBase = func(host string) string {
		t.Fatalf("host REST base derived for %q without an allowlist", host)
		return ""
	}

	gitlabChecks := 0
	for _, check := range c.runDoctor(context.Background()) {
		if strings.HasPrefix(check.Name, "gitlab-token") {
			gitlabChecks++
			if check.Name != "gitlab-token" || check.Level != doctorPass {
				t.Fatalf("gitlab check = %+v, want only the default PASS", check)
			}
		}
	}
	if gitlabChecks != 1 {
		t.Fatalf("gitlab-token checks = %d, want 1", gitlabChecks)
	}
}

// TestDoctorProbesSelfManagedGitLabHost covers the host-aware probe with a
// per-host override: the host is normalized, its port preserved, and its own
// token sent to it while the default check still runs.
func TestDoctorProbesSelfManagedGitLabHost(t *testing.T) {
	setConfigEnv(t)
	selfHosted, hostTokens := gitlabDoctorHostServer(t, http.StatusOK, `{"username":"self-hosted-user"}`)
	dotCom, dotComTokens := gitlabDoctorHostServer(t, http.StatusOK, `{"username":"dotcom-user"}`)
	c := doctorContext(t, map[string]string{"git": "/bin/git"}, func(context.Context, string, ...string) ([]byte, error) {
		return []byte("git version 2.43.0\n"), nil
	})
	t.Setenv("AO_GITLAB_TOKEN", "env-token")
	t.Setenv("AO_GITLAB_ALLOWED_HOSTS", "GitLab.Internal:8443")
	t.Setenv("AO_GITLAB_HOST_TOKENS", "gitlab.internal:8443=host-pat")
	c.deps.HTTPClient = selfHosted.Client()
	c.deps.DoctorGitLabRESTBase = dotCom.URL
	c.deps.DoctorGitLabHostRESTBase = func(host string) string {
		if host != "gitlab.internal:8443" {
			t.Errorf("host REST base requested for %q, want the normalized allowlist host", host)
		}
		return selfHosted.URL
	}

	checks := c.runDoctor(context.Background())
	check := findDoctorCheck(t, checks, "gitlab-token:gitlab.internal:8443")
	if check.Level != doctorPass || !strings.Contains(check.Message, "self-hosted-user") {
		t.Fatalf("host check = %+v, want PASS for the self-managed host", check)
	}
	if got := hostTokens(); len(got) != 1 || got[0] != "host-pat" {
		t.Fatalf("host probe tokens = %v, want the host override once", got)
	}
	if check := findDoctorCheck(t, checks, "gitlab-token"); check.Level != doctorPass {
		t.Fatalf("default check = %+v, want PASS", check)
	}
	if got := dotComTokens(); len(got) != 1 || got[0] != "env-token" {
		t.Fatalf("default probe tokens = %v, want the default token once", got)
	}
}

// TestDoctorFallsBackToDefaultTokenForHost covers an allowlisted host with no
// AO_GITLAB_HOST_TOKENS entry: it probes with the default token chain.
func TestDoctorFallsBackToDefaultTokenForHost(t *testing.T) {
	setConfigEnv(t)
	selfHosted, hostTokens := gitlabDoctorHostServer(t, http.StatusOK, `{"username":"self-hosted-user"}`)
	dotCom := gitlabDoctorServer(t, http.StatusOK, `{"username":"dotcom-user"}`)
	c := doctorContext(t, map[string]string{"git": "/bin/git"}, func(context.Context, string, ...string) ([]byte, error) {
		return []byte("git version 2.43.0\n"), nil
	})
	t.Setenv("AO_GITLAB_TOKEN", "default-token")
	t.Setenv("AO_GITLAB_ALLOWED_HOSTS", "gitlab.example.com")
	c.deps.HTTPClient = selfHosted.Client()
	c.deps.DoctorGitLabRESTBase = dotCom.URL
	c.deps.DoctorGitLabHostRESTBase = func(string) string { return selfHosted.URL }

	check := findDoctorCheck(t, c.runDoctor(context.Background()), "gitlab-token:gitlab.example.com")
	if check.Level != doctorPass || !strings.Contains(check.Message, "AO_GITLAB_TOKEN") {
		t.Fatalf("host check = %+v, want PASS sourced from the default token", check)
	}
	if got := hostTokens(); len(got) != 1 || got[0] != "default-token" {
		t.Fatalf("host probe tokens = %v, want the default token", got)
	}
}

// TestDoctorProbesEveryAllowedGitLabHost covers multi-instance setups: each
// allowlisted host gets its own check, duplicates and gitlab.com aliases
// collapse into the default check, and host names are normalized.
func TestDoctorProbesEveryAllowedGitLabHost(t *testing.T) {
	setConfigEnv(t)
	dotCom := gitlabDoctorServer(t, http.StatusOK, `{"username":"dotcom-user"}`)
	selfHosted, _ := gitlabDoctorHostServer(t, http.StatusUnauthorized, `{"message":"401 Unauthorized"}`)
	c := doctorContext(t, map[string]string{"git": "/bin/git"}, func(context.Context, string, ...string) ([]byte, error) {
		return []byte("git version 2.43.0\n"), nil
	})
	t.Setenv("AO_GITLAB_TOKEN", "env-token")
	t.Setenv("AO_GITLAB_ALLOWED_HOSTS", "gitlab.com, www.gitlab.com, GitLab.Internal , gitlab.internal,")
	t.Setenv("AO_GITLAB_HOST_TOKENS", "gitlab.internal=host-token")
	c.deps.HTTPClient = dotCom.Client()
	c.deps.DoctorGitLabRESTBase = dotCom.URL
	c.deps.DoctorGitLabHostRESTBase = func(host string) string {
		if host != "gitlab.internal" {
			t.Errorf("host REST base requested for %q, want gitlab.internal", host)
		}
		return selfHosted.URL
	}

	checks := c.runDoctor(context.Background())
	if check := findDoctorCheck(t, checks, "gitlab-token"); check.Level != doctorPass {
		t.Fatalf("default check = %+v, want PASS", check)
	}
	check := findDoctorCheck(t, checks, "gitlab-token:gitlab.internal")
	if check.Level != doctorFail || !strings.Contains(check.Message, "HTTP 401") {
		t.Fatalf("host check = %+v, want FAIL rejected token", check)
	}
	gitlabChecks := 0
	for _, check := range checks {
		if strings.HasPrefix(check.Name, "gitlab-token") {
			gitlabChecks++
		}
	}
	if gitlabChecks != 2 {
		t.Fatalf("gitlab-token checks = %d, want 2 (aliases and duplicates collapsed)", gitlabChecks)
	}
}

type roundTripperFunc func(*http.Request) (*http.Response, error)

func (f roundTripperFunc) RoundTrip(r *http.Request) (*http.Response, error) {
	return f(r)
}

// TestDoctorWarnsWhenSelfManagedHostUnreachable covers the off-VPN case: a
// dial/DNS/timeout failure against an internal instance must not fail `ao doctor`.
func TestDoctorWarnsWhenSelfManagedHostUnreachable(t *testing.T) {
	setConfigEnv(t)
	dotCom := gitlabDoctorServer(t, http.StatusOK, `{"username":"dotcom-user"}`)
	c := doctorContext(t, map[string]string{"git": "/bin/git"}, func(context.Context, string, ...string) ([]byte, error) {
		return []byte("git version 2.43.0\n"), nil
	})
	t.Setenv("AO_GITLAB_TOKEN", "env-token")
	t.Setenv("AO_GITLAB_ALLOWED_HOSTS", "gitlab.internal")
	t.Setenv("AO_GITLAB_HOST_TOKENS", "gitlab.internal=host-pat")
	c.deps.HTTPClient = &http.Client{
		Transport: roundTripperFunc(func(r *http.Request) (*http.Response, error) {
			if strings.HasPrefix(r.URL.String(), dotCom.URL) {
				return dotCom.Client().Transport.RoundTrip(r)
			}
			return nil, &net.OpError{Op: "dial", Net: "tcp", Err: errors.New("connection refused")}
		}),
	}
	c.deps.DoctorGitLabRESTBase = dotCom.URL
	c.deps.DoctorGitLabHostRESTBase = func(string) string { return "https://gitlab.internal/api/v4" }

	check := findDoctorCheck(t, c.runDoctor(context.Background()), "gitlab-token:gitlab.internal")
	if check.Level != doctorWarn || !strings.Contains(check.Message, "unreachable") {
		t.Fatalf("host check = %+v, want WARN for an unreachable host", check)
	}
}

func TestDoctorFailsWhenSelfManagedHostHasTLSError(t *testing.T) {
	setConfigEnv(t)
	dotCom := gitlabDoctorServer(t, http.StatusOK, `{"username":"dotcom-user"}`)
	c := doctorContext(t, map[string]string{"git": "/bin/git"}, func(context.Context, string, ...string) ([]byte, error) {
		return []byte("git version 2.43.0\n"), nil
	})
	t.Setenv("AO_GITLAB_TOKEN", "env-token")
	t.Setenv("AO_GITLAB_ALLOWED_HOSTS", "gitlab.internal")
	t.Setenv("AO_GITLAB_HOST_TOKENS", "gitlab.internal=host-pat")
	c.deps.HTTPClient = &http.Client{
		Transport: roundTripperFunc(func(r *http.Request) (*http.Response, error) {
			if strings.HasPrefix(r.URL.String(), dotCom.URL) {
				return dotCom.Client().Transport.RoundTrip(r)
			}
			return nil, errors.New("tls: failed to verify certificate: x509: certificate signed by unknown authority")
		}),
	}
	c.deps.DoctorGitLabRESTBase = dotCom.URL
	c.deps.DoctorGitLabHostRESTBase = func(string) string { return "https://gitlab.internal/api/v4" }

	check := findDoctorCheck(t, c.runDoctor(context.Background()), "gitlab-token:gitlab.internal")
	if check.Level != doctorFail || !strings.Contains(check.Message, "x509") {
		t.Fatalf("host check = %+v, want FAIL for TLS error", check)
	}
}

func TestDoctorWarnsOnBlankHostTokenOverrideWithoutFallback(t *testing.T) {
	setConfigEnv(t)
	dotCom := gitlabDoctorServer(t, http.StatusOK, `{"username":"dotcom-user"}`)
	selfHosted, hostTokens := gitlabDoctorHostServer(t, http.StatusOK, `{"username":"self-hosted-user"}`)
	c := doctorContext(t, map[string]string{"git": "/bin/git"}, func(context.Context, string, ...string) ([]byte, error) {
		return []byte("git version 2.43.0\n"), nil
	})
	t.Setenv("AO_GITLAB_TOKEN", "default-token")
	t.Setenv("AO_GITLAB_ALLOWED_HOSTS", "gitlab.internal")
	t.Setenv("AO_GITLAB_HOST_TOKENS", "gitlab.internal=")
	c.deps.HTTPClient = dotCom.Client()
	c.deps.DoctorGitLabRESTBase = dotCom.URL
	c.deps.DoctorGitLabHostRESTBase = func(string) string { return selfHosted.URL }

	check := findDoctorCheck(t, c.runDoctor(context.Background()), "gitlab-token:gitlab.internal")
	if check.Level != doctorWarn || !strings.Contains(check.Message, "empty") {
		t.Fatalf("host check = %+v, want WARN for blank host token override", check)
	}
	if got := hostTokens(); len(got) != 0 {
		t.Fatalf("host probe should not fall back to default token, got %v", got)
	}
}

func TestDoctorWarnsOnDefault401WhenAllowlistConfigured(t *testing.T) {
	setConfigEnv(t)
	dotCom := gitlabDoctorServer(t, http.StatusUnauthorized, `{"message":"401 Unauthorized"}`)
	selfHosted, _ := gitlabDoctorHostServer(t, http.StatusOK, `{"username":"corp-user"}`)
	c := doctorContext(t, map[string]string{"git": "/bin/git"}, func(context.Context, string, ...string) ([]byte, error) {
		return []byte("git version 2.43.0\n"), nil
	})
	t.Setenv("AO_GITLAB_TOKEN", "corp-pat")
	t.Setenv("AO_GITLAB_ALLOWED_HOSTS", "gitlab.corp")
	c.deps.HTTPClient = dotCom.Client()
	c.deps.DoctorGitLabRESTBase = dotCom.URL
	c.deps.DoctorGitLabHostRESTBase = func(string) string { return selfHosted.URL }

	checks := c.runDoctor(context.Background())
	if check := findDoctorCheck(t, checks, "gitlab-token"); check.Level != doctorWarn {
		t.Fatalf("default check = %+v, want WARN when allowlist is configured", check)
	}
	if check := findDoctorCheck(t, checks, "gitlab-token:gitlab.corp"); check.Level != doctorPass {
		t.Fatalf("host check = %+v, want PASS", check)
	}
}

func TestDoctorFailsOnDefault401WhenAllowlistIncludesDotCom(t *testing.T) {
	setConfigEnv(t)
	dotCom := gitlabDoctorServer(t, http.StatusUnauthorized, `{"message":"401 Unauthorized"}`)
	selfHosted, _ := gitlabDoctorHostServer(t, http.StatusOK, `{"username":"corp-user"}`)
	c := doctorContext(t, map[string]string{"git": "/bin/git"}, func(context.Context, string, ...string) ([]byte, error) {
		return []byte("git version 2.43.0\n"), nil
	})
	t.Setenv("AO_GITLAB_TOKEN", "corp-pat")
	t.Setenv("AO_GITLAB_ALLOWED_HOSTS", "gitlab.com,gitlab.corp")
	c.deps.HTTPClient = dotCom.Client()
	c.deps.DoctorGitLabRESTBase = dotCom.URL
	c.deps.DoctorGitLabHostRESTBase = func(string) string { return selfHosted.URL }

	checks := c.runDoctor(context.Background())
	if check := findDoctorCheck(t, checks, "gitlab-token"); check.Level != doctorFail {
		t.Fatalf("default check = %+v, want FAIL when gitlab.com is explicitly allowlisted", check)
	}
	if check := findDoctorCheck(t, checks, "gitlab-token:gitlab.corp"); check.Level != doctorPass {
		t.Fatalf("host check = %+v, want PASS", check)
	}
}

// gitlabDoctorHostServer is gitlabDoctorServer plus a recorder of the bearer
// tokens it was called with, so tests can assert which credential doctor picked
// for a host.
func gitlabDoctorHostServer(t *testing.T, status int, body string) (*httptest.Server, func() []string) {
	t.Helper()
	var mu sync.Mutex
	var tokens []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet || r.URL.Path != "/user" {
			t.Errorf("unexpected gitlab probe: %s %s", r.Method, r.URL.Path)
			return
		}
		mu.Lock()
		tokens = append(tokens, strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer "))
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		_, _ = io.WriteString(w, body)
	}))
	t.Cleanup(srv.Close)
	return srv, func() []string {
		mu.Lock()
		defer mu.Unlock()
		return append([]string(nil), tokens...)
	}
}

func gitlabDoctorServer(t *testing.T, status int, body string) *httptest.Server {
	t.Helper()
	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet || r.URL.Path != "/user" {
			t.Errorf("unexpected gitlab probe: %s %s", r.Method, r.URL.Path)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		if got := r.Header.Get("Authorization"); !strings.HasPrefix(got, "Bearer ") {
			t.Errorf("missing bearer auth header: %q", got)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		_, _ = io.WriteString(w, body)
	}))
}

func TestDoctorJSONOutputIsDecodable(t *testing.T) {
	setConfigEnv(t)
	clearDoctorGitHubEnv(t)
	clearDoctorGitLabEnv(t)
	out, errOut, err := executeCLI(t, Deps{
		LookPath: func(name string) (string, error) {
			switch name {
			case "git":
				return "/bin/git", nil
			case "tmux":
				return "/bin/tmux", nil
			}
			return "", errors.New("missing")
		},
		ResolveAgentBinary: doctorMissingAgentBinary,
		CommandOutput: func(_ context.Context, name string, _ ...string) ([]byte, error) {
			if name == "/bin/tmux" {
				return []byte("tmux 3.3a\n"), nil
			}
			return []byte("git version 2.43.0\n"), nil
		},
		ProcessAlive: func(int) bool { return false },
	}, "doctor", "--json")
	if err != nil {
		t.Fatalf("doctor --json failed: %v\nstderr=%s\nstdout=%s", err, errOut, out)
	}
	var got doctorReport
	if err := json.Unmarshal([]byte(out), &got); err != nil {
		t.Fatalf("decode doctor json: %v\nout=%s", err, out)
	}
	if !got.OK || len(got.Checks) == 0 {
		t.Fatalf("doctor json = %#v, want ok with checks", got)
	}
	if findDoctorCheck(t, got.Checks, "git").Section != doctorSectionTools {
		t.Fatalf("git json check missing section: %#v", findDoctorCheck(t, got.Checks, "git"))
	}
}

func TestDoctorTextOutputIsGrouped(t *testing.T) {
	setConfigEnv(t)
	clearDoctorGitHubEnv(t)
	clearDoctorGitLabEnv(t)
	out, errOut, err := executeCLI(t, Deps{
		LookPath: func(name string) (string, error) {
			switch name {
			case "git":
				return "/bin/git", nil
			case "tmux":
				return "/bin/tmux", nil
			}
			return "", errors.New("missing")
		},
		ResolveAgentBinary: doctorMissingAgentBinary,
		CommandOutput: func(_ context.Context, name string, _ ...string) ([]byte, error) {
			if name == "/bin/tmux" {
				return []byte("tmux 3.3a\n"), nil
			}
			return []byte("git version 2.43.0\n"), nil
		},
		ProcessAlive: func(int) bool { return false },
	}, "doctor", "--verbose")
	if err != nil {
		t.Fatalf("doctor failed: %v\nstderr=%s\nstdout=%s", err, errOut, out)
	}
	for _, want := range []string{
		"Core:\nPASS config:",
		"Tools:\nPASS git:",
		// Agent harnesses section — spot-check original three plus new additions.
		"Agent harnesses:\nWARN claude-code:",
		"WARN codex:",
		"WARN opencode:",
		"WARN muse:",
		"WARN aider:",
		"WARN goose:",
		"WARN cursor:",
		"WARN agy:",
		"WARN continue:",
		"WARN prime-agent:",
		"GitHub:\nWARN github-token:",
		"GitLab:\nWARN gitlab-token:",
	} {
		if !strings.Contains(out, want) {
			t.Fatalf("doctor output missing %q:\n%s", want, out)
		}
	}
}

// TestDoctorTextCollapsesNotInstalledAgents covers the default text output:
// agents that are not installed fold into one summary line instead of one WARN
// each, while installed agents keep their own line and --json keeps them all.
func TestDoctorTextCollapsesNotInstalledAgents(t *testing.T) {
	setConfigEnv(t)
	clearDoctorGitHubEnv(t)
	clearDoctorGitLabEnv(t)
	// Any registered agent with a version probe stands in for "the one
	// installed agent"; the test does not depend on which.
	var agentID, agentBin string
	for _, ha := range registry.Harnessed() {
		id := string(ha.Harness)
		if spec, ok := harnessProbeSpecs[id]; ok && spec.VersionArg != "" && spec.VersionCheck == nil && spec.ExpectedVersionPrefix == "" {
			agentID, agentBin = id, spec.BinaryName
			break
		}
	}
	if agentID == "" {
		t.Fatal("no registered agent with a plain version probe")
	}
	agentPath := "/bin/" + agentBin
	deps := func(withAgent bool, versionErr error) Deps {
		return Deps{
			LookPath: func(name string) (string, error) {
				switch {
				case name == "git":
					return "/bin/git", nil
				case name == "tmux":
					return "/bin/tmux", nil
				case name == agentBin && withAgent:
					return agentPath, nil
				}
				return "", errors.New("missing")
			},
			ResolveAgentBinary: doctorMissingAgentBinary,
			CommandOutput: func(_ context.Context, name string, _ ...string) ([]byte, error) {
				switch name {
				case "/bin/tmux":
					return []byte("tmux 3.3a\n"), nil
				case agentPath:
					if versionErr != nil {
						return nil, versionErr
					}
					return []byte(agentBin + " 1.2.3\n"), nil
				}
				return []byte("git version 2.43.0\n"), nil
			},
			ProcessAlive: func(int) bool { return false },
		}
	}

	out, errOut, err := executeCLI(t, deps(true, nil), "doctor")
	if err != nil {
		t.Fatalf("doctor failed: %v\nstderr=%s\nstdout=%s", err, errOut, out)
	}
	for _, line := range strings.Split(out, "\n") {
		if strings.HasPrefix(line, "WARN ") && strings.HasSuffix(line, " not found in PATH") {
			t.Fatalf("a per-agent 'not found in PATH' line survived the collapse: %q\n%s", line, out)
		}
	}
	if want := fmt.Sprintf("PASS %s: %s resolves to %s", agentID, agentBin, agentPath); !strings.Contains(out, want) {
		t.Fatalf("installed agent missing from default output (want %q):\n%s", want, out)
	}
	missing := len(registry.Harnessed()) - 1
	wantSummary := fmt.Sprintf("INFO not-installed: %d agent CLIs not found in PATH (", missing)
	if !strings.Contains(out, wantSummary) || !strings.Contains(out, "ao doctor --verbose") {
		t.Fatalf("doctor output missing collapsed summary %q:\n%s", wantSummary, out)
	}
	if !strings.Contains(out, "GitHub:\nWARN github-token:") {
		t.Fatalf("sections after the agent summary are missing:\n%s", out)
	}

	// A found agent whose version probe fails is still installed: the summary
	// must not claim no agent CLI was found.
	out, _, err = executeCLI(t, deps(true, errors.New("exit status 1")), "doctor")
	if err != nil {
		t.Fatalf("doctor failed: %v", err)
	}
	if want := fmt.Sprintf("WARN %s: %s resolves to %s, but", agentID, agentBin, agentPath); strings.Contains(out, "no agent CLI found") || !strings.Contains(out, "INFO not-installed:") || !strings.Contains(out, want) {
		t.Fatalf("a found agent with a failing version probe was reported as absent:\n%s", out)
	}

	out, _, err = executeCLI(t, deps(false, nil), "doctor")
	if err != nil {
		t.Fatalf("doctor failed: %v", err)
	}
	if !strings.Contains(out, "WARN not-installed: no agent CLI found in PATH") {
		t.Fatalf("with no agent installed the summary should warn:\n%s", out)
	}
	// The daemon is down here, so its list (which also finds a built-in
	// agent) was not read: the warning must say the count may be short.
	if !strings.Contains(out, "the daemon's agent list could not be read") {
		t.Fatalf("offline no-agent warning should say the daemon list was not read:\n%s", out)
	}
	// With the daemon's list read, nothing is missing from the count.
	read := collapseNotInstalledAgents([]doctorCheck{
		{Section: doctorSectionAgents, Name: "a", notInstalled: true},
		{Section: doctorSectionAgents, Name: "b", notInstalled: true},
	})
	if len(read) != 1 || !strings.Contains(read[0].Message, "no agent CLI found") || strings.Contains(read[0].Message, "could not be read") {
		t.Fatalf("collapsed checks with the daemon list read = %+v", read)
	}

	out, _, err = executeCLI(t, deps(true, nil), "doctor", "--json")
	if err != nil {
		t.Fatalf("doctor --json failed: %v", err)
	}
	if strings.Count(out, `"section": "Agent harnesses"`) < len(registry.Harnessed()) || strings.Contains(out, "not-installed") {
		t.Fatalf("--json should keep every agent check and no summary:\n%s", out)
	}
}

// TestDoctorAllHarnessesPresent asserts that every agent harness in
// registry.Harnessed() surfaces a check in the runDoctor report.
func TestDoctorAllHarnessesPresent(t *testing.T) {
	setConfigEnv(t)

	harnesses := registry.Harnessed()
	if len(harnesses) == 0 {
		t.Fatal("registry.Harnessed() returned empty list")
	}

	// No harness binaries available — all land as WARN "not found in PATH".
	c := doctorContext(t, map[string]string{"git": "/bin/git"}, func(context.Context, string, ...string) ([]byte, error) {
		return []byte("git version 2.43.0\n"), nil
	})

	checks := c.runDoctor(context.Background())
	for _, ha := range harnesses {
		id := string(ha.Harness)
		check := findDoctorCheck(t, checks, id)
		if check.Level != doctorWarn || !strings.Contains(check.Message, "not found in PATH") {
			t.Fatalf("harness %q check = %+v, want WARN not found in PATH", id, check)
		}
	}
}

// TestDoctorPathOnlyHarnessPassesOnFind covers the PATH-existence-only code
// path (VersionArg == "") used by adapters such as cursor-agent that have no
// stable --version flag. When the binary is found on PATH the check must pass
// without invoking CommandOutput.
func TestDoctorPathOnlyHarnessPassesOnFind(t *testing.T) {
	setConfigEnv(t)
	c := doctorContext(t,
		map[string]string{
			"git":          "/bin/git",
			"cursor-agent": "/usr/local/bin/cursor-agent",
		},
		func(_ context.Context, name string, _ ...string) ([]byte, error) {
			// Only git version calls are expected; cursor-agent has no VersionArg.
			if name == "/bin/git" {
				return []byte("git version 2.43.0\n"), nil
			}
			t.Fatalf("unexpected CommandOutput call for PATH-only harness: %s", name)
			return nil, nil
		},
	)

	check := findDoctorCheck(t, c.runDoctor(context.Background()), "cursor")
	if check.Level != doctorPass || !strings.Contains(check.Message, "resolves to") {
		t.Fatalf("cursor check = %+v, want PASS with path", check)
	}
}

// The CLI probes Open Interpreter like every other harness, through PATH and
// its version line, never through the adapter. The pinned Rust release passes;
// the older Python CLI that also installs `interpreter` does not.
func TestDoctorOpenInterpreterRequiresPinnedRustVersion(t *testing.T) {
	for _, tc := range []struct {
		name    string
		version string
		want    doctorLevel
		message string
	}{
		{"pinned Rust release", "interpreter 0.0.56\n", doctorPass, "interpreter resolves to /bin/interpreter (interpreter 0.0.56)"},
		{"Python CLI collision", "Open Interpreter 0.4.3 Developer Preview\n", doctorWarn, "does not identify the expected CLI"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			setConfigEnv(t)
			c := doctorContext(t,
				map[string]string{"git": "/bin/git", "interpreter": "/bin/interpreter"},
				func(_ context.Context, name string, args ...string) ([]byte, error) {
					switch {
					case name == "/bin/git":
						return []byte("git version 2.43.0\n"), nil
					case name == "/bin/interpreter" && len(args) == 1 && args[0] == "--version":
						return []byte(tc.version), nil
					}
					t.Fatalf("unexpected CommandOutput call: %s %v", name, args)
					return nil, nil
				},
			)
			check := findDoctorCheck(t, c.runDoctor(context.Background()), "open-interpreter")
			if check.Level != tc.want || !strings.Contains(check.Message, tc.message) {
				t.Fatalf("open-interpreter check = %+v, want %s containing %q", check, tc.want, tc.message)
			}
		})
	}
}

// TestDoctorNewVersionedHarnessPassesWithVersion verifies that a Tier-B
// harness with a --version flag (e.g. opencode) resolves and reports correctly.
func TestDoctorNewVersionedHarnessPassesWithVersion(t *testing.T) {
	setConfigEnv(t)
	c := doctorContext(t,
		map[string]string{
			"git":      "/bin/git",
			"opencode": "/usr/local/bin/opencode",
		},
		func(_ context.Context, name string, args ...string) ([]byte, error) {
			if name == "/bin/git" {
				return []byte("git version 2.43.0\n"), nil
			}
			if name == "/usr/local/bin/opencode" && len(args) == 1 && args[0] == "--version" {
				return []byte("opencode 0.3.12\n"), nil
			}
			t.Fatalf("unexpected command: %s %v", name, args)
			return nil, nil
		},
	)

	check := findDoctorCheck(t, c.runDoctor(context.Background()), "opencode")
	if check.Level != doctorPass || !strings.Contains(check.Message, "opencode 0.3.12") {
		t.Fatalf("opencode check = %+v, want PASS with version string", check)
	}

}

func clearDoctorGitHubEnv(t *testing.T) {
	t.Helper()
	t.Setenv("AO_GITHUB_TOKEN", "")
	t.Setenv("GITHUB_TOKEN", "")
	t.Setenv("GH_TOKEN", "")
}

func clearDoctorGitLabEnv(t *testing.T) {
	t.Helper()
	t.Setenv("AO_GITLAB_TOKEN", "")
	t.Setenv("GITLAB_TOKEN", "")
	t.Setenv("AO_GITLAB_ALLOWED_HOSTS", "")
	t.Setenv("AO_GITLAB_HOST_TOKENS", "")
}

// TestDoctorChecksAOBinaryIdentity covers the `ao-binary` check: workspace
// hooks invoke a bare `ao hooks <agent> <event>`, so doctor must surface when
// the `ao` on PATH is not the running binary (e.g. a legacy CLI without the
// hooks command shadowing the Go one).
func TestDoctorChecksAOBinaryIdentity(t *testing.T) {
	dir := t.TempDir()
	self := filepath.Join(dir, "ao")
	other := filepath.Join(dir, "ao-legacy")
	for _, p := range []string{self, other} {
		if err := os.WriteFile(p, []byte("#!/bin/sh\n"), 0o755); err != nil { //nolint:gosec // test fixture must be executable-shaped
			t.Fatal(err)
		}
	}
	selfExe := func() (string, error) { return self, nil }

	daemon := filepath.Join(dir, "ao-bundled")
	if err := os.WriteFile(daemon, []byte("#!/bin/sh\n"), 0o755); err != nil { //nolint:gosec // test fixture must be executable-shaped
		t.Fatal(err)
	}

	cases := []struct {
		name       string
		executable func() (string, error)
		daemonExe  string
		paths      map[string]string
		wantLevel  doctorLevel
		wantIn     string
	}{
		{"ao in PATH is this binary", selfExe, "", map[string]string{"ao": self}, doctorPass, "this binary"},
		{"ao in PATH is a different binary", selfExe, "", map[string]string{"ao": other}, doctorWarn, "not this binary"},
		{"ao missing from PATH", selfExe, "", map[string]string{}, doctorWarn, "not found in PATH"},
		{"running executable unresolvable", func() (string, error) { return "", errors.New("no exe") }, "", map[string]string{"ao": self}, doctorWarn, "could not resolve"},
		// The running daemon is the authority: doctor may itself BE the
		// shadowing copy, so comparing against its own executable would call
		// the shadow a match. Both paths must be named in the warning.
		{"ao in PATH shadows the running daemon", selfExe, daemon, map[string]string{"ao": self}, doctorWarn, "shadows the running daemon's binary " + daemon},
		{"ao in PATH is the running daemon's binary", selfExe, daemon, map[string]string{"ao": daemon}, doctorPass, "the running daemon's binary"},
		{"daemon binary resolves even when doctor's own does not", func() (string, error) { return "", errors.New("no exe") }, daemon, map[string]string{"ao": daemon}, doctorPass, "the running daemon's binary"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			deps := Deps{
				Executable: tc.executable,
				LookPath: func(name string) (string, error) {
					path, ok := tc.paths[name]
					if !ok || path == "" {
						return "", fmt.Errorf("%s missing", name)
					}
					return path, nil
				},
				ProcessAlive: func(int) bool { return false },
			}
			c := &commandContext{deps: deps.withDefaults()}
			check := c.checkAOBinary(tc.daemonExe)
			if check.Level != tc.wantLevel || !strings.Contains(check.Message, tc.wantIn) {
				t.Fatalf("ao-binary check = %+v, want level %s with %q", check, tc.wantLevel, tc.wantIn)
			}
		})
	}
}

// TestDoctorIncludesAOBinaryCheck asserts runDoctor actually surfaces the
// ao-binary check, so the identity probe cannot silently fall out of the report.
func TestDoctorIncludesAOBinaryCheck(t *testing.T) {
	setConfigEnv(t)
	c := doctorContext(t, map[string]string{"git": "/bin/git"}, func(context.Context, string, ...string) ([]byte, error) {
		return []byte("git version 2.43.0\n"), nil
	})

	// doctorContext's LookPath has no "ao", so the check lands as a WARN.
	check := findDoctorCheck(t, c.runDoctor(context.Background()), "ao-binary")
	if check.Level != doctorWarn || !strings.Contains(check.Message, "not found in PATH") {
		t.Fatalf("ao-binary check = %+v, want WARN for missing ao", check)
	}
}

func doctorMissingAgentBinary(_ context.Context, name string) (string, error) {
	return "", fmt.Errorf("%s: %w", name, ports.ErrAgentBinaryNotFound)
}

func doctorContext(t *testing.T, paths map[string]string, commandOutput func(context.Context, string, ...string) ([]byte, error)) *commandContext {
	t.Helper()
	t.Setenv("AO_TMUX_BINARY", "")
	t.Setenv("CODEX_HOME", t.TempDir())
	t.Setenv("CODEX_SQLITE_HOME", "")
	clearDoctorGitHubEnv(t)
	clearDoctorGitLabEnv(t)
	deps := Deps{
		LookPath: func(name string) (string, error) {
			path, ok := paths[name]
			if !ok || path == "" {
				return "", fmt.Errorf("%s missing", name)
			}
			return path, nil
		},
		ResolveAgentBinary: func(ctx context.Context, name string) (string, error) {
			path := paths[name]
			if path == "" {
				return doctorMissingAgentBinary(ctx, name)
			}
			return path, nil
		},
		ProcessAlive: func(int) bool { return false },
	}
	if commandOutput != nil {
		deps.CommandOutput = commandOutput
	}
	return &commandContext{deps: deps.withDefaults()}
}

func githubDoctorServer(t *testing.T, status int, body, scopes string) *httptest.Server {
	t.Helper()
	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet || r.URL.Path != "/user" {
			t.Fatalf("unexpected github probe: %s %s", r.Method, r.URL.Path)
		}
		if got := r.Header.Get("Authorization"); !strings.HasPrefix(got, "Bearer ") {
			t.Fatalf("missing bearer auth header: %q", got)
		}
		if scopes != "" {
			w.Header().Set("X-OAuth-Scopes", scopes)
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		_, _ = io.WriteString(w, body)
	}))
}

func findDoctorCheck(t *testing.T, checks []doctorCheck, name string) doctorCheck {
	t.Helper()
	for _, check := range checks {
		if check.Name == name {
			return check
		}
	}
	t.Fatalf("doctor check %q not found in %+v", name, checks)
	return doctorCheck{}
}

func codexCanaryFake(t *testing.T, probeOutput string, probeErr error) func(context.Context, string, ...string) ([]byte, error) {
	t.Helper()
	return func(_ context.Context, name string, args ...string) ([]byte, error) {
		switch {
		case name == "/bin/git":
			return []byte("git version 2.43.0\n"), nil
		case name == "/bin/codex" && len(args) == 1 && args[0] == "--version":
			return []byte("codex-cli 0.136.0\n"), nil
		case name == "/bin/codex":
			return []byte(probeOutput), probeErr
		default:
			t.Fatalf("unexpected command: %s %v", name, args)
			return nil, nil
		}
	}
}

func TestDoctorCodexLaunchFlagsPass(t *testing.T) {
	setConfigEnv(t)
	c := doctorContext(t, map[string]string{"git": "/bin/git", "codex": "/bin/codex"}, codexCanaryFake(t, "ok\n", nil))

	check := findDoctorCheck(t, c.runDoctor(context.Background()), "codex-launch-flags")
	if check.Level != doctorPass || !strings.Contains(check.Message, "accepts") {
		t.Fatalf("canary = %+v, want PASS accepts", check)
	}
}

func TestDoctorCodexLaunchFlagsWarnOnRejectedFlag(t *testing.T) {
	setConfigEnv(t)
	c := doctorContext(t, map[string]string{"git": "/bin/git", "codex": "/bin/codex"},
		codexCanaryFake(t, "error: unexpected argument '--dangerously-bypass-hook-trust' found\n", errors.New("exit status 2")))

	check := findDoctorCheck(t, c.runDoctor(context.Background()), "codex-launch-flags")
	if check.Level != doctorWarn || !strings.Contains(check.Message, "rejected Orchestrator's launch flags") {
		t.Fatalf("canary = %+v, want WARN rejected flags", check)
	}
}

func TestDoctorCodexLaunchFlagsWarnOnUnknownConfigField(t *testing.T) {
	setConfigEnv(t)
	c := doctorContext(t, map[string]string{"git": "/bin/git", "codex": "/bin/codex"},
		codexCanaryFake(t, "unknown configuration field `hooks` in -c/--config override\n", nil))

	check := findDoctorCheck(t, c.runDoctor(context.Background()), "codex-launch-flags")
	if check.Level != doctorWarn || !strings.Contains(check.Message, "no longer recognizes") {
		t.Fatalf("canary = %+v, want WARN unknown config field", check)
	}
}

func TestDoctorCodexLaunchFlagsSkippedWithoutCodex(t *testing.T) {
	setConfigEnv(t)
	c := doctorContext(t, map[string]string{"git": "/bin/git"}, func(context.Context, string, ...string) ([]byte, error) {
		return []byte("git version 2.43.0\n"), nil
	})

	check := findDoctorCheck(t, c.runDoctor(context.Background()), "codex-launch-flags")
	if check.Level != doctorPass || !strings.Contains(check.Message, "skipped") {
		t.Fatalf("canary = %+v, want skipped PASS", check)
	}
}

func TestDoctorHooksLogStates(t *testing.T) {
	gitOnly := func(context.Context, string, ...string) ([]byte, error) {
		return []byte("git version 2.43.0\n"), nil
	}

	t.Run("missing log passes", func(t *testing.T) {
		setConfigEnv(t)
		c := doctorContext(t, map[string]string{"git": "/bin/git"}, gitOnly)
		check := findDoctorCheck(t, c.runDoctor(context.Background()), "hooks-log")
		if check.Level != doctorPass || !strings.Contains(check.Message, "no hook delivery failures") {
			t.Fatalf("hooks-log = %+v, want PASS no failures", check)
		}
	})

	t.Run("recent failures warn", func(t *testing.T) {
		cfg := setConfigEnv(t)
		writeHooksLogLines(t, cfg.dataDir,
			time.Now().Add(-48*time.Hour).UTC().Format(time.RFC3339)+" session=old ao hooks codex stop: stale",
			time.Now().Add(-time.Hour).UTC().Format(time.RFC3339)+" session=mer-1 ao hooks codex stop: connection refused",
		)
		c := doctorContext(t, map[string]string{"git": "/bin/git"}, gitOnly)
		check := findDoctorCheck(t, c.runDoctor(context.Background()), "hooks-log")
		if check.Level != doctorWarn || !strings.Contains(check.Message, "1 hook delivery failure") || !strings.Contains(check.Message, "connection refused") {
			t.Fatalf("hooks-log = %+v, want WARN with recent count and latest line", check)
		}
	})

	t.Run("only stale failures pass", func(t *testing.T) {
		cfg := setConfigEnv(t)
		writeHooksLogLines(t, cfg.dataDir,
			time.Now().Add(-72*time.Hour).UTC().Format(time.RFC3339)+" session=old ao hooks codex stop: stale",
		)
		c := doctorContext(t, map[string]string{"git": "/bin/git"}, gitOnly)
		check := findDoctorCheck(t, c.runDoctor(context.Background()), "hooks-log")
		if check.Level != doctorPass || !strings.Contains(check.Message, "last 24h") {
			t.Fatalf("hooks-log = %+v, want PASS stale-only", check)
		}
	})
}

func writeHooksLogLines(t *testing.T, dataDir string, lines ...string) {
	t.Helper()
	if err := os.MkdirAll(dataDir, 0o750); err != nil {
		t.Fatal(err)
	}
	content := strings.Join(lines, "\n") + "\n"
	if err := os.WriteFile(filepath.Join(dataDir, hooksLogName), []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
}

func TestDoctorCodexLaunchFlagsProbesSpawnResolvedBinary(t *testing.T) {
	cfg := setConfigEnv(t)
	dir := t.TempDir()
	for _, name := range []string{"HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA"} {
		t.Setenv(name, dir)
	}
	pathDir := filepath.Join(dir, "npm")
	t.Setenv("PATH", pathDir)

	managedRoot := filepath.Join(cfg.dataDir, "harnesses")
	launcher := filepath.Join(managedRoot, "bin", "codex")
	managed := launcher
	fallback := filepath.Join(pathDir, "codex")
	paths := []string{launcher, fallback}
	if runtime.GOOS == "windows" {
		managed = filepath.Join(managedRoot, "codex", "current", "node_modules", "@openai", "codex", "bin", "codex.exe")
		fallback += ".exe"
		paths = []string{launcher + ".cmd", managed, fallback}
	}
	for _, path := range paths {
		if err := os.MkdirAll(filepath.Dir(path), 0o750); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, nil, 0o700); err != nil {
			t.Fatal(err)
		}
	}

	for _, tc := range []struct {
		name, toggle, want string
	}{
		{"managed by default", "", managed},
		{"disabled falls back", "off", fallback},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv("AO_MANAGED_HARNESS_INSTALLS", tc.toggle)
			probed := false
			c := doctorContext(t, map[string]string{"codex": fallback},
				func(_ context.Context, name string, args ...string) ([]byte, error) {
					if name == fallback && len(args) == 1 && args[0] == "--version" {
						return []byte("codex-cli 0.159.2"), nil
					}
					probed = true
					if name != tc.want {
						t.Fatalf("canary probed %q, want %q", name, tc.want)
					}
					return nil, nil
				})
			c.deps.ResolveAgentBinary = DefaultDeps().ResolveAgentBinary

			check := findDoctorCheck(t, c.runDoctor(context.Background()), "codex-launch-flags")
			if !probed || check.Level != doctorPass || !strings.Contains(check.Message, "accepts") {
				t.Fatalf("canary = %+v, probed = %t, want PASS after probing %q", check, probed, tc.want)
			}
		})
	}
}

func TestDoctorCodexLaunchFlagsSkippedMessage(t *testing.T) {
	setConfigEnv(t)
	c := doctorContext(t, map[string]string{"git": "/bin/git"}, func(context.Context, string, ...string) ([]byte, error) {
		return []byte("git version 2.43.0\n"), nil
	})

	check := findDoctorCheck(t, c.runDoctor(context.Background()), "codex-launch-flags")
	if check.Level != doctorPass || !strings.Contains(check.Message, "codex binary not found") {
		t.Fatalf("canary = %+v, want skipped PASS without PATH wording", check)
	}
}

func TestDoctorCodexLaunchFlagsWarnsOnResolverError(t *testing.T) {
	setConfigEnv(t)
	c := doctorContext(t, map[string]string{"git": "/bin/git"}, func(context.Context, string, ...string) ([]byte, error) {
		return []byte("git version 2.43.0\n"), nil
	})
	c.deps.ResolveAgentBinary = func(context.Context, string) (string, error) {
		return "", errors.New("nvm scan failed: permission denied")
	}

	check := findDoctorCheck(t, c.runDoctor(context.Background()), "codex-launch-flags")
	if check.Level != doctorWarn || !strings.Contains(check.Message, "could not resolve codex binary") {
		t.Fatalf("canary = %+v, want WARN on resolver error", check)
	}
}

func TestDoctorCodexLaunchFlagsSkipsCanceledResolution(t *testing.T) {
	for _, resolverErr := range []error{context.Canceled, fmt.Errorf("resolve codex: %w", context.Canceled)} {
		t.Run(resolverErr.Error(), func(t *testing.T) {
			c := &commandContext{deps: Deps{
				ResolveAgentBinary: func(context.Context, string) (string, error) {
					return "", resolverErr
				},
				CommandOutput: func(context.Context, string, ...string) ([]byte, error) {
					t.Fatal("canceled resolution must not run a launch-flag probe")
					return nil, nil
				},
			}}

			check := c.checkCodexLaunchFlags(context.Background())
			if check.Level != doctorPass || check.Message != "skipped: codex binary resolution canceled" {
				t.Fatalf("canary = %+v, want skipped PASS for canceled resolution", check)
			}
		})
	}
}

func TestDoctorCodexLaunchFlagsHandlesWindowsShims(t *testing.T) {
	for _, ext := range []string{".cmd", ".bat", ".CMD", ".BAT"} {
		t.Run(ext, func(t *testing.T) {
			shim := filepath.Join(t.TempDir(), "codex"+ext)
			c := &commandContext{deps: Deps{
				ResolveAgentBinary: func(context.Context, string) (string, error) {
					return shim, nil
				},
				CommandOutput: func(context.Context, string, ...string) ([]byte, error) {
					if runtime.GOOS == "windows" {
						t.Fatal("launch-flag probe must not execute a Windows shim")
					}
					return nil, nil
				},
			}}

			check := c.checkCodexLaunchFlags(context.Background())
			if runtime.GOOS != "windows" {
				if check.Level != doctorPass || !strings.Contains(check.Message, "accepts") {
					t.Fatalf("canary = %+v, want regular probe outside Windows", check)
				}
				return
			}
			want := fmt.Sprintf("codex resolves to the shim %s. Windows runs it through cmd.exe, which can corrupt Orchestrator's -c hook flags, so Codex sessions may fail to start. Make a native codex.exe available to Orchestrator.", shim)
			if check.Level != doctorWarn || check.Section != doctorSectionAgents || check.Name != "codex-launch-flags" || check.Message != want {
				t.Fatalf("canary = %+v, want WARN codex-launch-flags in Agents with message %q", check, want)
			}
		})
	}
}

func writeCodexSQLite(t *testing.T, path string) {
	t.Helper()
	db, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = db.Close() }()
	if _, err := db.Exec("CREATE TABLE threads (id INTEGER PRIMARY KEY, title TEXT); INSERT INTO threads (title) VALUES ('one'), ('two'), ('three');"); err != nil {
		t.Fatal(err)
	}
}

func writeMalformedCodexSQLite(t *testing.T, path string) {
	t.Helper()
	writeCodexSQLite(t, path)
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Truncate(path, info.Size()/2); err != nil {
		t.Fatal(err)
	}
}

func codexSQLiteChecks(checks []doctorCheck) []doctorCheck {
	var out []doctorCheck
	for _, check := range checks {
		if check.Name == "codex-sqlite" {
			out = append(out, check)
		}
	}
	return out
}

func TestDoctorCodexSQLiteHealthy(t *testing.T) {
	dir := t.TempDir()
	writeCodexSQLite(t, filepath.Join(dir, "state_5.sqlite"))

	checks := codexSQLiteChecks(checkCodexSQLiteHome(context.Background(), dir, false, time.Now()))
	if len(checks) != 1 || checks[0].Level != doctorPass || !strings.Contains(checks[0].Message, "healthy") {
		t.Fatalf("checks = %+v, want one PASS healthy", checks)
	}
}

func TestDoctorCodexSQLiteSkipsMissingHome(t *testing.T) {
	if checks := checkCodexSQLiteHome(context.Background(), filepath.Join(t.TempDir(), "missing"), false, time.Now()); len(checks) != 0 {
		t.Fatalf("checks = %+v, want none for a missing Codex home", checks)
	}
}

func TestDoctorCodexSQLiteWarnsOnMalformed(t *testing.T) {
	dir := t.TempDir()
	writeMalformedCodexSQLite(t, filepath.Join(dir, "thread_history_1.sqlite"))

	checks := codexSQLiteChecks(checkCodexSQLiteHome(context.Background(), dir, false, time.Now()))
	if len(checks) != 1 || checks[0].Level != doctorWarn || !strings.Contains(checks[0].Message, "malformed") || !strings.Contains(checks[0].Message, "ao doctor --fix") {
		t.Fatalf("checks = %+v, want one WARN malformed with the --fix hint", checks)
	}
}

func TestDoctorCodexSQLiteFixQuarantinesMalformed(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "thread_history_1.sqlite")
	writeMalformedCodexSQLite(t, path)
	now := time.Date(2026, 12, 21, 12, 0, 0, 0, time.UTC)

	checks := codexSQLiteChecks(checkCodexSQLiteHome(context.Background(), dir, true, now))
	if len(checks) != 1 || checks[0].Level != doctorWarn || !strings.Contains(checks[0].Message, "quarantined") {
		t.Fatalf("checks = %+v, want one WARN quarantined", checks)
	}
	if _, err := os.Stat(path); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("%s still exists after --fix", path)
	}
	if _, err := os.Stat(path + ".malformed-20261221"); err != nil {
		t.Fatalf("quarantined file missing: %v", err)
	}
	if checks := codexSQLiteChecks(checkCodexSQLiteHome(context.Background(), dir, false, now)); len(checks) != 0 {
		t.Fatalf("checks after --fix = %+v, want the quarantined database gone", checks)
	}
}

func TestQuarantineCodexSQLiteMovesCompanions(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "state_5.sqlite")
	for _, suffix := range []string{"", "-wal", "-shm", "-journal"} {
		if err := os.WriteFile(path+suffix, []byte(suffix), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	now := time.Date(2026, 12, 21, 12, 0, 0, 0, time.UTC)

	target, err := quarantineCodexSQLite(path, now)
	if err != nil {
		t.Fatal(err)
	}
	if want := path + ".malformed-20261221"; target != want {
		t.Fatalf("target = %q, want %q", target, want)
	}
	for _, suffix := range []string{"", "-wal", "-shm", "-journal"} {
		if _, err := os.Stat(path + suffix); !errors.Is(err, fs.ErrNotExist) {
			t.Fatalf("%s still exists", path+suffix)
		}
		if _, err := os.Stat(target + suffix); err != nil {
			t.Fatalf("companion %s missing: %v", suffix, err)
		}
	}
}

func TestDoctorCodexSQLiteFixKeepsHealthy(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "state_5.sqlite")
	writeCodexSQLite(t, path)

	checks := codexSQLiteChecks(checkCodexSQLiteHome(context.Background(), dir, true, time.Now()))
	if len(checks) != 1 || checks[0].Level != doctorPass {
		t.Fatalf("checks = %+v, want one PASS", checks)
	}
	if _, err := os.Stat(path); err != nil {
		t.Fatalf("healthy database was moved: %v", err)
	}
}

func TestDoctorCodexSQLiteLeavesNonDatabase(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "notes.sqlite")
	if err := os.WriteFile(path, []byte("not a database"), 0o600); err != nil {
		t.Fatal(err)
	}

	checks := codexSQLiteChecks(checkCodexSQLiteHome(context.Background(), dir, true, time.Now()))
	if len(checks) != 1 || checks[0].Level != doctorWarn || !strings.Contains(checks[0].Message, "not a SQLite database") {
		t.Fatalf("checks = %+v, want one WARN not-a-database", checks)
	}
	if _, err := os.Stat(path); err != nil {
		t.Fatalf("non-database file was moved: %v", err)
	}
}

func TestDoctorCodexSQLiteDirPrecedence(t *testing.T) {
	prevSystem := codexSystemConfig
	codexSystemConfig = filepath.Join(t.TempDir(), "config.toml")
	t.Cleanup(func() { codexSystemConfig = prevSystem })
	home := t.TempDir()
	envDir := t.TempDir()
	t.Setenv("CODEX_SQLITE_HOME", envDir)
	if got := codexSQLiteDir(home); got != envDir {
		t.Fatalf("codexSQLiteDir = %q, want CODEX_SQLITE_HOME %q", got, envDir)
	}
	configured := t.TempDir()
	if err := os.WriteFile(filepath.Join(home, "config.toml"), []byte(fmt.Sprintf("sqlite_home = %q\n", filepath.ToSlash(configured))), 0o600); err != nil {
		t.Fatal(err)
	}
	if got := codexSQLiteDir(home); got != filepath.Clean(configured) {
		t.Fatalf("codexSQLiteDir = %q, want config sqlite_home %q", got, configured)
	}
	systemDir := t.TempDir()
	if err := os.WriteFile(codexSystemConfig, []byte(fmt.Sprintf("sqlite_home = %q\n", filepath.ToSlash(systemDir))), 0o600); err != nil {
		t.Fatal(err)
	}
	if got := codexSQLiteDir(home); got != filepath.Clean(configured) {
		t.Fatalf("codexSQLiteDir = %q, want the user config %q over the system one", got, configured)
	}
	if err := os.Remove(filepath.Join(home, "config.toml")); err != nil {
		t.Fatal(err)
	}
	if got := codexSQLiteDir(home); got != systemDir {
		t.Fatalf("codexSQLiteDir = %q, want the system config %q", got, systemDir)
	}
	if err := os.Remove(codexSystemConfig); err != nil {
		t.Fatal(err)
	}
	if got := codexSQLiteDir(home); got != envDir {
		t.Fatalf("codexSQLiteDir = %q, want CODEX_SQLITE_HOME %q", got, envDir)
	}
	t.Setenv("CODEX_SQLITE_HOME", "")
	if got := codexSQLiteDir(home); got != home {
		t.Fatalf("codexSQLiteDir = %q, want the Codex home %q", got, home)
	}
}

func TestDoctorIncludesCodexSQLiteCheck(t *testing.T) {
	setConfigEnv(t)
	prevSystem := codexSystemConfig
	codexSystemConfig = filepath.Join(t.TempDir(), "config.toml")
	t.Cleanup(func() { codexSystemConfig = prevSystem })
	c := doctorContext(t, map[string]string{"git": "/bin/git"}, func(context.Context, string, ...string) ([]byte, error) {
		return []byte("git version 2.43.0\n"), nil
	})
	writeCodexSQLite(t, filepath.Join(os.Getenv("CODEX_HOME"), "state_5.sqlite"))

	check := findDoctorCheck(t, c.runDoctor(context.Background()), "codex-sqlite")
	if check.Level != doctorPass || !strings.Contains(check.Message, "healthy") {
		t.Fatalf("codex-sqlite check = %+v, want PASS healthy", check)
	}
}

func TestCodexSQLiteURIEscapesPath(t *testing.T) {
	uri := codexSQLiteURI(filepath.Join("tmp", "codex?backup", "state.sqlite"))
	if strings.Contains(uri, "?backup") || !strings.Contains(uri, "%3F") {
		t.Fatalf("URI = %q, want the ? escaped as part of the path", uri)
	}
	if !strings.HasPrefix(uri, "file:") || !strings.Contains(uri, "mode=ro") {
		t.Fatalf("URI = %q, want a read-only file URI", uri)
	}
}

func TestDoctorCodexSQLiteDoesNotWriteSource(t *testing.T) {
	src := filepath.Join(t.TempDir(), "src.sqlite")
	db, err := sql.Open("sqlite", src)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec("PRAGMA journal_mode=WAL"); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec("CREATE TABLE t (x); INSERT INTO t VALUES (1)"); err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	path := filepath.Join(dir, "state_5.sqlite")
	for _, suffix := range []string{"", "-wal"} {
		data, err := os.ReadFile(src + suffix)
		if err != nil {
			t.Fatalf("read %s: %v", suffix, err)
		}
		if err := os.WriteFile(path+suffix, data, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	before := map[string][]byte{}
	for _, suffix := range []string{"", "-wal"} {
		data, err := os.ReadFile(path + suffix)
		if err != nil {
			t.Fatal(err)
		}
		before[suffix] = data
	}

	state, detail := codexSQLiteState(context.Background(), path)
	if state != codexSQLiteHealthy {
		t.Fatalf("state = %v (%s), want healthy", state, detail)
	}
	// A read-only connection may create the transient -shm shared index, but
	// the database and its WAL must stay byte-for-byte unchanged.
	for _, suffix := range []string{"", "-wal"} {
		after, err := os.ReadFile(path + suffix)
		if err != nil {
			t.Fatal(err)
		}
		if !bytes.Equal(before[suffix], after) {
			t.Fatalf("%s changed during the check", suffix)
		}
	}
}

func TestQuarantineCodexSQLiteAvoidsCompanionCollision(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "state_5.sqlite")
	for _, suffix := range []string{"", "-wal"} {
		if err := os.WriteFile(path+suffix, []byte(suffix), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	earlier := path + ".malformed-20261221-wal"
	if err := os.WriteFile(earlier, []byte("earlier"), 0o600); err != nil {
		t.Fatal(err)
	}

	target, err := quarantineCodexSQLite(path, time.Date(2026, 12, 21, 12, 0, 0, 0, time.UTC))
	if err != nil {
		t.Fatal(err)
	}
	if want := path + ".malformed-20261221-2"; target != want {
		t.Fatalf("target = %q, want %q", target, want)
	}
	if data, err := os.ReadFile(earlier); err != nil || string(data) != "earlier" {
		t.Fatalf("the earlier companion was overwritten: %q %v", data, err)
	}
}

func TestQuarantineCodexSQLiteSkipsReservedTarget(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "state_5.sqlite")
	if err := os.WriteFile(path, []byte("database"), 0o600); err != nil {
		t.Fatal(err)
	}
	reserved := path + ".malformed-20261221"
	if err := os.WriteFile(reserved, []byte("reserved"), 0o600); err != nil {
		t.Fatal(err)
	}

	target, err := quarantineCodexSQLite(path, time.Date(2026, 12, 21, 12, 0, 0, 0, time.UTC))
	if err != nil {
		t.Fatal(err)
	}
	if want := path + ".malformed-20261221-2"; target != want {
		t.Fatalf("target = %q, want %q", target, want)
	}
	if data, err := os.ReadFile(reserved); err != nil || string(data) != "reserved" {
		t.Fatalf("the reserved target was overwritten: %q %v", data, err)
	}
}

func TestDoctorCodexSQLiteRelativeHome(t *testing.T) {
	dir := t.TempDir()
	writeCodexSQLite(t, filepath.Join(dir, "state_5.sqlite"))
	t.Chdir(dir)

	checks := codexSQLiteChecks(checkCodexSQLiteHome(context.Background(), ".", false, time.Now()))
	if len(checks) != 1 || checks[0].Level != doctorPass || !strings.Contains(checks[0].Message, "healthy") {
		t.Fatalf("checks = %+v, want one PASS healthy for the relative home", checks)
	}
}
