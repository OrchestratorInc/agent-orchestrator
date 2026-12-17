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
