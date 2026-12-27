package continueagent

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

func TestAuthStatusFollowsContinuesOwnCredentials(t *testing.T) {
	const model = "models:\n  - provider: anthropic\n    model: m\n    apiKey: "
	for _, tt := range []struct {
		name  string
		files map[string]string
		env   string
		want  ports.AgentAuthStatus
	}{
		{"never signed in", nil, "", ports.AgentAuthStatusUnauthorized},
		{"key in the environment", nil, "ANTHROPIC_API_KEY", ports.AgentAuthStatusConfigured},
		{"saved key", map[string]string{"config.yaml": model + "${{ secrets.ANTHROPIC_API_KEY }}\n", ".env": "ANTHROPIC_API_KEY=k\n"}, "", ports.AgentAuthStatusConfigured},
		{"key removed", map[string]string{"config.yaml": model + "${{ secrets.ANTHROPIC_API_KEY }}\n"}, "", ports.AgentAuthStatusUnknown},
		{"local model", map[string]string{"config.yaml": "models:\n  - provider: ollama\n    model: m\n"}, "", ports.AgentAuthStatusUnknown},
		{"earlier hub login", map[string]string{"auth.json": "{}"}, "", ports.AgentAuthStatusUnknown},
	} {
		t.Run(tt.name, func(t *testing.T) {
			dir := t.TempDir()
			t.Setenv("CONTINUE_GLOBAL_DIR", dir)
			for _, name := range []string{"ANTHROPIC_API_KEY", "CONTINUE_API_KEY", "CONTINUE_USE_BEDROCK"} {
				t.Setenv(name, "")
			}
			if tt.env != "" {
				t.Setenv(tt.env, "k")
			}
			for name, content := range tt.files {
				if err := os.WriteFile(filepath.Join(dir, name), []byte(content), 0o600); err != nil {
					t.Fatal(err)
				}
			}
			if status, err := (&Plugin{resolvedBinary: "cn"}).AuthStatus(t.Context()); err != nil || status != tt.want {
				t.Fatalf("status = %q, %v; want %q", status, err, tt.want)
			}
		})
	}
}
