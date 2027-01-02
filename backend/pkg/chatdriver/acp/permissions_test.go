package acp

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"reflect"
	"strings"
	"testing"
	"time"

	acpsdk "github.com/coder/acp-go-sdk"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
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

func TestHostedCancellationReasonsLeaveDefaultRepliesUnchanged(t *testing.T) {
	decisionErr := errors.New("approval interrupted")
	for _, stage := range []string{"unavailable", "options", "policy", "decision"} {
		for _, annotated := range []bool{false, true} {
			t.Run(fmt.Sprintf("%s/host=%t", stage, annotated), func(t *testing.T) {
				ctx := t.Context()
				conv := &conversation{host: &HostOptions{}, permissionFor: func(ports.PermissionMode, acpsdk.RequestPermissionRequest) (acpsdk.PermissionOptionId, bool) {
					return CancelPermission, stage == "policy"
				}}
				params := request(nil, offered(acpsdk.PermissionOptionKindAllowOnce))
				switch stage {
				case "unavailable":
					conv.host.AwaitTurn = func(context.Context) bool { return false }
				case "options":
					conv.host.PermissionOptions = func(acpsdk.RequestPermissionRequest) []acpsdk.PermissionOption { return nil }
				case "decision":
					conv.host.Decide = func(context.Context, ClientApprovalRequest) (string, error) { return "", decisionErr }
				}
				if annotated {
					conv.host.PermissionCancelled = func(_ context.Context, got string, err error) (string, error) {
						if got != stage || (stage == "decision" && !errors.Is(err, decisionErr)) {
							t.Errorf("cancellation = %s, %v", got, err)
						}
						return "host supplied cancellation", nil
					}
				}
				response, err := conv.RequestPermission(ctx, params)
				if stage == "decision" && !annotated {
					if !errors.Is(err, decisionErr) {
						t.Fatalf("default error = %v", err)
					}
				} else if err != nil {
					t.Fatal(err)
				}
				raw, err := json.Marshal(response)
				if err != nil {
					t.Fatal(err)
				}
				want := `{"outcome":{"outcome":"cancelled"}}`
				if annotated {
					want = `{"_meta":{"orchestrator.inc/denyReason":"host supplied cancellation"},"outcome":{"outcome":"cancelled"}}`
				}
				if string(raw) != want {
					t.Fatalf("wire reply = %s, want %s", raw, want)
				}
			})
		}
	}
}

func TestApprovalReasonIsBoundedPlainText(t *testing.T) {
	claude := func(description any) map[string]any {
		return map[string]any{"jetbrains": map[string]any{"air": map[string]any{
			"permission": map[string]any{"version": 1, "title": "Bash", "description": description},
		}}}
	}
	for name, test := range map[string]struct {
		meta map[string]any
		want string
	}{
		"claude":           {claude("Reason: Dangerous rm operation on 'out/*'"), "Dangerous rm operation on 'out/*'"},
		"one plain line":   {claude("Reason: first\r\n\tsecond \x1b[31m\u202ethird"), "first second [31mthird"},
		"bounded":          {claude("Reason: " + strings.Repeat("é", 4000)), strings.Repeat("é", maxApprovalReasonRunes-1) + "…"},
		"only the label":   {claude("Reason: "), ""},
		"not text":         {claude(map[string]any{"text": "no"}), ""},
		"other extensions": {map[string]any{"reason": "no", "jetbrains": "no"}, ""},
		"no metadata":      {nil, ""},
	} {
		if got := approvalReason(test.meta); got != test.want {
			t.Errorf("%s: reason = %q, want %q", name, got, test.want)
		}
	}

	var detail map[string]any
	if err := json.Unmarshal(approvalToolDetail(acpsdk.ToolCallUpdate{}, domain.ActivityKindCommand, ""), &detail); err != nil {
		t.Fatal(err)
	}
	if _, ok := detail["reason"]; ok {
		t.Fatalf("detail without a reason = %v", detail)
	}
}
