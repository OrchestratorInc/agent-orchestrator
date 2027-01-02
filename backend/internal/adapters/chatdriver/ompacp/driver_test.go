package ompacp

import (
	"context"
	"errors"
	"reflect"
	"testing"

	acpsdk "github.com/coder/acp-go-sdk"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors/errorstest"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
	acpdriver "github.com/OrchestratorInc/agent-orchestrator/backend/pkg/chatdriver/acp"
)

func TestConfigureUsesNativeACP(t *testing.T) {
	tests := []struct {
		name string
		cfg  acpdriver.LaunchConfig
		want []string
	}{
		{name: "defaults", want: []string{"acp"}},
		{
			name: "model prompt and write approvals",
			cfg: acpdriver.LaunchConfig{
				Model: "anthropic/claude-sonnet", SystemPrompt: "Follow AO rules.",
				Permissions: ports.PermissionModeAcceptEdits,
			},
			want: []string{"acp", "--model", "anthropic/claude-sonnet", "--append-system-prompt", "Follow AO rules.", "--approval-mode", "write"},
		},
		{
			name: "auto uses write approvals",
			cfg:  acpdriver.LaunchConfig{Permissions: ports.PermissionModeAuto},
			want: []string{"acp", "--approval-mode", "write"},
		},
		{
			name: "bypass uses yolo",
			cfg:  acpdriver.LaunchConfig{Permissions: ports.PermissionModeBypassPermissions},
			want: []string{"acp", "--approval-mode", "yolo"},
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got, env, err := configure(context.Background(), tt.cfg)
			if err != nil {
				t.Fatalf("configure: %v", err)
			}
			if !reflect.DeepEqual(got, tt.want) || env != nil {
				t.Fatalf("args/env = %#v, %#v; want %#v, nil", got, env, tt.want)
			}
		})
	}
}

func TestSessionOptionsUseAdvertisedModelOption(t *testing.T) {
	if got := sessionOptions(ports.ChatTurnSettings{}); got != nil {
		t.Fatalf("empty settings = %#v", got)
	}
	got := sessionOptions(ports.ChatTurnSettings{Model: "zai/glm-5.2"})
	want := []acpdriver.SessionOption{{ID: "model", Value: "zai/glm-5.2"}}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("settings = %#v, want %#v", got, want)
	}
}

func TestSessionOptionsForwardsEffortAsOMPEffortOption(t *testing.T) {
	tests := []struct {
		name     string
		settings ports.ChatTurnSettings
		want     []acpdriver.SessionOption
	}{
		{name: "empty", settings: ports.ChatTurnSettings{}, want: nil},
		{
			name:     "effort only",
			settings: ports.ChatTurnSettings{Effort: "high"},
			// OMP ACP advertises "thinking" (category: thought_level), not
			// "effort" or "thought_level".
			want: []acpdriver.SessionOption{{ID: "thinking", Value: "high"}},
		},
		{
			name:     "model and effort",
			settings: ports.ChatTurnSettings{Model: "zai/glm-5.2", Effort: "medium"},
			want: []acpdriver.SessionOption{
				{ID: "model", Value: "zai/glm-5.2"},
				{ID: "thinking", Value: "medium"},
			},
		},
		{
			name:     "whitespace effort is ignored",
			settings: ports.ChatTurnSettings{Effort: "  "},
			want:     nil,
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got := sessionOptions(tt.settings)
			if !reflect.DeepEqual(got, tt.want) {
				t.Fatalf("sessionOptions(%#v) = %#v, want %#v", tt.settings, got, tt.want)
			}
		})
	}
}

func TestValidateTurnSettingsRejectsApprovalModeChange(t *testing.T) {
	tests := []struct {
		name      string
		initial   ports.PermissionMode
		requested ports.PermissionMode
		wantErr   bool
	}{
		{name: "empty keeps launch mode", initial: ports.PermissionModeAcceptEdits},
		{name: "same default", initial: ports.PermissionModeDefault, requested: ports.PermissionModeDefault},
		{name: "same write spelling", initial: ports.PermissionModeAcceptEdits, requested: ports.PermissionModeAuto},
		{name: "same yolo", initial: ports.PermissionModeBypassPermissions, requested: ports.PermissionModeBypassPermissions},
		{name: "write to yolo", initial: ports.PermissionModeAcceptEdits, requested: ports.PermissionModeBypassPermissions, wantErr: true},
		{name: "write back to default", initial: ports.PermissionModeAuto, requested: ports.PermissionModeDefault, wantErr: true},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			err := validateTurnSettings(tt.initial, ports.ChatTurnSettings{Approval: tt.requested})
			if tt.wantErr && !errors.Is(err, acpdriver.ErrACPSetterUnsupported) {
				t.Fatalf("error = %v, want ErrACPSetterUnsupported", err)
			}
			if !tt.wantErr && err != nil {
				t.Fatalf("error = %v, want nil", err)
			}
		})
	}
}

func TestDriverReusesOMPPluginForProbe(t *testing.T) {
	plugin := &fakePlugin{status: ports.AgentAuthStatusAuthorized, binary: "/usr/bin/omp"}
	versionCalls := 0
	driver := newDriver(plugin, func(_ context.Context, bin string) error {
		versionCalls++
		if bin != "/usr/bin/omp" {
			t.Fatalf("version probe binary = %q, want /usr/bin/omp", bin)
		}
		return nil
	}, nil)

	caps, err := driver.Probe(context.Background())
	if err != nil {
		t.Fatalf("Probe: %v", err)
	}
	if driver.Harness() != domain.HarnessOMP {
		t.Fatalf("harness = %q", driver.Harness())
	}
	for _, capability := range []ports.ChatCapability{
		ports.ChatCapabilityStreaming, ports.ChatCapabilityTools, ports.ChatCapabilityApprovals,
		ports.ChatCapabilityInterrupt, ports.ChatCapabilityResume, ports.ChatCapabilityUsage,
		ports.ChatCapabilityDiffs, ports.ChatCapabilityPlans,
	} {
		if !caps.Has(capability) {
			t.Errorf("missing capability %q", capability)
		}
	}
	if plugin.resolveCalls != 1 || plugin.authCalls != 1 || versionCalls != 1 {
		t.Fatalf("plugin calls = resolve %d, auth %d, version %d; want one each",
			plugin.resolveCalls, plugin.authCalls, versionCalls)
	}
}

func TestDriverRejectsUnauthenticatedOMP(t *testing.T) {
	driver := newDriver(
		&fakePlugin{status: ports.AgentAuthStatusUnauthorized, binary: "/usr/bin/omp"},
		func(context.Context, string) error { return nil },
		nil,
	)
	if _, err := driver.Probe(context.Background()); !errors.Is(err, ports.ErrChatAuthRequired) {
		t.Fatalf("Probe error = %v, want ErrChatAuthRequired", err)
	}
}

type fakePlugin struct {
	binary       string
	status       ports.AgentAuthStatus
	resolveCalls int
	authCalls    int
}

func (p *fakePlugin) ResolveBinary(context.Context) (string, error) {
	p.resolveCalls++
	return p.binary, nil
}

func (p *fakePlugin) AuthStatus(context.Context) (ports.AgentAuthStatus, error) {
	p.authCalls++
	return p.status, nil
}

func TestPromptErrorFailureKeepsOnlyUsageLimitSentence(t *testing.T) {
	const limit = "You have hit your ChatGPT usage limit (plus plan). Try again in ~158 min."
	for _, tc := range []struct {
		name string
		err  error
		want string
	}{
		{"limit", &acpsdk.RequestError{Code: -32603, Message: "Internal error: Provider request failed: " + limit, Data: map[string]any{"provider": "openai-codex", "httpStatus": 429}}, limit},
		{"throttling", &acpsdk.RequestError{Code: -32603, Message: "Internal error: Provider request failed: ChatGPT rate limit exceeded. Try again in ~1 min."}, ""},
		{"billing", &acpsdk.RequestError{Code: -32603, Message: "Internal error: Provider request failed: Insufficient credits on this account"}, ""},
		{"no provider message", &acpsdk.RequestError{Code: -32603, Message: "Internal error: Provider request failed"}, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got := promptErrorFailure(tc.err, false)
			if tc.want == "" {
				if got != nil {
					t.Fatalf("promptErrorFailure = %v, want nil", got)
				}
				return
			}
			if got == nil || got.Error() != tc.want || !errors.Is(got, tc.err) {
				t.Fatalf("promptErrorFailure = %v, want %q wrapping the request error", got, tc.want)
			}
		})
	}
}

func TestFailureOriginStack(t *testing.T) {
	err := validateTurnSettings(ports.PermissionModeDefault, ports.ChatTurnSettings{Approval: ports.PermissionModeBypassPermissions})
	if !errors.Is(err, acpdriver.ErrACPSetterUnsupported) {
		t.Fatalf("error = %v, want wrapped cause", err)
	}
	errorstest.RequireOriginStack(t, err, "adapters/chatdriver/ompacp")
}
