package devinacp

import (
	"context"
	"reflect"
	"testing"

	acpdriver "github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/chatdriver/acp"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

func TestConfigureSetsDevinPermissionMode(t *testing.T) {
	for mode, want := range map[ports.PermissionMode]string{
		"":                                    "normal",
		ports.PermissionModeAcceptEdits:       "accept-edits",
		ports.PermissionModeAuto:              "smart",
		ports.PermissionModeBypassPermissions: "dangerous",
	} {
		args, env, err := configure(context.Background(), acpdriver.LaunchConfig{Permissions: mode, Model: "swe-1.6"})
		if err != nil {
			t.Fatal(err)
		}
		if !reflect.DeepEqual(args, []string{"acp", "--model", "swe-1.6"}) || env[permissionModeEnv] != want {
			t.Errorf("mode %q: args = %#v env = %#v", mode, args, env)
		}
	}
}
