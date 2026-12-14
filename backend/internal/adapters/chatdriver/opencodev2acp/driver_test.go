package opencodev2acp

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"testing"
	"time"

	acpsdk "github.com/coder/acp-go-sdk"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/opencode"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/opencodev2"
	acpdriver "github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/acp"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/opencodeacp"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/persistenthost"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors/errorstest"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

func TestMain(m *testing.M) {
	if len(os.Args) >= 7 && os.Args[1] == "chat-host" {
		protocol := persistenthost.ProtocolRaw
		fingerprint := ""
		separator := 5
		if os.Args[5] == string(persistenthost.ProtocolACP) {
			protocol = persistenthost.ProtocolACP
			fingerprint = os.Args[6]
			separator = 7
		}
		if len(os.Args) <= separator || os.Args[separator] != "--" {
			os.Exit(2)
		}
		err := persistenthost.Run(context.Background(), persistenthost.Config{
			SessionID: os.Args[2], DataDir: os.Args[3], Workdir: os.Args[4],
			Env: os.Environ(), Argv: os.Args[separator+1:], Protocol: protocol,
			OwnershipFingerprint: fingerprint,
		})
		if err != nil {
			_, _ = fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		os.Exit(0)
	}
	os.Exit(m.Run())
}

func TestOpenCodeV2ACPProviderHelper(t *testing.T) {
	if os.Getenv("AO_TEST_OPENCODE_V2_ACP_PROVIDER") != "1" {
		return
	}
	// With steering on, the fake answers like OpenCode 2.2.7: it advertises
	// `_meta.steering`, holds each prompt open until a steer is injected, and
	// refuses guidance worded "too late" the way an idle session does.
	steering := os.Getenv("AO_TEST_OPENCODE_V2_STEERING") == "1"
	var heldPrompt json.RawMessage
	mode := "build"
	for scanner := bufio.NewScanner(os.Stdin); scanner.Scan(); {
		var request struct {
			ID     json.RawMessage `json:"id"`
			Method string          `json:"method"`
			Params struct {
				ModeID    string `json:"modeId"`
				ConfigID  string `json:"configId"`
				Value     string `json:"value"`
				SessionID string `json:"sessionId"`
				Prompt    []struct {
					Text string `json:"text"`
				} `json:"prompt"`
				Meta struct {
					Steering struct {
						IdleBehavior string `json:"idleBehavior"`
					} `json:"steering"`
				} `json:"_meta"`
			} `json:"params"`
		}
		if json.Unmarshal(scanner.Bytes(), &request) != nil || len(request.ID) == 0 {
			continue
		}
		record := os.Getenv("AO_TEST_OPENCODE_V2_ACP_CALLS")
		if record != "" {
			f, err := os.OpenFile(record, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
			if err == nil {
				detail := request.Params.ModeID
				if detail == "" {
					detail = request.Params.SessionID
				}
				_, _ = fmt.Fprintf(f, "%s:%s\n", request.Method, detail)
				_ = f.Close()
			}
		}
		if request.Method == "session/prompt" && record != "" {
			f, err := os.OpenFile(record, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
			if err == nil {
				_, _ = fmt.Fprintf(f, "prompt-mode:%s\n", mode)
				_ = f.Close()
			}
		}
		switch request.Method {
		case "initialize":
			meta := ""
			if steering {
				meta = `"_meta":{"steering":{"supported":true}},`
			}
			sessionCaps := `{"resume":{}}`
			if os.Getenv("AO_TEST_OPENCODE_V2_DELETE") == "1" {
				sessionCaps = `{"resume":{},"delete":{}}`
			}
			_, _ = fmt.Fprintf(os.Stdout, `{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":1,"agentCapabilities":{"sessionCapabilities":%s},"authMethods":[],%s"agentInfo":{"name":"OpenCode","version":%q}}}`+"\n", request.ID, sessionCaps, meta, os.Getenv("AO_TEST_OPENCODE_VERSION"))
		case "session/prompt":
			if !steering {
				_, _ = fmt.Fprintf(os.Stdout, `{"jsonrpc":"2.0","id":%s,"result":{"stopReason":"end_turn"}}`+"\n", request.ID)
				continue
			}
			heldPrompt = request.ID
		case "_session/steering":
			text := ""
			if len(request.Params.Prompt) > 0 {
				text = request.Params.Prompt[0].Text
			}
			if record != "" {
				f, err := os.OpenFile(record, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
				if err == nil {
					_, _ = fmt.Fprintf(f, "steer:%s|%s\n", text, request.Params.Meta.Steering.IdleBehavior)
					_ = f.Close()
				}
			}
			if strings.Contains(text, "too late") || heldPrompt == nil {
				_, _ = fmt.Fprintf(os.Stdout, `{"jsonrpc":"2.0","id":%s,"result":{"outcome":"promptRequired","reason":"noRunningTurn"}}`+"\n", request.ID)
				continue
			}
			_, _ = fmt.Fprintf(os.Stdout, `{"jsonrpc":"2.0","id":%s,"result":{"outcome":"injected"}}`+"\n", request.ID)
			_, _ = fmt.Fprintf(os.Stdout, `{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"opencode-v2-provider","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"Switching to staging."}}}}`+"\n")
			_, _ = fmt.Fprintf(os.Stdout, `{"jsonrpc":"2.0","id":%s,"result":{"stopReason":"end_turn"}}`+"\n", heldPrompt)
			heldPrompt = nil
		case "session/new":
			_, _ = fmt.Fprintf(os.Stdout, `{"jsonrpc":"2.0","id":%s,"result":{"sessionId":"opencode-v2-provider","configOptions":[{"id":"model","name":"Model","category":"model","type":"select","currentValue":"provider/default","options":[{"value":"provider/default","name":"Default"}]},{"id":"effort","name":"Effort","category":"thought_level","type":"select","currentValue":"default","options":[{"value":"default","name":"Default"}]},{"id":"mode","name":"Session Mode","category":"mode","type":"select","currentValue":"build","options":[{"value":"build","name":"Build"},{"value":"plan","name":"Plan"}]}]}}`+"\n", request.ID)
		case "session/set_mode":
			if request.Params.ModeID != "build" && request.Params.ModeID != "plan" {
				_, _ = fmt.Fprintf(os.Stdout, `{"jsonrpc":"2.0","id":%s,"error":{"code":-32602,"message":"Invalid params: mode not found: %s"}}`+"\n", request.ID, request.Params.ModeID)
				continue
			}
			mode = request.Params.ModeID
			_, _ = fmt.Fprintf(os.Stdout, `{"jsonrpc":"2.0","id":%s,"result":{}}`+"\n", request.ID)
		case "session/set_config_option":
			if request.Params.ConfigID == "mode" && request.Params.Value != "" {
				mode = request.Params.Value
			}
			_, _ = fmt.Fprintf(os.Stdout, `{"jsonrpc":"2.0","id":%s,"result":{}}`+"\n", request.ID)
		default:
			_, _ = fmt.Fprintf(os.Stdout, `{"jsonrpc":"2.0","id":%s,"result":{}}`+"\n", request.ID)
		}
	}
	os.Exit(0)
}

func writeOpenCodeACPExecutable(t *testing.T, version string) (string, string) {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("POSIX executable fixture")
	}
	dir := t.TempDir()
	binary := filepath.Join(dir, "opencode")
	calls := filepath.Join(dir, "calls.log")
	script := `#!/bin/sh
if [ "$1" = "--version" ]; then
  printf '%s\n' "$AO_TEST_OPENCODE_VERSION"
  exit 0
fi
printf 'argv:%s\n' "$*" >> "$AO_TEST_OPENCODE_V2_ACP_CALLS"
printf 'config:%s\n' "$OPENCODE_CONFIG_CONTENT" >> "$AO_TEST_OPENCODE_V2_ACP_CALLS"
printf 'data-home:%s\n' "$XDG_DATA_HOME" >> "$AO_TEST_OPENCODE_V2_ACP_CALLS"
if [ "$OPENCODE_API_KEY" = "project-test-key" ]; then
  printf 'project-key-forwarded\n' >> "$AO_TEST_OPENCODE_V2_ACP_CALLS"
fi
exec "$AO_TEST_OPENCODE_V2_ACP_BINARY" -test.run=TestOpenCodeV2ACPProviderHelper
`
	if err := os.WriteFile(binary, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir+string(os.PathListSeparator)+"/usr/bin:/bin")
	t.Setenv("AO_TEST_OPENCODE_VERSION", version)
	t.Setenv("AO_TEST_OPENCODE_V2_ACP_BINARY", os.Args[0])
	t.Setenv("AO_TEST_OPENCODE_V2_ACP_PROVIDER", "1")
	t.Setenv("AO_TEST_OPENCODE_V2_ACP_CALLS", calls)
	return binary, calls
}

func TestOpenCodeDiscoveryUsesSessionLaunchConfigWithoutPrompt(t *testing.T) {
	for _, test := range []struct {
		name       string
		list       func(context.Context, ports.AgentModelDiscoveryRequest, *slog.Logger) ([]ports.ChatConfigOption, error)
		deleteArgv string
	}{
		{"opencode", opencodeacp.DiscoverConfigOptions, "argv:session delete opencode-v2-provider\n"},
		{"opencode-v2", DiscoverConfigOptions, "argv:session delete opencode-v2-provider --standalone\n"},
	} {
		t.Run(test.name, func(t *testing.T) {
			binary, calls := writeOpenCodeACPExecutable(t, "2.0.16")
			t.Setenv("XDG_DATA_HOME", t.TempDir())
			t.Setenv("HOME", t.TempDir())
			env := map[string]string{
				"OPENCODE_CONFIG_CONTENT": `{"provider":{"custom":{"name":"Project provider"}}}`,
				"OPENCODE_API_KEY":        "project-test-key", "XDG_DATA_HOME": t.TempDir(),
			}
			got, err := test.list(context.Background(), ports.AgentModelDiscoveryRequest{
				Binary: binary, WorkingDir: t.TempDir(), Env: env,
			}, nil)
			if err != nil {
				t.Fatal(err)
			}
			if len(got) == 0 || got[0].Current.Select != "provider/default" || got[0].Choices[0].Value != "provider/default" {
				t.Fatalf("ACP catalog = %#v", got)
			}
			data, err := os.ReadFile(calls)
			if err != nil {
				t.Fatal(err)
			}
			for _, want := range []string{"argv:acp\n", "initialize:", "session/new:", "Project provider", "project-key-forwarded\n"} {
				if !strings.Contains(string(data), want) {
					t.Fatalf("discovery missing %q:\n%s", want, data)
				}
			}
			if strings.Contains(string(data), "session/prompt:") || strings.Contains(string(data), "session/set_config_option:") {
				t.Fatalf("discovery sent a prompt or applied settings:\n%s", data)
			}
			dataHome := env["XDG_DATA_HOME"]
			if test.name == "opencode-v2" {
				dataHome, err = opencodev2.DataHome(context.Background())
				if err != nil {
					t.Fatal(err)
				}
			}
			if !strings.Contains(string(data), "data-home:"+dataHome+"\n") || env["XDG_DATA_HOME"] == dataHome && test.name == "opencode-v2" {
				t.Fatalf("discovery did not use session data home %q:\n%s", dataHome, data)
			}
			// OpenCode keeps every session/new in its history; without an ACP
			// session/delete the probe is removed with the CLI, in the same home.
			deleted := strings.SplitN(string(data), test.deleteArgv, 2)
			if len(deleted) != 2 || !strings.Contains(deleted[1], "data-home:"+dataHome+"\n") {
				t.Fatalf("discovery did not delete its probe session with %q:\n%s", test.deleteArgv, data)
			}
		})
	}
}

func TestOpenCodeDiscoveryDeletesProbeSessionOverACP(t *testing.T) {
	for _, test := range []struct {
		name string
		list func(context.Context, ports.AgentModelDiscoveryRequest, *slog.Logger) ([]ports.ChatConfigOption, error)
	}{
		{"opencode", opencodeacp.DiscoverConfigOptions},
		{"opencode-v2", DiscoverConfigOptions},
	} {
		t.Run(test.name, func(t *testing.T) {
			binary, calls := writeOpenCodeACPExecutable(t, "2.4.1")
			t.Setenv("AO_TEST_OPENCODE_V2_DELETE", "1")
			t.Setenv("XDG_DATA_HOME", t.TempDir())
			t.Setenv("HOME", t.TempDir())
			if _, err := test.list(context.Background(), ports.AgentModelDiscoveryRequest{
				Binary: binary, WorkingDir: t.TempDir(),
			}, nil); err != nil {
				t.Fatal(err)
			}
			data, err := os.ReadFile(calls)
			if err != nil {
				t.Fatal(err)
			}
			if !strings.Contains(string(data), "session/delete:opencode-v2-provider\n") {
				t.Fatalf("discovery did not delete its probe session over ACP:\n%s", data)
			}
			if strings.Contains(string(data), "argv:session delete") {
				t.Fatalf("discovery also ran the CLI delete:\n%s", data)
			}
		})
	}
}

func TestLaunchesOpenCodeACPWithTheBuiltInModeAdvertisedAtStartup(t *testing.T) {
	binary, calls := writeOpenCodeACPExecutable(t, "2.0.0")
	driver := New(opencodev2.New(), nil)
	if driver.Harness() != domain.HarnessOpenCodeV2 {
		t.Fatalf("harness = %q", driver.Harness())
	}
	conversation, err := driver.Start(context.Background(), ports.ChatStartConfig{
		SessionID: "v2-acp", DataDir: t.TempDir(), WorkspacePath: t.TempDir(),
		SystemPrompt: "Follow AO rules.", Permissions: ports.PermissionModeAuto,
	})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = conversation.(ports.ChatProviderTerminator).Terminate() }()

	data, err := os.ReadFile(calls)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(data), "argv:acp\n") {
		t.Fatalf("v2 launch did not execute %s acp:\n%s", binary, data)
	}
	if !strings.Contains(string(data), `"agents"`) || !strings.Contains(string(data), `"default_agent":"build"`) {
		t.Fatalf("v2 launch config missing the configured build agent:\n%s", data)
	}
	if !strings.Contains(string(data), "session/set_mode:build\n") {
		t.Fatalf("v2 approval mode was not applied through ACP:\n%s", data)
	}
}

func TestWrongOpenCodeMajorIsRejectedBeforeACPProcessLaunch(t *testing.T) {
	for _, test := range []struct {
		name, version, want string
		driver              func() ports.ChatDriver
	}{
		{name: "v2 driver with v1 binary", version: "1.18.33", want: "requires OpenCode 2", driver: func() ports.ChatDriver { return New(opencodev2.New(), nil) }},
		{name: "v1 driver with v2 binary", version: "2.0.0", want: "requires OpenCode 1", driver: func() ports.ChatDriver { return opencodeacp.New(opencode.New(), nil) }},
	} {
		t.Run(test.name, func(t *testing.T) {
			_, calls := writeOpenCodeACPExecutable(t, test.version)
			t.Setenv("HOME", t.TempDir())
			t.Setenv("XDG_DATA_HOME", t.TempDir())
			_, err := test.driver().Start(context.Background(), ports.ChatStartConfig{
				SessionID: "wrong-major", DataDir: t.TempDir(), WorkspacePath: t.TempDir(),
			})
			if err == nil || !strings.Contains(err.Error(), test.want) {
				t.Fatalf("Start error = %v, want %q", err, test.want)
			}
			if data, readErr := os.ReadFile(calls); readErr == nil && len(data) != 0 {
				t.Fatalf("wrong-major binary launched ACP process: %s", data)
			} else if readErr != nil && !errors.Is(readErr, os.ErrNotExist) {
				t.Fatal(readErr)
			}
		})
	}
}

func TestRejectsProviderNameBeforeResolvingV2Binary(t *testing.T) {
	plugin := &unresolvedPlugin{}
	driver := New(plugin, nil)
	_, err := driver.Start(context.Background(), ports.ChatStartConfig{
		WorkspacePath: t.TempDir(), Model: "TensorMux",
	})
	if !errors.Is(err, ports.ErrChatConfigOptionInvalid) || !strings.Contains(err.Error(), "provider/model") {
		t.Fatalf("error = %v, want provider/model validation", err)
	}
	if plugin.resolved {
		t.Fatal("invalid model reached OpenCode 2 binary resolution")
	}
}

type unresolvedPlugin struct{ resolved bool }

func (p *unresolvedPlugin) ResolveBinary(context.Context) (string, error) {
	p.resolved = true
	return "", errors.New("unexpected binary resolution")
}
func (*unresolvedPlugin) AuthStatus(context.Context) (ports.AgentAuthStatus, error) {
	return ports.AgentAuthStatusUnknown, nil
}

func TestModelAndEffortOptionsKeepProviderOrder(t *testing.T) {
	want := []acpdriver.SessionOption{{ID: "mode", Value: "build"}}
	if got := sessionOptions(ports.ChatTurnSettings{}); !reflect.DeepEqual(got, want) {
		t.Fatalf("empty options = %#v, want %#v", got, want)
	}
	want = []acpdriver.SessionOption{
		{ID: "mode", Value: "build"},
		{ID: "model", Value: "provider/model"},
		{ID: "effort", Value: "max"},
	}
	if got := sessionOptions(ports.ChatTurnSettings{Model: "provider/model", Effort: "max"}); !reflect.DeepEqual(got, want) {
		t.Fatalf("options = %#v, want %#v", got, want)
	}
	if err := validateTurnSettings(ports.PermissionModeDefault, ports.ChatTurnSettings{Model: "provider/model"}); err != nil {
		t.Fatal(err)
	}
	for _, model := range []string{"provider", "/model", "provider/", " provider/model"} {
		if err := validateTurnSettings(ports.PermissionModeDefault, ports.ChatTurnSettings{Model: model}); !errors.Is(err, ports.ErrChatConfigOptionInvalid) {
			t.Fatalf("model %q error = %v", model, err)
		}
	}
}

func TestPlanOptionMapsToSessionMode(t *testing.T) {
	for _, test := range []struct {
		plan bool
		want string
	}{{false, "build"}, {true, "plan"}} {
		got := sessionOptions(ports.ChatTurnSettings{Plan: test.plan})
		want := []acpdriver.SessionOption{{ID: "mode", Value: test.want}}
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("plan=%v options = %#v, want %#v", test.plan, got, want)
		}
	}
}

func TestPrepareTurnTranslatesPlanAndBuildCommands(t *testing.T) {
	for _, test := range []struct {
		in   string
		out  string
		plan bool
	}{
		{"/plan Check the raw sources", "Check the raw sources", true},
		{"  /PLAN\tCheck the raw sources", "Check the raw sources", true},
		{"/build Do it", "Do it", false},
		{"ordinary text", "ordinary text", false},
		{"/planning Check it", "/planning Check it", false},
		{"/plan", "/plan", false},
	} {
		out, settings := prepareTurn(test.in, ports.ChatTurnSettings{})
		if out != test.out || settings.Plan != test.plan {
			t.Fatalf("prepareTurn(%q) = (%q, plan=%v), want (%q, plan=%v)",
				test.in, out, settings.Plan, test.out, test.plan)
		}
	}
	// Settings the caller already chose survive the rewrite.
	_, settings := prepareTurn("/plan go", ports.ChatTurnSettings{Model: "provider/model"})
	if settings.Model != "provider/model" || !settings.Plan {
		t.Fatalf("rewritten settings lost the model: %#v", settings)
	}
}

// A second consecutive /plan turn must still reach the provider in plan mode.
// session/set_mode and the "mode" config option write the same provider state,
// so AO must not skip the option as already-current after setting the mode
// itself. Asserting only that a reply arrived misses this: both turns reply.
func TestConsecutivePlanTurnsKeepTheProviderInPlanMode(t *testing.T) {
	_, calls := writeOpenCodeACPExecutable(t, "2.4.3")
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	conversation, err := New(opencodev2.New(), nil).Start(ctx, ports.ChatStartConfig{
		SessionID: "v2-plan-mode", DataDir: t.TempDir(), WorkspacePath: t.TempDir(),
	})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = conversation.(ports.ChatProviderTerminator).Terminate() }()

	for _, text := range []string{"/plan first plan", "/plan second plan", "/build build turn"} {
		ref, err := conversation.SendTurn(ctx, ports.ChatUserMessage{
			Text: text, ClientMessageID: text, Origin: domain.MessageOriginHuman,
		})
		if err != nil {
			t.Fatalf("SendTurn(%q): %v", text, err)
		}
		starter, ok := conversation.(ports.ChatDeferredTurnStarter)
		if !ok {
			t.Fatal("conversation does not support deferred turns")
		}
		if err := starter.StartDeferredTurn(ref.ProviderTurnID); err != nil {
			t.Fatalf("StartDeferredTurn(%q): %v", text, err)
		}
		waitForTurnCompleted(ctx, t, conversation)
	}

	data, err := os.ReadFile(calls)
	if err != nil {
		t.Fatal(err)
	}
	var got []string
	for _, line := range strings.Split(string(data), "\n") {
		if strings.HasPrefix(line, "prompt-mode:") {
			got = append(got, strings.TrimPrefix(line, "prompt-mode:"))
		}
	}
	want := []string{"plan", "plan", "build"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("provider mode at each prompt = %v, want %v\ncalls:\n%s", got, want, data)
	}
}

func waitForTurnCompleted(ctx context.Context, t *testing.T, conversation ports.ChatConversation) {
	t.Helper()
	completed := false
	for {
		select {
		case event := <-conversation.Events():
			if event.ProviderEventID != "" {
				if acknowledger, ok := conversation.(ports.ChatProviderEventAcknowledger); ok {
					_ = acknowledger.AcknowledgeProviderEvent(ctx, event.ProviderEventID)
				}
			}
			switch event.Kind {
			case ports.ChatEventTurnCompleted:
				if event.TurnState != domain.TurnStateCompleted {
					t.Fatalf("turn state = %q (%v)", event.TurnState, event.Err)
				}
				completed = true
			case ports.ChatEventControllerState:
				// finishPrompt emits the completion before it clears activeTurn and
				// then announces readiness. Sending the next turn on completion alone
				// races that cleanup and is refused with "already has a turn in
				// flight"; ready means the turn is actually released.
				if completed && event.ControllerState == ports.ChatControllerReady {
					return
				}
			}
		case <-ctx.Done():
			t.Fatal("turn never completed")
		}
	}
}

func TestApprovalModesSelectV2AgentsAndPermissionReplies(t *testing.T) {
	for _, test := range []struct {
		mode ports.PermissionMode
		want string
	}{
		{ports.PermissionModeDefault, "build"},
		{ports.PermissionModeAcceptEdits, "build"},
		{ports.PermissionModeAuto, "build"},
		{ports.PermissionModeBypassPermissions, "build"},
	} {
		if got := sessionMode(test.mode); got != test.want {
			t.Errorf("sessionMode(%q) = %q, want %q", test.mode, got, test.want)
		}
	}

	edit, execute := acpsdk.ToolKindEdit, acpsdk.ToolKindExecute
	options := []acpsdk.PermissionOption{{OptionId: "once", Kind: acpsdk.PermissionOptionKindAllowOnce}}
	for _, test := range []struct {
		mode    ports.PermissionMode
		kind    *acpsdk.ToolKind
		handled bool
	}{
		{ports.PermissionModeDefault, &edit, false},
		{ports.PermissionModeAcceptEdits, &edit, true},
		{ports.PermissionModeAcceptEdits, &execute, false},
		{ports.PermissionModeAuto, &execute, true},
		{ports.PermissionModeBypassPermissions, &execute, true},
	} {
		id, handled := permissionPolicy(test.mode, acpsdk.RequestPermissionRequest{
			ToolCall: acpsdk.ToolCallUpdate{Kind: test.kind}, Options: options,
		})
		if handled != test.handled || (handled && id != "once") {
			t.Errorf("permissionPolicy(%q) = (%q, %v)", test.mode, id, handled)
		}
	}
}

func TestOtherOpenCodeHarnessCannotResumePersistentConversation(t *testing.T) {
	for _, test := range []struct {
		name, version string
		owner, other  func() ports.ChatDriver
	}{
		{name: "v1 as v2", version: "1.18.33", owner: func() ports.ChatDriver { return opencodeacp.New(opencode.New(), nil) }, other: func() ports.ChatDriver { return New(opencodev2.New(), nil) }},
		{name: "v2 as v1", version: "2.0.0", owner: func() ports.ChatDriver { return New(opencodev2.New(), nil) }, other: func() ports.ChatDriver { return opencodeacp.New(opencode.New(), nil) }},
	} {
		t.Run(test.name, func(t *testing.T) {
			writeOpenCodeACPExecutable(t, test.version)
			dataDir, workspace := t.TempDir(), t.TempDir()
			owner, err := test.owner().Start(context.Background(), ports.ChatStartConfig{
				SessionID: "shared-ao-session", DataDir: dataDir, WorkspacePath: workspace,
			})
			if err != nil {
				t.Fatalf("owner Start: %v", err)
			}
			providerID := owner.ProviderConversationID()
			if err := owner.Close(); err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() {
				ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
				defer cancel()
				_ = persistenthost.Shutdown(ctx, dataDir, "shared-ao-session")
			})

			_, err = test.other().Resume(context.Background(), ports.ChatResumeConfig{
				SessionID: "shared-ao-session", DataDir: dataDir, WorkspacePath: workspace,
				ProviderConversationID: providerID,
			})
			if !errors.Is(err, ports.ErrChatResumeFailed) {
				t.Fatalf("cross-harness Resume error = %v, want ErrChatResumeFailed", err)
			}
		})
	}
}

func TestOtherOpenCodeHarnessCannotResumeColdConversation(t *testing.T) {
	for _, test := range []struct {
		name, version, otherVersion string
		owner, other                func() ports.ChatDriver
	}{
		{name: "v1 as v2", version: "1.18.33", otherVersion: "2.0.0", owner: func() ports.ChatDriver { return opencodeacp.New(opencode.New(), nil) }, other: func() ports.ChatDriver { return New(opencodev2.New(), nil) }},
		{name: "v2 as v1", version: "2.0.0", otherVersion: "1.18.33", owner: func() ports.ChatDriver { return New(opencodev2.New(), nil) }, other: func() ports.ChatDriver { return opencodeacp.New(opencode.New(), nil) }},
	} {
		t.Run(test.name, func(t *testing.T) {
			_, calls := writeOpenCodeACPExecutable(t, test.version)
			dataDir, workspace := t.TempDir(), t.TempDir()
			owner, err := test.owner().Start(context.Background(), ports.ChatStartConfig{
				SessionID: "cold-ao-session", DataDir: dataDir, WorkspacePath: workspace,
			})
			if err != nil {
				t.Fatalf("owner Start: %v", err)
			}
			providerID := owner.ProviderConversationID()
			if err := owner.Close(); err != nil {
				t.Fatal(err)
			}
			shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			if err := persistenthost.Shutdown(shutdownCtx, dataDir, "cold-ao-session"); err != nil {
				t.Fatalf("stop original host: %v", err)
			}
			same, err := test.owner().Resume(context.Background(), ports.ChatResumeConfig{
				SessionID: "cold-ao-session", DataDir: dataDir, WorkspacePath: workspace,
				ProviderConversationID: providerID,
			})
			if err != nil {
				t.Fatalf("same-harness cold Resume: %v", err)
			}
			if same.ProviderConversationID() != providerID {
				t.Fatalf("durable provider ID changed: got %q want %q", same.ProviderConversationID(), providerID)
			}
			data, err := os.ReadFile(calls)
			if err != nil {
				t.Fatal(err)
			}
			if !strings.Contains(string(data), "session/resume:opencode-v2-provider\n") ||
				strings.Contains(string(data), "session/resume:ao-harness:") {
				t.Fatalf("resume did not send the raw provider ID:\n%s", data)
			}
			if err := same.Close(); err != nil {
				t.Fatal(err)
			}
			shutdownCtx, cancel = context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			if err := persistenthost.Shutdown(shutdownCtx, dataDir, "cold-ao-session"); err != nil {
				t.Fatalf("stop same-harness resumed host: %v", err)
			}
			t.Setenv("AO_TEST_OPENCODE_VERSION", test.otherVersion)

			resumed, err := test.other().Resume(context.Background(), ports.ChatResumeConfig{
				SessionID: "cold-ao-session", DataDir: dataDir, WorkspacePath: workspace,
				ProviderConversationID: providerID,
			})
			if err == nil {
				_ = resumed.(ports.ChatProviderTerminator).Terminate()
				t.Fatal("cross-harness cold Resume succeeded")
			}
			if !errors.Is(err, ports.ErrChatResumeFailed) {
				t.Fatalf("cross-harness cold Resume error = %v, want ErrChatResumeFailed", err)
			}
		})
	}
}

// OpenCode 2.2.7 added `_session/steering` and advertises it in the ACP
// handshake. Steer must follow that handshake through the real OpenCode 2
// binding and AO's persistent chat host: offered and delivered when the agent
// advertises it, and absent on earlier 2.x builds, which leaves Chat on its
// normal queue.
func TestOpenCodeV2SteeringFollowsTheHandshake(t *testing.T) {
	for _, test := range []struct {
		name, version string
		steering      bool
	}{
		{name: "advertised by 2.2.7", version: "2.2.7", steering: true},
		{name: "absent before 2.2.7", version: "2.2.6"},
	} {
		t.Run(test.name, func(t *testing.T) {
			_, calls := writeOpenCodeACPExecutable(t, test.version)
			if test.steering {
				t.Setenv("AO_TEST_OPENCODE_V2_STEERING", "1")
			}
			ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
			defer cancel()
			conversation, err := New(opencodev2.New(), nil).Start(ctx, ports.ChatStartConfig{
				SessionID: "v2-steer", DataDir: t.TempDir(), WorkspacePath: t.TempDir(),
			})
			if err != nil {
				t.Fatalf("Start: %v", err)
			}
			defer func() { _ = conversation.(ports.ChatProviderTerminator).Terminate() }()
			if got := conversation.Capabilities()[ports.ChatCapabilitySteer]; got != test.steering {
				t.Fatalf("steer capability = %v, want %v", got, test.steering)
			}
			if !test.steering {
				return
			}

			ref, err := conversation.SendTurn(ctx, ports.ChatUserMessage{
				Text: "Edit prod.yaml", ClientMessageID: "first", Origin: domain.MessageOriginHuman,
			})
			if err != nil {
				t.Fatalf("SendTurn: %v", err)
			}
			if starter, ok := conversation.(ports.ChatDeferredTurnStarter); ok {
				if err := starter.StartDeferredTurn(ref.ProviderTurnID); err != nil {
					t.Fatalf("StartDeferredTurn: %v", err)
				}
			}
			// StartDeferredTurn sends session/prompt from a goroutine. Steer only
			// once the fake has logged it, so the steer cannot overtake the prompt.
			waitForCall(ctx, t, calls, "session/prompt:")
			steerer := conversation.(ports.ChatSteerer)
			if _, err := steerer.Steer(ctx, ref.ProviderTurnID, ports.ChatUserMessage{Text: "too late"}); !errors.Is(err, ports.ErrChatNoSteerableTurn) {
				t.Fatalf("promptRequired steer error = %v, want ErrChatNoSteerableTurn", err)
			}
			landed, err := steerer.Steer(ctx, ref.ProviderTurnID, ports.ChatUserMessage{Text: "edit staging.yaml instead"})
			if err != nil {
				t.Fatalf("Steer: %v", err)
			}
			if landed.ProviderTurnID != ref.ProviderTurnID {
				t.Fatalf("steer landed in %q, want the running turn %q", landed.ProviderTurnID, ref.ProviderTurnID)
			}
			for completed := false; !completed; {
				select {
				case event := <-conversation.Events():
					if event.ProviderEventID != "" {
						if acknowledger, ok := conversation.(ports.ChatProviderEventAcknowledger); ok {
							_ = acknowledger.AcknowledgeProviderEvent(ctx, event.ProviderEventID)
						}
					}
					if event.Kind == ports.ChatEventTurnCompleted {
						if event.TurnState != domain.TurnStateCompleted {
							t.Fatalf("steered turn state = %q (%v)", event.TurnState, event.Err)
						}
						completed = true
					}
				case <-ctx.Done():
					t.Fatal("steered turn never completed")
				}
			}

			data, err := os.ReadFile(calls)
			if err != nil {
				t.Fatal(err)
			}
			for _, want := range []string{"steer:too late|promptRequired\n", "steer:edit staging.yaml instead|promptRequired\n"} {
				if !strings.Contains(string(data), want) {
					t.Fatalf("OpenCode did not receive %q over _session/steering:\n%s", strings.TrimSpace(want), data)
				}
			}
		})
	}
}

// waitForCall waits until the fake OpenCode has logged a request whose line
// starts with prefix. The fake reads requests in order, so anything sent after
// this returns reaches it after that request.
func waitForCall(ctx context.Context, t *testing.T, calls, prefix string) {
	t.Helper()
	for {
		if data, err := os.ReadFile(calls); err == nil {
			for _, line := range strings.Split(string(data), "\n") {
				if strings.HasPrefix(line, prefix) {
					return
				}
			}
		}
		select {
		case <-ctx.Done():
			t.Fatalf("fake OpenCode never received %q", prefix)
		case <-time.After(10 * time.Millisecond):
		}
	}
}

func TestFailureOriginStack(t *testing.T) {
	err := validateTurnSettings(ports.PermissionModeDefault, ports.ChatTurnSettings{Model: "invalid"})
	if !errors.Is(err, ports.ErrChatConfigOptionInvalid) {
		t.Fatalf("error = %v, want wrapped cause", err)
	}
	errorstest.RequireOriginStack(t, err, "adapters/chatdriver/opencodev2acp")
}
