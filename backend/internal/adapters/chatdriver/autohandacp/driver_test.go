package autohandacp

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"slices"
	"testing"

	acpsdk "github.com/coder/acp-go-sdk"

	acpdriver "github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/acp"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/nativeacp"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// Chat runs the CLI's own ACP server, not the archived autohand-acp adapter.
func TestConfigureLaunchesTheBuiltInACPServer(t *testing.T) {
	args, env, err := configure(context.Background(), acpdriver.LaunchConfig{SystemPrompt: "standing"})
	if err != nil {
		t.Fatalf("configure: %v", err)
	}
	want := []string{"--acp", "--set", "permissions.mode=interactive", "--set", "permissions.rememberSession=false"}
	if !slices.Equal(args, want) {
		t.Fatalf("args = %q, want %q", args, want)
	}
	if len(env) != 0 {
		t.Fatalf("env = %v, want none", env)
	}
}

// Background tasks ask for a text-only launch. Autohand has no verified way
// to switch its tools off, so the launch is refused instead of run with tools.
func TestConfigureRefusesTextOnlyLaunches(t *testing.T) {
	guarded := nativeacp.RefuseDisabledTools("Autohand ACP", configure)
	if _, _, err := guarded(context.Background(), acpdriver.LaunchConfig{DisableTools: true}); !errors.Is(err, ports.ErrChatCapabilityUnavailable) {
		t.Fatalf("configure(DisableTools) error = %v, want ErrChatCapabilityUnavailable", err)
	}
}

func TestSessionModeMapsAOApprovalsOntoAutohandModes(t *testing.T) {
	for permission, want := range map[ports.PermissionMode]string{
		ports.PermissionModeDefault:           modeAsk,
		ports.PermissionModeAcceptEdits:       modeAsk,
		ports.PermissionModeAuto:              modeAsk,
		ports.PermissionModeBypassPermissions: modeAsk,
	} {
		if got := sessionMode(permission); got != want {
			t.Fatalf("sessionMode(%q) = %q, want %q", permission, got, want)
		}
	}
}

// A model the session does not list must not stop it from starting.
func TestSessionOptionsMarkTheModelOptional(t *testing.T) {
	got := sessionOptions(ports.ChatTurnSettings{Model: " autohandai/fantail "})
	if len(got) != 1 || got[0].ID != "model" || got[0].Value != "autohandai/fantail" || !got[0].Optional {
		t.Fatalf("sessionOptions = %+v, want one optional model option", got)
	}
	if got := sessionOptions(ports.ChatTurnSettings{}); got != nil {
		t.Fatalf("sessionOptions(no model) = %+v, want nil", got)
	}
}

// Autohand's ACP server ignores system-prompt flags, so AO's standing
// instructions lead the first prompt.
func TestSessionPreambleCarriesStandingInstructions(t *testing.T) {
	if got := sessionPreamble(acpdriver.LaunchConfig{SystemPrompt: "  "}); got != nil {
		t.Fatalf("sessionPreamble(blank) = %+v, want nil", got)
	}
	got := sessionPreamble(acpdriver.LaunchConfig{SystemPrompt: "Report with ao."})
	if len(got) != 1 || got[0].Text == nil || got[0].Text.Text == "" {
		t.Fatalf("sessionPreamble = %+v, want one text block", got)
	}
}

func TestAutohandResetAndApprovalCommands(t *testing.T) {
	for _, command := range []string{"/new", " /new  ", "/new fresh"} {
		if !resetsConversation([]acpsdk.ContentBlock{acpsdk.TextBlock(command)}) {
			t.Errorf("%q must re-arm standing instructions", command)
		}
	}
	for _, command := range []string{"/clear", "/newer", "tell me about /new"} {
		if resetsConversation([]acpsdk.ContentBlock{acpsdk.TextBlock(command)}) {
			t.Errorf("%q is not a reset", command)
		}
	}
	for _, command := range []string{"/yolo", " /automode run something", "/settings permissions.mode unrestricted"} {
		if err := validatePrompt([]acpsdk.ContentBlock{acpsdk.TextBlock(command)}); !errors.Is(err, ports.ErrChatCapabilityUnavailable) {
			t.Errorf("%q: %v; want native approval command refused", command, err)
		}
	}
	if err := validatePrompt([]acpsdk.ContentBlock{acpsdk.TextBlock("/new")}); err != nil {
		t.Fatal(err)
	}
}

// Every AO mode routes permission requests through the driver's policy:
// default parks all calls for the user, accept-edits allows edits once and
// parks commands, and auto/bypass auto-allow.
func TestPermissionPolicyHandlesAllAOModes(t *testing.T) {
	policy := permissionPolicy()
	edit, execute := acpsdk.ToolKindEdit, acpsdk.ToolKindExecute
	opts := []acpsdk.PermissionOption{
		{OptionId: "allow_once", Kind: acpsdk.PermissionOptionKindAllowOnce},
		{OptionId: "reject_once", Kind: acpsdk.PermissionOptionKindRejectOnce},
	}
	req := func(kind *acpsdk.ToolKind) acpsdk.RequestPermissionRequest {
		return acpsdk.RequestPermissionRequest{
			ToolCall: acpsdk.ToolCallUpdate{Kind: kind},
			Options:  opts,
		}
	}
	tests := []struct {
		name        string
		mode        ports.PermissionMode
		kind        *acpsdk.ToolKind
		wantID      acpsdk.PermissionOptionId
		wantHandled bool
	}{
		{"default parks edit", ports.PermissionModeDefault, &edit, "", false},
		{"default parks execute", ports.PermissionModeDefault, &execute, "", false},
		{"accept-edits allows edit once", ports.PermissionModeAcceptEdits, &edit, "allow_once", true},
		{"accept-edits parks execute", ports.PermissionModeAcceptEdits, &execute, "", false},
		{"auto allows execute once", ports.PermissionModeAuto, &execute, "allow_once", true},
		{"bypass allows execute once", ports.PermissionModeBypassPermissions, &execute, "allow_once", true},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if gotMode := sessionMode(tt.mode); gotMode != modeAsk {
				t.Fatalf("sessionMode(%q) = %q, want %q", tt.mode, gotMode, modeAsk)
			}
			gotID, gotHandled := policy(tt.mode, req(tt.kind))
			if gotID != tt.wantID || gotHandled != tt.wantHandled {
				t.Fatalf("policy(%q) = (%q, %v), want (%q, %v)", tt.mode, gotID, gotHandled, tt.wantID, tt.wantHandled)
			}
		})
	}
}

func TestAutohandRefusesRestrictedLaunchAndResume(t *testing.T) {
	driver := New(nil, slog.New(slog.NewTextHandler(io.Discard, nil)))
	ctx := context.Background()
	work := t.TempDir()
	if _, err := driver.Start(ctx, ports.ChatStartConfig{WorkspacePath: work, NoFileEdits: true}); !errors.Is(err, ports.ErrChatCapabilityUnavailable) {
		t.Fatalf("Start error = %v, want restricted launch refused before provider access", err)
	}
	for _, reconnect := range []bool{false, true} {
		if _, err := driver.Resume(ctx, ports.ChatResumeConfig{WorkspacePath: work, ProviderConversationID: "native-session", NoFileEdits: true, ReconnectOnly: reconnect}); !errors.Is(err, ports.ErrChatCapabilityUnavailable) {
			t.Fatalf("Resume reconnect=%v error = %v, want restricted restore refused before provider access", reconnect, err)
		}
	}
}
