package codex

import (
	"context"
	"os"
	"path/filepath"
	"slices"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

type captureAgent struct {
	got        ports.LaunchConfig
	gotRestore ports.RestoreConfig
}

func (a *captureAgent) GetConfigSpec(context.Context) (ports.ConfigSpec, error) {
	return ports.ConfigSpec{}, nil
}
func (a *captureAgent) GetLaunchCommand(_ context.Context, cfg ports.LaunchConfig) ([]string, error) {
	a.got = cfg
	return []string{"agent", "--", cfg.Prompt}, nil
}
func (a *captureAgent) GetPromptDeliveryStrategy(context.Context, ports.LaunchConfig) (ports.PromptDeliveryStrategy, error) {
	return ports.PromptDeliveryInCommand, nil
}
func (a *captureAgent) GetAgentHooks(context.Context, ports.WorkspaceHookConfig) error { return nil }
func (a *captureAgent) GetRestoreCommand(_ context.Context, cfg ports.RestoreConfig) ([]string, bool, error) {
	a.gotRestore = cfg
	id := cfg.Session.Metadata[ports.MetadataKeyAgentSessionID]
	if id == "" {
		return nil, false, nil
	}
	return []string{"agent", "resume", id}, true, nil
}
func (a *captureAgent) SessionInfo(context.Context, ports.SessionRef) (ports.SessionInfo, bool, error) {
	return ports.SessionInfo{}, false, nil
}

func TestReviewCommandUsesReadOnlySandbox(t *testing.T) {
	t.Setenv("AO_PORT", "3103")
	t.Setenv("AO_DATA_DIR", "/wrong/data")
	t.Setenv("AO_RUN_FILE", "/wrong/running.json")
	t.Setenv("AO_REVIEW_WORKER_SESSION_ID", "wrong-worker")
	t.Setenv("AO_REVIEW_HARNESS", "opencode-v2")
	agent := &captureAgent{}
	r := &Reviewer{agent: agent}

	got, err := r.ReviewCommand(context.Background(), ports.ReviewInvocation{
		ReviewerID:      "review-w1",
		WorkerSessionID: "w1",
		WorkspacePath:   "/ws/w1",
		DataDir:         "/tmp/ao data",
		RunFilePath:     "/tmp/ao data/running.json",
		Prompt:          "review it",
		SystemPrompt:    "review only",
	})
	if err != nil {
		t.Fatalf("ReviewCommand: %v", err)
	}

	want := []string{
		"agent",
		"--sandbox", "read-only",
		"-c", `shell_environment_policy.set.AO_PORT="3103"`,
		"-c", `shell_environment_policy.set.AO_DATA_DIR="/tmp/ao data"`,
		"-c", `shell_environment_policy.set.AO_RUN_FILE="/tmp/ao data/running.json"`,
		"-c", `shell_environment_policy.set.AO_REVIEW_WORKER_SESSION_ID="w1"`,
		"-c", `shell_environment_policy.set.AO_REVIEW_HARNESS="codex"`,
		"--", "review it",
	}
	if !slices.Equal(got.Argv, want) {
		t.Fatalf("argv = %#v, want %#v", got.Argv, want)
	}
	if agent.got.Permissions != ports.PermissionModeAuto {
		t.Fatalf("permissions = %q, want auto", agent.got.Permissions)
	}
	if agent.got.SystemPrompt != "review only" {
		t.Fatalf("system prompt = %q", agent.got.SystemPrompt)
	}
}

func TestReviewCommandEmitsConfiguredCodexEffort(t *testing.T) {
	binDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(binDir, "codex"), []byte("#!/bin/sh\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", binDir)

	got, err := New().ReviewCommand(context.Background(), ports.ReviewInvocation{
		Config: ports.AgentConfig{Effort: "high"},
		Prompt: "review it",
	})
	if err != nil {
		t.Fatalf("ReviewCommand: %v", err)
	}
	if !slices.Contains(got.Argv, "model_reasoning_effort='high'") {
		t.Fatalf("review command %#v missing configured Codex effort", got.Argv)
	}
}

func TestReviewMessageReturnsTaskPrompt(t *testing.T) {
	got, err := (&Reviewer{}).ReviewMessage(context.Background(), ports.ReviewInvocation{Prompt: "next review"})
	if err != nil {
		t.Fatalf("ReviewMessage: %v", err)
	}
	if got != "next review" {
		t.Fatalf("message = %q", got)
	}
}

func TestReviewCancelSendsSingleEscapeInput(t *testing.T) {
	spec, err := (&Reviewer{}).ReviewCancel(context.Background())
	if err != nil {
		t.Fatalf("ReviewCancel: %v", err)
	}
	if spec.Mode != ports.ReviewCancelInput {
		t.Fatalf("cancel mode = %q, want %q", spec.Mode, ports.ReviewCancelInput)
	}
	if spec.Input != "\x1b" || len(spec.Inputs) != 0 {
		t.Fatalf("input = %q inputs = %#v, want single escape input", spec.Input, spec.Inputs)
	}
}

func TestReviewCommandUsesHiddenSystemPromptFile(t *testing.T) {
	agent := &captureAgent{}
	r := &Reviewer{agent: agent}

	if _, err := r.ReviewCommand(context.Background(), ports.ReviewInvocation{
		Prompt:           "Start the AO review task.",
		SystemPromptFile: "/ao/prompts/reviewer/system.md",
	}); err != nil {
		t.Fatalf("ReviewCommand: %v", err)
	}
	if agent.got.Prompt != "Start the AO review task." || agent.got.SystemPrompt != "" || agent.got.SystemPromptFile != "/ao/prompts/reviewer/system.md" {
		t.Fatalf("launch config = %+v", agent.got)
	}
}

func TestReviewRestoreCommandUsesNativeSessionIDAndReadOnlySandbox(t *testing.T) {
	t.Setenv("AO_PORT", "3103")
	t.Setenv("AO_DATA_DIR", "/wrong/data")
	t.Setenv("AO_RUN_FILE", "/wrong/running.json")
	t.Setenv("AO_REVIEW_WORKER_SESSION_ID", "wrong-worker")
	t.Setenv("AO_REVIEW_HARNESS", "opencode-v2")
	agent := &captureAgent{}
	r := &Reviewer{agent: agent}

	got, ok, err := r.ReviewRestoreCommand(context.Background(), ports.ReviewInvocation{
		ReviewerID:       "review-w1",
		WorkerSessionID:  "w1",
		AgentSessionID:   "codex-native-1",
		WorkspacePath:    "/ws/w1",
		DataDir:          "/tmp/ao data",
		RunFilePath:      "/tmp/ao data/running.json",
		SystemPromptFile: "/ao/prompts/reviewer/system.md",
	})
	if err != nil {
		t.Fatalf("ReviewRestoreCommand: %v", err)
	}
	if !ok {
		t.Fatal("ReviewRestoreCommand ok = false, want true")
	}
	if !got.NativeResumed {
		t.Fatal("ReviewRestoreCommand did not report native resume")
	}
	want := []string{
		"agent", "resume", "codex-native-1",
		"--sandbox", "read-only",
		"-c", `shell_environment_policy.set.AO_PORT="3103"`,
		"-c", `shell_environment_policy.set.AO_DATA_DIR="/tmp/ao data"`,
		"-c", `shell_environment_policy.set.AO_RUN_FILE="/tmp/ao data/running.json"`,
		"-c", `shell_environment_policy.set.AO_REVIEW_WORKER_SESSION_ID="w1"`,
		"-c", `shell_environment_policy.set.AO_REVIEW_HARNESS="codex"`,
	}
	if !slices.Equal(got.Argv, want) {
		t.Fatalf("argv = %#v, want %#v", got.Argv, want)
	}
	if agent.gotRestore.Session.ID != "review-w1" || agent.gotRestore.Session.WorkspacePath != "/ws/w1" {
		t.Fatalf("restore session = %+v", agent.gotRestore.Session)
	}
	if agent.gotRestore.Session.Metadata[ports.MetadataKeyAgentSessionID] != "codex-native-1" {
		t.Fatalf("restore metadata = %#v", agent.gotRestore.Session.Metadata)
	}
	if agent.gotRestore.Permissions != ports.PermissionModeAuto {
		t.Fatalf("restore permissions = %q, want auto", agent.gotRestore.Permissions)
	}
}

func TestReviewCommandClearsAmbientWorkerWhenInvocationHasNone(t *testing.T) {
	t.Setenv("AO_REVIEW_WORKER_SESSION_ID", "wrong-worker")
	r := &Reviewer{agent: &captureAgent{}}
	got, err := r.ReviewCommand(context.Background(), ports.ReviewInvocation{Prompt: "preflight"})
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Contains(got.Argv, `shell_environment_policy.set.AO_REVIEW_WORKER_SESSION_ID=""`) {
		t.Fatalf("review command did not clear ambient reviewer identity: %v", got.Argv)
	}
}

func TestReviewRestoreCommandKeepsActivePromptAfterOptionTerminator(t *testing.T) {
	binDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(binDir, "codex"), []byte("#!/bin/sh\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", binDir)
	t.Setenv("AO_PORT", "3103")
	const nativeID = "00000000-0000-4000-8000-000000000001"
	const prompt = "--review this head\nKeep the second line."
	got, ok, err := New().ReviewRestoreCommand(context.Background(), ports.ReviewInvocation{
		ReviewerID:      "review-w1",
		WorkerSessionID: "w1",
		RunID:           "rerun-1",
		AgentSessionID:  nativeID,
		WorkspacePath:   t.TempDir(),
		DataDir:         t.TempDir(),
		Prompt:          prompt,
	})
	if err != nil || !ok || !got.NativeResumed || got.AgentSessionID != nativeID {
		t.Fatalf("restore = %+v, ok=%t, err=%v", got, ok, err)
	}
	if len(got.Argv) < 3 || got.Argv[1] != "resume" {
		t.Fatalf("expected a native resume command, got %q", got.Argv)
	}
	end := slices.Index(got.Argv, "--")
	if end < 0 || !slices.Equal(got.Argv[end+1:], []string{prompt}) {
		t.Fatalf("only the review task should follow the option terminator: %q", got.Argv)
	}
	options := got.Argv[:end]
	sandbox := slices.Index(options, "--sandbox")
	if sandbox < 0 || sandbox+1 >= len(options) || options[sandbox+1] != "read-only" {
		t.Fatalf("read-only sandbox missing from resume options: %q", options)
	}
	if !slices.Contains(options, nativeID) || !slices.Contains(options, `shell_environment_policy.set.AO_REVIEW_WORKER_SESSION_ID="w1"`) {
		t.Fatalf("missing native or worker identity in resume arguments: %q", options)
	}
}
