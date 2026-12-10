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

func TestConfigureAppliesTheSelectedModelLikeTheTUI(t *testing.T) {
	args, env, err := configure(context.Background(), acpdriver.LaunchConfig{Model: "openai/gpt-5", Permissions: ports.PermissionModeAuto})
	if err != nil || !reflect.DeepEqual(args, []string{"acp", "--override-with-envs", "--llm-approve"}) || env["LLM_MODEL"] != "openai/gpt-5" {
		t.Fatalf("args = %#v env = %#v err = %v", args, env, err)
	}
	args, env, _ = configure(context.Background(), acpdriver.LaunchConfig{Env: map[string]string{"LLM_API_KEY": "k"}})
	if !reflect.DeepEqual(args, []string{"acp", "--override-with-envs"}) || env != nil {
		t.Fatalf("session LLM env: args = %#v env = %#v", args, env)
	}
}
