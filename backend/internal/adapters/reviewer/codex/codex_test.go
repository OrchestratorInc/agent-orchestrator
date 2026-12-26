package codex

import (
	"context"
	"os"
	"path/filepath"
	"runtime"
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

func useFakeCodexBinary(t *testing.T) {
	t.Helper()
	binDir := t.TempDir()
	name := "codex"
	if runtime.GOOS == "windows" {
		name = "codex.exe"
	}
	if err := os.WriteFile(filepath.Join(binDir, name), []byte("#!/bin/sh\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", binDir)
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

func TestReviewerReportsActivityHooks(t *testing.T) {
	if !New().ReviewActivityHooks() {
		t.Fatal("Codex reviewer must advertise its launch-scoped active/idle hooks")
	}
}

func TestReviewCommandEmitsConfiguredCodexEffort(t *testing.T) {
	useFakeCodexBinary(t)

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

func TestReviewCommandKeepsSystemPromptFileOptionPair(t *testing.T) {
	useFakeCodexBinary(t)

	const systemFile = "/ao/prompts/reviewer/system.md"
	got, err := New().ReviewCommand(context.Background(), ports.ReviewInvocation{
		SystemPromptFile: systemFile,
	})
	if err != nil {
		t.Fatalf("ReviewCommand: %v", err)
	}
	if slices.Contains(got.Argv, "--") {
		t.Fatalf("empty prompt should not add an option terminator: %q", got.Argv)
	}
	idx := slices.Index(got.Argv, "model_instructions_file="+systemFile)
	if idx <= 0 || got.Argv[idx-1] != "-c" {
		t.Fatalf("model_instructions_file option split from -c: %q", got.Argv)
	}
	if sandbox := slices.Index(got.Argv, "--sandbox"); sandbox < 0 || sandbox+1 >= len(got.Argv) || got.Argv[sandbox+1] != "read-only" {
		t.Fatalf("read-only sandbox missing from review command: %q", got.Argv)
	}
}

func TestReviewRestoreCommand(t *testing.T) {
	useFakeCodexBinary(t)
	t.Setenv("AO_PORT", "3103")
	t.Setenv("AO_DATA_DIR", "/wrong/data")
	t.Setenv("AO_RUN_FILE", "/wrong/running.json")
	t.Setenv("AO_REVIEW_WORKER_SESSION_ID", "wrong-worker")
	t.Setenv("AO_REVIEW_HARNESS", "opencode-v2")

	const nativeID = "00000000-0000-4000-8000-000000000001"
	const prompt = "--review this head\nKeep the second line."

	tests := []struct {
		name   string
		runID  string
		prompt string
	}{
		{name: "with task", runID: "rerun-1", prompt: prompt},
		{name: "no task"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got, ok, err := New().ReviewRestoreCommand(context.Background(), ports.ReviewInvocation{
				ReviewerID:       "review-w1",
				WorkerSessionID:  "w1",
				RunID:            tt.runID,
				AgentSessionID:   nativeID,
				WorkspacePath:    "/ws/w1",
				DataDir:          "/tmp/ao data",
				RunFilePath:      "/tmp/ao data/running.json",
				SystemPromptFile: "/ao/prompts/reviewer/system.md",
				Prompt:           tt.prompt,
			})
			if err != nil || !ok || !got.NativeResumed || got.AgentSessionID != nativeID {
				t.Fatalf("restore = %+v, ok=%t, err=%v", got, ok, err)
			}
			if len(got.Argv) < 3 || got.Argv[1] != "resume" {
				t.Fatalf("expected a native resume command, got %q", got.Argv)
			}
			options := got.Argv
			if end := slices.Index(got.Argv, "--"); end >= 0 {
				if tt.prompt == "" || !slices.Equal(got.Argv[end+1:], []string{tt.prompt}) {
					t.Fatalf("only the review task should follow the option terminator: %q", got.Argv)
				}
				options = got.Argv[:end]
			} else if tt.prompt != "" {
				t.Fatalf("review task missing from resume command: %q", got.Argv)
			}
			sandbox := slices.Index(options, "--sandbox")
			if sandbox < 0 || sandbox+1 >= len(options) || options[sandbox+1] != "read-only" {
				t.Fatalf("read-only sandbox missing from resume options: %q", options)
			}
			if !slices.Contains(options, nativeID) {
				t.Fatalf("resume session id missing from options: %q", options)
			}
			for _, pair := range [][2]string{
				{"-c", `shell_environment_policy.set.AO_PORT="3103"`},
				{"-c", `shell_environment_policy.set.AO_RUN_FILE="/tmp/ao data/running.json"`},
				{"-c", `shell_environment_policy.set.AO_REVIEW_WORKER_SESSION_ID="w1"`},
				{"-c", `shell_environment_policy.set.AO_REVIEW_HARNESS="codex"`},
				{"-c", `shell_environment_policy.set.AO_DATA_DIR="/tmp/ao data"`},
				{"--ask-for-approval", "on-request"},
			} {
				idx := slices.Index(options, pair[1])
				if idx <= 0 || options[idx-1] != pair[0] {
					t.Fatalf("resume options missing %q directly after %q: %q", pair[1], pair[0], options)
				}
			}
		})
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
