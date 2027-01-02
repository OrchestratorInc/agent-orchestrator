package bridgeacp

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"

	acpsdk "github.com/coder/acp-go-sdk"

	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

const (
	fakePerplexityEnv     = "AO_FAKE_PERPLEXITY_DIR"
	fakePerplexitySession = "4084a3f1-e0e3-4f0d-9e84-2a05e0e4b08b"
)

// runFakePerplexity lets the test binary stand in for the CLI, so these tests also run on Windows.
func runFakePerplexity(dir string, args []string) int {
	read := func(name string) string {
		content, _ := os.ReadFile(filepath.Join(dir, name)) //nolint:gosec // test-only path
		return string(content)
	}
	switch strings.Join(args, " ") {
	case "device status --json":
		fmt.Print(read("device"))
		return 0
	case "computer session pending " + fakePerplexitySession + " --json":
		fmt.Print(read("pending"))
		return 0
	}
	stdin, _ := io.ReadAll(os.Stdin)
	if err := os.WriteFile(filepath.Join(dir, "turn"), []byte(strings.Join(args, " ")+" <<"+string(stdin)), 0o600); err != nil {
		return 1
	}
	fmt.Println(`{"type":"session.started","thread_id":"` + fakePerplexitySession + `"}`)
	events := read("events")
	for i, flag := range args {
		if flag != "--attach" || i+1 == len(args) {
			continue
		}
		var def struct{ ID string }
		data, err := os.ReadFile(args[i+1])
		if err != nil || json.Unmarshal(data, &def) != nil || def.ID == "" || strings.Contains(string(data), "fixture-only") {
			return 1
		}
		events = strings.ReplaceAll(events, "BROWSER_ID", def.ID)
	}
	fmt.Println(events)
	if strings.Contains(read("events"), "turn.failed") {
		return 1
	}
	return 0
}

func TestPerplexityBrowserRequiresCompletedAnswerAndApproval(t *testing.T) {
	dir := t.TempDir()
	t.Setenv(fakePerplexityEnv, dir)
	t.Setenv("AO_BROWSER_RUN_COMMAND", "/unused/ao")
	t.Setenv("AO_BROWSER_CAPABILITY", "fixture-only")
	t.Setenv("AO_SESSION_ID", "test")
	t.Setenv("AO_AGENT_BROWSER_URL", "")
	t.Setenv("AO_BROWSER_SCRIPTS", "1")
	provider, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	recipe := perplexityRecipe
	recipe.Models = nil
	a := newAgent(ServeConfig{Recipe: recipe, Provider: provider, StateDir: t.TempDir(), Mode: ports.PermissionModeBypassPermissions})
	client := &refusingBrowserClient{}
	a.conn = client
	session, err := a.NewSession(t.Context(), acpsdk.NewSessionRequest{Cwd: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	const (
		answer   = `{"type":"item.completed","item":{"kind":"answer_markdown","markdown":"{\"id\":\"BROWSER_ID\",\"browser_run\":{\"code\":\"example()\"}}"}}` + "\n"
		complete = `{"type":"turn.completed","status":"completed"}`
		idle     = `{"id":"` + fakePerplexitySession + `","pending":null}`
	)
	for _, tc := range []struct {
		name, pending, events string
		want                  int
	}{
		{"incomplete", "", answer, 0},
		{"pending", "unknown", answer + complete, 0},
		{"thought", idle, strings.Replace(answer, "answer_markdown", "note", 1) + complete, 0},
		{"multiple", idle, answer + answer + complete, 0},
		{"wrong status", idle, answer + strings.Replace(complete, `"status":"completed"`, `"status":"failed"`, 1), 0},
		{"reply", idle, answer + complete, 1},
	} {
		for file, value := range map[string]string{"pending": tc.pending, "events": tc.events} {
			if err := os.WriteFile(filepath.Join(dir, file), []byte(value), 0o600); err != nil {
				t.Fatal(err)
			}
		}
		_, err = a.Prompt(t.Context(), acpsdk.PromptRequest{SessionId: session.SessionId, Prompt: prompt("test")})
		if err != nil || len(client.requests) != tc.want {
			t.Fatalf("%s: %d approvals, want %d, err=%v", tc.name, len(client.requests), tc.want, err)
		}
	}
}

func TestPerplexityChatFollowsThisComputersDeviceID(t *testing.T) {
	const (
		oldID    = `{"state":"connected","device_id":"device-old"}`
		newID    = `{"state":"connected","device_id":"device-new"}`
		idle     = `{"id":"` + fakePerplexitySession + `","pending":null}`
		asking   = `{"id":"` + fakePerplexitySession + `","pending":{"kind":"questions"}}`
		declined = `{"type":"item.completed","item":{"id":"s1","kind":"step","title":"Switching devices","tool_name":"device_switch","status":"failed"}}`
		switched = `{"type":"item.completed","item":{"id":"s1","kind":"step","title":"Switched to laptop","tool_name":"device_switch","status":"completed"}}`
		retired  = `{"type":"item.completed","item":{"id":"s1","kind":"step","title":"Ran ls","tool_name":"bash","status":"failed"}}`
		ran      = `{"type":"item.completed","item":{"id":"s1","kind":"step","title":"Ran ls","tool_name":"bash","status":"completed"}}`
		failed   = `{"type":"turn.failed","error":"no network"}`
	)
	type step struct {
		name, device, pending, events string
		note                          bool
	}
	first := step{name: "first turn", device: oldID}
	for name, steps := range map[string][]step{
		"note repeats until the switch happens": {
			first,
			{name: "same device", device: oldID},
			{name: "signed out", device: `{"state":"offline","device_id":"device-old"}`},
			{name: "unreadable status", device: "broken"},
			{name: "failed turn", device: newID, pending: idle, events: failed, note: true},
			{name: "ignored", device: newID, pending: idle, note: true},
			{name: "command on the retired device", device: newID, pending: idle, events: retired, note: true},
			{name: "declined", device: newID, pending: idle, events: declined, note: true},
			{name: "switched", device: newID, pending: idle, events: switched, note: true},
			{name: "settled", device: newID, pending: idle},
		},
		"a command that runs shows the device works": {
			first,
			{name: "ran elsewhere", device: newID, pending: idle, events: ran, note: true},
			{name: "settled", device: newID, pending: idle},
		},
		"a possible answer is sent unchanged": {
			first,
			{name: "answer", device: newID, pending: asking, events: ran},
			{name: "unknown", device: newID, pending: "broken", events: ran},
			{name: "next message", device: newID, pending: idle, events: switched, note: true},
			{name: "settled", device: newID, pending: idle},
		},
	} {
		t.Run(name, func(t *testing.T) {
			dir, stateDir, workspace, ctx := t.TempDir(), t.TempDir(), t.TempDir(), context.Background()
			t.Setenv(fakePerplexityEnv, dir)
			provider, err := os.Executable()
			if err != nil {
				t.Fatal(err)
			}
			updates := &recordingUpdater{}
			open := func() *agent {
				a := newTestAgent(t, provider, stateDir, updates)
				a.cfg.Recipe = perplexityRecipe
				a.cfg.Recipe.Models = nil
				return a
			}
			a := open()
			created, err := a.NewSession(ctx, acpsdk.NewSessionRequest{Cwd: workspace})
			if err != nil {
				t.Fatal(err)
			}
			for _, step := range steps {
				for file, content := range map[string]string{"device": step.device, "pending": step.pending, "events": step.events} {
					if err := os.WriteFile(filepath.Join(dir, file), []byte(content), 0o600); err != nil {
						t.Fatal(err)
					}
				}
				_, err := a.Prompt(ctx, acpsdk.PromptRequest{SessionId: created.SessionId, Prompt: prompt("hi")})
				if (err != nil) != (step.events == failed) {
					t.Fatalf("%s: err = %v", step.name, err)
				}
				turn, err := os.ReadFile(filepath.Join(dir, "turn"))
				if err != nil {
					t.Fatal(err)
				}
				_, stdin, _ := strings.Cut(string(turn), " <<")
				if !step.note && stdin != "hi" {
					t.Errorf("%s: prompt = %q, want it unchanged", step.name, stdin)
				}
				if step.note && (!strings.Contains(stdin, "device-new") || !strings.Contains(stdin, workspace) || !strings.HasSuffix(stdin, "\n\nhi")) {
					t.Errorf("%s: prompt = %q, want the note naming device-new and %s", step.name, stdin, workspace)
				}
				// Each turn runs in a restarted bridge, so the device has to be remembered on disk.
				a = open()
				if _, err := a.LoadSession(ctx, acpsdk.LoadSessionRequest{SessionId: created.SessionId}); err != nil {
					t.Fatal(err)
				}
			}
			for _, text := range updates.texts() {
				if strings.Contains(text, "device-new") {
					t.Fatalf("the note reached the Chat transcript: %q", text)
				}
			}
		})
	}
}

// Sessions saved before AO recorded the device may already be stuck on a retired one, and a model change forks them.
func TestPerplexityChatMovesASessionWithNoRecordedDevice(t *testing.T) {
	for model, want := range map[string]string{"": "--resume p1", "high": "--fork p1 --model high"} {
		invocation, err := perplexityRecipe.Build(Turn{Prompt: "retry", Cwd: "/w", NativeID: "p1", Model: model, Device: "device-new"})
		if err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(strings.Join(invocation.Args, " "), want) || !strings.Contains(invocation.Stdin, "device-new") || !strings.HasSuffix(invocation.Stdin, "\n\nretry") {
			t.Fatalf("model %q: invocation = %+v", model, invocation)
		}
	}
}
func TestStopDuringTheDeviceCheckCancelsTheTurn(t *testing.T) {
	dir, ctx := t.TempDir(), context.Background()
	t.Setenv(fakePerplexityEnv, dir)
	provider, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	a := newTestAgent(t, provider, t.TempDir(), &recordingUpdater{})
	created, err := a.NewSession(ctx, acpsdk.NewSessionRequest{Cwd: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	a.cfg.Recipe = perplexityRecipe
	a.cfg.Recipe.Device = func(context.Context, string, Turn) string {
		_ = a.Cancel(ctx, acpsdk.CancelNotification{SessionId: created.SessionId})
		return "device-new"
	}
	response, err := a.Prompt(ctx, acpsdk.PromptRequest{SessionId: created.SessionId, Prompt: prompt("hi")})
	if err != nil || response.StopReason != acpsdk.StopReasonCancelled {
		t.Fatalf("response = %+v, %v", response, err)
	}
	if _, err := os.Stat(filepath.Join(dir, "turn")); !os.IsNotExist(err) {
		t.Fatalf("the stopped turn still ran: %v", err)
	}
}
