package geminiacp

import (
	"context"
	"reflect"
	"testing"

	acpdriver "github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/chatdriver/acp"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

func TestConfigureMapsApprovalAndModel(t *testing.T) {
	for mode, want := range map[ports.PermissionMode]string{
		"":                                    "default",
		ports.PermissionModeDefault:           "default",
		ports.PermissionModeAcceptEdits:       "auto_edit",
		ports.PermissionModeAuto:              "auto_edit",
		ports.PermissionModeBypassPermissions: "yolo",
	} {
		args, env, err := configure(context.Background(), acpdriver.LaunchConfig{Permissions: mode, Model: "gemini-3-pro"})
		if err != nil {
			t.Fatal(err)
		}
		wantArgs := []string{"--acp", "--skip-trust", "--approval-mode", want, "--model", "gemini-3-pro"}
		if !reflect.DeepEqual(args, wantArgs) || env != nil {
			t.Errorf("mode %q: args = %#v env = %#v", mode, args, env)
		}
	}
}

func TestApprovalChangeNeedsRestartOnlyWhenTheLaunchFlagChanges(t *testing.T) {
	validate := acpdriver.ApprovalFixedAtLaunch("Gemini CLI approval mode", approvalMode)
	if err := validate(ports.PermissionModeAcceptEdits, ports.ChatTurnSettings{Approval: ports.PermissionModeAuto}); err != nil {
		t.Fatalf("accept-edits→auto share auto_edit: %v", err)
	}
	if err := validate(ports.PermissionModeAuto, ports.ChatTurnSettings{Approval: ports.PermissionModeBypassPermissions}); err == nil {
		t.Fatal("auto→bypass must ask for a restart")
	}
	if err := validate(ports.PermissionModeDefault, ports.ChatTurnSettings{Approval: ports.PermissionModeAuto}); err == nil {
		t.Fatal("default→auto must ask for a restart")
	}
}
