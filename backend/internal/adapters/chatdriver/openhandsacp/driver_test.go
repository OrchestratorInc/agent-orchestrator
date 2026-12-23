package openhandsacp

import (
	"context"
	"reflect"
	"testing"

	acpdriver "github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/chatdriver/acp"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

func TestConfigureMirrorsTheTUIConfirmationPolicy(t *testing.T) {
	t.Setenv("LLM_API_KEY", "")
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

func TestConfigureAppliesAnInheritedAPIKey(t *testing.T) {
	t.Setenv("LLM_API_KEY", "daemon-key")
	t.Setenv("LLM_BASE_URL", "https://inherited.example")
	args, _, _ := configure(context.Background(), acpdriver.LaunchConfig{})
	if !reflect.DeepEqual(args, []string{"acp", "--override-with-envs"}) {
		t.Fatalf("inherited key: args = %#v", args)
	}
	args, _, _ = configure(context.Background(), acpdriver.LaunchConfig{Env: map[string]string{"LLM_API_KEY": ""}})
	if !reflect.DeepEqual(args, []string{"acp"}) {
		t.Fatalf("an explicit empty key and an inherited endpoint must not enable overrides: %#v", args)
	}
}
