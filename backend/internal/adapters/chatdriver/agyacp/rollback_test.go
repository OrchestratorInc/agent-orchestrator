package agyacp

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"

	acpsdk "github.com/coder/acp-go-sdk"

	acpdriver "github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/acp"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// fakeLanguageServer is agy's language server as far as rollback uses it: a
// Connect JSON endpoint over one cascade's steps.
type fakeLanguageServer struct {
	mu      sync.Mutex
	cascade string
	steps   []trajectoryStep
	reverts []map[string]any
	// keepReverted keeps the reverted step, as a server with the other
	// semantics would.
	keepReverted bool
}

func userStep(clientMessageID string) trajectoryStep {
	step := trajectoryStep{Type: userInputStepType}
	step.UserInput = &struct {
		ClientMessageID string `json:"clientMessageId"`
	}{ClientMessageID: clientMessageID}
	return step
}

func agentStep() trajectoryStep { return trajectoryStep{Type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE"} }

func (f *fakeLanguageServer) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	var body map[string]any
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if body["cascadeId"] != f.cascade {
		w.WriteHeader(http.StatusNotFound)
		fmt.Fprint(w, `{"code":"not_found","message":"cascade not found"}`)
		return
	}
	switch strings.TrimPrefix(r.URL.Path, "/"+languageServerService+"/") {
	case "GetCascadeTrajectory":
		_ = json.NewEncoder(w).Encode(map[string]any{"trajectory": map[string]any{"steps": f.steps}})
	case "RevertToCascadeStep":
		f.reverts = append(f.reverts, body)
		index := int(body["stepIndex"].(float64))
		if f.keepReverted {
			index++
		}
		f.steps = f.steps[:index]
		fmt.Fprint(w, `{}`)
	default:
		w.WriteHeader(http.StatusNotFound)
	}
}

// startRollback serves server and returns a request whose launch points at an
// agy log naming its port.
func startRollback(t *testing.T, server *fakeLanguageServer, clientMessageID string) acpdriver.RollbackRequest {
	t.Helper()
	httpServer := httptest.NewServer(server)
	t.Cleanup(httpServer.Close)
	parsed, err := url.Parse(httpServer.URL)
	if err != nil {
		t.Fatal(err)
	}
	launch := acpdriver.LaunchConfig{DataDir: t.TempDir(), SessionID: "session-1"}
	path := rollbackLogPath(launch)
	if err := prepareRollbackLog(path); err != nil {
		t.Fatal(err)
	}
	log := "I1207 16:52:12.492135 66 server.go:1407] Language server listening on random port at 1 for HTTP\n" +
		"I1207 16:52:12.492135 66 server.go:1407] Language server listening on random port at 41117 for HTTPS (gRPC)\n" +
		"I1207 16:52:12.492323 66 server.go:1415] Language server listening on random port at " + parsed.Port() + " for HTTP\n"
	if err := os.WriteFile(path, []byte(log), 0o600); err != nil {
		t.Fatal(err)
	}
	return acpdriver.RollbackRequest{
		Launch: launch, SessionID: server.cascade,
		Target: ports.ChatRollbackTarget{ProviderTurnID: "provider-turn", ClientMessageID: clientMessageID},
	}
}

func TestRollbackRevertsToTheTurnsUserInputConversationOnly(t *testing.T) {
	server := &fakeLanguageServer{cascade: "cascade-1", steps: []trajectoryStep{
		userStep("client-1"), agentStep(), userStep("client-2"), agentStep(), agentStep(), userStep("client-3"), agentStep(),
	}}
	req := startRollback(t, server, "client-2")

	if err := newRewinder().run(context.Background(), req); err != nil {
		t.Fatalf("rollback: %v", err)
	}
	if len(server.reverts) != 1 {
		t.Fatalf("reverts = %v, want one", server.reverts)
	}
	revert := server.reverts[0]
	if revert["stepIndex"] != float64(2) || revert["conversationOnly"] != true || revert["cascadeId"] != "cascade-1" {
		t.Fatalf("revert = %v, want step 2 of cascade-1, conversation only", revert)
	}
	if len(server.steps) != 2 {
		t.Fatalf("steps left = %d, want the first turn's 2", len(server.steps))
	}
}

func TestRollbackRefusesATurnAgyHasNoRecordOf(t *testing.T) {
	server := &fakeLanguageServer{cascade: "cascade-1", steps: []trajectoryStep{userStep("client-1"), agentStep()}}
	req := startRollback(t, server, "client-unknown")

	err := newRewinder().run(context.Background(), req)
	var refusal interface{ ChatRefusal() bool }
	if !errors.As(err, &refusal) {
		t.Fatalf("err = %v, want a refusal", err)
	}
	if len(server.reverts) != 0 {
		t.Fatalf("agy was asked to revert: %v", server.reverts)
	}
}

func TestRollbackRefusesATurnWithoutAClientMessageID(t *testing.T) {
	server := &fakeLanguageServer{cascade: "cascade-1", steps: []trajectoryStep{userStep("client-1")}}
	req := startRollback(t, server, "")

	if err := newRewinder().run(context.Background(), req); err == nil {
		t.Fatal("rollback succeeded without a message to find the turn by")
	}
	if len(server.reverts) != 0 {
		t.Fatalf("agy was asked to revert: %v", server.reverts)
	}
}

func TestRollbackReportsARevertThatKeptTheTurn(t *testing.T) {
	server := &fakeLanguageServer{cascade: "cascade-1", keepReverted: true, steps: []trajectoryStep{
		userStep("client-1"), agentStep(), userStep("client-2"), agentStep(),
	}}
	req := startRollback(t, server, "client-2")

	err := newRewinder().run(context.Background(), req)
	if err == nil || !strings.Contains(err.Error(), "still remembers this turn") {
		t.Fatalf("err = %v, want the kept turn reported", err)
	}
}

func TestRollbackRefusesAnotherProcessesConversation(t *testing.T) {
	server := &fakeLanguageServer{cascade: "cascade-1", steps: []trajectoryStep{userStep("client-1")}}
	req := startRollback(t, server, "client-1")
	req.SessionID = "cascade-of-another-process"

	err := newRewinder().run(context.Background(), req)
	var refusal interface{ ChatRefusal() bool }
	if !errors.As(err, &refusal) || !strings.Contains(err.Error(), "cascade not found") {
		t.Fatalf("err = %v, want agy's not-found refusal", err)
	}
}

func TestRollbackRefusesWithoutALoggedPort(t *testing.T) {
	launch := acpdriver.LaunchConfig{DataDir: t.TempDir(), SessionID: "session-1"}
	err := newRewinder().run(context.Background(), acpdriver.RollbackRequest{
		Launch: launch, SessionID: "cascade-1",
		Target: ports.ChatRollbackTarget{ClientMessageID: "client-1"},
	})
	var refusal interface{ ChatRefusal() bool }
	if !errors.As(err, &refusal) {
		t.Fatalf("err = %v, want a refusal", err)
	}
}

func TestPrepareRollbackLogClearsThePreviousProcesssLog(t *testing.T) {
	path := rollbackLogPath(acpdriver.LaunchConfig{DataDir: t.TempDir(), SessionID: "session-1"})
	if err := prepareRollbackLog(path); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte("listening on random port at 4242 for HTTP\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := prepareRollbackLog(path); err != nil {
		t.Fatal(err)
	}
	if _, err := languageServerPort(path); err == nil {
		t.Fatal("a cleared log still named a port")
	}
	if filepath.Base(filepath.Dir(path)) != "session-1" {
		t.Fatalf("log path %s is not under the session's host directory", path)
	}
}

func TestRollbackLogPathNeedsAnAODataDir(t *testing.T) {
	if path := rollbackLogPath(acpdriver.LaunchConfig{SessionID: "session-1"}); path != "" {
		t.Fatalf("path = %q without a data dir", path)
	}
}

func TestCLILaunchArgsMoveTheLogOnlyWhenAsked(t *testing.T) {
	none := func(string) string { return "" }
	if args := cliLaunchArgs(nil, none, ""); slices.Contains(args, "--log-file") {
		t.Fatalf("args = %v, want no --log-file", args)
	}
	args := cliLaunchArgs(nil, none, "/data/agy-acp.log")
	if i := slices.Index(args, "--log-file"); i < 0 || i+1 >= len(args) || args[i+1] != "/data/agy-acp.log" {
		t.Fatalf("args = %v, want --log-file /data/agy-acp.log", args)
	}
}

func TestRollbackIsSupportedFromTheChatOnlyRewindRelease(t *testing.T) {
	for _, tc := range []struct {
		name, version string
		want          bool
	}{
		{cliServerAgentName, "1.5.18", false},
		{cliServerAgentName, "1.5.19", true},
		{cliServerAgentName, "1.5.23", true},
		{cliServerAgentName, "garbage", false},
		{serverAgentName, "1.9.0", false},
	} {
		init := acpsdk.InitializeResponse{AgentInfo: &acpsdk.Implementation{Name: tc.name, Version: tc.version}}
		if got := rollbackSupported(init); got != tc.want {
			t.Errorf("%s %s: supported = %v, want %v", tc.name, tc.version, got, tc.want)
		}
	}
	if rollbackSupported(acpsdk.InitializeResponse{}) {
		t.Error("a server with no agent info supports rollback")
	}
}
