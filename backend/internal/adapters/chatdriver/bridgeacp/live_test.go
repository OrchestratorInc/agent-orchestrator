package bridgeacp

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	acpsdk "github.com/coder/acp-go-sdk"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

// fakeMemcode speaks memcode's stream-json control protocol (internal/wire/streamjson.go): each user_turn
// runs a tool that asks for permission, then answers "ok".
func fakeMemcode(t *testing.T) (provider, dir string) {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("the fake provider is a POSIX shell script")
	}
	dir = t.TempDir()
	script := `#!/bin/sh
cd '` + dir + `'
printf '%s\n' "$*" >> starts
echo '{"version":"1","type":"initialized","data":{"session_id":"m1","protocol":"1"}}'
while IFS= read -r line; do
  case "$line" in
    *'"type":"initialize"'*) printf '%s\n' "$line" >> inits ;;
    *'"type":"user_turn"'*)
      printf '%s\n' "$line" >> turns
      echo '{"version":"1","type":"tool_call","data":{"name":"bash","target":"rm -rf build"}}'
      echo '{"version":"1","type":"permission_request","id":"p1","data":{"title":"rm"}}'
      IFS= read -r reply
      printf '%s\n' "$reply" >> replies
      echo '{"version":"1","type":"tool_result","data":{"name":"bash","status":"failed"}}'
      echo '{"version":"1","type":"display","data":{"text":"\u001b[1mrendered\u001b[0m"}}'
      echo '{"version":"1","type":"assistant_delta","data":{"text":"ok"}}'
      echo '{"version":"1","type":"result","data":{"text":"ok","completed":true,"spoke":true}}'
      ;;
  esac
done
`
	provider = filepath.Join(dir, "memcode")
	if err := os.WriteFile(provider, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	return provider, dir
}

func readLines(t *testing.T, path string) []string {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return strings.Split(strings.TrimSpace(string(data)), "\n")
}

func TestMemcodeTurnsShareOneProtocolProcess(t *testing.T) {
	ctx := context.Background()
	provider, dir := fakeMemcode(t)
	recipe, _ := RecipeFor(domain.HarnessMemcode)
	state := t.TempDir()
	updates := &recordingUpdater{}
	a := newAgent(ServeConfig{Recipe: recipe, Provider: provider, StateDir: state, Model: "sonnet", Mode: ports.PermissionModeBypassPermissions})
	a.conn = updates
	t.Cleanup(a.closeLive)
	created, err := a.NewSession(ctx, acpsdk.NewSessionRequest{Cwd: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	for _, text := range []string{"first", "second"} {
		resp, err := a.Prompt(ctx, acpsdk.PromptRequest{SessionId: created.SessionId, Prompt: prompt(text)})
		if err != nil || resp.StopReason != acpsdk.StopReasonEndTurn {
			t.Fatalf("%s: %v %v", text, resp, err)
		}
	}
	want := "tool:bash rm -rf build|tool-status:failed|agent:ok"
	if got := strings.Join(updates.texts(), "|"); got != want+"|"+want {
		t.Fatalf("updates = %q", got)
	}
	if starts := readLines(t, filepath.Join(dir, "starts")); len(starts) != 1 || starts[0] != "run --protocol stream-json --allow-all" {
		t.Fatalf("starts = %q", starts)
	}
	if inits := readLines(t, filepath.Join(dir, "inits")); len(inits) != 1 || !strings.Contains(inits[0], `"pin":"sonnet"`) {
		t.Fatalf("initialize = %q", inits)
	}
	for _, reply := range readLines(t, filepath.Join(dir, "replies")) {
		if !strings.Contains(reply, `"type":"permission_response","id":"p1"`) || !strings.Contains(reply, `"allow":false`) {
			t.Fatalf("permission reply = %q", reply)
		}
	}

	// A new bridge process restores the session and hands memcode the earlier turns.
	b := newAgent(ServeConfig{Recipe: recipe, Provider: provider, StateDir: state, Mode: ports.PermissionModeBypassPermissions})
	b.conn = &recordingUpdater{}
	t.Cleanup(b.closeLive)
	if _, err := b.LoadSession(ctx, acpsdk.LoadSessionRequest{SessionId: created.SessionId}); err != nil {
		t.Fatal(err)
	}
	if _, err := b.Prompt(ctx, acpsdk.PromptRequest{SessionId: created.SessionId, Prompt: prompt("third")}); err != nil {
		t.Fatal(err)
	}
	turns := readLines(t, filepath.Join(dir, "turns"))
	if len(turns) != 3 || strings.Contains(turns[1], "previous_conversation") ||
		!strings.Contains(turns[2], "previous_conversation") || !strings.Contains(turns[2], "first") {
		t.Fatalf("turns = %q", turns)
	}
}

func scriptProvider(t *testing.T, body string) string {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("the fake provider is a POSIX shell script")
	}
	path := filepath.Join(t.TempDir(), "memcode")
	if err := os.WriteFile(path, []byte("#!/bin/sh\n"+body), 0o700); err != nil {
		t.Fatal(err)
	}
	return path
}

func memcodeAgent(t *testing.T, provider string) (*agent, acpsdk.SessionId) {
	t.Helper()
	recipe, _ := RecipeFor(domain.HarnessMemcode)
	a := newAgent(ServeConfig{Recipe: recipe, Provider: provider, StateDir: t.TempDir(), Mode: ports.PermissionModeBypassPermissions})
	a.conn = &recordingUpdater{}
	t.Cleanup(a.closeLive)
	created, err := a.NewSession(context.Background(), acpsdk.NewSessionRequest{Cwd: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	return a, created.SessionId
}

// memcode reports a missing model only as rendered display output.
func TestMemcodeSurfacesANoticeFromATurnWithNoReply(t *testing.T) {
	provider := scriptProvider(t, `while IFS= read -r line; do
  case "$line" in *'"user_turn"'*)
    printf '%s\n' '{"version":"1","type":"display","data":{"text":"\u001b[33mno model selected \u2014 run /model\u001b[0m\n"}}'
    echo '{"version":"1","type":"result","data":{"completed":true,"spoke":false}}';;
  esac
done
`)
	a, id := memcodeAgent(t, provider)
	_, err := a.Prompt(context.Background(), acpsdk.PromptRequest{SessionId: id, Prompt: prompt("hi")})
	var requestErr *acpsdk.RequestError
	if !errors.As(err, &requestErr) || stringData(requestErr) != "no model selected — run /model" {
		t.Fatalf("prompt error = %v", err)
	}
}

func TestMemcodeFailsATurnWhoseOutputCannotBeRead(t *testing.T) {
	provider := scriptProvider(t, `read -r line; read -r line
head -c 17000000 /dev/zero | tr '\0' 'x'
sleep 30
`)
	a, id := memcodeAgent(t, provider)
	_, err := a.Prompt(context.Background(), acpsdk.PromptRequest{SessionId: id, Prompt: prompt("hi")})
	if err == nil || !strings.Contains(fmt.Sprint(err), "token too long") && !strings.Contains(stringDataOf(err), "token too long") {
		t.Fatalf("prompt error = %v", err)
	}
}

func stringDataOf(err error) string {
	var requestErr *acpsdk.RequestError
	if errors.As(err, &requestErr) {
		return stringData(requestErr)
	}
	return ""
}
