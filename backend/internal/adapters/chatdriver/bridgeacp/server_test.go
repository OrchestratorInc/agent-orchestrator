package bridgeacp

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	acpsdk "github.com/coder/acp-go-sdk"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/bridgestate"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	acpdriver "github.com/aoagents/agent-orchestrator/backend/pkg/chatdriver/acp"
)

type recordingUpdater struct {
	mu      sync.Mutex
	updates []acpsdk.SessionUpdate
}

func (r *recordingUpdater) SessionUpdate(_ context.Context, n acpsdk.SessionNotification) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.updates = append(r.updates, n.Update)
	return nil
}

func (r *recordingUpdater) texts() []string {
	r.mu.Lock()
	defer r.mu.Unlock()
	var out []string
	for _, update := range r.updates {
		switch {
		case update.AgentMessageChunk != nil && update.AgentMessageChunk.Content.Text != nil:
			out = append(out, "agent:"+update.AgentMessageChunk.Content.Text.Text)
		case update.UserMessageChunk != nil && update.UserMessageChunk.Content.Text != nil:
			out = append(out, "user:"+update.UserMessageChunk.Content.Text.Text)
		case update.ToolCall != nil:
			out = append(out, "tool:"+update.ToolCall.Title)
		case update.ToolCallUpdate != nil && update.ToolCallUpdate.Status != nil:
			out = append(out, "tool-status:"+string(*update.ToolCallUpdate.Status))
		}
	}
	return out
}

func TestCommandOutputReachesTheFieldChatShows(t *testing.T) {
	updates := &recordingUpdater{}
	sink := &notifySink{ctx: context.Background(), conn: updates, sessionID: "s1"}
	sink.ToolStarted("cmd", "Running ls", map[string]any{"command": "ls"})
	sink.ToolFinished("cmd", "cart.js", false)
	sink.ToolStarted("read", "Read notes", nil)
	sink.ToolFinished("read", "notes", false)
	command, read := updates.updates[1].ToolCallUpdate, updates.updates[3].ToolCallUpdate
	if command.RawOutput != "cart.js" || command.Content != nil {
		t.Fatalf("command update = %+v, want its output in rawOutput", command)
	}
	if read.RawOutput != nil || len(read.Content) != 1 {
		t.Fatalf("read update = %+v, want its output in content", read)
	}
	stream := `{"type":"tool_execution_start","toolCallId":"b","toolName":"browser_run"}
{"type":"tool_execution_end","toolCallId":"b","toolName":"browser_run","result":{"content":[{"type":"text","text":"clicked"},{"type":"image","data":"iVBORw0KGgo=","mimeType":"image/png"}]}}`
	if err := Parse(strings.NewReader(stream), FormatPiEvents, sink); err != nil {
		t.Fatal(err)
	}
	content := updates.updates[5].ToolCallUpdate.Content
	if len(content) != 2 || content[0].Content.Content.Text.Text != "clicked" ||
		content[1].Content.Content.Image.Data != "iVBORw0KGgo=" || content[1].Content.Content.Image.MimeType != "image/png" {
		t.Fatalf("missing browser tool text or image in ACP update: %+v", content)
	}
}

// fakeProvider writes a shell script that records its argv and stdin, then runs body.
func fakeProvider(t *testing.T, body string) (string, string) {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("the fake provider is a POSIX shell script")
	}
	dir := t.TempDir()
	argvLog := filepath.Join(dir, "argv.log")
	log := "'" + argvLog + "'"
	script := "#!/bin/sh\n[ -s " + log + " ] && printf '\\n--turn--\\n' >> " + log + "\nprintf '%s' \"$*\" >> " + log +
		"\nprintf ' <<%s' \"$(cat)\" >> " + log + "\n" + body
	path := filepath.Join(dir, "provider")
	if err := os.WriteFile(path, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	return path, argvLog
}

const streamJSONTurn = `echo '{"type":"system","subtype":"init","session_id":"T-thread"}'
echo '{"type":"assistant","message":{"content":[{"type":"text","text":"Hi. "},{"type":"tool_use","id":"tu1","name":"Bash","input":{"cmd":"ls"}}]}}'
echo '{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"tu1","content":"a.go"}]}}'
echo '{"type":"assistant","message":{"content":[{"type":"text","text":"Done."}]}}'
echo '{"type":"result","result":"Hi. Done.","session_id":"T-thread"}'
`

func newTestAgent(t *testing.T, provider, stateDir string, updates *recordingUpdater) *agent {
	t.Helper()
	recipe, err := RecipeFor(domain.HarnessAmp)
	if err != nil {
		t.Fatal(err)
	}
	a := newAgent(ServeConfig{Recipe: recipe, Provider: provider, StateDir: stateDir, Mode: ports.PermissionModeDefault})
	a.conn = updates
	return a
}

func TestLoadSessionKeepsLegacyStateDirectory(t *testing.T) {
	stateDir := t.TempDir()
	id := "92a74ac6-347b-44eb-bba5-3f41ebc1a8c6"
	legacyDir := filepath.Join(stateDir, "sessions", id)
	if err := os.MkdirAll(legacyDir, 0o700); err != nil {
		t.Fatal(err)
	}
	state := `{"id":"` + id + `","cwd":"/workspace","nativeId":"native-session"}`
	if err := os.WriteFile(filepath.Join(legacyDir, "session.json"), []byte(state), 0o600); err != nil {
		t.Fatal(err)
	}
	providerState := filepath.Join(legacyDir, "provider-history.md")
	if err := os.WriteFile(providerState, []byte("provider-owned history"), 0o600); err != nil {
		t.Fatal(err)
	}
	a := newTestAgent(t, "perplexity", stateDir, &recordingUpdater{})
	loaded, err := a.load(id)
	if err != nil || loaded.ID != id || loaded.NativeID != "native-session" || loaded.Cwd != "/workspace" || loaded.StateDir != legacyDir {
		t.Fatalf("legacy state = %+v, err=%v", loaded, err)
	}
	if err := a.save(&session{state: loaded}); err != nil {
		t.Fatal(err)
	}
	if data, err := os.ReadFile(providerState); err != nil || string(data) != "provider-owned history" {
		t.Fatalf("provider-owned legacy state changed: %q, %v", data, err)
	}
}

func prompt(text string) []acpsdk.ContentBlock {
	return []acpsdk.ContentBlock{acpsdk.TextBlock(text)}
}

func TestBridgeStreamsContinuesAndRestoresAConversation(t *testing.T) {
	ctx := context.Background()
	provider, argvLog := fakeProvider(t, streamJSONTurn)
	state, workspace := t.TempDir(), t.TempDir()

	updates := &recordingUpdater{}
	a := newTestAgent(t, provider, state, updates)
	created, err := a.NewSession(ctx, acpsdk.NewSessionRequest{Cwd: workspace})
	if err != nil {
		t.Fatal(err)
	}
	if created.Modes == nil || len(created.Modes.AvailableModes) != 4 {
		t.Fatalf("modes = %#v", created.Modes)
	}
	if _, err := a.SetSessionMode(ctx, acpsdk.SetSessionModeRequest{SessionId: created.SessionId, ModeId: modeBypass}); err != nil {
		t.Fatal(err)
	}
	for _, text := range []string{"first", "second"} {
		resp, err := a.Prompt(ctx, acpsdk.PromptRequest{SessionId: created.SessionId, Prompt: prompt(text)})
		if err != nil {
			t.Fatalf("prompt %q: %v", text, err)
		}
		if resp.StopReason != acpsdk.StopReasonEndTurn {
			t.Fatalf("stop reason = %q", resp.StopReason)
		}
	}
	want := []string{"agent:Hi. ", "tool:Bash", "tool-status:completed", "agent:Done."}
	if got := updates.texts(); strings.Join(got, "|") != strings.Join(append(want, want...), "|") {
		t.Fatalf("updates = %#v", got)
	}

	argv, err := os.ReadFile(argvLog)
	if err != nil {
		t.Fatal(err)
	}
	lines := strings.Split(strings.TrimSpace(string(argv)), "\n--turn--\n")
	if len(lines) != 2 ||
		lines[0] != "--no-notifications --no-ide --stream-json --no-archive-after-execute --dangerously-allow-all -x <<first" ||
		lines[1] != "threads continue T-thread --no-notifications --no-ide --stream-json --no-archive-after-execute --dangerously-allow-all -x <<second" {
		t.Fatalf("provider argv = %q", lines)
	}

	// A fresh bridge process restores the transcript and keeps the thread.
	replayed := &recordingUpdater{}
	b := newTestAgent(t, provider, state, replayed)
	if _, err := b.LoadSession(ctx, acpsdk.LoadSessionRequest{SessionId: created.SessionId, Cwd: workspace}); err != nil {
		t.Fatal(err)
	}
	wantReplay := []string{"user:first", "agent:Hi. Done.", "user:second", "agent:Hi. Done."}
	if got := replayed.texts(); strings.Join(got, "|") != strings.Join(wantReplay, "|") {
		t.Fatalf("replay = %#v", got)
	}
	if _, err := b.Prompt(ctx, acpsdk.PromptRequest{SessionId: created.SessionId, Prompt: prompt("third")}); err != nil {
		t.Fatal(err)
	}
	argv, _ = os.ReadFile(argvLog)
	if !strings.Contains(string(argv), "threads continue T-thread --no-notifications --no-ide --stream-json --no-archive-after-execute -x <<third") {
		t.Fatalf("restored turn did not continue the thread in the launch mode: %q", argv)
	}
}

func TestBridgeLoadOfUnknownSessionIsResourceNotFound(t *testing.T) {
	provider, _ := fakeProvider(t, "")
	a := newTestAgent(t, provider, t.TempDir(), &recordingUpdater{})
	for _, id := range []string{"missing", "../escape", ""} {
		_, err := a.LoadSession(context.Background(), acpsdk.LoadSessionRequest{SessionId: acpsdk.SessionId(id)})
		var requestErr *acpsdk.RequestError
		if !errors.As(err, &requestErr) || requestErr.Code != -32002 {
			t.Fatalf("load %q = %v, want ACP resource-not-found", id, err)
		}
	}
}

func TestPerplexityHandoffReplaysCheckpointAndResumesNativeSession(t *testing.T) {
	stateDir := t.TempDir()
	workspace := t.TempDir()
	nativeID := "92a74ac6-347b-44eb-bba5-3f41ebc1a8c6"
	bridgeID := "8f8fa8b6-1877-46d8-b534-f9c02beb52dc"
	state := bridgestate.NativeSessionState{
		ID: bridgeID, Cwd: workspace, NativeID: nativeID, NativeModel: "sonar-pro", NativeEffort: "high",
		Transcript: []bridgestate.TranscriptRow{{Role: "user", Text: "trusted prior-turn marker"}, {Role: "agent", Text: "completed terminal answer"}},
	}
	if err := bridgestate.PrepareNativeSessionState(stateDir, state); err != nil {
		t.Fatal(err)
	}
	updates := &recordingUpdater{}
	recipe, err := RecipeFor(domain.HarnessPerplexity)
	if err != nil {
		t.Fatal(err)
	}
	a := newAgent(ServeConfig{Recipe: recipe, Provider: "perplexity", StateDir: stateDir, Mode: ports.PermissionModeDefault})
	a.cfg.Model = "different-project-default"
	a.conn = updates
	if _, err := a.LoadSession(context.Background(), acpsdk.LoadSessionRequest{SessionId: acpsdk.SessionId(nativeID), Cwd: workspace}); err != nil {
		t.Fatal(err)
	}
	want := []string{"user:trusted prior-turn marker", "agent:completed terminal answer"}
	if got := updates.texts(); strings.Join(got, "|") != strings.Join(want, "|") {
		t.Fatalf("handoff history replay = %#v, want %#v", got, want)
	}
	sess := a.sessions[acpsdk.SessionId(nativeID)]
	if sess == nil || sess.state.NativeID != nativeID || sess.cwd != workspace || sess.model != "sonar-pro" || sess.state.NativeEffort != "high" {
		t.Fatalf("loaded native session lost identity/settings/worktree: %+v", sess)
	}
	turn, err := recipe.Build(Turn{Prompt: "continue from marker", Cwd: sess.cwd, Model: sess.model, Effort: sess.state.NativeEffort, NativeID: sess.state.NativeID, NativeModel: sess.state.NativeModel, NativeEffort: sess.state.NativeEffort})
	if err != nil || !contains(turn.Args, "--resume") || !contains(turn.Args, nativeID) || contains(turn.Args, "--fork") {
		t.Fatalf("handoff prompt did not resume exact native session: args=%v err=%v", turn.Args, err)
	}
}

func TestBridgeReportsProviderFailure(t *testing.T) {
	provider, _ := fakeProvider(t, "echo 'not logged in' >&2\nexit 3\n")
	a := newTestAgent(t, provider, t.TempDir(), &recordingUpdater{})
	created, err := a.NewSession(context.Background(), acpsdk.NewSessionRequest{Cwd: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	_, err = a.Prompt(context.Background(), acpsdk.PromptRequest{SessionId: created.SessionId, Prompt: prompt("hi")})
	if err == nil || !strings.Contains(err.Error(), "Internal error") {
		t.Fatalf("prompt error = %v", err)
	}
	var requestErr *acpsdk.RequestError
	if !errors.As(err, &requestErr) || !strings.Contains(stringData(requestErr), "not logged in") {
		t.Fatalf("provider stderr missing from %#v", err)
	}
}

func TestBridgeCancelStopsTheProvider(t *testing.T) {
	provider, _ := fakeProvider(t, "echo '{\"type\":\"assistant\",\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"working\"}]}}'\nexec sleep 30\n")
	updates := &recordingUpdater{}
	a := newTestAgent(t, provider, t.TempDir(), updates)
	created, err := a.NewSession(context.Background(), acpsdk.NewSessionRequest{Cwd: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	go func() {
		deadline := time.Now().Add(10 * time.Second)
		for time.Now().Before(deadline) && len(updates.texts()) == 0 {
			time.Sleep(10 * time.Millisecond)
		}
		_ = a.Cancel(context.Background(), acpsdk.CancelNotification{SessionId: created.SessionId})
	}()
	started := time.Now()
	resp, err := a.Prompt(context.Background(), acpsdk.PromptRequest{SessionId: created.SessionId, Prompt: prompt("hi")})
	if err != nil {
		t.Fatal(err)
	}
	if resp.StopReason != acpsdk.StopReasonCancelled {
		t.Fatalf("stop reason = %q", resp.StopReason)
	}
	if time.Since(started) > 20*time.Second {
		t.Fatal("cancel did not stop the provider process")
	}
}

func TestBridgeCloseWaitsUntilADetachedProviderSessionStopped(t *testing.T) {
	provider, _ := fakeProvider(t, "echo '{\"type\":\"system\",\"session_id\":\"T-1\"}'\necho '{\"type\":\"text\",\"text\":\"working\"}'\nexec sleep 30\n")
	updates := &recordingUpdater{}
	a := newTestAgent(t, provider, t.TempDir(), updates)
	stopped := make(chan string, 1)
	a.cfg.Recipe.Stop = func(_ context.Context, _, nativeID, _ string) error {
		time.Sleep(100 * time.Millisecond)
		stopped <- nativeID
		return nil
	}
	created, err := a.NewSession(context.Background(), acpsdk.NewSessionRequest{Cwd: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	go func() {
		_, _ = a.Prompt(context.Background(), acpsdk.PromptRequest{SessionId: created.SessionId, Prompt: prompt("hi")})
	}()
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) && len(updates.texts()) == 0 {
		time.Sleep(10 * time.Millisecond)
	}
	if _, err := a.CloseSession(context.Background(), acpsdk.CloseSessionRequest{SessionId: created.SessionId}); err != nil {
		t.Fatal(err)
	}
	select {
	case id := <-stopped:
		if id != "T-1" {
			t.Fatalf("stopped %q", id)
		}
	default:
		t.Fatal("close returned while the provider session was still running")
	}
}

func TestBridgeReportsAProviderThatDidNotConfirmItStopped(t *testing.T) {
	provider, _ := fakeProvider(t, "echo '{\"type\":\"system\",\"session_id\":\"T-1\"}'\necho '{\"type\":\"text\",\"text\":\"working\"}'\nexec sleep 30\n")
	updates := &recordingUpdater{}
	a := newTestAgent(t, provider, t.TempDir(), updates)
	a.cfg.Recipe.Stop = func(context.Context, string, string, string) error { return errors.New("offline") }
	created, err := a.NewSession(context.Background(), acpsdk.NewSessionRequest{Cwd: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	turn := make(chan error, 1)
	go func() {
		_, err := a.Prompt(context.Background(), acpsdk.PromptRequest{SessionId: created.SessionId, Prompt: prompt("hi")})
		turn <- err
	}()
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) && len(updates.texts()) == 0 {
		time.Sleep(10 * time.Millisecond)
	}
	_, closeErr := a.CloseSession(context.Background(), acpsdk.CloseSessionRequest{SessionId: created.SessionId})
	for name, err := range map[string]error{"close": closeErr, "prompt": <-turn} {
		var requestErr *acpsdk.RequestError
		if !errors.As(err, &requestErr) || requestErr.Data.(map[string]any)["details"] != acpdriver.StopUnconfirmedDetail {
			t.Errorf("%s error = %v, want an unconfirmed stop", name, err)
		}
	}
}

func stringData(err *acpsdk.RequestError) string {
	if data, ok := err.Data.(map[string]any); ok {
		if text, ok := data["error"].(string); ok {
			return text
		}
	}
	return ""
}

func TestBridgeKeepsAMintedSessionOnlyAfterSuccess(t *testing.T) {
	ctx := context.Background()
	marker := filepath.Join(t.TempDir(), "logged-in")
	provider, argvLog := fakeProvider(t, "[ -f "+marker+" ] || { echo 'not logged in' >&2; exit 1; }\necho '{\"type\":\"result\",\"result\":\"ok\"}'\n")
	recipe, _ := RecipeFor(domain.HarnessTau)
	a := newAgent(ServeConfig{Recipe: recipe, Provider: provider, StateDir: t.TempDir()})
	a.conn = &recordingUpdater{}
	created, err := a.NewSession(ctx, acpsdk.NewSessionRequest{Cwd: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := a.Prompt(ctx, acpsdk.PromptRequest{SessionId: created.SessionId, Prompt: prompt("first")}); err == nil {
		t.Fatal("first turn should fail before login")
	}
	if err := os.WriteFile(marker, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	for _, text := range []string{"second", "third"} {
		if _, err := a.Prompt(ctx, acpsdk.PromptRequest{SessionId: created.SessionId, Prompt: prompt(text)}); err != nil {
			t.Fatalf("%s: %v", text, err)
		}
	}
	argv, _ := os.ReadFile(argvLog)
	turns := strings.Split(string(argv), "\n--turn--\n")
	if len(turns) != 3 || !strings.Contains(turns[0], "--session-id") || !strings.Contains(turns[1], "--session-id") ||
		!strings.Contains(turns[2], "--session ") {
		t.Fatalf("turns = %q; a failed first turn must not pin --session", turns)
	}
}

func TestBridgeKeepsAMintedSessionTheProviderCreatedBeforeFailing(t *testing.T) {
	ctx := context.Background()
	tauHome := t.TempDir()
	t.Setenv("TAU_HOME", tauHome)
	sessions := filepath.Join(tauHome, "sessions")
	provider, argvLog := fakeProvider(t, "mkdir -p '"+sessions+"'\nfor a; do printf '{\"id\":\"%s\"}\\n' \"$a\"; done >> '"+sessions+"/index.jsonl'\nexit 1\n")
	recipe, _ := RecipeFor(domain.HarnessTau)
	a := newAgent(ServeConfig{Recipe: recipe, Provider: provider, StateDir: t.TempDir()})
	a.conn = &recordingUpdater{}
	created, err := a.NewSession(ctx, acpsdk.NewSessionRequest{Cwd: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	for _, text := range []string{"first", "second"} {
		_, _ = a.Prompt(ctx, acpsdk.PromptRequest{SessionId: created.SessionId, Prompt: prompt(text)})
	}
	argv, _ := os.ReadFile(argvLog)
	turns := strings.Split(string(argv), "\n--turn--\n")
	if len(turns) != 2 || !strings.Contains(turns[0], "--session-id") || !strings.Contains(turns[1], "--session ") {
		t.Fatalf("turns = %q; a session Tau created must be resumed", turns)
	}
}

type refusingBrowserClient struct {
	recordingUpdater
	requests []acpsdk.RequestPermissionRequest
}

func (c *refusingBrowserClient) RequestPermission(_ context.Context, p acpsdk.RequestPermissionRequest) (acpsdk.RequestPermissionResponse, error) {
	c.requests = append(c.requests, p)
	return acpsdk.RequestPermissionResponse{Outcome: acpsdk.NewRequestPermissionOutcomeSelected("reject_once")}, nil
}

func TestAiderBrowserCallRequiresFreshRequestAndApproval(t *testing.T) {
	t.Setenv("AO_BROWSER_RUN_COMMAND", "/unused/ao")
	t.Setenv("AO_BROWSER_CAPABILITY", "fixture-only")
	t.Setenv("AO_SESSION_ID", "test")
	t.Setenv("AO_AGENT_BROWSER_URL", "")
	t.Setenv("AO_BROWSER_SCRIPTS", "1")
	provider, _ := fakeProvider(t, `while [ $# -gt 0 ]; do
  case "$1" in --chat-history-file) history="$2";; --read) spec="$2";; esac
  shift
done
if [ -n "$spec" ]; then
  grep -q '"name":"browser_run"' "$spec" && ! grep -q 'fixture-only' "$spec" || exit 1
  id=$(sed -n 's/^{"id":"\([^"]*\)".*/\1/p' "$spec")
  call=$(printf '{"id":"%s","browser_run":{"code":"example()"}}' "$id")
  case "$CASE" in
    stdout) echo "$call"; exit 0;;
    example) call="Example: $call";;
    duplicate) call=$(printf '{"id":"%s","browser_run":{},"browser_run":{"reset":true}}' "$id");;
    stale) call=$(cat "$history.last");;
    *) echo "$call" > "$history.last";;
  esac
fi
echo "$call" >> "$history"
`)
	recipe, _ := RecipeFor(domain.HarnessAider)
	a := newAgent(ServeConfig{Recipe: recipe, Provider: provider, StateDir: t.TempDir(), Mode: ports.PermissionModeBypassPermissions})
	client := &refusingBrowserClient{}
	a.conn = client
	s, err := a.NewSession(t.Context(), acpsdk.NewSessionRequest{Cwd: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	for _, scenario := range []string{"request", "stdout", "example", "duplicate", "stale", "disabled"} {
		t.Setenv("CASE", scenario)
		if scenario == "disabled" {
			t.Setenv("AO_BROWSER_SCRIPTS", "0")
		}
		_, err = a.Prompt(t.Context(), acpsdk.PromptRequest{SessionId: s.SessionId, Prompt: prompt("test")})
		if err != nil || len(client.requests) != 1 {
			t.Fatalf("%s: %d requests, error %v", scenario, len(client.requests), err)
		}
	}
	req := client.requests[0]
	if req.SessionId != s.SessionId || req.ToolCall.RawInput.(map[string]any)["code"] != "example()" || !strings.Contains(strings.Join(client.texts(), "|"), "tool-status:failed") {
		t.Fatal("did not present the script and record the refusal")
	}
}

func TestBridgeTakesAidersReplyFromItsHistory(t *testing.T) {
	ctx := context.Background()
	state := t.TempDir()
	provider, argvLog := fakeProvider(t, `while [ $# -gt 0 ]; do
  case "$1" in --chat-history-file) history="$2";; --message-file) message="$2";; esac
  shift
done
echo "Aider v0.86.2 banner and cost lines"
{ printf '\n# aider chat started at now\n\n'; sed 's/^/#### /;s/$/  /' "$message"; printf '\n> Repo-map: 12 files  \n\nThe answer.\n\n> Tokens: 1k sent  \n'; } >> "$history"
`)
	recipe, _ := RecipeFor(domain.HarnessAider)
	updates := &recordingUpdater{}
	a := newAgent(ServeConfig{Recipe: recipe, Provider: provider, StateDir: state})
	a.conn = updates
	created, err := a.NewSession(ctx, acpsdk.NewSessionRequest{Cwd: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	long := strings.Repeat("x", 40<<10)
	if _, err := a.Prompt(ctx, acpsdk.PromptRequest{SessionId: created.SessionId, Prompt: prompt(long)}); err != nil {
		t.Fatal(err)
	}
	if got := updates.texts(); strings.Join(got, "|") != "agent:The answer." {
		t.Fatalf("updates = %q", got)
	}
	argv, _ := os.ReadFile(argvLog)
	if strings.Contains(string(argv), long) {
		t.Fatal("the prompt must not travel on argv")
	}
}

func TestResourcePathKeepsNetworkHosts(t *testing.T) {
	for uri, want := range map[string]string{
		"file:///tmp/a%20b.go":    "/tmp/a b.go",
		"file://localhost/tmp/x":  "/tmp/x",
		"file://server/share/x":   "//server/share/x",
		"file:///C:/work/main.go": "C:/work/main.go",
	} {
		if got := filepath.ToSlash(resourcePath(uri)); got != want {
			t.Errorf("%s -> %q, want %q", uri, got, want)
		}
	}
}

func TestBridgeSettlesWhenALeftoverProcessHoldsStdout(t *testing.T) {
	provider, _ := fakeProvider(t, "sleep 30 &\necho 'the answer'\n")
	recipe, _ := RecipeFor(domain.HarnessCrush)
	updates := &recordingUpdater{}
	a := newAgent(ServeConfig{Recipe: recipe, Provider: provider, StateDir: t.TempDir()})
	a.conn = updates
	created, err := a.NewSession(context.Background(), acpsdk.NewSessionRequest{Cwd: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	started := time.Now()
	if _, err := a.Prompt(context.Background(), acpsdk.PromptRequest{SessionId: created.SessionId, Prompt: prompt("hi")}); err != nil {
		t.Fatal(err)
	}
	if elapsed := time.Since(started); elapsed > 10*time.Second {
		t.Fatalf("turn took %s; a leftover process kept it open", elapsed)
	}
	if got := strings.Join(updates.texts(), ""); got != "agent:the answer\n" {
		t.Fatalf("updates = %q", got)
	}
}

func TestBridgeSwitchesModelAndEffortForRecipesThatListThem(t *testing.T) {
	provider, argvLog := fakeProvider(t, `echo '{"type":"session.started","thread_id":"p1"}'`+"\n")
	stateDir, ctx := t.TempDir(), context.Background()
	open := func() *agent {
		a := newTestAgent(t, provider, stateDir, &recordingUpdater{})
		a.cfg.Recipe = perplexityRecipe
		a.cfg.Recipe.Device = nil // the fake provider logs every call as a turn
		a.cfg.Recipe.Models = func(context.Context, string) ([]ports.AgentModelInfo, error) {
			return []ports.AgentModelInfo{{ID: "standard", IsDefault: true}, {ID: "glm", Efforts: []string{"low", "high"}, DefaultEffort: "high"}}, nil
		}
		return a
	}
	a := open()
	created, err := a.NewSession(ctx, acpsdk.NewSessionRequest{Cwd: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	shown := func(options []acpsdk.SessionConfigOption) string {
		var out []string
		for _, option := range options {
			out = append(out, string(option.Select.Id)+"="+string(option.Select.CurrentValue))
		}
		return strings.Join(out, " ")
	}
	set := func(id acpsdk.SessionConfigId, value acpsdk.SessionConfigValueId) string {
		t.Helper()
		response, err := a.SetSessionConfigOption(ctx, acpsdk.SetSessionConfigOptionRequest{ValueId: &acpsdk.SetSessionConfigOptionValueId{
			SessionId: created.SessionId, ConfigId: id, Value: value,
		}})
		if err != nil {
			return "refused"
		}
		return shown(response.ConfigOptions)
	}
	send := func() {
		t.Helper()
		if _, err := a.Prompt(ctx, acpsdk.PromptRequest{SessionId: created.SessionId, Prompt: prompt("hi")}); err != nil {
			t.Fatal(err)
		}
	}
	for _, step := range []struct{ got, want string }{
		{shown(created.ConfigOptions), "model=standard"},
		{set(effortOptionID, "low"), "refused"},
		{set(modelOptionID, "unknown"), "refused"},
		{set(modelOptionID, "glm"), "model=glm effort=high"},
		{set(effortOptionID, "low"), "model=glm effort=low"},
	} {
		if step.got != step.want {
			t.Fatalf("options = %q, want %q", step.got, step.want)
		}
	}
	send()
	a = open()
	loaded, err := a.LoadSession(ctx, acpsdk.LoadSessionRequest{SessionId: created.SessionId})
	if err != nil || shown(loaded.ConfigOptions) != "model=glm effort=low" {
		t.Fatalf("restored options = %q, %v", shown(loaded.ConfigOptions), err)
	}
	send()
	if got := set(modelOptionID, "standard"); got != "model=standard" {
		t.Fatalf("options = %q", got)
	}
	send()
	argv, _ := os.ReadFile(argvLog)
	turns := strings.Split(string(argv), "--turn--")
	for i, want := range []string{"--model glm --effort low -", "--resume p1 -", "--fork p1 --model standard -"} {
		if i >= len(turns) || !strings.Contains(turns[i], want+" <<") {
			t.Fatalf("turn %d argv = %q, want %q", i, turns, want)
		}
	}
}
