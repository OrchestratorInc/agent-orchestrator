package chat

import (
	"context"
	"errors"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

type stackEnvAugmenter struct{}

func (stackEnvAugmenter) AugmentAgentRuntimeEnv(harness domain.AgentHarness, env map[string]string) {
	env["TARGET_RUNTIME_ENV"] = string(harness)
}

// The saved start config keeps the wrapped env preparation. A later switch must
// wrap the chat's own preparation again, not stack the previous target's layer.
func TestSwitchEnvAugmentationDoesNotStackAcrossSwitches(t *testing.T) {
	svc := &Service{runtimeEnv: stackEnvAugmenter{}}
	base := func(context.Context, domain.SessionControllerOwner) (map[string]string, error) {
		return map[string]string{}, nil
	}
	cfg := StartConfig{SessionID: "s-1", Env: map[string]string{}, PrepareControllerEnv: base}
	for _, harness := range []domain.AgentHarness{domain.HarnessClaudeCode, domain.HarnessCodex} {
		cfg.Harness = harness
		svc.augmentTargetEnv(&cfg)
	}
	env, err := cfg.PrepareControllerEnv(context.Background(), domain.SessionControllerOwner{})
	if err != nil || env["TARGET_RUNTIME_ENV"] != string(domain.HarnessCodex) || len(env) != 1 {
		t.Fatalf("prepared env = %v, %v; want only the last target's augmentation", env, err)
	}
	failing := errors.New("prepare failed")
	cfg.PrepareControllerEnv = func(context.Context, domain.SessionControllerOwner) (map[string]string, error) { return nil, failing }
	svc2 := &Service{runtimeEnv: stackEnvAugmenter{}}
	svc2.augmentTargetEnv(&cfg)
	if _, err := cfg.PrepareControllerEnv(context.Background(), domain.SessionControllerOwner{}); !errors.Is(err, failing) {
		t.Fatalf("prepare error = %v, want it propagated", err)
	}
}
