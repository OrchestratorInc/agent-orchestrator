package bridgeacp

import (
	"context"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"

	acpsdk "github.com/coder/acp-go-sdk"
)

const fakePerplexityEnv = "AO_FAKE_PERPLEXITY_DIR"

// runFakePerplexity lets the test binary stand in for the CLI, so these tests also run on Windows.
func runFakePerplexity(dir string, args []string) int {
	if strings.Join(args, " ") == "device status --json" {
		status, _ := os.ReadFile(filepath.Join(dir, "device")) //nolint:gosec // test-only path
		fmt.Print(string(status))
		return 0
	}
	stdin, _ := io.ReadAll(os.Stdin)
	if err := os.WriteFile(filepath.Join(dir, "turn"), []byte(strings.Join(args, " ")+" <<"+string(stdin)), 0o600); err != nil {
		return 1
	}
	fmt.Println(`{"type":"session.started","thread_id":"p1"}`)
	if _, err := os.Stat(filepath.Join(dir, "fail")); err == nil {
		fmt.Println(`{"type":"turn.failed","error":"no network"}`)
		return 1
	}
	return 0
}

func TestPerplexityChatFollowsThisComputersDeviceID(t *testing.T) {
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
	for _, step := range []struct {
		name, device string
		fail         bool
		noteFor      string
	}{
		{name: "first turn", device: `{"state":"connected","device_id":"device-old"}`},
		{name: "same device", device: `{"state":"connected","device_id":"device-old"}`},
		{name: "signed out", device: `{"state":"offline","device_id":"device-old"}`},
		{name: "unreadable status", device: "broken"},
		{name: "new sign-in, failed turn", device: `{"state":"connected","device_id":"device-new"}`, fail: true, noteFor: "device-new"},
		{name: "retry after the failure", device: `{"state":"connected","device_id":"device-new"}`, noteFor: "device-new"},
		{name: "already moved", device: `{"state":"connected","device_id":"device-new"}`},
	} {
		if err := os.WriteFile(filepath.Join(dir, "device"), []byte(step.device), 0o600); err != nil {
			t.Fatal(err)
		}
		_ = os.Remove(filepath.Join(dir, "fail"))
		if step.fail {
			if err := os.WriteFile(filepath.Join(dir, "fail"), nil, 0o600); err != nil {
				t.Fatal(err)
			}
		}
		_, err := a.Prompt(ctx, acpsdk.PromptRequest{SessionId: created.SessionId, Prompt: prompt("hi")})
		if (err != nil) != step.fail {
			t.Fatalf("%s: err = %v", step.name, err)
		}
		turn, err := os.ReadFile(filepath.Join(dir, "turn"))
		if err != nil {
			t.Fatal(err)
		}
		_, stdin, _ := strings.Cut(string(turn), " <<")
		if step.noteFor == "" && stdin != "hi" {
			t.Errorf("%s: prompt = %q, want it unchanged", step.name, stdin)
		}
		if step.noteFor != "" && (!strings.Contains(stdin, step.noteFor) || !strings.Contains(stdin, workspace) || !strings.HasSuffix(stdin, "\n\nhi")) {
			t.Errorf("%s: prompt = %q, want it to name %s and %s", step.name, stdin, step.noteFor, workspace)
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
}

// Sessions saved before AO recorded the device may already be stuck on a retired one.
func TestPerplexityChatMovesASessionWithNoRecordedDevice(t *testing.T) {
	invocation, err := perplexityRecipe.Build(Turn{Prompt: "retry", Cwd: "/w", NativeID: "p1", Device: "device-new"})
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(strings.Join(invocation.Args, " "), "--resume p1") || !strings.Contains(invocation.Stdin, "device-new") || !strings.HasSuffix(invocation.Stdin, "\n\nretry") {
		t.Fatalf("invocation = %+v", invocation)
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
	a.cfg.Recipe.Device = func(context.Context, string) string {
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
