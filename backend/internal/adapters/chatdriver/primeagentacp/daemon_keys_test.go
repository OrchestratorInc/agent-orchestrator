package primeagentacp

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/primeagent"
	acpdriver "github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/acp"
)

// Reopening a chat reaches only this binding, not PreLaunch, and can start the
// daemon. Without a record, a key removed later would keep working.
func TestLaunchRecordsTheKeysItsDaemonMayHold(t *testing.T) {
	cfg := acpdriver.LaunchConfig{DataDir: t.TempDir(), ReconnectOnly: true, Env: map[string]string{"ANTHROPIC_API_KEY": "test-key"}}
	record := filepath.Join(cfg.DataDir, "agent-runtime", "prime-agent", "ao-daemon-keys")
	if _, _, err := launch(primeagent.New())(t.Context(), cfg); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(record); !os.IsNotExist(err) {
		t.Fatalf("a reconnect starts no daemon, but the record exists (err = %v)", err)
	}
	cfg.ReconnectOnly = false
	if _, _, err := launch(primeagent.New())(t.Context(), cfg); err != nil {
		t.Fatal(err)
	}
	if got, err := os.ReadFile(record); err != nil || len(got) == 0 || strings.Contains(string(got), "test-key") {
		t.Fatalf("record = %q, %v; want a digest that does not contain the key", got, err)
	}
}
