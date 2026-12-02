package chat_test

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"os"
	"testing"
	"time"

	"pgregory.net/rapid"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	chatsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/chat"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/store"
)

// Whatever settings a conversation was last given, every boundary that
// relaunches its provider (an edited message replayed into a fresh provider
// conversation, one forked natively, or an activated branch) starts the
// replacement with them, and the picker shows them afterwards. Guards
// c3e7a1dc1e (#8713) and e768bd2533 (#8998).
func TestConversationSettingsSurviveEveryRelaunch(t *testing.T) {
	// Each input builds its own SQLite-backed harness (~0.4 s, ~3 s under
	// -race), so each boundary checks settingsPropertyChecks inputs.
	limitRapidChecks(t, settingsPropertyChecks)
	for _, boundary := range []string{"edit-replay", "edit-fork", "branch"} {
		t.Run(boundary, func(t *testing.T) {
			rapid.Check(t, func(rt *rapid.T) { settingsSurviveRelaunch(t, rt, boundary) })
		})
	}
}

func settingsSurviveRelaunch(t *testing.T, rt *rapid.T, boundary string) {
	changes := rapid.SliceOfN(rapid.Custom(func(rt *rapid.T) domain.ConversationSettings {
		return domain.ConversationSettings{
			Model:           rapid.SampledFrom([]string{"opus", "sonnet", "haiku"}).Draw(rt, "model"),
			ReasoningEffort: rapid.SampledFrom([]string{"low", "medium", "high", "xhigh"}).Draw(rt, "effort"),
			ApprovalMode: rapid.SampledFrom([]ports.PermissionMode{
				ports.PermissionModeDefault, ports.PermissionModeAcceptEdits,
				ports.PermissionModeAuto, ports.PermissionModeBypassPermissions,
			}).Draw(rt, "approval"),
		}
	}), 1, 3).Draw(rt, "settings")

	h, _, driver := newEditHarness(t, boundary == "edit-replay")
	ctx := context.Background()
	first := completeTurn(t, h, "A", "provider-turn-1")
	awaitSettingsSnapshot(rt, h, func(s store.ConversationSnapshot) bool { return len(s.Messages) == 2 })

	var branch string
	var edited string
	switch boundary {
	case "branch":
		result, err := h.svc.EditMessage(ctx, testSession, first, ports.ChatUserMessage{
			Text: "A edited", ClientMessageID: "edit-a", Origin: domain.MessageOriginHuman,
		})
		if err != nil {
			rt.Fatalf("EditMessage: %v", err)
		}
		branch = result.SourceBranchID
		driver.fresh.emit(
			ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: "provider-turn-101"},
			ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: "provider-turn-101", TurnState: domain.TurnStateCompleted},
		)
		awaitReadyAfterOneSettledTurn(rt, h)
	default:
		second, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{Text: "B", Origin: domain.MessageOriginHuman})
		if err != nil {
			rt.Fatalf("Send B: %v", err)
		}
		edited = second.ID
		h.conv.emit(
			ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: "provider-turn-2"},
			ports.ChatEvent{Kind: ports.ChatEventMessageCompleted, ProviderTurnID: "provider-turn-2", ProviderItemID: "answer-b", Text: "answer B"},
			ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: "provider-turn-2", TurnState: domain.TurnStateCompleted},
		)
		awaitSettingsSnapshot(rt, h, func(s store.ConversationSnapshot) bool { return len(s.Messages) == 4 })
	}

	var want domain.ConversationSettings
	accepted := false
	for _, change := range changes {
		got, err := h.svc.SetTurnSettings(ctx, testSession, change)
		if err != nil {
			continue
		}
		want, accepted = got, true
	}
	if !accepted {
		rt.Skip("no settings change was accepted")
	}

	driver.mu.Lock()
	startsBefore, resumesBefore := len(driver.startConfigs), len(driver.resumeCalls)
	driver.mu.Unlock()
	switch boundary {
	case "branch":
		if _, err := h.svc.ActivateBranch(ctx, testSession, branch); err != nil {
			rt.Fatalf("ActivateBranch: %v", err)
		}
	default:
		if _, err := h.svc.EditMessage(ctx, testSession, edited, ports.ChatUserMessage{
			Text: "B edited", Origin: domain.MessageOriginHuman,
		}); err != nil {
			rt.Fatalf("EditMessage: %v", err)
		}
	}

	driver.mu.Lock()
	starts := append([]ports.ChatStartConfig(nil), driver.startConfigs...)
	resumes := append([]ports.ChatResumeConfig(nil), driver.resumeCalls...)
	driver.mu.Unlock()
	var launched domain.ConversationSettings
	switch {
	case len(starts) > startsBefore:
		last := starts[len(starts)-1]
		launched = domain.ConversationSettings{Model: last.Model, ReasoningEffort: last.Effort, ApprovalMode: last.Permissions}
	case len(resumes) > resumesBefore:
		last := resumes[len(resumes)-1]
		launched = domain.ConversationSettings{Model: last.Model, ReasoningEffort: last.Effort, ApprovalMode: last.Permissions}
	default:
		rt.Fatalf("%s relaunched no provider", boundary)
	}
	if launched != want {
		rt.Fatalf("%s relaunched with %+v, want the conversation's %+v (changes %v)", boundary, launched, want, describeSettings(changes))
	}
	_, shown, err := h.svc.Models(ctx, testSession)
	if err != nil && !errors.Is(err, chatsvc.ErrModelsUnsupported) {
		rt.Fatalf("Models: %v", err)
	}
	if shown.Model != want.Model || shown.ReasoningEffort != want.ReasoningEffort || shown.ApprovalMode != want.ApprovalMode {
		rt.Fatalf("%s: picker shows %+v, want the conversation's %+v", boundary, shown, want)
	}
}

// limitRapidChecks sets -rapid.checks for the calling test only. rapid's flags
// are process-wide, so setting it in init() would cap every rapid test in the
// package. A count asked for with -rapid.checks or RAPID_CHECKS is kept.
func limitRapidChecks(t *testing.T, checks string) {
	t.Helper()
	f := flag.Lookup("rapid.checks")
	if f == nil || f.Value.String() != f.DefValue || os.Getenv("RAPID_CHECKS") != "" {
		return
	}
	if err := flag.Set("rapid.checks", checks); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := flag.Set("rapid.checks", f.DefValue); err != nil {
			t.Error(err)
		}
	})
}

func awaitSettingsSnapshot(rt *rapid.T, h *harness, pred func(store.ConversationSnapshot) bool) {
	for deadline := time.Now().Add(3 * time.Second); ; time.Sleep(5 * time.Millisecond) {
		snapshot, err := h.st.LoadConversationSnapshot(context.Background(), h.ctrl.ConversationID())
		if err == nil && pred(snapshot) {
			return
		}
		if time.Now().After(deadline) {
			rt.Fatalf("conversation snapshot never matched (err=%v)", err)
		}
	}
}

func awaitReadyAfterOneSettledTurn(rt *rapid.T, h *harness) {
	for deadline := time.Now().Add(3 * time.Second); ; time.Sleep(5 * time.Millisecond) {
		controller, err := h.svc.Controller(testSession)
		if err == nil && controller.State() == ports.ChatControllerReady {
			snapshot, snapshotErr := h.st.LoadConversationSnapshot(context.Background(), h.ctrl.ConversationID())
			if snapshotErr == nil && len(snapshot.Turns) == 1 && snapshot.Turns[0].State.Terminal() {
				return
			}
		}
		if time.Now().After(deadline) {
			rt.Fatal("the edited turn never settled")
		}
	}
}

func describeSettings(changes []domain.ConversationSettings) string {
	out := ""
	for _, c := range changes {
		out += fmt.Sprintf("[%s %s %s]", c.Model, c.ReasoningEffort, c.ApprovalMode)
	}
	return out
}
