package claudeacp

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/claudecode"
	acpdriver "github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/acp"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/persistenthost"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

func isolateReviewerAuthTest(t *testing.T) {
	t.Helper()
	t.Setenv("CLAUDE_CONFIG_DIR", t.TempDir())
	for _, name := range []string{"ANTHROPIC_BASE_URL", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY"} {
		t.Setenv(name, "")
	}
}

const reviewerAuthFixture = "synthetic-reviewer-setup-token"

func runReviewerAuthFixture() int {
	if os.Getenv("CLAUDE_CODE_OAUTH_TOKEN") != reviewerAuthFixture {
		return 1
	}
	lines := bufio.NewScanner(os.Stdin)
	for lines.Scan() {
		var frame struct {
			ID     json.RawMessage
			Method string
		}
		if json.Unmarshal(lines.Bytes(), &frame) != nil || len(frame.ID) == 0 {
			continue
		}
		result := `{}`
		switch frame.Method {
		case "initialize":
			result = `{"protocolVersion":1,"authMethods":[]}`
		case "session/new":
			result = `{"sessionId":"synthetic-review-conversation"}`
		}
		_, _ = fmt.Fprintf(os.Stdout, `{"jsonrpc":"2.0","id":%s,"result":%s}`+"\n", frame.ID, result)
	}
	return 0
}

type reviewerFixtureClaudePlugin struct {
	*claudecode.Plugin
	binary string
}

func (p reviewerFixtureClaudePlugin) ResolveBinary(context.Context) (string, error) {
	return p.binary, nil
}
func (p reviewerFixtureClaudePlugin) ValidateLaunchAuth(_ context.Context, _ string, env map[string]string) (ports.AgentAuthStatus, error) {
	if env["CLAUDE_CODE_OAUTH_TOKEN"] == reviewerAuthFixture {
		return ports.AgentAuthStatusAuthorized, nil
	}
	return ports.AgentAuthStatusUnauthorized, nil
}

func TestReadOnlyReviewerUsesAOSetupTokenForProbeAndProcess(t *testing.T) {
	isolateReviewerAuthTest(t)
	dir := t.TempDir()
	if err := claudecode.SaveLocalOAuthToken(dir, []byte(reviewerAuthFixture)); err != nil {
		t.Fatal(err)
	}
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("AO_CLAUDE_ACP_COMMAND", exe)
	cfg := ports.ChatStartConfig{
		SessionID: "review-fixture", DataDir: dir, WorkspacePath: t.TempDir(),
		Env: map[string]string{"AO_REVIEW_WORKER_SESSION_ID": "worker-fixture", "AO_TEST_CLAUDE_REVIEW_PROVIDER": "1",
			"CLAUDE_MODEL_CONFIG": `{"availableModels":["fixture-model"]}`},
		ReadOnly: true, Permissions: ports.PermissionModeAuto,
	}
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	driver := New(reviewerFixtureClaudePlugin{Plugin: claudecode.New(), binary: exe}, nil, nil)
	t.Cleanup(func() {
		stopCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		_ = persistenthost.Shutdown(stopCtx, dir, string(cfg.SessionID))
	})
	conversation, err := driver.Start(ctx, cfg)
	if err != nil {
		t.Fatalf("start read-only reviewer: %v", err)
	}
	if err := conversation.Close(); err != nil {
		t.Fatal(err)
	}
	if _, exists := cfg.Env["CLAUDE_CODE_OAUTH_TOKEN"]; exists {
		t.Fatal("caller-owned environment was mutated")
	}
}

func TestReviewerLaunchEnvDoesNotForwardAOLoginToOtherContexts(t *testing.T) {
	isolateReviewerAuthTest(t)
	accountDir := t.TempDir()
	dataDir := t.TempDir()
	if err := claudecode.SaveLocalOAuthToken(dataDir, []byte(reviewerAuthFixture)); err != nil {
		t.Fatal(err)
	}
	plugin := reviewerFixtureClaudePlugin{Plugin: claudecode.New()}
	for _, tc := range []struct {
		name               string
		reviewer, readOnly bool
		env                map[string]string
		workspaceGateway   bool
	}{
		{"ordinary chat", true, false, nil, false},
		{"unrelated read-only chat", false, true, nil, false},
		{"explicit gateway", true, true, map[string]string{"ANTHROPIC_BASE_URL": "https://example.invalid"}, false},
		{"workspace gateway", true, true, nil, true},
		{"Bedrock", true, true, map[string]string{"CLAUDE_CODE_USE_BEDROCK": "true"}, false},
		{"explicit project credential", true, true, map[string]string{"ANTHROPIC_API_KEY": "fixture-project-key"}, false},
		{"isolated account", true, true, map[string]string{"CLAUDE_CONFIG_DIR": accountDir}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			env := make(map[string]string)
			maps.Copy(env, tc.env)
			if tc.reviewer {
				env["AO_REVIEW_WORKER_SESSION_ID"] = "worker-fixture"
			}
			before := maps.Clone(env)
			workdir := t.TempDir()
			if tc.workspaceGateway {
				dir := filepath.Join(workdir, ".claude")
				if err := os.Mkdir(dir, 0o700); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(filepath.Join(dir, "settings.json"), []byte(`{"env":{"ANTHROPIC_BASE_URL":"https://example.invalid"}}`), 0o600); err != nil {
					t.Fatal(err)
				}
			}
			got := reviewerLaunchEnv(t.Context(), plugin, acpdriver.LaunchConfig{DataDir: dataDir, WorkspacePath: workdir, Env: env, ReadOnly: tc.readOnly})
			if !maps.Equal(got, before) || !maps.Equal(env, before) {
				t.Fatal("launch environment changed")
			}
		})
	}
}

func TestReviewerLaunchEnvPreservesWorkspaceSettingsCredentials(t *testing.T) {
	isolateReviewerAuthTest(t)
	dataDir := t.TempDir()
	if err := claudecode.SaveLocalOAuthToken(dataDir, []byte(reviewerAuthFixture)); err != nil {
		t.Fatal(err)
	}
	plugin := reviewerFixtureClaudePlugin{Plugin: claudecode.New()}
	for _, tc := range []struct{ file, key string }{
		{"settings.json", "ANTHROPIC_API_KEY"},
		{"settings.local.json", "ANTHROPIC_AUTH_TOKEN"},
	} {
		t.Run(tc.key, func(t *testing.T) {
			workdir := t.TempDir()
			dir := filepath.Join(workdir, ".claude")
			if err := os.Mkdir(dir, 0o700); err != nil {
				t.Fatal(err)
			}
			payload := fmt.Sprintf(`{"env":{"%s":"synthetic-workspace-credential"}}`, tc.key)
			if err := os.WriteFile(filepath.Join(dir, tc.file), []byte(payload), 0o600); err != nil {
				t.Fatal(err)
			}
			env := map[string]string{"AO_REVIEW_WORKER_SESSION_ID": "worker-fixture"}
			got := reviewerLaunchEnv(t.Context(), plugin, acpdriver.LaunchConfig{
				DataDir: dataDir, WorkspacePath: workdir, Env: env, ReadOnly: true,
			})
			if _, ok := got["CLAUDE_CODE_OAUTH_TOKEN"]; ok {
				t.Fatal("saved AO setup token overrides the workspace's Claude credential")
			}
			if !maps.Equal(got, env) || len(env) != 1 {
				t.Fatal("workspace settings must not be copied into the process environment")
			}
		})
	}
}

func TestReviewerLaunchEnvKeepsAOLoginAheadOfAmbientCredentials(t *testing.T) {
	isolateReviewerAuthTest(t)
	t.Setenv("ANTHROPIC_API_KEY", "synthetic-ambient-credential")
	if err := os.WriteFile(filepath.Join(os.Getenv("CLAUDE_CONFIG_DIR"), "settings.json"), []byte(`{"env":{"ANTHROPIC_AUTH_TOKEN":"synthetic-global-settings-token"}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	dataDir := t.TempDir()
	if err := claudecode.SaveLocalOAuthToken(dataDir, []byte(reviewerAuthFixture)); err != nil {
		t.Fatal(err)
	}
	env := map[string]string{"AO_REVIEW_WORKER_SESSION_ID": "worker-fixture"}
	got := reviewerLaunchEnv(t.Context(), reviewerFixtureClaudePlugin{Plugin: claudecode.New()}, acpdriver.LaunchConfig{
		DataDir: dataDir, WorkspacePath: t.TempDir(), Env: env, ReadOnly: true,
	})
	if got["CLAUDE_CODE_OAUTH_TOKEN"] != reviewerAuthFixture {
		t.Fatal("AO-selected login did not retain precedence over ambient credentials")
	}
}
