package acp

import (
	"context"
	"io"
	"log/slog"
	"testing"

	acpsdk "github.com/coder/acp-go-sdk"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// An Orchestrator V2 orchestrator never edits files: edit-kind tool calls are
// refused even when the permission policy would grant them automatically.
func TestACPDriverRefusesFileEditsWhenLaunchedWithoutThem(t *testing.T) {
	for _, tc := range []struct {
		name        string
		noFileEdits bool
		kind        acpsdk.ToolKind
		want        acpsdk.PermissionOptionId
	}{
		{"edit refused", true, acpsdk.ToolKindEdit, "reject-once"},
		{"shell still runs", true, acpsdk.ToolKindExecute, "allow-once"},
		{"workers keep edits", false, acpsdk.ToolKindEdit, "allow-once"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			agent := &fakeAgent{promptNoPermission: true}
			driver := New(Config{
				Harness:      domain.HarnessCursor,
				Capabilities: ports.ChatCapabilities{ports.ChatCapabilityApprovals: true},
				Probe:        func(context.Context) error { return nil },
				Launch:       func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
				PermissionPolicy: func(_ ports.PermissionMode, params acpsdk.RequestPermissionRequest) (acpsdk.PermissionOptionId, bool) {
					return params.Options[0].OptionId, true
				},
			}, slog.New(slog.NewTextHandler(io.Discard, nil)))
			driver.useTestProcess(fakeSpawn(agent))
			opened, err := driver.Start(context.Background(), ports.ChatStartConfig{
				WorkspacePath: t.TempDir(), Permissions: ports.PermissionModeBypassPermissions, NoFileEdits: tc.noFileEdits,
			})
			if err != nil {
				t.Fatalf("Start: %v", err)
			}
			defer opened.Close()
			response, err := opened.(*conversation).RequestPermission(context.Background(), acpsdk.RequestPermissionRequest{
				ToolCall: acpsdk.ToolCallUpdate{ToolCallId: "call-1", Kind: acpsdk.Ptr(tc.kind)},
				Options: []acpsdk.PermissionOption{
					{OptionId: "allow-once", Name: "Allow", Kind: acpsdk.PermissionOptionKindAllowOnce},
					{OptionId: "reject-once", Name: "Reject", Kind: acpsdk.PermissionOptionKindRejectOnce},
				},
			})
			if err != nil {
				t.Fatalf("RequestPermission: %v", err)
			}
			if response.Outcome.Selected == nil || response.Outcome.Selected.OptionId != tc.want {
				t.Fatalf("permission response = %#v, want %s", response, tc.want)
			}
		})
	}
}

func TestRefuseFileEditCancelsWithoutARejectOption(t *testing.T) {
	response := refuseFileEdit(acpsdk.RequestPermissionRequest{Options: []acpsdk.PermissionOption{
		{OptionId: "allow-once", Kind: acpsdk.PermissionOptionKindAllowOnce},
	}})
	if response.Outcome.Cancelled == nil {
		t.Fatalf("response = %#v, want cancelled", response)
	}
}

// A binding that cannot deny its own edit tools (Cursor's --force, Gemini's
// auto_edit) launches a no-edit session in the provider's ask-first mode, so every
// edit reaches RequestPermission. A binding that enforces the denial (Claude)
// keeps the user's mode.
func TestACPNoFileEditsLaunchesAskFirst(t *testing.T) {
	for _, tc := range []struct {
		name     string
		enforces bool
		mode     ports.PermissionMode
		want     ports.PermissionMode
	}{
		{"bypass asks", false, ports.PermissionModeBypassPermissions, ports.PermissionModeDefault},
		{"accept edits asks", false, ports.PermissionModeAcceptEdits, ports.PermissionModeDefault},
		{"auto asks", false, ports.PermissionModeAuto, ports.PermissionModeDefault},
		{"ask kept", false, ports.PermissionModeAsk, ports.PermissionModeAsk},
		{"enforcing binding keeps bypass", true, ports.PermissionModeBypassPermissions, ports.PermissionModeBypassPermissions},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var launched ports.PermissionMode
			var modes []ports.PermissionMode
			driver := New(Config{
				Harness:      domain.HarnessCursor,
				Capabilities: ports.ChatCapabilities{ports.ChatCapabilityApprovals: true},
				Probe:        func(context.Context) error { return nil },
				Launch: func(_ context.Context, cfg LaunchConfig) (Launch, error) {
					launched = cfg.Permissions
					return Launch{Command: "fake"}, nil
				},
				SessionMode: func(mode ports.PermissionMode) string {
					modes = append(modes, mode)
					return string(mode)
				},
				EnforcesNoFileEdits: tc.enforces,
			}, slog.New(slog.NewTextHandler(io.Discard, nil)))
			driver.useTestProcess(fakeSpawn(&fakeAgent{promptNoPermission: true}))
			opened, err := driver.Start(context.Background(), ports.ChatStartConfig{
				WorkspacePath: t.TempDir(), Permissions: tc.mode, NoFileEdits: true,
			})
			if err != nil {
				t.Fatalf("Start: %v", err)
			}
			defer opened.Close()
			if launched != tc.want {
				t.Fatalf("launch permissions = %q, want %q", launched, tc.want)
			}
			modeFor, optionsFor, _ := driver.sessionPolicy(
				LaunchConfig{NoFileEdits: true, Permissions: tc.mode}, acpsdk.InitializeResponse{})
			if got := modeFor(tc.mode); got != string(tc.want) {
				t.Fatalf("session mode = %q, want %q", got, tc.want)
			}
			if optionsFor != nil {
				t.Fatalf("a binding without session options keeps none")
			}
		})
	}
}

func TestACPNoFileEditsAskFirstOptions(t *testing.T) {
	var seen ports.PermissionMode
	driver := New(Config{SessionOptions: func(settings ports.ChatTurnSettings) []SessionOption {
		seen = settings.Approval
		return nil
	}}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	_, optionsFor, _ := driver.sessionPolicy(LaunchConfig{NoFileEdits: true}, acpsdk.InitializeResponse{})
	optionsFor(ports.ChatTurnSettings{Approval: ports.PermissionModeAcceptEdits})
	if seen != ports.PermissionModeDefault {
		t.Fatalf("per-turn approval = %q, want default", seen)
	}
}

// With the provider asking first, AO keeps the user's bypass for everything but
// edits, even without a binding permission policy.
func TestACPNoFileEditsKeepsBypassForOtherTools(t *testing.T) {
	conv := &conversation{noFileEdits: true, permissionMode: ports.PermissionModeBypassPermissions}
	options := []acpsdk.PermissionOption{
		{OptionId: "allow-once", Name: "Allow", Kind: acpsdk.PermissionOptionKindAllowOnce},
		{OptionId: "reject-once", Name: "Reject", Kind: acpsdk.PermissionOptionKindRejectOnce},
	}
	for kind, want := range map[acpsdk.ToolKind]acpsdk.PermissionOptionId{
		acpsdk.ToolKindExecute: "allow-once",
		acpsdk.ToolKindEdit:    "reject-once",
	} {
		response, err := conv.RequestPermission(context.Background(), acpsdk.RequestPermissionRequest{
			ToolCall: acpsdk.ToolCallUpdate{ToolCallId: "call-1", Kind: acpsdk.Ptr(kind)}, Options: options,
		})
		if err != nil || response.Outcome.Selected == nil || response.Outcome.Selected.OptionId != want {
			t.Fatalf("%s: response = %#v, %v, want %s", kind, response, err, want)
		}
	}
}
