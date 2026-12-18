package chat_test

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	chatsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/chat"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/store"
)

func keepStore(st *store.Store) chatsvc.Store { return st }

func longText(first string) string {
	return first + "\n" + strings.Repeat("detail line that only the file keeps\n", 60)
}

func overflowFile(t *testing.T, workspace, pointer string) string {
	t.Helper()
	_, rest, ok := strings.Cut(pointer, "Read .ao/attachments/")
	name, _, _ := strings.Cut(rest, " ")
	if !ok || name == "" {
		t.Fatalf("provider input is not an overflow pointer: %q", pointer)
	}
	data, err := os.ReadFile(filepath.Join(workspace, ".ao", "attachments", name))
	if err != nil {
		t.Fatalf("overflow file: %v", err)
	}
	return string(data)
}

func transcriptHas(t *testing.T, h *harness, text string) bool {
	t.Helper()
	snap, err := h.st.LoadConversationSnapshot(context.Background(), h.ctrl.ConversationID())
	if err != nil {
		t.Fatal(err)
	}
	for _, msg := range snap.Messages {
		if msg.Text == text {
			return true
		}
	}
	return false
}

func TestCodexGetsAPointerForEachKindOfOrchestratorText(t *testing.T) {
	for name, msg := range map[string]ports.ChatUserMessage{
		"cross-session": {Text: longText("[from worker-1] build finished"), ClientMessageID: "x-1",
			Origin: domain.MessageOriginAutomation, SenderSessionID: "worker-1"},
		"worker report": {Text: longText("Worker report batch: 1 done"), ClientMessageID: "report-1",
			Origin: domain.MessageOriginAutomation},
		"subagent result": {Text: longText("Subagent sub-1 finished"), ClientMessageID: "subagent-1",
			Origin: domain.MessageOriginAutomation},
		"review notice": {Text: longText("AO review done: changes requested"), ClientMessageID: domain.ReviewDoneClientIDPrefix + "run-1",
			Origin: domain.MessageOriginDaemon},
		"ci nudge": {Text: longText("CI is failing on PR #1"), ClientMessageID: domain.PRNudgeClientID("ci:1", "a"),
			Origin: domain.MessageOriginAutomation},
	} {
		t.Run(name, func(t *testing.T) {
			workspace := t.TempDir()
			h := newHarnessInWorkspace(t, nil, keepStore, domain.HarnessCodex, workspace)
			if _, err := h.svc.Send(context.Background(), testSession, msg); err != nil {
				t.Fatal(err)
			}
			sent := awaitSentTexts(h.conv, 1)
			if len(sent) != 1 || len(sent[0]) > 1024 || !strings.Contains(sent[0], "1 update is too long to send inline") {
				t.Fatalf("provider input = %q, want a short pointer", sent)
			}
			first, _, _ := strings.Cut(msg.Text, "\n")
			if !strings.Contains(sent[0], "- "+first) {
				t.Fatalf("pointer %q does not name the message", sent[0])
			}
			if got := overflowFile(t, workspace, sent[0]); got != msg.Text {
				t.Fatalf("overflow file holds %d bytes, want the full %d", len(got), len(msg.Text))
			}
			if !transcriptHas(t, h, msg.Text) {
				t.Fatal("transcript should keep the full text")
			}
		})
	}
}

func TestCodexKeepsTextInlineWhenItShould(t *testing.T) {
	long := longText("words")
	for name, tc := range map[string]struct {
		harness   domain.AgentHarness
		workspace func(t *testing.T) string
		msg       ports.ChatUserMessage
	}{
		"typed by the user": {domain.HarnessCodex, tempWorkspace,
			ports.ChatUserMessage{Text: long, ClientMessageID: "h-1", Origin: domain.MessageOriginHuman}},
		"relayed for the user": {domain.HarnessCodex, tempWorkspace,
			ports.ChatUserMessage{Text: long, ClientMessageID: "h-2", Origin: domain.MessageOriginAutomation, AuthoredByUser: true}},
		"short": {domain.HarnessCodex, tempWorkspace,
			ports.ChatUserMessage{Text: "[from worker-1] done", ClientMessageID: "s-1", Origin: domain.MessageOriginAutomation, SenderSessionID: "worker-1"}},
		"merge conflict": {domain.HarnessCodex, tempWorkspace,
			ports.ChatUserMessage{Text: long, ClientMessageID: domain.PRNudgeClientID("merge-conflict:1", "a"), Origin: domain.MessageOriginAutomation}},
		"another harness": {domain.HarnessClaudeCode, tempWorkspace,
			ports.ChatUserMessage{Text: long, ClientMessageID: "c-1", Origin: domain.MessageOriginAutomation, SenderSessionID: "worker-1"}},
		"no workspace": {domain.HarnessCodex, func(*testing.T) string { return "" },
			ports.ChatUserMessage{Text: long, ClientMessageID: "w-1", Origin: domain.MessageOriginAutomation, SenderSessionID: "worker-1"}},
		"unwritable workspace": {domain.HarnessCodex, func(t *testing.T) string {
			ws := t.TempDir()
			if err := os.WriteFile(filepath.Join(ws, ".ao"), nil, 0o600); err != nil {
				t.Fatal(err)
			}
			return ws
		}, ports.ChatUserMessage{Text: long, ClientMessageID: "w-2", Origin: domain.MessageOriginAutomation, SenderSessionID: "worker-1"}},
	} {
		t.Run(name, func(t *testing.T) {
			h := newHarnessInWorkspace(t, nil, keepStore, tc.harness, tc.workspace(t))
			if _, err := h.svc.Send(context.Background(), testSession, tc.msg); err != nil {
				t.Fatal(err)
			}
			if sent := awaitSentTexts(h.conv, 1); len(sent) != 1 || sent[0] != tc.msg.Text {
				t.Fatalf("provider input = %q, want the message unchanged", sent)
			}
		})
	}
}

func tempWorkspace(t *testing.T) string { return t.TempDir() }

func TestCodexFoldsABurstOfSmallOrchestratorMessagesIntoOnePointer(t *testing.T) {
	workspace := t.TempDir()
	h := newHarnessInWorkspace(t, nil, keepStore, domain.HarnessCodex, workspace)
	injectReviews(t, h)
	ctx := context.Background()
	if _, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
		Text: "active", ClientMessageID: "burst-active", Origin: domain.MessageOriginHuman,
	}); err != nil {
		t.Fatal(err)
	}
	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: "provider-turn-1"})
	var small []string
	for i := range 12 {
		text := "[from worker-" + string(rune('a'+i)) + "] report " + strings.Repeat("x", 200)
		small = append(small, text)
		if _, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
			Text: text, ClientMessageID: "burst-" + string(rune('a'+i)),
			Origin: domain.MessageOriginAutomation, SenderSessionID: "worker",
		}); err != nil {
			t.Fatal(err)
		}
	}
	conflict := "Merge conflict on PR #1: rebase now"
	for _, msg := range []ports.ChatUserMessage{
		{Text: "typed while busy", ClientMessageID: "burst-typed", Origin: domain.MessageOriginHuman},
		{Text: conflict, ClientMessageID: domain.PRNudgeClientID("merge-conflict:1", "b"), Origin: domain.MessageOriginAutomation},
	} {
		if _, err := h.svc.Send(ctx, testSession, msg); err != nil {
			t.Fatal(err)
		}
	}
	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted,
		ProviderTurnID: "provider-turn-1", TurnState: domain.TurnStateCompleted})
	sent := awaitSentTexts(h.conv, 2)
	if len(sent) != 2 {
		t.Fatalf("provider inputs = %d", len(sent))
	}
	items := parseDeliveredBatch(t, sent[1])
	if len(items) != 3 || items[0].Text != "typed while busy" || items[2].Text != conflict {
		t.Fatalf("items = %+v, want typed, one pointer, merge conflict", items)
	}
	if len(items[1].Text) > 1024 || !strings.Contains(items[1].Text, "12 updates are too long") {
		t.Fatalf("pointer = %q", items[1].Text)
	}
	file := overflowFile(t, workspace, items[1].Text)
	for _, text := range small {
		if !strings.Contains(file, text) {
			t.Fatalf("overflow file is missing %q", text[:20])
		}
		if !transcriptHas(t, h, text) {
			t.Fatalf("transcript lost %q", text[:20])
		}
	}
}

func codexSteerHarness(t *testing.T, workspace string) (*harness, *steerRecorder) {
	t.Helper()
	provider := newSteerRecorder()
	h := newHarnessInWorkspace(t, provider, keepStore, domain.HarnessCodex, workspace)
	if _, err := h.svc.Send(context.Background(), testSession, ports.ChatUserMessage{
		Text: "do the long thing", ClientMessageID: "turn-1", Origin: domain.MessageOriginHuman,
	}); err != nil {
		t.Fatal(err)
	}
	provider.emit(ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: "provider-turn-1"})
	return h, provider
}

func TestCodexSteerGetsAPointerForOrchestratorText(t *testing.T) {
	workspace := t.TempDir()
	h, provider := codexSteerHarness(t, workspace)
	long := longText("[from worker-1] stop and rebase")
	if _, err := h.svc.Steer(context.Background(), testSession, ports.ChatUserMessage{
		Text: long, ClientMessageID: "steer-long", Origin: domain.MessageOriginAutomation, SenderSessionID: "worker-1",
	}); err != nil {
		t.Fatal(err)
	}
	steers := provider.steers()
	if len(steers) != 1 || len(steers[0].msg.Text) > 1024 {
		t.Fatalf("steers = %+v, want one short pointer", steers)
	}
	if got := overflowFile(t, workspace, steers[0].msg.Text); got != long {
		t.Fatalf("overflow file holds %d bytes, want %d", len(got), len(long))
	}
}

func TestCodexSteerBatchFoldsQueuedAndSteeredOrchestratorText(t *testing.T) {
	workspace := t.TempDir()
	h, provider := codexSteerHarness(t, workspace)
	ctx := context.Background()
	queued := longText("[from worker-2] tests pass")
	if _, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
		Text: queued, ClientMessageID: "steer-q", Origin: domain.MessageOriginAutomation, SenderSessionID: "worker-2",
	}); err != nil {
		t.Fatal(err)
	}
	steer := longText("[from worker-1] stop and rebase")
	if _, err := h.svc.Steer(ctx, testSession, ports.ChatUserMessage{
		Text: steer, ClientMessageID: "steer-b", Origin: domain.MessageOriginAutomation, SenderSessionID: "worker-1",
	}); err != nil {
		t.Fatal(err)
	}
	steers := provider.steers()
	if len(steers) != 1 {
		t.Fatalf("steers = %+v", steers)
	}
	items := parseDeliveredBatch(t, steers[0].msg.Text)
	if len(items) != 1 || items[0].Kind != "steer" || len(items[0].Text) > 1024 {
		t.Fatalf("items = %+v, want one steer pointer", items)
	}
	file := overflowFile(t, workspace, items[0].Text)
	if !strings.Contains(file, queued) || !strings.Contains(file, steer) {
		t.Fatalf("overflow file is missing a message (%d bytes)", len(file))
	}
}
