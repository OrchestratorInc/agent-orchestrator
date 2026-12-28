package hermes

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"

	aoprocess "github.com/aoagents/agent-orchestrator/backend/internal/process"
)

func TestGatewayStandIn(t *testing.T) {
	if os.Getenv("HERMES_TEST_GATEWAY") == "" {
		t.Skip("helper process")
	}
	time.Sleep(time.Minute)
}

func TestReplaceStaleGateway(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("another process's environment is not readable on Windows")
	}
	for _, name := range append([]string{"CLAUDE_CONFIG_DIR", "CODEX_HOME"}, gatewayCredentialEnv...) {
		t.Setenv(name, "")
	}
	const session = "AO_SESSION_ID=ao-1"
	for _, tt := range []struct {
		name        string
		gatewayEnv  []string
		launchKey   string
		account     string
		dotenv      string
		files       map[string]string
		config      string
		stopRefused bool
		wantStopped bool
		wantErr     bool
	}{
		{name: "changed key", gatewayEnv: []string{session, "ANTHROPIC_API_KEY=old"}, launchKey: "new", wantStopped: true},
		{name: "removed key", gatewayEnv: []string{session, "ANTHROPIC_API_KEY=old"}, wantStopped: true},
		{name: "changed key of a provider plugin", gatewayEnv: []string{session, "FIREWORKS_API_KEY=old"}, wantStopped: true},
		{name: "gateway started by model discovery", gatewayEnv: []string{"AO_DATA_DIR=/data", "ANTHROPIC_API_KEY=old"}, launchKey: "new", wantStopped: true},
		{name: "same key", gatewayEnv: []string{session, "ANTHROPIC_API_KEY=old"}, launchKey: "old"},
		{name: "busy gateway is not interrupted", gatewayEnv: []string{session, "ANTHROPIC_API_KEY=old"}, launchKey: "new", stopRefused: true, wantErr: true},
		{name: "idle gateway of another Claude account", gatewayEnv: []string{session, "CLAUDE_CONFIG_DIR=/a", "ANTHROPIC_API_KEY=old"}, launchKey: "new", account: "/b", wantStopped: true},
		{name: "busy gateway of another Claude account", gatewayEnv: []string{session, "CLAUDE_CONFIG_DIR=/a", "ANTHROPIC_API_KEY=old"}, launchKey: "new", account: "/b", stopRefused: true},
		{name: "busy gateway of another Claude account with a removed key", gatewayEnv: []string{session, "CLAUDE_CONFIG_DIR=/a", "FIREWORKS_API_KEY=old"}, account: "/b", stopRefused: true, wantErr: true},
		{name: "gateway the user started", gatewayEnv: []string{"ANTHROPIC_API_KEY=old"}, launchKey: "new"},
		{name: "key from Hermes's own .env", gatewayEnv: []string{session, "ANTHROPIC_API_KEY=old"}, dotenv: "ANTHROPIC_API_KEY=old\n"},
		{name: "changed key that Hermes's own .env refers to", gatewayEnv: []string{session, "ANTHROPIC_API_KEY=old"}, launchKey: "new", dotenv: "ANTHROPIC_API_KEY=${ANTHROPIC_API_KEY}\n", wantStopped: true},
		{name: "same key that Hermes's own .env refers to", gatewayEnv: []string{session, "ANTHROPIC_API_KEY=old"}, launchKey: "old", dotenv: "ANTHROPIC_API_KEY=${ANTHROPIC_API_KEY}\n"},
		{name: "key from Hermes's project .env", gatewayEnv: []string{session, "ANTHROPIC_API_KEY=old"}, dotenv: "OTHER=1\n", files: map[string]string{"hermes-agent/.env": "ANTHROPIC_API_KEY=old\n"}},
		{name: "changed key beside Hermes's project .env", gatewayEnv: []string{session, "ANTHROPIC_API_KEY=old"}, launchKey: "new", dotenv: "OTHER=1\n", files: map[string]string{"hermes-agent/.env": "ANTHROPIC_API_KEY=old\n"}, wantStopped: true},
		{name: "key from Hermes's .op.env", gatewayEnv: []string{session, "ANTHROPIC_API_KEY=old"}, files: map[string]string{".op.env": "ANTHROPIC_API_KEY=old\n"}},
		{name: "key from a Hermes secret source", gatewayEnv: []string{session, "ANTHROPIC_API_KEY=old"}, config: "secrets:\n  command:\n    enabled: true\n    override_existing: false\n"},
		{name: "changed key beside a Hermes secret source", gatewayEnv: []string{session, "ANTHROPIC_API_KEY=old"}, launchKey: "new", config: "secrets:\n  command:\n    enabled: true\n    override_existing: false\n", wantStopped: true},
		{name: "secret source that replaces keys", gatewayEnv: []string{session, "ANTHROPIC_API_KEY=old"}, launchKey: "new", config: "secrets:\n  command:\n    enabled: true\n    override_existing: true\n"},
		{name: "removed key with secret sources off", gatewayEnv: []string{session, "ANTHROPIC_API_KEY=old"}, config: "secrets:\n  command:\n    enabled: false\n", wantStopped: true},
	} {
		t.Run(tt.name, func(t *testing.T) {
			home := t.TempDir()
			gateway := exec.Command(os.Args[0], "-test.run=^TestGatewayStandIn$", "--", "gateway", "run", "--idle-exit")
			gateway.Env = append([]string{"HERMES_TEST_GATEWAY=1"}, tt.gatewayEnv...)
			if err := gateway.Start(); err != nil {
				t.Fatal(err)
			}
			exited := make(chan struct{})
			go func() { _ = gateway.Wait(); close(exited) }()
			t.Cleanup(func() { _ = gateway.Process.Kill(); <-exited })
			// Start can return before the new process's arguments are readable.
			for deadline := time.Now().Add(10 * time.Second); ; time.Sleep(time.Millisecond) {
				if args, _, _ := aoprocess.Inspect(gateway.Process.Pid); slices.Contains(args, "gateway") {
					break
				}
				if time.Now().After(deadline) {
					t.Fatal("the stand-in gateway did not start")
				}
			}
			pidFile := filepath.Join(home, "gateway.pid")
			writeFile(t, pidFile, fmt.Sprintf(`{"pid": %d}`, gateway.Process.Pid), 0o600)
			if tt.dotenv != "" {
				writeFile(t, filepath.Join(home, ".env"), tt.dotenv, 0o600)
			}
			for name, content := range tt.files {
				if err := os.MkdirAll(filepath.Dir(filepath.Join(home, name)), 0o700); err != nil {
					t.Fatal(err)
				}
				writeFile(t, filepath.Join(home, name), content, 0o600)
			}
			if tt.config != "" {
				writeFile(t, filepath.Join(home, "config.yaml"), tt.config, 0o600)
			}
			stop := fmt.Sprintf("#!/bin/sh\n[ \"$1 $2\" = 'gateway stop' ] && kill %d && rm '%s'\n", gateway.Process.Pid, pidFile)
			if tt.stopRefused {
				stop = "#!/bin/sh\necho 'turn still running'\nexit 1\n"
			}
			binary := filepath.Join(t.TempDir(), "hermes")
			writeFile(t, binary, stop, 0o700)

			err := ReplaceStaleGateway(t.Context(), binary, map[string]string{"HERMES_HOME": home, "ANTHROPIC_API_KEY": tt.launchKey, "CLAUDE_CONFIG_DIR": tt.account})
			if (err != nil) != tt.wantErr || (err != nil && !strings.Contains(err.Error(), "exit status 1: turn still running")) {
				t.Fatalf("err = %v, want error %v", err, tt.wantErr)
			}
			_, statErr := os.Stat(pidFile)
			if stopped := os.IsNotExist(statErr); stopped != tt.wantStopped {
				t.Fatalf("stopped = %v, want %v", stopped, tt.wantStopped)
			}
		})
	}
}

func writeFile(t *testing.T, path, content string, mode os.FileMode) {
	t.Helper()
	if err := os.WriteFile(path, []byte(content), mode); err != nil {
		t.Fatal(err)
	}
}
