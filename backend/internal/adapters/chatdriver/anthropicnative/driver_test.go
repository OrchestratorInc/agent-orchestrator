package anthropicnative

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/harnessendpoint"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

func TestMain(m *testing.M) {
	if slices.Equal(os.Args[1:], []string{"mcp"}) {
		if len(os.Environ()) != 3 || os.Getenv("AO_SESSION_ID") != "session" || os.Getenv("AO_DATA_DIR") == "" || os.Getenv("AO_RUN_FILE") == "" {
			os.Exit(2)
		}
		server := mcp.NewServer(&mcp.Implementation{Name: "ao", Version: "test"}, nil)
		mcp.AddTool(server, &mcp.Tool{Name: "session_wait"}, func(context.Context, *mcp.CallToolRequest, struct{}) (*mcp.CallToolResult, any, error) {
			return &mcp.CallToolResult{Content: []mcp.Content{&mcp.TextContent{Text: "ready"}}}, nil, nil
		})
		if err := server.Run(context.Background(), &mcp.StdioTransport{}); err != nil {
			os.Exit(3)
		}
		return
	}
	os.Exit(m.Run())
}

func TestNativeSavedRouterOrigin(t *testing.T) {
	const origin = "http://127.0.0.1:20296"
	const harness = "anthropic-native"
	store := harnessendpoint.ForDataDir(t.TempDir())
	for _, invalid := range []string{"https://example.org", origin + "/proxy", "https://api.anthropic.com"} {
		if _, err := store.Save(harness, harnessendpoint.Input{BaseURL: invalid, APIKey: "fixture"}, time.Now()); err == nil {
			t.Fatal("accepted a non-router endpoint")
		}
	}
	if _, err := store.Save(harness, harnessendpoint.Input{BaseURL: origin, APIKey: "fixture"}, time.Now()); err != nil {
		t.Fatal(err)
	}
	env, err := store.ProjectEnv(harness, nil, false)
	if err != nil {
		t.Fatal(err)
	}
	client, key, err := sessionClient(env)
	if err != nil || client.Gateway != origin || key != "fixture" {
		t.Fatal("did not select the saved router and its credential")
	}
	env["ANTHROPIC_BASE_URL"] = "http://127.0.0.1:20297"
	if _, _, err := sessionClient(env); !errors.Is(err, ports.ErrChatAuthRequired) {
		t.Fatal("accepted another port with the saved credential")
	}
	if _, err := store.ProjectEnv(harness, map[string]string{"NINEROUTER_BASE_URL": env["ANTHROPIC_BASE_URL"]}, false); !errors.Is(err, harnessendpoint.ErrIncompleteOverride) {
		t.Fatal("project rebound the saved router credential")
	}
}

func TestDriverOriginAndPolicy(t *testing.T) {
	d := New()
	v := d.(ports.ChatEnvironmentValidator)
	t.Setenv("ANTHROPIC_API_KEY", "ambient")
	for _, env := range []map[string]string{nil, {"ANTHROPIC_BASE_URL": "http://127.0.0.1:1234", "ANTHROPIC_API_KEY": "wrong-origin"}, {"ANTHROPIC_BASE_URL": "https://remote.invalid", "NINEROUTER_API_KEY": "router"}, {"NINEROUTER_API_KEY": "router"}, {"CLAUDE_CODE_OAUTH_TOKEN": "not-api"}, {"ANTHROPIC_API_KEY": "key", "CLAUDE_CODE_USE_BEDROCK": "1"}} {
		if err := v.ValidateEnvironment(t.Context(), env); err == nil {
			t.Fatal("accepted unsupported credential or origin")
		}
	}
	if err := v.ValidateEnvironment(t.Context(), map[string]string{"ANTHROPIC_API_KEY": "valid-fixture"}); err != nil {
		t.Fatal(err)
	}
	if _, err := d.Start(t.Context(), ports.ChatStartConfig{Permissions: "unrecognized"}); !errors.Is(err, ports.ErrChatPermissionModeUnsupported) {
		t.Fatalf("invalid policy: %v", err)
	}
	if _, err := d.Resume(t.Context(), ports.ChatResumeConfig{SessionID: "session", ProviderConversationID: "historical-id", FreshIfMissing: true}); !errors.Is(err, ports.ErrChatResumeFailed) {
		t.Fatal(err)
	}
}

func TestDriverSessionScopeAndResume(t *testing.T) {
	if _, err := New().Probe(t.Context()); err != nil {
		t.Skip(err)
	}
	const model = "cc/exact(high)"
	gateway := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v1/models/info" && r.URL.Query().Get("id") == "other" {
			http.NotFound(w, r)
			return
		}
		if r.URL.Path != "/v1/models" || r.Header.Get("Authorization") != "Bearer router-fixture" {
			t.Error("wrong credential or request path")
			http.Error(w, "denied", 403)
			return
		}
		fmt.Fprint(w, `{"data":[{"id":"cc/exact(high)","capabilities":{"async_tools":{"supported":true}}}]}`)
	}))
	defer gateway.Close()
	dir := t.TempDir()
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	scope := map[string]string{"AO_SESSION_ID": "session", "AO_RUN_FILE": filepath.Join(dir, "running.json"), "AO_DATA_DIR": dir}
	env := maps.Clone(scope)
	env["ANTHROPIC_BASE_URL"] = gateway.URL
	env["NINEROUTER_BASE_URL"] = gateway.URL
	env["NINEROUTER_API_KEY"] = "router-fixture"
	t.Setenv("ANTHROPIC_API_KEY", "ambient-fixture")
	server := ports.ChatMCPServerConfig{Name: "ao", Type: "stdio", Command: exe, Args: []string{"mcp"}, Env: scope}
	cfg := ports.ChatStartConfig{SessionID: "session", DataDir: dir, Model: model, Env: env, ProviderScopeID: "branch", MCPServers: []ports.ChatMCPServerConfig{server}}
	d := New()
	for _, bad := range []ports.ChatMCPServerConfig{{Name: "ao", Type: "stdio", Command: "/tmp/ao", Args: server.Args, Env: scope}, {Name: "ao", Type: "stdio", Command: exe, Args: server.Args, Env: map[string]string{"AO_SESSION_ID": "other"}}, {Name: "ao", Type: "stdio", Command: exe, Args: []string{"mcp", "extra"}, Env: scope}} {
		c := cfg
		c.MCPServers = []ports.ChatMCPServerConfig{bad}
		if _, err := d.Start(t.Context(), c); err == nil {
			t.Fatal("accepted unsafe MCP configuration")
		}
	}
	changed := cfg
	changed.Model = "other"
	if _, err := d.Start(t.Context(), changed); err == nil {
		t.Fatal("accepted unknown model")
	}
	cfg.Env = scope
	cfg.PrepareEnv = func(context.Context) (map[string]string, error) { return env, nil }
	conv, err := d.Start(t.Context(), cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = conv.Close() })
	c := conv.(*conversation)
	if len(c.tools) != 1 || c.tools[0].Name != "session_wait" {
		t.Fatal("unexpected native tools")
	}
	result, err := c.tools[0].Execute(t.Context(), ToolCall{Name: "session_wait", Input: json.RawMessage(`{}`)})
	if err != nil || result != "ready" {
		t.Fatalf("scoped wait: %q, %v", result, err)
	}
	id := conv.ProviderConversationID()
	resume := ports.ChatResumeConfig{SessionID: cfg.SessionID, ProviderScopeID: cfg.ProviderScopeID, DataDir: dir, Env: env, Model: model, ProviderConversationID: id, MCPServers: cfg.MCPServers}
	history := []Message{{Role: "user", Content: []json.RawMessage{json.RawMessage(`{"type":"text","text":"test"}`)}}}
	origin := gateway.URL + "/v1/messages"
	if err := SaveCheckpoint(t.Context(), dir, id, origin, model, history); err != nil {
		t.Fatal(err)
	}
	if err := conv.Close(); err != nil {
		t.Fatal(err)
	}
	if _, err = d.Resume(t.Context(), resume); !errors.Is(err, ports.ErrChatResumeFailed) {
		t.Fatalf("unfinished history: %v", err)
	}
	history = append(history, Message{Role: "assistant", Content: []json.RawMessage{json.RawMessage(`{"type":"text","text":"done"}`)}})
	if err := SaveCheckpoint(t.Context(), dir, id, origin, model, history); err != nil {
		t.Fatal(err)
	}
	wrong := resume
	wrong.ProviderScopeID = "other"
	if _, err := d.Resume(t.Context(), wrong); !errors.Is(err, ports.ErrChatResumeFailed) {
		t.Fatal("accepted foreign scope")
	}
	wrong = resume
	wrong.ReconnectOnly = true
	if _, err := d.Resume(t.Context(), wrong); err == nil {
		t.Fatal("started a provider during reconnect")
	}
	resumed, err := d.Resume(t.Context(), resume)
	if err != nil {
		t.Fatal(err)
	}
	defer resumed.Close()
	if resumed.ProviderConversationID() != id {
		t.Fatal("resumed a different conversation")
	}
	if _, err = d.Resume(t.Context(), resume); !errors.Is(err, ports.ErrSessionOpenElsewhere) {
		t.Fatalf("duplicate writer: %v", err)
	}
}
