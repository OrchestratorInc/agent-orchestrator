package agentlaunch

import (
	"os"
	"path/filepath"
	"runtime"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/pkg/errid"
)

func TestOperationsAttachTheirErrorID(t *testing.T) {
	requireID := func(name string, err error, want errid.ID) {
		t.Helper()
		if got, ok := errid.Of(err); !ok || got != want {
			t.Errorf("%s: error %v has ID %q, want %s", name, err, got, want)
		}
	}

	_, err := ReadAndRemove(filepath.Join(t.TempDir(), "missing.json"))
	requireID("missing spec", err, errid.AgentlaunchLaunchSpecReadNotFound)

	bad := filepath.Join(t.TempDir(), "spec.json")
	if err := os.WriteFile(bad, []byte(`{"argv":[]}`), 0o600); err != nil {
		t.Fatal(err)
	}
	_, err = ReadAndRemove(bad)
	requireID("spec without argv", err, errid.AgentlaunchLaunchSpecReadSpecInvalid)

	corrupt := filepath.Join(t.TempDir(), "spec.json")
	if err := os.WriteFile(corrupt, []byte(`{"argv":`), 0o600); err != nil {
		t.Fatal(err)
	}
	_, err = ReadAndRemove(corrupt)
	requireID("truncated spec", err, errid.AgentlaunchLaunchSpecReadSpecInvalid)

	// A daemon run from a binary with another name cannot pin a bare ao.
	_, err = PinnedPATH(func() (string, error) { return os.Args[0], nil }, os.Getenv, nil, t.TempDir())
	requireID("not named ao", err, errid.AgentlaunchPinnedPathResolveExecutableNotAo)

	if runtime.GOOS != "windows" {
		_, err = LoginShellEnv("/usr/bin", os.Getenv, nil, "relative")
		requireID("relative login-shell dir", err, errid.AgentlaunchLoginShellEnvBuild)
	}

	// Redaction keeps the operation's ID.
	_, err = ReadAndRemove(filepath.Join(t.TempDir(), "missing-sk-secret.json"))
	requireID("redacted", RedactError(err, map[string]string{"KEY": "sk-secret"}), errid.AgentlaunchLaunchSpecReadNotFound)
}
