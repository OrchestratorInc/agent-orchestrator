package sessionmanager

import (
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/harnessendpoint"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/pkg/errid"
)

// Each way the agent's custom endpoint stops a Chat preflight is named, from a
// real endpoint record.
func TestChatPreflightEnvNamesTheEndpointFact(t *testing.T) {
	saved := func(t *testing.T, content string) string {
		t.Helper()
		dataDir := t.TempDir()
		store := harnessendpoint.ForDataDir(dataDir)
		if _, err := store.Save("claude-code", harnessendpoint.Input{BaseURL: "https://gateway.example", APIKey: "k"}, time.Now()); err != nil {
			t.Fatal(err)
		}
		if content != "" {
			files, _ := filepath.Glob(filepath.Join(dataDir, "harness-endpoints", "*", "*"))
			if len(files) != 1 {
				t.Fatalf("endpoint files = %v", files)
			}
			if err := os.WriteFile(files[0], []byte(content), 0o600); err != nil {
				t.Fatal(err)
			}
		}
		return dataDir
	}
	for name, tc := range map[string]struct {
		content    string
		projectEnv map[string]string
		want       errid.ID
	}{
		"override without key": {"", map[string]string{"ANTHROPIC_BASE_URL": "https://other.example"},
			errid.SessionManagerChatPreflightEnvEndpointOverrideIncomplete},
		"key over plain HTTP": {`{"baseUrl":"http://gateway.example","apiKey":"k"}`, nil,
			errid.SessionManagerChatPreflightEnvEndpointCleartextKey},
		"unreadable record": {`{not json`, nil, errid.SessionManagerChatPreflightEnvEndpointUnreadable},
	} {
		t.Run(name, func(t *testing.T) {
			m, _, _, _ := newManager()
			m.dataDir = saved(t, tc.content)
			_, err := m.chatPreflightEnv(ports.SpawnConfig{ProjectID: "mer", Harness: domain.HarnessClaudeCode}, tc.projectEnv)
			if got, ok := errid.Of(atPlace(errid.SessionManagerChatPreflightEnvCauses, err)); !ok || got != tc.want {
				t.Fatalf("%s: error %v has ID %q, want %s", name, err, got, tc.want)
			}
		})
	}
}
