package acp

import (
	"context"
	"errors"
	"testing"

	acpsdk "github.com/coder/acp-go-sdk"

	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

func TestRollbackIsAdvertisedOnlyWhenTheBindingSupportsTheServer(t *testing.T) {
	init := acpsdk.InitializeResponse{}
	if (&Driver{cfg: Config{}}).sessionCapabilities(init).Has(ports.ChatCapabilityRollback) {
		t.Fatal("rollback advertised without a binding")
	}
	refuses := &Rollback{Supported: func(acpsdk.InitializeResponse) bool { return false }, Run: func(context.Context, RollbackRequest) error { return nil }}
	if (&Driver{cfg: Config{Rollback: refuses}}).sessionCapabilities(init).Has(ports.ChatCapabilityRollback) {
		t.Fatal("rollback advertised for a server the binding does not support")
	}
	supports := &Rollback{Supported: func(acpsdk.InitializeResponse) bool { return true }, Run: func(context.Context, RollbackRequest) error { return nil }}
	if !(&Driver{cfg: Config{Rollback: supports}}).sessionCapabilities(init).Has(ports.ChatCapabilityRollback) {
		t.Fatal("rollback not advertised for a supported server")
	}
}

func TestRollbackToMessageHandsTheTargetToTheBinding(t *testing.T) {
	var got RollbackRequest
	c := &conversation{
		sessionID:      "acp-session",
		capabilities:   ports.ChatCapabilities{ports.ChatCapabilityRollback: true},
		rollbackLaunch: LaunchConfig{SessionID: "ao-session", DataDir: "/data"},
		rollback: &Rollback{
			Supported: func(acpsdk.InitializeResponse) bool { return true },
			Run:       func(_ context.Context, req RollbackRequest) error { got = req; return nil },
		},
	}
	target := ports.ChatRollbackTarget{ProviderTurnID: "turn-2", ClientMessageID: "client-2"}
	if err := c.RollbackToMessage(context.Background(), target); err != nil {
		t.Fatalf("RollbackToMessage: %v", err)
	}
	if got.SessionID != "acp-session" || got.Target != target || got.Launch.SessionID != "ao-session" {
		t.Fatalf("request = %+v", got)
	}
}

func TestRollbackToMessageRefusesWhenUnsupportedOrBusy(t *testing.T) {
	ran := false
	binding := &Rollback{
		Supported: func(acpsdk.InitializeResponse) bool { return true },
		Run:       func(context.Context, RollbackRequest) error { ran = true; return nil },
	}
	unsupported := &conversation{sessionID: "s", capabilities: ports.ChatCapabilities{}, rollback: binding}
	if err := unsupported.RollbackToMessage(context.Background(), ports.ChatRollbackTarget{}); !errors.Is(err, ports.ErrChatCapabilityUnavailable) {
		t.Fatalf("unsupported err = %v", err)
	}
	busy := &conversation{
		sessionID: "s", activeTurn: "turn-1", rollback: binding,
		capabilities: ports.ChatCapabilities{ports.ChatCapabilityRollback: true},
	}
	var refusal interface{ ChatRefusal() bool }
	if err := busy.RollbackToMessage(context.Background(), ports.ChatRollbackTarget{}); !errors.As(err, &refusal) {
		t.Fatalf("busy err = %v, want a refusal", err)
	}
	if ran {
		t.Fatal("the binding ran for a refused rollback")
	}
}
