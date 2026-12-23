package acp

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"reflect"
	"strings"
	"testing"
	"time"

	acpsdk "github.com/coder/acp-go-sdk"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

func offered(kinds ...acpsdk.PermissionOptionKind) []acpsdk.PermissionOption {
	options := make([]acpsdk.PermissionOption, 0, len(kinds))
	for _, kind := range kinds {
		options = append(options, acpsdk.PermissionOption{
			OptionId: acpsdk.PermissionOptionId(kind), Kind: kind,
		})
	}
	return options
}

func request(kind *acpsdk.ToolKind, options []acpsdk.PermissionOption) acpsdk.RequestPermissionRequest {
	return acpsdk.RequestPermissionRequest{
		ToolCall: acpsdk.ToolCallUpdate{Kind: kind}, Options: options,
	}
}

// The three shapes in use: a provider that settles auto and bypass at launch
// keeps them out of the policy (Cline), one that offers no persistent auto mode
// blanket-allows only bypass (Auggie, Cursor), and one that resolves everything
// over ACP blanket-allows both (Kiro).
func TestStandardPermissionPolicyResolvesPerBindingModes(t *testing.T) {
	edit, execute := acpsdk.ToolKindEdit, acpsdk.ToolKindExecute
	all := offered(
		acpsdk.PermissionOptionKindAllowOnce,
		acpsdk.PermissionOptionKindAllowAlways,
		acpsdk.PermissionOptionKindRejectOnce,
	)
	tests := []struct {
		name         string
		blanketAllow []ports.PermissionMode
		mode         ports.PermissionMode
		kind         *acpsdk.ToolKind
		wantID       acpsdk.PermissionOptionId
		wantHandled  bool
	}{
		{name: "default always parks", mode: ports.PermissionModeDefault, kind: &edit},
		{name: "accept edits allows an edit once", mode: ports.PermissionModeAcceptEdits, kind: &edit,
			wantID: "allow_once", wantHandled: true},
		{name: "accept edits parks a command", mode: ports.PermissionModeAcceptEdits, kind: &execute},
		// Vibe 2.25.5 sends no kind, so this is its whole accept-edits behavior.
		{name: "accept edits parks an unkinded call", mode: ports.PermissionModeAcceptEdits, kind: nil},
		{name: "launch-settled auto parks", mode: ports.PermissionModeAuto, kind: &execute},
		{name: "bypass-only binding parks auto",
			blanketAllow: []ports.PermissionMode{ports.PermissionModeBypassPermissions},
			mode:         ports.PermissionModeAuto, kind: &execute},
		{name: "bypass-only binding allows bypass once",
			blanketAllow: []ports.PermissionMode{ports.PermissionModeBypassPermissions},
			mode:         ports.PermissionModeBypassPermissions, kind: &execute,
			wantID: "allow_once", wantHandled: true},
		{name: "full binding allows auto once",
			blanketAllow: []ports.PermissionMode{ports.PermissionModeAuto, ports.PermissionModeBypassPermissions},
			mode:         ports.PermissionModeAuto, kind: &execute,
			wantID: "allow_once", wantHandled: true},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			id, handled := StandardPermissionPolicy(tt.blanketAllow...)(tt.mode, request(tt.kind, all))
			if id != tt.wantID || handled != tt.wantHandled {
				t.Fatalf("selection = (%q, %v), want (%q, %v)", id, handled, tt.wantID, tt.wantHandled)
			}
		})
	}
}

// A provider offering only allow-once still supports automatic approval.
func TestStandardPermissionPolicyAllowsOnceWithoutPersistentChoice(t *testing.T) {
	execute := acpsdk.ToolKindExecute
	policy := StandardPermissionPolicy(ports.PermissionModeBypassPermissions)
	id, handled := policy(ports.PermissionModeBypassPermissions,
		request(&execute, offered(acpsdk.PermissionOptionKindAllowOnce)))
	if !handled || id != "allow_once" {
		t.Fatalf("selection = (%q, %v), want (allow_once, true)", id, handled)
	}
}

func TestPermissionOptionReportsMissingKind(t *testing.T) {
	options := offered(acpsdk.PermissionOptionKindRejectOnce)
	if id, ok := PermissionOption(options, acpsdk.PermissionOptionKindAllowAlways); ok {
		t.Fatalf("selection = %q, want no match", id)
	}
	if id, ok := PermissionOption(nil, acpsdk.PermissionOptionKindAllowOnce); ok {
		t.Fatalf("selection from no options = %q, want no match", id)
	}
}

func TestApprovalFixedAtLaunchRejectsOnlyRealChanges(t *testing.T) {
	validate := ApprovalFixedAtLaunch("Kilo Code ACP permission mode", nil)
	if err := validate(ports.PermissionModeDefault, ports.ChatTurnSettings{}); err != nil {
		t.Fatalf("unset approval: %v", err)
	}
	if err := validate(ports.PermissionModeAuto,
		ports.ChatTurnSettings{Approval: ports.PermissionModeAuto}); err != nil {
		t.Fatalf("unchanged approval: %v", err)
	}
	err := validate(ports.PermissionModeDefault, ports.ChatTurnSettings{Approval: ports.PermissionModeAuto})
	if !errors.Is(err, ErrACPSetterUnsupported) {
		t.Fatalf("err = %v, want ErrACPSetterUnsupported", err)
	}
	if !strings.Contains(err.Error(), "Kilo Code ACP permission mode") {
		t.Fatalf("err = %q, want the binding's surface named", err)
	}
}

// Goose launches auto and bypass as the same GOOSE_MODE, so switching between
// them needs no restart even though the AO modes differ.
func TestApprovalFixedAtLaunchAcceptsModesThatLaunchedIdentically(t *testing.T) {
	sameProcess := func(mode ports.PermissionMode) string {
		switch ports.NormalizePermissionMode(mode) {
		case ports.PermissionModeAuto, ports.PermissionModeBypassPermissions:
			return "auto"
		default:
			return ""
		}
	}
	validate := ApprovalFixedAtLaunch("Goose ACP approval mode", sameProcess)
	if err := validate(ports.PermissionModeAuto,
		ports.ChatTurnSettings{Approval: ports.PermissionModeBypassPermissions}); err != nil {
		t.Fatalf("auto -> bypass launches the same process, so it must be accepted: %v", err)
	}
	if err := validate(ports.PermissionModeAuto,
		ports.ChatTurnSettings{Approval: ports.PermissionModeDefault}); !errors.Is(err, ErrACPSetterUnsupported) {
		t.Fatalf("err = %v, want ErrACPSetterUnsupported for a mode that launches differently", err)
	}
}

func TestModelOptionSelectsAdvertisedModel(t *testing.T) {
	if got := ModelOption(ports.ChatTurnSettings{}); got != nil {
		t.Fatalf("no model = %#v, want nil so the session keeps the provider default", got)
	}
	if got := ModelOption(ports.ChatTurnSettings{Model: "  "}); got != nil {
		t.Fatalf("blank model = %#v, want nil", got)
	}
	got := ModelOption(ports.ChatTurnSettings{Model: "anthropic/claude-sonnet-4"})
	want := []SessionOption{{ID: "model", Value: "anthropic/claude-sonnet-4"}}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("options = %#v, want %#v", got, want)
	}
}

// Persistent-only grants must stay a human decision, even in auto or bypass:
// choosing one automatically would outlive a later permission downgrade.
func TestStandardPermissionPolicyParksPersistentOnlyChoices(t *testing.T) {
	policy := StandardPermissionPolicy(ports.PermissionModeAuto, ports.PermissionModeBypassPermissions)
	edit := acpsdk.ToolKindEdit
	for _, mode := range []ports.PermissionMode{ports.PermissionModeAcceptEdits, ports.PermissionModeAuto, ports.PermissionModeBypassPermissions} {
		t.Run(string(mode), func(t *testing.T) {
			id, handled := policy(mode, request(&edit, offered(acpsdk.PermissionOptionKindAllowAlways, acpsdk.PermissionOptionKindRejectOnce)))
			if handled || id != "" {
				t.Fatalf("persistent-only selection = (%q, %v), want parked request", id, handled)
			}
		})
	}
}

func newPermissionTestConversation() *conversation {
	return &conversation{
		log:            slog.New(slog.NewTextHandler(io.Discard, nil)),
		pending:        make(map[string]*parkedPermission),
		pendingInputs:  make(map[string]*parkedInput),
		capabilities:   make(ports.ChatCapabilities),
		messages:       make(map[string]string),
		thoughts:       make(map[string]string),
		nestedMessages: make(map[string]nestedMessageState),
		tools:          make(map[string]*toolState),
		events:         make(chan ports.ChatEvent, 16),
		activeTurn:     "turn-1",
	}
}

func TestRequestPermissionMergesStoredToolCallForPolicy(t *testing.T) {
	const submitCmd = `gh api --method POST repos/acme/app/pulls/42/reviews --input -`
	options := offered(acpsdk.PermissionOptionKindAllowOnce, acpsdk.PermissionOptionKindRejectOnce)

	var seen acpsdk.ToolCallUpdate
	policy := func(_ ports.PermissionMode, params acpsdk.RequestPermissionRequest) (acpsdk.PermissionOptionId, bool) {
		seen = params.ToolCall
		if params.ToolCall.Kind != nil && *params.ToolCall.Kind == acpsdk.ToolKindExecute {
			input, _ := params.ToolCall.RawInput.(map[string]any)
			if cmd, _ := input["command"].(string); cmd == submitCmd {
				return "allow_once", true
			}
		}
		return "reject_once", true
	}

	tests := []struct {
		name      string
		announced acpsdk.SessionUpdateToolCall
		req       acpsdk.ToolCallUpdate
		wantID    acpsdk.PermissionOptionId
		wantKind  acpsdk.ToolKind
		wantTitle string
		wantTool  string
	}{
		{
			name: "review submit allowed when permission omits kind",
			announced: acpsdk.SessionUpdateToolCall{
				ToolCallId: "tool-submit",
				Title:      "Bash",
				Kind:       acpsdk.ToolKindExecute,
				Status:     acpsdk.ToolCallStatusPending,
				RawInput:   map[string]any{"command": submitCmd},
				Meta:       map[string]any{"claudeCode": map[string]any{"toolName": "Bash"}},
			},
			req: acpsdk.ToolCallUpdate{
				ToolCallId: "tool-submit",
				RawInput:   map[string]any{"command": submitCmd},
			},
			wantID:    "allow_once",
			wantKind:  acpsdk.ToolKindExecute,
			wantTitle: "Bash",
			wantTool:  "Bash",
		},
		{
			name: "unapproved shell command still rejected when kind restored",
			announced: acpsdk.SessionUpdateToolCall{
				ToolCallId: "tool-write",
				Title:      "Bash",
				Kind:       acpsdk.ToolKindExecute,
				Status:     acpsdk.ToolCallStatusPending,
				RawInput:   map[string]any{"command": "touch pwned"},
			},
			req: acpsdk.ToolCallUpdate{
				ToolCallId: "tool-write",
				RawInput:   map[string]any{"command": "touch pwned"},
			},
			wantID:    "reject_once",
			wantKind:  acpsdk.ToolKindExecute,
			wantTitle: "Bash",
		},
		{
			name: "incoming kind and title override stored values",
			announced: acpsdk.SessionUpdateToolCall{
				ToolCallId: "tool-override",
				Title:      "Old title",
				Kind:       acpsdk.ToolKindExecute,
				Status:     acpsdk.ToolCallStatusPending,
				RawInput:   map[string]any{"command": submitCmd},
			},
			req: acpsdk.ToolCallUpdate{
				ToolCallId: "tool-override",
				Title:      acpsdk.Ptr("Edit main.go"),
				Kind:       acpsdk.Ptr(acpsdk.ToolKindEdit),
				RawInput:   map[string]any{"command": submitCmd},
			},
			wantID:    "reject_once",
			wantKind:  acpsdk.ToolKindEdit,
			wantTitle: "Edit main.go",
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			seen = acpsdk.ToolCallUpdate{}
			conv := newPermissionTestConversation()
			conv.permissionFor = policy

			if err := conv.SessionUpdate(context.Background(), acpsdk.SessionNotification{
				SessionId: "sess-1",
				Update:    acpsdk.SessionUpdate{ToolCall: &tt.announced},
			}); err != nil {
				t.Fatalf("SessionUpdate: %v", err)
			}

			resp, err := conv.RequestPermission(context.Background(), acpsdk.RequestPermissionRequest{
				ToolCall: tt.req,
				Options:  options,
			})
			if err != nil || resp.Outcome.Selected == nil || resp.Outcome.Selected.OptionId != tt.wantID {
				t.Fatalf("response = %#v, %v, want %q", resp, err, tt.wantID)
			}
			if pointerValue(seen.Kind) != tt.wantKind {
				t.Fatalf("policy saw kind = %q, want %q", pointerValue(seen.Kind), tt.wantKind)
			}
			if pointerValue(seen.Title) != tt.wantTitle {
				t.Fatalf("policy saw title = %q, want %q", pointerValue(seen.Title), tt.wantTitle)
			}
			if tt.wantTool != "" {
				claude := nestedMap(seen.Meta, "claudeCode")
				if got, _ := claude["toolName"].(string); got != tt.wantTool {
					t.Fatalf("policy saw claudeCode.toolName = %q, want %q", got, tt.wantTool)
				}
			}
		})
	}
}

func TestRequestPermissionMergesStoredToolCallForInteractiveApproval(t *testing.T) {
	options := offered(acpsdk.PermissionOptionKindAllowOnce, acpsdk.PermissionOptionKindRejectOnce)
	tests := []struct {
		name             string
		announced        acpsdk.SessionUpdateToolCall
		req              acpsdk.ToolCallUpdate
		wantSummary      string
		wantActivityKind domain.ActivityKind
		wantToolKind     string
		wantProviderTool string
	}{
		{
			name: "execute call restores command kind, title, and provider tool name",
			announced: acpsdk.SessionUpdateToolCall{
				ToolCallId: "tool-exec",
				Title:      "Run go test ./...",
				Kind:       acpsdk.ToolKindExecute,
				Status:     acpsdk.ToolCallStatusPending,
				RawInput:   map[string]any{"command": "go test ./..."},
				Meta:       map[string]any{"claudeCode": map[string]any{"toolName": "Bash"}},
			},
			req: acpsdk.ToolCallUpdate{
				ToolCallId: "tool-exec",
				RawInput:   map[string]any{"command": "go test ./..."},
			},
			wantSummary:      "Run go test ./...",
			wantActivityKind: domain.ActivityKindCommand,
			wantToolKind:     string(acpsdk.ToolKindExecute),
			wantProviderTool: "Bash",
		},
		{
			name: "edit call restores file change kind and input",
			announced: acpsdk.SessionUpdateToolCall{
				ToolCallId: "tool-edit",
				Title:      "Edit main.go",
				Kind:       acpsdk.ToolKindEdit,
				Status:     acpsdk.ToolCallStatusPending,
				RawInput:   map[string]any{"file_path": "/repo/main.go"},
				Meta:       map[string]any{"claudeCode": map[string]any{"toolName": "Edit"}},
			},
			req: acpsdk.ToolCallUpdate{
				ToolCallId: "tool-edit",
			},
			wantSummary:      "Edit main.go",
			wantActivityKind: domain.ActivityKindFileChange,
			wantToolKind:     string(acpsdk.ToolKindEdit),
			wantProviderTool: "Edit",
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			conv := newPermissionTestConversation()
			if err := conv.SessionUpdate(context.Background(), acpsdk.SessionNotification{
				SessionId: "sess-1",
				Update:    acpsdk.SessionUpdate{ToolCall: &tt.announced},
			}); err != nil {
				t.Fatalf("SessionUpdate: %v", err)
			}

			done := make(chan acpsdk.RequestPermissionResponse, 1)
			errCh := make(chan error, 1)
			go func() {
				resp, err := conv.RequestPermission(context.Background(), acpsdk.RequestPermissionRequest{
					ToolCall: tt.req,
					Options:  options,
				})
				if err != nil {
					errCh <- err
					return
				}
				done <- resp
			}()

			var approval ports.ChatEvent
			deadline := time.After(2 * time.Second)
			for approval.Kind != ports.ChatEventApprovalRequested {
				select {
				case ev := <-conv.events:
					approval = ev
				case <-deadline:
					t.Fatal("timed out waiting for ChatEventApprovalRequested")
				}
			}

			if approval.Summary != tt.wantSummary {
				t.Fatalf("approval.Summary = %q, want %q", approval.Summary, tt.wantSummary)
			}
			if approval.ActivityKind != tt.wantActivityKind {
				t.Fatalf("approval.ActivityKind = %q, want %q", approval.ActivityKind, tt.wantActivityKind)
			}
			var detail map[string]any
			if err := json.Unmarshal(approval.Detail, &detail); err != nil {
				t.Fatalf("unmarshal approval detail: %v", err)
			}
			if detail["toolKind"] != tt.wantToolKind {
				t.Fatalf("detail.toolKind = %v, want %q", detail["toolKind"], tt.wantToolKind)
			}
			if detail["subjectKind"] != string(tt.wantActivityKind) {
				t.Fatalf("detail.subjectKind = %v, want %q", detail["subjectKind"], tt.wantActivityKind)
			}
			if detail["providerToolName"] != tt.wantProviderTool {
				t.Fatalf("detail.providerToolName = %v, want %q", detail["providerToolName"], tt.wantProviderTool)
			}
			if detail["input"] == nil {
				t.Fatalf("detail.input is nil, want merged rawInput")
			}

			if err := conv.ResolveRequest(context.Background(), approval.RequestID, ports.ChatDecision{ID: "allow_once"}); err != nil {
				t.Fatalf("ResolveRequest: %v", err)
			}
			select {
			case resp := <-done:
				if resp.Outcome.Selected == nil || resp.Outcome.Selected.OptionId != "allow_once" {
					t.Fatalf("response = %#v, want allow_once", resp)
				}
			case err := <-errCh:
				t.Fatalf("RequestPermission: %v", err)
			case <-time.After(2 * time.Second):
				t.Fatal("timed out waiting for RequestPermission response")
			}
		})
	}
}

func TestSetApprovalModeAppliesMidTurn(t *testing.T) {
	conv := newPermissionTestConversation()
	conv.permissionMode = ports.PermissionModeBypassPermissions
	conv.permissionFor = StandardPermissionPolicy(ports.PermissionModeAuto, ports.PermissionModeBypassPermissions)
	execute := acpsdk.ToolKindExecute
	opts := offered(acpsdk.PermissionOptionKindAllowOnce, acpsdk.PermissionOptionKindRejectOnce)

	resp, err := conv.RequestPermission(context.Background(), request(&execute, opts))
	if err != nil {
		t.Fatalf("bypass RequestPermission: %v", err)
	}
	if resp.Outcome.Selected == nil || resp.Outcome.Selected.OptionId != "allow_once" {
		t.Fatalf("bypass response = %#v, want allow_once", resp)
	}

	conv.SetApprovalMode(ports.PermissionModeDefault, 1)

	done := make(chan acpsdk.RequestPermissionResponse, 1)
	errCh := make(chan error, 1)
	go func() {
		r, err := conv.RequestPermission(context.Background(), request(&execute, opts))
		if err != nil {
			errCh <- err
			return
		}
		done <- r
	}()

	var approval ports.ChatEvent
	select {
	case approval = <-conv.events:
	case r := <-done:
		t.Fatalf("default RequestPermission auto-resolved as %#v, want parked approval", r)
	case err := <-errCh:
		t.Fatalf("default RequestPermission: %v", err)
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for parked approval after SetApprovalMode(default)")
	}
	if approval.Kind != ports.ChatEventApprovalRequested {
		t.Fatalf("event kind = %q, want %q", approval.Kind, ports.ChatEventApprovalRequested)
	}
	if err := conv.ResolveRequest(context.Background(), approval.RequestID, ports.ChatDecision{ID: "reject_once"}); err != nil {
		t.Fatalf("ResolveRequest: %v", err)
	}
	select {
	case r := <-done:
		if r.Outcome.Selected == nil || r.Outcome.Selected.OptionId != "reject_once" {
			t.Fatalf("resolved response = %#v, want reject_once", r)
		}
	case err := <-errCh:
		t.Fatalf("RequestPermission after resolve: %v", err)
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for resolved RequestPermission")
	}
}

func TestRequestPermissionTimeoutNotice(t *testing.T) {
	const sensitiveCommand = "curl -H 'Authorization: Bearer secret-token' https://internal.example"
	const sensitiveTitle = "Run sensitive command"

	for _, tc := range []struct {
		name               string
		preTimeoutMessage  bool
		action             string
		toolStatus         acpsdk.ToolCallStatus
		afterTool          string
		stopReason         acpsdk.StopReason
		promptErr          error
		wantSelected       acpsdk.PermissionOptionId
		wantResolvedBy     string
		wantEmptyDetail    bool
		wantResolvedAbsent bool
		wantNotice         bool
		wantTurnState      domain.TurnState
	}{
		{name: "command fails then end_turn", action: "timeout", stopReason: acpsdk.StopReasonEndTurn,
			wantResolvedBy: "timeout", wantNotice: true, wantTurnState: domain.TurnStateCompleted},
		{name: "command fails then cancelled stop reason", action: "timeout", stopReason: acpsdk.StopReasonCancelled,
			wantResolvedBy: "timeout", wantNotice: true, wantTurnState: domain.TurnStateInterrupted},
		{name: "command fails then rpc request cancelled", action: "timeout",
			promptErr:      &acpsdk.RequestError{Code: -32800, Message: "Request cancelled"},
			wantResolvedBy: "timeout", wantNotice: true, wantTurnState: domain.TurnStateInterrupted},
		{name: "timed-out tool completes then end_turn", action: "timeout", toolStatus: acpsdk.ToolCallStatusCompleted,
			stopReason: acpsdk.StopReasonEndTurn, wantResolvedBy: "timeout", wantNotice: true, wantTurnState: domain.TurnStateCompleted},
		{name: "pre-timeout assistant message settled at turn end", preTimeoutMessage: true, action: "timeout",
			stopReason: acpsdk.StopReasonEndTurn, wantResolvedBy: "timeout", wantNotice: true, wantTurnState: domain.TurnStateCompleted},
		{name: "explicit reject", action: "reject", stopReason: acpsdk.StopReasonEndTurn,
			wantSelected: "reject_once", wantTurnState: domain.TurnStateCompleted},
		{name: "normal approve", action: "approve", toolStatus: acpsdk.ToolCallStatusCompleted,
			stopReason: acpsdk.StopReasonEndTurn, wantSelected: "allow_once", wantTurnState: domain.TurnStateCompleted},
		{name: "cancelled request", action: "cancel_request", stopReason: acpsdk.StopReasonEndTurn,
			wantEmptyDetail: true, wantTurnState: domain.TurnStateCompleted},
		{name: "local interrupt after timeout", action: "timeout", afterTool: "local_interrupt",
			stopReason: acpsdk.StopReasonCancelled, wantResolvedBy: "timeout", wantTurnState: domain.TurnStateInterrupted},
		{name: "local interrupt with rpc request cancelled", action: "timeout", afterTool: "local_interrupt",
			promptErr:      &acpsdk.RequestError{Code: -32800, Message: "Request cancelled"},
			wantResolvedBy: "timeout", wantTurnState: domain.TurnStateInterrupted},
		{name: "context canceled after timeout", action: "timeout", promptErr: context.Canceled,
			wantResolvedBy: "timeout", wantTurnState: domain.TurnStateInterrupted},
		{name: "detach during approval", action: "detach", stopReason: acpsdk.StopReasonEndTurn,
			wantResolvedAbsent: true},
		{name: "continued with assistant reply", action: "timeout", afterTool: "continue_reply",
			stopReason: acpsdk.StopReasonEndTurn, wantResolvedBy: "timeout", wantTurnState: domain.TurnStateCompleted},
		{name: "continued with follow-up tool", action: "timeout", afterTool: "continue_tool",
			stopReason: acpsdk.StopReasonEndTurn, wantResolvedBy: "timeout", wantTurnState: domain.TurnStateCompleted},
		{name: "later turn stays clean", action: "timeout", afterTool: "next_turn",
			stopReason: acpsdk.StopReasonEndTurn, wantTurnState: domain.TurnStateCompleted},
	} {
		t.Run(tc.name, func(t *testing.T) {
			expired := make(chan time.Time)
			restore := timeAfter
			timeAfter = func(time.Duration) <-chan time.Time { return expired }
			t.Cleanup(func() { timeAfter = restore })

			conv := newPermissionTestConversation()
			conv.providerScopeID = "scope-1"
			conv.events = make(chan ports.ChatEvent, 32)
			options := offered(acpsdk.PermissionOptionKindAllowOnce, acpsdk.PermissionOptionKindRejectOnce)
			notify := func(update acpsdk.SessionUpdate) {
				t.Helper()
				if err := conv.SessionUpdate(context.Background(), acpsdk.SessionNotification{
					SessionId: "sess-1", Update: update,
				}); err != nil {
					t.Fatalf("SessionUpdate: %v", err)
				}
			}

			if tc.preTimeoutMessage {
				msgID := "msg-before-approval"
				notify(acpsdk.SessionUpdate{AgentMessageChunk: &acpsdk.SessionUpdateAgentMessageChunk{
					MessageId: &msgID, Content: acpsdk.TextBlock("Running the command now."),
				}})
			}
			notify(acpsdk.SessionUpdate{ToolCall: &acpsdk.SessionUpdateToolCall{
				ToolCallId: "tool-exec", Title: sensitiveTitle, Kind: acpsdk.ToolKindExecute,
				Status: acpsdk.ToolCallStatusPending, RawInput: map[string]any{"command": sensitiveCommand},
			}})

			reqCtx, cancelReq := context.WithCancel(context.Background())
			defer cancelReq()
			done := make(chan acpsdk.RequestPermissionResponse, 1)
			errCh := make(chan error, 1)
			go func() {
				resp, err := conv.RequestPermission(reqCtx, acpsdk.RequestPermissionRequest{
					ToolCall: acpsdk.ToolCallUpdate{ToolCallId: "tool-exec", RawInput: map[string]any{"command": sensitiveCommand}},
					Options:  options,
				})
				if err != nil {
					errCh <- err
					return
				}
				done <- resp
			}()

			var requested ports.ChatEvent
			deadline := time.After(2 * time.Second)
			for requested.Kind != ports.ChatEventApprovalRequested {
				select {
				case ev := <-conv.events:
					requested = ev
				case <-deadline:
					t.Fatal("timed out waiting for ChatEventApprovalRequested")
				}
			}

			switch tc.action {
			case "timeout":
				close(expired)
			case "reject":
				if err := conv.ResolveRequest(context.Background(), requested.RequestID, ports.ChatDecision{ID: "reject_once"}); err != nil {
					t.Fatalf("ResolveRequest reject: %v", err)
				}
			case "approve":
				if err := conv.ResolveRequest(context.Background(), requested.RequestID, ports.ChatDecision{ID: "allow_once"}); err != nil {
					t.Fatalf("ResolveRequest approve: %v", err)
				}
			case "cancel_request":
				cancelReq()
			case "detach":
				conv.mu.Lock()
				conv.detaching = true
				conv.mu.Unlock()
				cancelReq()
			}

			select {
			case resp := <-done:
				if tc.wantSelected != "" {
					if resp.Outcome.Selected == nil || resp.Outcome.Selected.OptionId != tc.wantSelected {
						t.Fatalf("response = %#v, want %q", resp, tc.wantSelected)
					}
				} else if resp.Outcome.Cancelled == nil {
					t.Fatalf("response = %#v, want cancelled outcome", resp)
				}
			case err := <-errCh:
				t.Fatalf("RequestPermission: %v", err)
			case <-time.After(2 * time.Second):
				t.Fatal("timed out waiting for RequestPermission response")
			}

			if tc.action != "detach" {
				toolStatus := tc.toolStatus
				if toolStatus == "" {
					toolStatus = acpsdk.ToolCallStatusFailed
				}
				notify(acpsdk.SessionUpdate{ToolCallUpdate: &acpsdk.SessionToolCallUpdate{
					ToolCallId: "tool-exec", Status: &toolStatus,
				}})
			}

			switch tc.afterTool {
			case "local_interrupt":
				attempt := &interruptAttempt{turnID: "turn-1", done: make(chan struct{})}
				close(attempt.done)
				conv.mu.Lock()
				conv.interrupt = attempt
				conv.mu.Unlock()
				conv.finishPrompt("turn-1", acpsdk.PromptResponse{StopReason: tc.stopReason}, tc.promptErr)
			case "continue_reply":
				notify(acpsdk.SessionUpdate{AgentMessageChunk: &acpsdk.SessionUpdateAgentMessageChunk{
					Content: acpsdk.TextBlock("Skipping that command and continuing."),
				}})
				conv.finishPrompt("turn-1", acpsdk.PromptResponse{StopReason: tc.stopReason}, tc.promptErr)
			case "continue_tool":
				notify(acpsdk.SessionUpdate{ToolCall: &acpsdk.SessionUpdateToolCall{
					ToolCallId: "tool-edit", Title: "Edit README.md", Kind: acpsdk.ToolKindEdit, Status: acpsdk.ToolCallStatusInProgress,
				}})
				conv.finishPrompt("turn-1", acpsdk.PromptResponse{StopReason: tc.stopReason}, tc.promptErr)
			case "next_turn":
				conv.finishPrompt("turn-1", acpsdk.PromptResponse{StopReason: acpsdk.StopReasonEndTurn}, nil)
				sawFirstNotice := false
				for len(conv.events) > 0 {
					ev := <-conv.events
					if ev.Kind == ports.ChatEventActivityCompleted && ev.ActivityKind == domain.ActivityKindSystem {
						sawFirstNotice = true
					}
				}
				if !sawFirstNotice {
					t.Fatal("first timed-out turn did not emit notice")
				}
				conv.mu.Lock()
				conv.activeTurn = "turn-2"
				conv.mu.Unlock()
				conv.finishPrompt("turn-2", acpsdk.PromptResponse{StopReason: tc.stopReason}, tc.promptErr)
			default:
				conv.finishPrompt("turn-1", acpsdk.PromptResponse{StopReason: tc.stopReason}, tc.promptErr)
			}

			var (
				resolvedEvent *ports.ChatEvent
				noticeEvent   *ports.ChatEvent
				completed     *ports.ChatEvent
				noticeIndex   = -1
				completeIndex = -1
			)
			for idx := 0; len(conv.events) > 0; idx++ {
				ev := <-conv.events
				switch {
				case ev.Kind == ports.ChatEventApprovalResolved:
					copyEv := ev
					resolvedEvent = &copyEv
				case ev.Kind == ports.ChatEventActivityCompleted && ev.ActivityKind == domain.ActivityKindSystem:
					if noticeEvent != nil {
						t.Fatalf("unexpected second system notice: %#v", ev)
					}
					copyEv := ev
					noticeEvent = &copyEv
					noticeIndex = idx
				case ev.Kind == ports.ChatEventTurnCompleted:
					copyEv := ev
					completed = &copyEv
					completeIndex = idx
				}
			}

			if tc.wantTurnState != "" && (completed == nil || completed.TurnState != tc.wantTurnState || completed.Err != nil) {
				t.Fatalf("completed = %#v, want state %q and nil error", completed, tc.wantTurnState)
			}
			if !tc.wantNotice && noticeEvent != nil {
				t.Fatalf("unexpected timeout notice: %#v", noticeEvent)
			}
			if tc.wantNotice {
				if noticeEvent == nil {
					t.Fatal("missing approval-timeout system notice")
				}
				if noticeIndex >= completeIndex {
					t.Fatalf("notice emitted at index %d after turn completion %d", noticeIndex, completeIndex)
				}
				if noticeEvent.ProviderTurnID != "turn-1" || noticeEvent.ProviderItemID == "" ||
					noticeEvent.ActivityStatus != domain.ActivityStatusCompleted {
					t.Fatalf("notice metadata = %#v", noticeEvent)
				}
				summaryLower := strings.ToLower(noticeEvent.Summary)
				if !strings.Contains(summaryLower, "timed out") || !strings.Contains(summaryLower, "30") ||
					(!strings.Contains(summaryLower, "continue") && !strings.Contains(summaryLower, "message")) {
					t.Fatalf("notice summary %q does not explain the 30-minute timeout and next step", noticeEvent.Summary)
				}
				var noticeDetail map[string]string
				if err := json.Unmarshal(noticeEvent.Detail, &noticeDetail); err != nil {
					t.Fatalf("unmarshal notice detail %q: %v", noticeEvent.Detail, err)
				}
				if strings.TrimSpace(noticeDetail["event"]) == "" || strings.TrimSpace(noticeDetail["text"]) == "" {
					t.Fatalf("notice detail = %#v, want non-empty event and text", noticeDetail)
				}
				combined := noticeEvent.Summary + "\n" + string(noticeEvent.Detail)
				for _, leaked := range []string{sensitiveCommand, "secret-token", sensitiveTitle, requested.RequestID} {
					if strings.Contains(combined, leaked) {
						t.Fatalf("timeout notice disclosed request data %q: %s", leaked, combined)
					}
				}
			}

			if tc.wantResolvedAbsent && resolvedEvent != nil {
				t.Fatalf("unexpected approval.resolved on detach: %#v", resolvedEvent)
			}
			if tc.wantResolvedBy != "" {
				if resolvedEvent == nil {
					t.Fatal("missing ChatEventApprovalResolved")
				}
				if len(resolvedEvent.Detail) == 0 {
					t.Fatalf("approval.resolved detail is empty, want resolvedBy=%q", tc.wantResolvedBy)
				}
				var resolvedDetail map[string]string
				if err := json.Unmarshal(resolvedEvent.Detail, &resolvedDetail); err != nil {
					t.Fatalf("unmarshal approval resolved detail %q: %v", resolvedEvent.Detail, err)
				}
				if resolvedDetail["resolvedBy"] != tc.wantResolvedBy {
					t.Fatalf("resolvedBy = %q, want %q", resolvedDetail["resolvedBy"], tc.wantResolvedBy)
				}
			}
			if tc.wantEmptyDetail {
				if resolvedEvent == nil {
					t.Fatal("missing ChatEventApprovalResolved for cancelled request")
				}
				if len(resolvedEvent.Detail) != 0 {
					t.Fatalf("cancelled request resolved detail = %q, want empty", resolvedEvent.Detail)
				}
			}
		})
	}
}

func TestRequestPermissionTimeoutRaceWithResolveRequest(t *testing.T) {
	for _, tc := range []struct {
		name           string
		persistSucceed bool
	}{
		{name: "persistence succeeds", persistSucceed: true},
		{name: "persistence fails", persistSucceed: false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			expired := make(chan time.Time)
			restore := timeAfter
			timeAfter = func(time.Duration) <-chan time.Time { return expired }
			t.Cleanup(func() { timeAfter = restore })

			clientToHostR, clientToHostW := io.Pipe()
			hostToClientR, hostToClientW := io.Pipe()
			t.Cleanup(func() {
				_ = clientToHostW.Close()
				_ = clientToHostR.Close()
				_ = hostToClientW.Close()
				_ = hostToClientR.Close()
			})

			conv := newPermissionTestConversation()
			conv.providerScopeID = "scope-1"
			conv.events = make(chan ports.ChatEvent, 32)
			conv.closing = make(chan struct{})
			conv.proc = &process{terminate: func() error { return nil }}
			conv.conn = acpsdk.NewClientSideConnection(conv, clientToHostW, hostToClientR)
			options := offered(acpsdk.PermissionOptionKindAllowOnce, acpsdk.PermissionOptionKindRejectOnce)

			if err := conv.SessionUpdate(context.Background(), acpsdk.SessionNotification{
				SessionId: "sess-1",
				Update: acpsdk.SessionUpdate{ToolCall: &acpsdk.SessionUpdateToolCall{
					ToolCallId: "tool-exec", Title: "Run shell command", Kind: acpsdk.ToolKindExecute,
					Status: acpsdk.ToolCallStatusPending,
				}},
			}); err != nil {
				t.Fatalf("tool_call update: %v", err)
			}

			permDone := make(chan acpsdk.RequestPermissionResponse, 1)
			permErr := make(chan error, 1)
			go func() {
				resp, err := conv.RequestPermission(context.Background(), acpsdk.RequestPermissionRequest{
					ToolCall: acpsdk.ToolCallUpdate{ToolCallId: "tool-exec"},
					Options:  options,
				})
				if err != nil {
					permErr <- err
					return
				}
				permDone <- resp
			}()

			var requested ports.ChatEvent
			deadline := time.After(2 * time.Second)
			for requested.Kind != ports.ChatEventApprovalRequested {
				select {
				case ev := <-conv.events:
					requested = ev
				case <-deadline:
					t.Fatal("timed out waiting for ChatEventApprovalRequested")
				}
			}

			resolveErr := make(chan error, 1)
			go func() {
				resolveErr <- conv.ResolveRequest(context.Background(), requested.RequestID, ports.ChatDecision{ID: "allow_once"})
			}()

			hostLine := make(chan []byte, 1)
			hostReadErr := make(chan error, 1)
			go func() {
				line, err := bufio.NewReader(clientToHostR).ReadBytes('\n')
				if err != nil {
					hostReadErr <- err
					return
				}
				hostLine <- line
			}()

			var frame struct {
				ID json.RawMessage `json:"id"`
			}
			select {
			case err := <-hostReadErr:
				t.Fatalf("read interaction command: %v", err)
			case raw := <-hostLine:
				if err := json.Unmarshal(raw, &frame); err != nil || len(frame.ID) == 0 {
					t.Fatalf("decode interaction command %q: %v", raw, err)
				}
			case <-time.After(2 * time.Second):
				t.Fatal("timed out waiting for persistent interaction command")
			}

			select {
			case expired <- time.Now():
			case <-time.After(2 * time.Second):
				t.Fatal("timed out triggering approval timer")
			}

			select {
			case resp := <-permDone:
				t.Fatalf("RequestPermission returned %#v before persistence settled", resp)
			case err := <-permErr:
				t.Fatalf("RequestPermission failed early: %v", err)
			case <-time.After(20 * time.Millisecond):
			}

			var reply string
			if tc.persistSucceed {
				reply = `{"jsonrpc":"2.0","id":` + string(frame.ID) + `,"result":{"eventId":"acp-host:1"}}` + "\n"
			} else {
				reply = `{"jsonrpc":"2.0","id":` + string(frame.ID) + `,"error":{"code":-32603,"message":"host unavailable"}}` + "\n"
			}
			if _, err := hostToClientW.Write([]byte(reply)); err != nil {
				t.Fatalf("write host reply: %v", err)
			}

			select {
			case err := <-resolveErr:
				if tc.persistSucceed && err != nil {
					t.Fatalf("ResolveRequest: %v", err)
				}
				if !tc.persistSucceed && err == nil {
					t.Fatal("ResolveRequest succeeded despite persistence error")
				}
			case <-time.After(2 * time.Second):
				t.Fatal("timed out waiting for ResolveRequest")
			}

			select {
			case resp := <-permDone:
				if tc.persistSucceed {
					if resp.Outcome.Selected == nil || resp.Outcome.Selected.OptionId != "allow_once" {
						t.Fatalf("response = %#v, want allow_once", resp)
					}
				} else if resp.Outcome.Cancelled == nil {
					t.Fatalf("response = %#v, want cancelled outcome", resp)
				}
			case err := <-permErr:
				t.Fatalf("RequestPermission: %v", err)
			case <-time.After(2 * time.Second):
				t.Fatal("timed out waiting for RequestPermission")
			}

			conv.mu.Lock()
			_, stillPending := conv.pending[requested.RequestID]
			conv.mu.Unlock()
			if stillPending {
				t.Fatalf("request %q left orphaned in pending map", requested.RequestID)
			}

			status := acpsdk.ToolCallStatusFailed
			if tc.persistSucceed {
				status = acpsdk.ToolCallStatusCompleted
			}
			if err := conv.SessionUpdate(context.Background(), acpsdk.SessionNotification{
				SessionId: "sess-1",
				Update: acpsdk.SessionUpdate{ToolCallUpdate: &acpsdk.SessionToolCallUpdate{
					ToolCallId: "tool-exec", Status: &status,
				}},
			}); err != nil {
				t.Fatalf("tool_call_update: %v", err)
			}
			conv.finishPrompt("turn-1", acpsdk.PromptResponse{StopReason: acpsdk.StopReasonEndTurn}, nil)

			var resolvedEvent, noticeEvent *ports.ChatEvent
			for len(conv.events) > 0 {
				ev := <-conv.events
				switch {
				case ev.Kind == ports.ChatEventApprovalResolved:
					copyEv := ev
					resolvedEvent = &copyEv
				case ev.Kind == ports.ChatEventActivityCompleted && ev.ActivityKind == domain.ActivityKindSystem:
					copyEv := ev
					noticeEvent = &copyEv
				}
			}

			if tc.persistSucceed {
				if noticeEvent != nil {
					t.Fatalf("unexpected timeout notice after winning answer: %#v", noticeEvent)
				}
				if resolvedEvent == nil || !strings.Contains(string(resolvedEvent.Detail), `"decision":"allow_once"`) {
					t.Fatalf("resolved event = %#v, want decision allow_once", resolvedEvent)
				}
				return
			}
			if noticeEvent == nil {
				t.Fatal("missing approval-timeout system notice after failed persistence")
			}
			if resolvedEvent == nil {
				t.Fatal("missing ChatEventApprovalResolved after failed persistence")
			}
			var resolvedDetail map[string]string
			if err := json.Unmarshal(resolvedEvent.Detail, &resolvedDetail); err != nil {
				t.Fatalf("unmarshal approval resolved detail %q: %v", resolvedEvent.Detail, err)
			}
			if resolvedDetail["resolvedBy"] != "timeout" {
				t.Fatalf("resolvedBy = %q, want timeout", resolvedDetail["resolvedBy"])
			}
		})
	}
}
