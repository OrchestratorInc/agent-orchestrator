package acp

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	acpsdk "github.com/coder/acp-go-sdk"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/persistenthost"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// An Orchestrator V2 orchestrator never edits its workspace: edit-kind tool calls
// and shell commands that write there are refused even when the permission policy
// would grant them automatically.
func TestACPDriverRefusesFileEditsWhenLaunchedWithoutThem(t *testing.T) {
	for _, tc := range []struct {
		name        string
		noFileEdits bool
		kind        acpsdk.ToolKind
		command     string
		want        acpsdk.PermissionOptionId
	}{
		{"edit refused", true, acpsdk.ToolKindEdit, "", "reject-once"},
		{"ao still runs", true, acpsdk.ToolKindExecute, "ao session list", "allow-once"},
		{"code-writing shell refused", true, acpsdk.ToolKindExecute, "echo x > main.go", "reject-once"},
		{"workers keep edits", false, acpsdk.ToolKindEdit, "", "allow-once"},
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
				ToolCall: acpsdk.ToolCallUpdate{ToolCallId: "call-1", Kind: acpsdk.Ptr(tc.kind), RawInput: map[string]any{"command": tc.command}},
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

// The agent must learn that AO blocked the call and why, not that the user did.
func TestRefusalSaysWhyAndCancelsWithoutARejectOption(t *testing.T) {
	response := refuseWithReason(acpsdk.RequestPermissionRequest{Options: []acpsdk.PermissionOption{
		{OptionId: "allow-once", Kind: acpsdk.PermissionOptionKindAllowOnce},
	}}, "an orchestrator can't push")
	if response.Outcome.Cancelled == nil {
		t.Fatalf("response = %#v, want cancelled", response)
	}
	if got := response.Meta[denyReasonMeta]; got != "Blocked by Orchestrator, not by the user: an orchestrator can't push." {
		t.Fatalf("reason = %v", got)
	}
}

// A binding that cannot deny its own edit tools (Cursor's --force, Gemini's
// auto_edit) launches a no-edit session in the provider's ask-first mode, so every
// edit reaches RequestPermission. A binding that enforces the denial (Claude)
// keeps the user's mode.
func TestACPNoFileEditsLaunchesAskFirst(t *testing.T) {
	for _, tc := range []struct {
		name string
		mode ports.PermissionMode
		want ports.PermissionMode
	}{
		{"bypass asks", ports.PermissionModeBypassPermissions, ports.PermissionModeDefault},
		{"accept edits asks", ports.PermissionModeAcceptEdits, ports.PermissionModeDefault},
		{"auto asks", ports.PermissionModeAuto, ports.PermissionModeDefault},
		{"ask kept", ports.PermissionModeAsk, ports.PermissionModeAsk},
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

// With the provider asking first, AO keeps the user's bypass for tools that
// cannot change files and for commands, and refuses what changes a repo.
func TestACPNoFileEditsKeepsBypassForOtherTools(t *testing.T) {
	artifacts := "/nonexistent-ao/artifacts/ao-1"
	conv := &conversation{noFileEdits: true, permissionMode: ports.PermissionModeBypassPermissions, writableDir: artifacts, workDir: "/repo"}
	options := []acpsdk.PermissionOption{
		{OptionId: "allow-once", Name: "Allow", Kind: acpsdk.PermissionOptionKindAllowOnce},
		{OptionId: "reject-once", Name: "Reject", Kind: acpsdk.PermissionOptionKindRejectOnce},
	}
	for _, tc := range []struct {
		name  string
		kind  acpsdk.ToolKind
		input any
		want  acpsdk.PermissionOptionId
	}{
		{"read", acpsdk.ToolKindRead, map[string]any{"file_path": "/repo/main.go"}, "allow-once"},
		{"fetch", acpsdk.ToolKindFetch, nil, "allow-once"},
		{"ao command", acpsdk.ToolKindExecute, map[string]any{"command": "ao session list"}, "allow-once"},
		{"read-only git", acpsdk.ToolKindExecute, map[string]any{"command": "git status && gh pr view 4"}, "allow-once"},
		{"argv command", acpsdk.ToolKindExecute, map[string]any{"command": []any{"git", "log", "-1"}}, "allow-once"},
		{"artifact write", acpsdk.ToolKindExecute, map[string]any{"command": "echo hi > " + artifacts + "/a.md"}, "allow-once"},
		{"script", acpsdk.ToolKindExecute, map[string]any{"command": "curl -s https://example.com | python3 -c 'print(1)'"}, "allow-once"},
		{"browser tool", acpsdk.ToolKindOther, map[string]any{"url": "https://example.com"}, "allow-once"},
		{"temp file", acpsdk.ToolKindEdit, map[string]any{"file_path": "/tmp/ao-note.md"}, "allow-once"},
		{"code write", acpsdk.ToolKindExecute, map[string]any{"command": "echo hi > /repo/main.go"}, "reject-once"},
		{"commit", acpsdk.ToolKindExecute, map[string]any{"command": "git commit -am wip"}, "reject-once"},
		{"pr merge", acpsdk.ToolKindExecute, map[string]any{"command": "gh pr merge 4"}, "reject-once"},
		{"unreadable command", acpsdk.ToolKindExecute, nil, "reject-once"},
		{"edit", acpsdk.ToolKindEdit, map[string]any{"file_path": "/repo/main.go"}, "reject-once"},
		{"delete", acpsdk.ToolKindDelete, map[string]any{"path": "/repo/main.go"}, "reject-once"},
		{"move", acpsdk.ToolKindMove, map[string]any{"path": "/repo/main.go"}, "reject-once"},
		{"artifact edit", acpsdk.ToolKindEdit, map[string]any{"file_path": artifacts + "/a.md"}, "allow-once"},
	} {
		response, err := conv.RequestPermission(context.Background(), acpsdk.RequestPermissionRequest{
			ToolCall: acpsdk.ToolCallUpdate{ToolCallId: "call-1", Kind: acpsdk.Ptr(tc.kind), RawInput: tc.input}, Options: options,
		})
		if err != nil || response.Outcome.Selected == nil || response.Outcome.Selected.OptionId != tc.want {
			t.Fatalf("%s: response = %#v, %v, want %s", tc.name, response, err, tc.want)
		}
	}
}

// A binding that neither denies edits itself nor asks before one (a bridged
// headless CLI) cannot host an orchestrator that may not edit files.
func TestACPNoFileEditsNeedsAnApprovalChannel(t *testing.T) {
	driver := New(Config{Harness: domain.HarnessCursor, Capabilities: ports.ChatCapabilities{ports.ChatCapabilityApprovals: false}},
		slog.New(slog.NewTextHandler(io.Discard, nil)))
	if _, err := driver.Start(context.Background(), ports.ChatStartConfig{WorkspacePath: t.TempDir(), NoFileEdits: true}); err == nil ||
		!strings.Contains(err.Error(), "no approval channel") {
		t.Fatalf("start err = %v, want a no-approval-channel refusal", err)
	}
	if _, err := driver.Resume(context.Background(), ports.ChatResumeConfig{WorkspacePath: t.TempDir(), ProviderConversationID: "s1", NoFileEdits: true}); !errors.Is(err, ports.ErrChatResumeFailed) {
		t.Fatalf("resume err = %v, want ErrChatResumeFailed", err)
	}
	if err := driver.checkNoFileEdits(false, false); err != nil {
		t.Fatalf("a worker launch is refused: %v", err)
	}
	asking := New(Config{Capabilities: ports.ChatCapabilities{ports.ChatCapabilityApprovals: true}}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	if err := asking.checkNoFileEdits(true, false); err != nil {
		t.Fatalf("a binding that asks before edits is refused: %v", err)
	}
}

// A host launched with edits is never adopted for a session that may not edit
// files: edit denial is part of the host's identity. Other hosts keep theirs.
func TestNoFileEditsIsPartOfTheHostIdentity(t *testing.T) {
	fingerprint := func(noFileEdits bool) string {
		var got string
		driver := New(Config{
			Harness: domain.HarnessClaudeCode,
			Launch:  func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
		}, slog.New(slog.NewTextHandler(io.Discard, nil)))
		driver.connectHost = func(_ context.Context, cfg persistenthost.Config) (*persistenthost.Transport, error) {
			got = cfg.OwnershipFingerprint
			return nil, persistenthost.ErrNotRunning
		}
		_, _ = driver.connectProcess(context.Background(), LaunchConfig{
			SessionID: "ao-1", DataDir: "/data", WorkspacePath: "/work", ProviderScopeID: "scope", NoFileEdits: noFileEdits,
		}, nil)
		return got
	}
	legacy, _ := json.Marshal([]string{filepath.Clean("/work"), string(domain.HarnessClaudeCode), "scope"})
	if worker := fingerprint(false); worker != fmt.Sprintf("%x", sha256.Sum256(legacy)) {
		t.Fatalf("worker host identity changed: %s", worker)
	}
	if orchestrator := fingerprint(true); orchestrator == fingerprint(false) || orchestrator == "" {
		t.Fatalf("no-edit host identity = %q, want one of its own", orchestrator)
	}
}

// A V2 orchestrator's edit of its artifacts follows the user's mode; one in its
// workspace, or whose target is unknown, is refused.
func TestACPNoFileEditsRefusesWorkspaceEdits(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "artifacts", "ao-1")
	options := []acpsdk.PermissionOption{
		{OptionId: "allow-once", Name: "Allow", Kind: acpsdk.PermissionOptionKindAllowOnce},
		{OptionId: "reject-once", Name: "Reject", Kind: acpsdk.PermissionOptionKindRejectOnce},
	}
	edit := func(locations []acpsdk.ToolCallLocation, input any) acpsdk.RequestPermissionRequest {
		return acpsdk.RequestPermissionRequest{Options: options, ToolCall: acpsdk.ToolCallUpdate{
			ToolCallId: "call-1", Kind: acpsdk.Ptr(acpsdk.ToolKindEdit), Locations: locations, RawInput: input,
		}}
	}
	inside := filepath.Join(dir, "report.html")
	outside := filepath.Join(t.TempDir(), "repo", "main.go")
	for _, tc := range []struct {
		name string
		req  acpsdk.RequestPermissionRequest
		want acpsdk.PermissionOptionId
	}{
		{"artifact by location", edit([]acpsdk.ToolCallLocation{{Path: inside}}, nil), "allow-once"},
		{"artifact by input", edit(nil, map[string]any{"file_path": inside}), "allow-once"},
		{"workspace file", edit([]acpsdk.ToolCallLocation{{Path: outside}}, nil), "reject-once"},
		{"one target outside", edit([]acpsdk.ToolCallLocation{{Path: inside}}, map[string]any{"file_path": outside}), "reject-once"},
		{"no target", edit(nil, nil), "reject-once"},
		{"relative path", edit(nil, map[string]any{"path": "report.html"}), "reject-once"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			conv := &conversation{noFileEdits: true, writableDir: dir, workDir: filepath.Dir(outside), permissionMode: ports.PermissionModeBypassPermissions}
			response, err := conv.RequestPermission(context.Background(), tc.req)
			if err != nil || response.Outcome.Selected == nil || response.Outcome.Selected.OptionId != tc.want {
				t.Fatalf("response = %#v, %v, want %s", response, err, tc.want)
			}
		})
	}
}

func TestACPNoFileEditsEnforcesStoredEditKindWhenOmitted(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "artifacts", "ao-1")
	inside := filepath.Join(dir, "report.html")
	outside := filepath.Join(t.TempDir(), "repo", "main.go")
	options := []acpsdk.PermissionOption{
		{OptionId: "allow-once", Name: "Allow", Kind: acpsdk.PermissionOptionKindAllowOnce},
		{OptionId: "reject-once", Name: "Reject", Kind: acpsdk.PermissionOptionKindRejectOnce},
	}

	for _, tc := range []struct {
		name      string
		announced acpsdk.SessionUpdateToolCall
		req       acpsdk.ToolCallUpdate
		mode      ports.PermissionMode
		policy    PermissionPolicy
		want      acpsdk.PermissionOptionId
	}{
		{
			name: "workspace edit by stored location refused without kind",
			announced: acpsdk.SessionUpdateToolCall{
				ToolCallId: "edit-outside-loc",
				Kind:       acpsdk.ToolKindEdit,
				Locations:  []acpsdk.ToolCallLocation{{Path: outside}},
			},
			req:  acpsdk.ToolCallUpdate{ToolCallId: "edit-outside-loc"},
			want: "reject-once",
		},
		{
			name: "workspace edit by request input refused without kind",
			announced: acpsdk.SessionUpdateToolCall{
				ToolCallId: "edit-outside-input",
				Kind:       acpsdk.ToolKindEdit,
			},
			req: acpsdk.ToolCallUpdate{
				ToolCallId: "edit-outside-input",
				RawInput:   map[string]any{"file_path": outside},
			},
			want: "reject-once",
		},
		{
			name: "artifact edit by stored location allowed without kind",
			announced: acpsdk.SessionUpdateToolCall{
				ToolCallId: "edit-inside-loc",
				Kind:       acpsdk.ToolKindEdit,
				Locations:  []acpsdk.ToolCallLocation{{Path: inside}},
			},
			req:  acpsdk.ToolCallUpdate{ToolCallId: "edit-inside-loc"},
			want: "allow-once",
		},
		{
			name: "execute call still bypassed without kind",
			announced: acpsdk.SessionUpdateToolCall{
				ToolCallId: "exec-1",
				Kind:       acpsdk.ToolKindExecute,
				RawInput:   map[string]any{"command": "git status"},
			},
			req:  acpsdk.ToolCallUpdate{ToolCallId: "exec-1"},
			want: "allow-once",
		},
		{
			name: "workspace delete refused under accept-edits policy without kind",
			announced: acpsdk.SessionUpdateToolCall{
				ToolCallId: "delete-outside",
				Kind:       acpsdk.ToolKindDelete,
				Locations:  []acpsdk.ToolCallLocation{{Path: outside}},
			},
			req:    acpsdk.ToolCallUpdate{ToolCallId: "delete-outside"},
			mode:   ports.PermissionModeAcceptEdits,
			policy: StandardPermissionPolicy(),
			want:   "reject-once",
		},
		{
			name: "workspace move refused under accept-edits policy without kind",
			announced: acpsdk.SessionUpdateToolCall{
				ToolCallId: "move-outside",
				Kind:       acpsdk.ToolKindMove,
				RawInput:   map[string]any{"from": inside, "to": outside},
			},
			req:    acpsdk.ToolCallUpdate{ToolCallId: "move-outside"},
			mode:   ports.PermissionModeAcceptEdits,
			policy: StandardPermissionPolicy(),
			want:   "reject-once",
		},
		{
			name: "artifact delete allowed under accept-edits policy without kind",
			announced: acpsdk.SessionUpdateToolCall{
				ToolCallId: "delete-inside",
				Kind:       acpsdk.ToolKindDelete,
				Locations:  []acpsdk.ToolCallLocation{{Path: inside}},
			},
			req:    acpsdk.ToolCallUpdate{ToolCallId: "delete-inside"},
			mode:   ports.PermissionModeAcceptEdits,
			policy: StandardPermissionPolicy(),
			want:   "allow-once",
		},
		{
			name: "artifact move allowed under accept-edits policy without kind",
			announced: acpsdk.SessionUpdateToolCall{
				ToolCallId: "move-inside",
				Kind:       acpsdk.ToolKindMove,
				RawInput:   map[string]any{"from": inside, "to": filepath.Join(dir, "renamed.html")},
			},
			req:    acpsdk.ToolCallUpdate{ToolCallId: "move-inside"},
			mode:   ports.PermissionModeAcceptEdits,
			policy: StandardPermissionPolicy(),
			want:   "allow-once",
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			conv := newPermissionTestConversation()
			conv.noFileEdits = true
			conv.writableDir, conv.workDir = dir, filepath.Dir(outside)
			conv.permissionMode = tc.mode
			if conv.permissionMode == "" {
				conv.permissionMode = ports.PermissionModeBypassPermissions
			}
			conv.permissionFor = tc.policy

			if err := conv.SessionUpdate(context.Background(), acpsdk.SessionNotification{
				SessionId: "sess-1",
				Update:    acpsdk.SessionUpdate{ToolCall: &tc.announced},
			}); err != nil {
				t.Fatalf("SessionUpdate: %v", err)
			}

			response, err := conv.RequestPermission(context.Background(), acpsdk.RequestPermissionRequest{
				ToolCall: tc.req,
				Options:  options,
			})
			if err != nil || response.Outcome.Selected == nil || response.Outcome.Selected.OptionId != tc.want {
				t.Fatalf("response = %#v, %v, want %s", response, err, tc.want)
			}
		})
	}
}

func TestACPNoFileEditsRefusesUnstoredOmittedKindUnderBypass(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "artifacts", "ao-1")
	outside := filepath.Join(t.TempDir(), "repo", "main.go")
	options := []acpsdk.PermissionOption{
		{OptionId: "allow-once", Name: "Allow", Kind: acpsdk.PermissionOptionKindAllowOnce},
		{OptionId: "reject-once", Name: "Reject", Kind: acpsdk.PermissionOptionKindRejectOnce},
	}

	for _, tc := range []struct {
		name string
		req  acpsdk.ToolCallUpdate
		want acpsdk.PermissionOptionId
	}{
		{
			name: "unstored workspace edit without kind refused",
			req:  acpsdk.ToolCallUpdate{ToolCallId: "raced-edit", RawInput: map[string]any{"file_path": outside}},
			want: "reject-once",
		},
		{
			name: "unstored absolute move path without kind refused",
			req:  acpsdk.ToolCallUpdate{ToolCallId: "raced-move", RawInput: map[string]any{"from": filepath.Join(dir, "a.html"), "to": outside}},
			want: "reject-once",
		},
		{
			name: "explicit execute still allowed in bypass",
			req:  acpsdk.ToolCallUpdate{ToolCallId: "explicit-exec", Kind: acpsdk.Ptr(acpsdk.ToolKindExecute), RawInput: map[string]any{"command": "ao status"}},
			want: "allow-once",
		},
		{
			name: "execute that names no command refused",
			req:  acpsdk.ToolCallUpdate{ToolCallId: "unnamed-exec", Kind: acpsdk.Ptr(acpsdk.ToolKindExecute)},
			want: "reject-once",
		},
		{
			name: "command without kind refused when not allowed",
			req:  acpsdk.ToolCallUpdate{ToolCallId: "raced-exec", RawInput: map[string]any{"command": "touch " + outside}},
			want: "reject-once",
		},
		{
			name: "shell command without kind allowed",
			req:  acpsdk.ToolCallUpdate{ToolCallId: "unkinded-shell", RawInput: map[string]any{"command": "git status"}},
			want: "allow-once",
		},
		{
			name: "call without kind that names no file allowed",
			req:  acpsdk.ToolCallUpdate{ToolCallId: "non-edit-target", RawInput: map[string]any{"to": "agent-orchestrator-1", "target": "staging"}},
			want: "allow-once",
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			conv := newPermissionTestConversation()
			conv.noFileEdits = true
			conv.writableDir, conv.workDir = dir, filepath.Dir(outside)
			conv.permissionMode = ports.PermissionModeBypassPermissions
			conv.permissionFor = StandardPermissionPolicy(ports.PermissionModeBypassPermissions)

			response, err := conv.RequestPermission(context.Background(), acpsdk.RequestPermissionRequest{
				ToolCall: tc.req,
				Options:  options,
			})
			if err != nil || response.Outcome.Selected == nil || response.Outcome.Selected.OptionId != tc.want {
				t.Fatalf("response = %#v, %v, want %s", response, err, tc.want)
			}
		})
	}

	for _, tc := range []struct {
		name string
		req  acpsdk.ToolCallUpdate
	}{
		{
			name: "opaque call without kind or paths parks for approval instead of bypassing",
			req:  acpsdk.ToolCallUpdate{ToolCallId: "raced-unknown"},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			conv := newPermissionTestConversation()
			conv.noFileEdits = true
			conv.writableDir, conv.workDir = dir, filepath.Dir(outside)
			conv.permissionMode = ports.PermissionModeBypassPermissions
			conv.permissionFor = StandardPermissionPolicy(ports.PermissionModeBypassPermissions)

			done := make(chan acpsdk.RequestPermissionResponse, 1)
			errCh := make(chan error, 1)
			go func() {
				resp, err := conv.RequestPermission(context.Background(), acpsdk.RequestPermissionRequest{
					ToolCall: tc.req,
					Options:  options,
				})
				if err != nil {
					errCh <- err
					return
				}
				done <- resp
			}()

			select {
			case ev := <-conv.events:
				if ev.Kind != ports.ChatEventApprovalRequested {
					t.Fatalf("event = %v, want ChatEventApprovalRequested", ev.Kind)
				}
				if err := conv.ResolveRequest(context.Background(), ev.RequestID, ports.ChatDecision{ID: "allow-once"}); err != nil {
					t.Fatalf("ResolveRequest: %v", err)
				}
			case resp := <-done:
				t.Fatalf("resolved without prompting: %#v", resp)
			case err := <-errCh:
				t.Fatalf("RequestPermission: %v", err)
			case <-time.After(2 * time.Second):
				t.Fatal("timed out waiting for ChatEventApprovalRequested")
			}

			select {
			case resp := <-done:
				if resp.Outcome.Selected == nil || resp.Outcome.Selected.OptionId != "allow-once" {
					t.Fatalf("response = %#v, want allow-once", resp)
				}
			case err := <-errCh:
				t.Fatalf("RequestPermission: %v", err)
			case <-time.After(2 * time.Second):
				t.Fatal("timed out waiting for RequestPermission response")
			}
		})
	}
}

func TestACPNoFileEditsHandlesAgyMCPAndCommandLine(t *testing.T) {
	root := t.TempDir()
	workDir := filepath.Join(root, "ws")
	artifacts := filepath.Join(root, "artifacts", "ao-1")
	otherRepo := filepath.Join(root, "other-repo")
	otherSubdir := filepath.Join(otherRepo, "backend")
	for _, dir := range []string{workDir, artifacts, filepath.Join(otherRepo, ".git"), otherSubdir} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatalf("MkdirAll(%q): %v", dir, err)
		}
	}
	options := []acpsdk.PermissionOption{
		{OptionId: "allow", Name: "Allow", Kind: acpsdk.PermissionOptionKindAllowOnce},
		{OptionId: "deny", Name: "Deny", Kind: acpsdk.PermissionOptionKindRejectOnce},
	}
	for _, tc := range []struct {
		name           string
		harness        domain.AgentHarness
		title          string
		input          any
		want           acpsdk.PermissionOptionId
		wantUnreadable bool
	}{
		{
			name:    "agy ao MCP session_spawn allowed",
			harness: domain.HarnessAgy,
			title:   "MCP Tool session_spawn",
			input: map[string]any{
				"ServerName": "ao",
				"ToolName":   "session_spawn",
				"Arguments":  map[string]any{"prompt": "test"},
			},
			want: "allow",
		},
		{
			name:    "agy CommandLine ao session ls allowed",
			harness: domain.HarnessAgy,
			title:   "ao session ls",
			input:   map[string]any{"CommandLine": "ao session ls", "WaitMsBeforeAsync": 5000},
			want:    "allow",
		},
		{
			name:    "agy CommandLine git status allowed",
			harness: domain.HarnessAgy,
			title:   "git status",
			input:   map[string]any{"CommandLine": "git status", "WaitMsBeforeAsync": 5000},
			want:    "allow",
		},
		{
			name:    "agy CommandLine python3 pipe allowed",
			harness: domain.HarnessAgy,
			title:   "ao session ls --json | python3 -c 'import sys; print(sys.stdin.read())'",
			input: map[string]any{
				"CommandLine":       "ao session ls --json | python3 -c 'import sys; print(sys.stdin.read())'",
				"WaitMsBeforeAsync": 10000,
			},
			want: "allow",
		},
		{
			name:    "agy CommandLine artifact write via Cwd allowed",
			harness: domain.HarnessAgy,
			title:   "echo x > report.md",
			input:   map[string]any{"CommandLine": "echo x > report.md", "Cwd": artifacts},
			want:    "allow",
		},
		{
			name:    "agy CommandLine git commit refused",
			harness: domain.HarnessAgy,
			title:   "git commit -am wip",
			input:   map[string]any{"CommandLine": "git commit -am wip"},
			want:    "deny",
		},
		{
			name:    "agy CommandLine git push refused",
			harness: domain.HarnessAgy,
			title:   "git push origin main",
			input:   map[string]any{"CommandLine": "git push origin main"},
			want:    "deny",
		},
		{
			name:    "agy CommandLine repo write refused",
			harness: domain.HarnessAgy,
			title:   "echo x > " + filepath.Join(workDir, "main.go"),
			input:   map[string]any{"CommandLine": "echo x > " + filepath.Join(workDir, "main.go")},
			want:    "deny",
		},
		{
			name:    "agy CommandLine other repo write via Cwd refused",
			harness: domain.HarnessAgy,
			title:   "rm ../main.go",
			input:   map[string]any{"CommandLine": "rm ../main.go", "Cwd": otherSubdir},
			want:    "deny",
		},
		{
			name:    "agy CommandLine other repo write via relative Cwd refused",
			harness: domain.HarnessAgy,
			title:   "rm ../main.go",
			input:   map[string]any{"CommandLine": "rm ../main.go", "Cwd": filepath.Join("..", "other-repo", "backend")},
			want:    "deny",
		},
		{
			name:    "agy MCP fields with blocked CommandLine refused",
			harness: domain.HarnessAgy,
			title:   "MCP Tool session_spawn",
			input: map[string]any{
				"ServerName":  "ao",
				"ToolName":    "session_spawn",
				"CommandLine": "git push origin main",
			},
			want: "deny",
		},
		{
			name:    "argv command takes precedence over cmd",
			harness: domain.HarnessClaudeCode,
			title:   "git push",
			input: map[string]any{
				"command": []any{"git", "push", "origin", "main"},
				"cmd":     "git status",
			},
			want: "deny",
		},
		{
			name:           "agy unreadable execute call refused",
			harness:        domain.HarnessAgy,
			title:          "unknown",
			input:          map[string]any{"ServerName": "ao"},
			want:           "deny",
			wantUnreadable: true,
		},
		{
			name:    "non-agy execute call with MCP fields refused",
			harness: domain.HarnessClaudeCode,
			title:   "MCP Tool session_spawn",
			input: map[string]any{
				"ServerName": "ao",
				"ToolName":   "session_spawn",
			},
			want:           "deny",
			wantUnreadable: true,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			conv := &conversation{
				harness:        tc.harness,
				noFileEdits:    true,
				permissionMode: ports.PermissionModeBypassPermissions,
				writableDir:    artifacts,
				workDir:        workDir,
			}
			response, err := conv.RequestPermission(context.Background(), acpsdk.RequestPermissionRequest{
				ToolCall: acpsdk.ToolCallUpdate{
					ToolCallId: "call-1",
					Kind:       acpsdk.Ptr(acpsdk.ToolKindExecute),
					Title:      acpsdk.Ptr(tc.title),
					RawInput:   tc.input,
				},
				Options: options,
			})
			if err != nil {
				t.Fatalf("RequestPermission: %v", err)
			}
			if response.Outcome.Selected == nil || response.Outcome.Selected.OptionId != tc.want {
				got := acpsdk.PermissionOptionId("<cancelled>")
				if response.Outcome.Selected != nil {
					got = response.Outcome.Selected.OptionId
				}
				t.Fatalf("permission option = %q, want %q", got, tc.want)
			}
			if tc.want == "deny" {
				reason, _ := response.Meta[denyReasonMeta].(string)
				unreadable := strings.Contains(reason, "the command could not be read")
				if reason == "" || unreadable != tc.wantUnreadable {
					t.Fatalf("deny reason = %q, wantUnreadable = %v", reason, tc.wantUnreadable)
				}
			}
		})
	}
}

func TestACPNoFileEditsAgyMCPFollowsAutoModeLikeOtherMCPCalls(t *testing.T) {
	options := []acpsdk.PermissionOption{
		{OptionId: "allow", Name: "Allow", Kind: acpsdk.PermissionOptionKindAllowOnce},
		{OptionId: "deny", Name: "Deny", Kind: acpsdk.PermissionOptionKindRejectOnce},
	}
	conv := newPermissionTestConversation()
	conv.harness = domain.HarnessAgy
	conv.noFileEdits = true
	conv.writableDir = "/nonexistent-ao/artifacts/ao-1"
	conv.workDir = "/repo"
	conv.permissionMode = ports.PermissionModeAuto

	done := make(chan acpsdk.RequestPermissionResponse, 1)
	errCh := make(chan error, 1)
	go func() {
		resp, err := conv.RequestPermission(context.Background(), acpsdk.RequestPermissionRequest{
			ToolCall: acpsdk.ToolCallUpdate{
				ToolCallId: "call-mcp",
				Kind:       acpsdk.Ptr(acpsdk.ToolKindExecute),
				Title:      acpsdk.Ptr("MCP Tool session_spawn"),
				RawInput: map[string]any{
					"ServerName": "ao",
					"ToolName":   "session_spawn",
					"Arguments":  map[string]any{"prompt": "test"},
				},
			},
			Options: options,
		})
		if err != nil {
			errCh <- err
			return
		}
		done <- resp
	}()

	select {
	case ev := <-conv.events:
		if ev.Kind != ports.ChatEventApprovalRequested {
			t.Fatalf("event = %v, want ChatEventApprovalRequested", ev.Kind)
		}
		if err := conv.ResolveRequest(context.Background(), ev.RequestID, ports.ChatDecision{ID: "allow"}); err != nil {
			t.Fatalf("ResolveRequest: %v", err)
		}
	case resp := <-done:
		t.Fatalf("resolved without prompting in auto mode: %#v", resp)
	case err := <-errCh:
		t.Fatalf("RequestPermission: %v", err)
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for ChatEventApprovalRequested")
	}

	select {
	case resp := <-done:
		if resp.Outcome.Selected == nil || resp.Outcome.Selected.OptionId != "allow" {
			t.Fatalf("response = %#v, want allow", resp)
		}
	case err := <-errCh:
		t.Fatalf("RequestPermission: %v", err)
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for RequestPermission response")
	}
}
