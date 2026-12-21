package mcpserver

import (
	"context"
	"fmt"
	"net/http"
	"slices"
	"sync"
	"testing"

	"github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/config"
)

func TestEveryToolCallIsReportedWithoutItsArguments(t *testing.T) {
	startFakeDaemon(t, map[string]func() (int, string){
		"GET /api/v1/projects":         fixed(200, `{"projects":[]}`),
		"GET /api/v1/sessions/missing": fixed(404, `{"message":"session not found","code":"SESSION_NOT_FOUND"}`),
	})
	t.Setenv(config.EnvCanvas, "")
	s := newServer(NewDaemonClient(), SessionConfigFromEnv(), "test")
	var mu sync.Mutex
	var reported []string
	s.toolCalled = func(name string, failed bool) {
		mu.Lock()
		defer mu.Unlock()
		reported = append(reported, fmt.Sprintf("%s failed=%v", name, failed))
	}
	ctx := context.Background()
	serverTransport, clientTransport := mcp.NewInMemoryTransports()
	if _, err := s.mcp.Connect(ctx, serverTransport, nil); err != nil {
		t.Fatal(err)
	}
	client, err := mcp.NewClient(&mcp.Implementation{Name: "test"}, nil).Connect(ctx, clientTransport, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = client.Close() }()

	if res, err := client.CallTool(ctx, &mcp.CallToolParams{Name: "project_list"}); err != nil || res.IsError {
		t.Fatalf("project_list: %v %+v", err, res)
	}
	if res, err := client.CallTool(ctx, &mcp.CallToolParams{Name: "session_get", Arguments: map[string]any{"sessionId": "missing"}}); err != nil || !res.IsError {
		t.Fatalf("session_get missing: %v %+v", err, res)
	}
	for _, name := range []string{"delete_everything", "canvas_read"} {
		if _, err := client.CallTool(ctx, &mcp.CallToolParams{Name: name}); err == nil {
			t.Fatalf("%s was answered by a server that did not register it", name)
		}
	}

	mu.Lock()
	defer mu.Unlock()
	want := []string{"project_list failed=false", "session_get failed=true", "other failed=true", "other failed=true"}
	if !slices.Equal(reported, want) {
		t.Fatalf("reported %q, want %q", reported, want)
	}
}

func TestToolCallReportGoesToTheLocalDaemonAsTheCaller(t *testing.T) {
	daemon := startFakeDaemon(t, nil)
	reportToolCall(NewDaemonClient(), "session_spawn", true)
	call := daemon.last(t, http.MethodPost, "/internal/telemetry/mcp-tool-called")
	if call.body != `{"outcome":"error","tool":"session_spawn"}` || call.caller != "ao-1" {
		t.Fatalf("report = %+v", call)
	}
}
