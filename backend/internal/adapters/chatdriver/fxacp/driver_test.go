package fxacp

import (
	"context"
	"reflect"
	"testing"

	acpdriver "github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/chatdriver/acp"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

func TestConfigureMapsPermissionMode(t *testing.T) {
	for mode, want := range map[ports.PermissionMode]string{
		"":                                    "ask",
		ports.PermissionModeAcceptEdits:       "ask",
		ports.PermissionModeAuto:              "auto",
		ports.PermissionModeBypassPermissions: "full-access",
	} {
		args, _, err := configure(context.Background(), acpdriver.LaunchConfig{Permissions: mode})
		if err != nil || !reflect.DeepEqual(args, []string{"acp", "--permission-mode", want}) {
			t.Errorf("mode %q: args = %#v, %v", mode, args, err)
		}
	}
}
