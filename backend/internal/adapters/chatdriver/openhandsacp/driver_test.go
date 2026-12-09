package openhandsacp

import (
	"context"
	"reflect"
	"testing"

	acpdriver "github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/acp"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

func TestConfigureMirrorsTheTUIConfirmationPolicy(t *testing.T) {
	for mode, want := range map[ports.PermissionMode][]string{
		"":                                    {"acp"},
		ports.PermissionModeAcceptEdits:       {"acp"},
		ports.PermissionModeAuto:              {"acp", "--llm-approve"},
		ports.PermissionModeBypassPermissions: {"acp", "--always-approve"},
	} {
		args, _, err := configure(context.Background(), acpdriver.LaunchConfig{Permissions: mode})
		if err != nil || !reflect.DeepEqual(args, want) {
			t.Errorf("mode %q: args = %#v, %v", mode, args, err)
		}
	}
}
