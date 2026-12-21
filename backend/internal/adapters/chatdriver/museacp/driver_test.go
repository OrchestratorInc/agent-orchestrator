package museacp

import (
	"context"
	"reflect"
	"testing"

	acpdriver "github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/acp"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

type fakePlugin struct{}

func (fakePlugin) ResolveBinary(context.Context) (string, error) { return "/usr/bin/muse", nil }
func (fakePlugin) AuthStatus(context.Context) (ports.AgentAuthStatus, error) {
	return ports.AgentAuthStatusAuthorized, nil
}

func TestDriverIsMuseChat(t *testing.T) {
	driver := New(fakePlugin{}, nil)
	if driver.Harness() != domain.HarnessMuse {
		t.Fatalf("harness = %q", driver.Harness())
	}
	caps, err := driver.Probe(context.Background())
	if err != nil || !caps[ports.ChatCapabilityStreaming] || !caps[ports.ChatCapabilityApprovals] {
		t.Fatalf("probe = %#v, %v", caps, err)
	}
}

func TestConfigureLaunchesACPWithEffortAndInstructions(t *testing.T) {
	args, env, err := configure(context.Background(), acpdriver.LaunchConfig{})
	if err != nil || !reflect.DeepEqual(args, []string{"acp", "--trust-workspace"}) || env != nil {
		t.Fatalf("defaults = %#v, %#v, %v", args, env, err)
	}
	args, env, err = configure(context.Background(), acpdriver.LaunchConfig{Effort: " high ", SystemPrompt: "Use the queue.\n"})
	wantArgs := []string{"acp", "--trust-workspace", "-c", `reasoning_effort="high"`}
	if err != nil || !reflect.DeepEqual(args, wantArgs) {
		t.Fatalf("args = %#v, %v; want %#v", args, err, wantArgs)
	}
	if len(env) != 1 {
		t.Fatalf("env = %#v", env)
	}
	for _, value := range env {
		if value != "Use the queue." {
			t.Fatalf("instruction value = %q", value)
		}
	}
}

func TestSessionModeMapsMuseVocabulary(t *testing.T) {
	tests := map[ports.PermissionMode]string{
		ports.PermissionModeDefault:           "promptUnmatched",
		ports.PermissionModeAcceptEdits:       "onRequest",
		ports.PermissionModeAuto:              "onRequest",
		ports.PermissionModeBypassPermissions: "allowAll",
	}
	for permission, want := range tests {
		if got := sessionMode(permission); got != want {
			t.Errorf("sessionMode(%q) = %q, want %q", permission, got, want)
		}
	}
}

func TestSessionOptionsUseAdvertisedModelOption(t *testing.T) {
	if got := sessionOptions(ports.ChatTurnSettings{}); got != nil {
		t.Fatalf("empty settings = %#v", got)
	}
	got := sessionOptions(ports.ChatTurnSettings{Model: "muse-spark-1.3"})
	want := []acpdriver.SessionOption{{ID: "model", Value: "muse-spark-1.3"}}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("options = %#v, want %#v", got, want)
	}
}
