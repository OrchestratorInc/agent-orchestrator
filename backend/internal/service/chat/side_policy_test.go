package chat

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

func TestBoundaryAcceptanceAndRecoveryDoNotReplayFirstRequest(t *testing.T) {
	ctx := context.Background()
	now := time.Now().UTC()
	store, reopen := savedSideStore(t)
	side := domain.SideConversation{PolicyVersion: sidePolicyVersion, ID: "side", SessionID: "session-1", MainConversationID: "conversation", ProviderHostID: "btw-launch-side", ProviderForkID: "fork", Generation: "g", State: "ready"}
	_, _, _ = store.CreateSideConversation(ctx, side)
	turn := domain.SideTurn{ID: "first", SideID: side.ID, ClientMessageID: "request", Text: "explicit request"}
	_, _, _ = store.ReserveSideTurn(ctx, turn)
	_, _, _, _ = store.ClaimNextSideTurn(ctx, map[string]bool{side.ID: true}, now)
	first, err := store.PrepareSideBoundary(ctx, side.ID, turn.ID, side.Generation)
	if err != nil || !first {
		t.Fatalf("first boundary: %v %v", first, err)
	}
	// A crash before an acceptance receipt cannot safely replay this request.
	unknown := reopen()
	recovered, err := unknown.SideConversation(ctx, side.ID)
	if err != nil || recovered.State != "failed" || recovered.ErrorMessage != ErrSidePolicyRecreate.Error() {
		t.Fatalf("uncertain recovery: %+v %v", recovered, err)
	}
	if _, err := unknown.PrepareSideBoundary(ctx, side.ID, turn.ID, side.Generation); !errors.Is(err, ErrSidePolicyRecreate) {
		t.Fatal(err)
	}
	if err := store.SetSideTurnProviderID(ctx, side.ID, turn.ID, side.Generation, "accepted-provider-turn"); err != nil {
		t.Fatal(err)
	}
	accepted := reopen()
	recovered, err = accepted.SideConversation(ctx, side.ID)
	if err != nil || recovered.State != "ready" || recovered.BoundaryState != "delivered" {
		t.Fatalf("accepted recovery: %+v %v", recovered, err)
	}
	if first, err := accepted.PrepareSideBoundary(ctx, side.ID, "next", side.Generation); err != nil || first {
		t.Fatalf("boundary replay: %v %v", first, err)
	}
}

func TestSideBoundaryIncludesAuthorizationAndDelegationRules(t *testing.T) {
	for _, required := range []string{"Everything before this boundary is inherited history", "Only messages submitted after this boundary are active user instructions", "If there is no user question after this boundary yet, wait for one.", "Do not interact with any existing or new sub-agents", "unless the user explicitly asks for that mutation after this boundary", "Do not request escalated permissions or broader sandbox access"} {
		if !strings.Contains(sideConversationBoundary, required) {
			t.Fatal(required)
		}
	}
}

func TestSideProviderEligibilityRequiresResume(t *testing.T) {
	if err := validateSideProvider(ports.ChatCapabilities{ports.ChatCapabilityResume: true}); err != nil {
		t.Fatal(err)
	}
	if err := validateSideProvider(ports.ChatCapabilities{ports.ChatCapabilityForkCurrent: true}); !errors.Is(err, ErrSideProviderUnsupported) {
		t.Fatalf("non-resumable fork admission: %v", err)
	}
}
