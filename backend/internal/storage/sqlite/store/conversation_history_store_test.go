package store_test

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors/errorstest"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/sqlitetest"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/store"
)

// The durable half of rollback and of the provider thread title.
//
// These go through the real store because the invariants they protect are the
// database's: a compare-and-set that a manual rename must be able to win, and a
// snapshot that must stop returning prose the agent has forgotten. Neither can be
// demonstrated against a fake.

var histClock = time.Date(2026, 8, 2, 10, 0, 0, 0, time.UTC)

// conversationFixture seeds a project, a chat session and a conversation.
func conversationFixture(t *testing.T) (*sqlite.Store, domain.SessionID, string) {
	t.Helper()
	s, session, conversation, _ := guardedConversationFixture(t)
	return s, session, conversation
}

// guardedConversationFixture is conversationFixture plus its database path. The database
// refuses any conversation row change that keeps the row's revision (installRowRevisionGuard).
func guardedConversationFixture(t *testing.T) (*sqlite.Store, domain.SessionID, string, string) {
	t.Helper()
	dir := t.TempDir()
	s := sqlitetest.MustOpenAt(t, dir)
	dbPath := filepath.Join(dir, "ao.db")
	installRowRevisionGuard(t, dbPath)
	s, session, conversation := conversationFixtureIn(t, s)
	return s, session, conversation, dbPath
}

func conversationFixtureIn(t *testing.T, s *sqlite.Store) (*sqlite.Store, domain.SessionID, string) {
	t.Helper()
	ctx := context.Background()
	seedProject(t, s, "hist")

	rec := sampleRecord("hist")
	rec.Mode = domain.SessionModeChat
	session, err := s.CreateSession(ctx, rec)
	if err != nil {
		t.Fatalf("create session: %v", err)
	}
	conversation, err := s.CreateConversation(ctx, "conv-1", domain.ConversationScopeSession, "hist", session.ID, histClock)
	if err != nil {
		t.Fatalf("create conversation: %v", err)
	}
	if err := s.ClaimChatControllerGeneration(ctx, session.ID, "gen-1"); err != nil {
		t.Fatalf("claim controller generation: %v", err)
	}
	return s, session.ID, conversation.ID
}

func TestQueuedBatchReservationIsRecoverableAfterReconnect(t *testing.T) {
	s, session, conversation := conversationFixture(t)
	ctx := context.Background()
	for i, text := range []string{"first pending", "second pending"} {
		id := fmt.Sprintf("batch-%d", i)
		if created, err := s.AppendUserMessage(ctx, conversation, session, "gen-1",
			domain.ConversationMessage{ID: "message-" + id, Text: text,
				ClientMessageID: id, Origin: domain.MessageOriginAutomation}, id, histClock.Add(time.Duration(i)*time.Second)); err != nil || !created {
			t.Fatalf("append %s: created=%v err=%v", id, created, err)
		}
	}
	batch, err := s.ClaimQueuedBatch(ctx, conversation, false, 0, histClock.Add(time.Minute))
	if err != nil || len(batch) != 2 || batch[0].Text != "first pending" || batch[1].Text != "second pending" {
		t.Fatalf("claimed batch = %+v, %v", batch, err)
	}
	if _, err := s.NextQueuedTurn(ctx, conversation); !errors.Is(err, domain.ErrNoQueuedTurn) {
		t.Fatalf("reserved messages remained dispatchable: %v", err)
	}
	if err := s.FailReservedQueuedBatch(ctx, conversation, histClock.Add(2*time.Minute)); err != nil {
		t.Fatal(err)
	}
	for _, queued := range batch {
		turn, err := s.TurnByID(ctx, queued.TurnID)
		if err != nil || turn.State != domain.TurnStateFailed || !strings.Contains(turn.ErrorMessage, "uncertain") {
			t.Fatalf("recovered turn = %+v, %v", turn, err)
		}
	}
	messages, err := s.ConversationMessages(ctx, conversation)
	if err != nil || !reflect.DeepEqual(texts(messages), []string{"first pending", "second pending"}) {
		t.Fatalf("retained source messages = %+v, %v", messages, err)
	}
}

func texts(messages []domain.ConversationMessage) []string {
	out := make([]string, 0, len(messages))
	for _, message := range messages {
		out = append(out, message.Text)
	}
	return out
}

func activitySummaries(activities []domain.ConversationActivity) []string {
	out := make([]string, 0, len(activities))
	for _, activity := range activities {
		out = append(out, activity.Summary)
	}
	return out
}

func turnIDs(turns []domain.ConversationTurn) []string {
	out := make([]string, 0, len(turns))
	for _, turn := range turns {
		out = append(out, turn.ID)
	}
	return out
}

func TestConversationFailureCodeSurvivesSnapshotReload(t *testing.T) {
	s, session, conversation := conversationFixture(t)
	ctx := context.Background()
	created, err := s.AppendUserMessage(ctx, conversation, session, "gen-1",
		domain.ConversationMessage{ID: "key-prompt", Text: "hello", Origin: domain.MessageOriginHuman},
		"key-turn", histClock)
	if err != nil || !created {
		t.Fatalf("append prompt: created=%v err=%v", created, err)
	}
	if err := s.BindTurnToProvider(ctx, "key-turn", "provider-key-turn", histClock); err != nil {
		t.Fatal(err)
	}
	if err := s.SettleTurnWithFailureCode(ctx, conversation, "provider-key-turn", domain.TurnStateFailed,
		"ACP internal detail", domain.ConversationFailureProviderKeyMissing, time.Time{}, histClock); err != nil {
		t.Fatal(err)
	}
	snapshot, err := s.LoadConversationSnapshotPage(ctx, conversation, 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	if len(snapshot.Turns) != 1 || snapshot.Turns[0].FailureCode != domain.ConversationFailureProviderKeyMissing || snapshot.Turns[0].ErrorMessage != "ACP internal detail" {
		t.Fatalf("turns = %+v", snapshot.Turns)
	}
}

func TestLateProviderBindDoesNotReopenASettledTurn(t *testing.T) {
	s, session, conversation := conversationFixture(t)
	ctx := context.Background()
	if _, err := s.AppendUserMessage(ctx, conversation, session, "gen-1",
		domain.ConversationMessage{ID: "late-prompt", Text: "hello", Origin: domain.MessageOriginHuman},
		"late-turn", histClock); err != nil {
		t.Fatal(err)
	}
	if err := s.MarkTurnDispatching(ctx, "late-turn"); err != nil {
		t.Fatal(err)
	}
	if err := s.SettleTurnByID(ctx, "late-turn", domain.TurnStateInterrupted, "", histClock); err != nil {
		t.Fatal(err)
	}
	if err := s.BindTurnToProvider(ctx, "late-turn", "provider-late-turn", histClock); !errors.Is(err, store.ErrTurnSettled) {
		t.Fatalf("late bind = %v, want ErrTurnSettled", err)
	}
	if err := s.MarkTurnDispatching(ctx, "late-turn"); !errors.Is(err, store.ErrTurnSettled) {
		t.Fatalf("late dispatch mark = %v, want ErrTurnSettled", err)
	}
	snapshot, err := s.LoadConversationSnapshotPage(ctx, conversation, 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	if len(snapshot.Turns) != 1 || snapshot.Turns[0].State != domain.TurnStateInterrupted || snapshot.Turns[0].ProviderTurnID != "" {
		t.Fatalf("turns = %+v, want the interrupted turn unchanged", snapshot.Turns)
	}
}

func TestAppendUserMessageRejectsChangedPayloadForSameClientID(t *testing.T) {
	s, session, conversation := conversationFixture(t)
	ctx := context.Background()
	first := domain.ConversationMessage{
		ID: "message-1", Text: "review this", Origin: domain.MessageOriginHuman,
		ClientMessageID: "client-1", DeliveryContentJSON: `[{"type":"image","data":"AAAA","mimeType":"image/png"}]`,
	}
	if created, err := s.AppendUserMessage(ctx, conversation, session, "gen-1", first, "turn-1", histClock); err != nil || !created {
		t.Fatalf("first append: created=%v err=%v", created, err)
	}
	for _, tc := range []struct {
		name string
		edit func(*domain.ConversationMessage)
		want error
	}{
		{"identical", func(*domain.ConversationMessage) {}, nil},
		{"changed text", func(m *domain.ConversationMessage) { m.Text = "review something else" }, domain.ErrClientMessageConflict},
		{"changed attachment", func(m *domain.ConversationMessage) {
			m.DeliveryContentJSON = `[{"type":"image","data":"BBBB","mimeType":"image/png"}]`
		}, domain.ErrClientMessageConflict},
		{"changed origin", func(m *domain.ConversationMessage) { m.Origin = domain.MessageOriginAutomation }, domain.ErrClientMessageConflict},
	} {
		t.Run(tc.name, func(t *testing.T) {
			retry := first
			retry.ID = "message-2"
			tc.edit(&retry)
			created, err := s.AppendUserMessage(ctx, conversation, session, "gen-1", retry, "turn-2", histClock)
			if created || !errors.Is(err, tc.want) {
				t.Fatalf("retry: created=%v err=%v, want %v", created, err, tc.want)
			}
		})
	}
	snapshot, err := s.LoadConversationSnapshot(ctx, conversation)
	if err != nil || len(snapshot.Turns) != 1 {
		t.Fatalf("turns after retries = %d, err=%v; want one", len(snapshot.Turns), err)
	}
}

func TestAppendUserMessageConcurrentClientPayloadCollision(t *testing.T) {
	s, session, conversation := conversationFixture(t)
	ctx := context.Background()
	start := make(chan struct{})
	results := make(chan error, 2)
	var workers sync.WaitGroup
	for _, suffix := range []string{"first", "second"} {
		workers.Add(1)
		go func() {
			defer workers.Done()
			<-start
			created, err := s.AppendUserMessage(ctx, conversation, session, "gen-1", domain.ConversationMessage{
				ID: "message-" + suffix, Text: suffix, Origin: domain.MessageOriginHuman,
				ClientMessageID: "shared-key", ClientPayloadHash: "hash-" + suffix,
			}, "turn-"+suffix, histClock)
			if err == nil && !created {
				err = fmt.Errorf("same key and different payload was treated as a duplicate")
			}
			results <- err
		}()
	}
	close(start)
	workers.Wait()
	close(results)
	var accepted, conflicted int
	for err := range results {
		switch {
		case err == nil:
			accepted++
		case errors.Is(err, domain.ErrClientMessageConflict):
			conflicted++
		default:
			t.Fatalf("concurrent append = %v", err)
		}
	}
	if accepted != 1 || conflicted != 1 {
		t.Fatalf("accepted=%d conflicts=%d, want one each", accepted, conflicted)
	}
	snapshot, err := s.LoadConversationSnapshot(ctx, conversation)
	if err != nil || len(snapshot.Turns) != 1 {
		t.Fatalf("turns after concurrent append = %d, err=%v; want one", len(snapshot.Turns), err)
	}
}

func TestAppendUserMessageTracksOnlyLatestHumanMessage(t *testing.T) {
	s, sessionID, conversationID := conversationFixture(t)
	ctx := context.Background()
	humanAt := histClock.Add(time.Minute)
	before, ok, err := s.GetSession(ctx, sessionID)
	if err != nil || !ok {
		t.Fatalf("get session before human message: ok=%v err=%v", ok, err)
	}
	before.Metadata.LatestUserPrompt = "stale terminal prompt"
	before.Metadata.LatestUserPromptAt = histClock
	before.Metadata.LatestAssistantUpdate = "stale terminal answer"
	before.Metadata.ConversationCheckpointState = domain.ConversationCheckpointComplete
	before.Metadata.ConversationCheckpointGeneration = "terminal-generation"
	before.Metadata.ConversationCheckpointNativeID = "terminal-native"
	if err := s.UpdateSession(ctx, before); err != nil {
		t.Fatalf("seed stale checkpoint: %v", err)
	}

	created, err := s.AppendUserMessage(ctx, conversationID, sessionID, "gen-1", domain.ConversationMessage{
		ID: "human-message", Text: "please tighten the sidebar", Origin: domain.MessageOriginHuman,
	}, "human-turn", humanAt)
	if err != nil || !created {
		t.Fatalf("append human message: created=%v err=%v", created, err)
	}
	rec, ok, err := s.GetSession(ctx, sessionID)
	if err != nil || !ok {
		t.Fatalf("get session after human message: ok=%v err=%v", ok, err)
	}
	if rec.Metadata.LatestUserPrompt != "please tighten the sidebar" || !rec.Metadata.LatestUserPromptAt.Equal(humanAt) {
		t.Fatalf("latest human message = %q at %s", rec.Metadata.LatestUserPrompt, rec.Metadata.LatestUserPromptAt)
	}
	if rec.Metadata.LatestAssistantUpdate != "" ||
		rec.Metadata.ConversationCheckpointState != domain.ConversationCheckpointLegacy ||
		rec.Metadata.ConversationCheckpointGeneration != "" ||
		rec.Metadata.ConversationCheckpointNativeID != "" {
		t.Fatalf("human message retained stale checkpoint pairing: %+v", rec.Metadata)
	}

	automationAt := humanAt.Add(time.Minute)
	created, err = s.AppendUserMessage(ctx, conversationID, sessionID, "gen-1", domain.ConversationMessage{
		ID: "automation-message", Text: "automated review follow-up", Origin: domain.MessageOriginAutomation,
	}, "automation-turn", automationAt)
	if err != nil || !created {
		t.Fatalf("append automation message: created=%v err=%v", created, err)
	}
	rec, _, _ = s.GetSession(ctx, sessionID)
	if rec.Metadata.LatestUserPrompt != "please tighten the sidebar" || !rec.Metadata.LatestUserPromptAt.Equal(humanAt) {
		t.Fatalf("automation replaced latest human message = %q at %s", rec.Metadata.LatestUserPrompt, rec.Metadata.LatestUserPromptAt)
	}
	if rec.Metadata.LatestAssistantUpdate != "" || rec.Metadata.ConversationCheckpointState != domain.ConversationCheckpointLegacy {
		t.Fatalf("automation changed human checkpoint state: %+v", rec.Metadata)
	}

	feedbackAt := automationAt.Add(time.Minute)
	created, err = s.AppendUserMessage(ctx, conversationID, sessionID, "gen-1", domain.ConversationMessage{
		ID: "annotation-feedback", Text: "move this control closer to the heading",
		Origin: domain.MessageOriginAutomation, AuthoredByUser: true,
	}, "annotation-turn", feedbackAt)
	if err != nil || !created {
		t.Fatalf("append user-authored annotation: created=%v err=%v", created, err)
	}
	rec, _, _ = s.GetSession(ctx, sessionID)
	if rec.Metadata.LatestUserPrompt != "move this control closer to the heading" || !rec.Metadata.LatestUserPromptAt.Equal(feedbackAt) {
		t.Fatalf("latest user-authored feedback = %q at %s", rec.Metadata.LatestUserPrompt, rec.Metadata.LatestUserPromptAt)
	}
	snapshot, err := s.LoadConversationSnapshot(ctx, conversationID)
	if err != nil {
		t.Fatalf("load conversation snapshot: %v", err)
	}
	if got := snapshot.Messages[len(snapshot.Messages)-1].Origin; got != domain.MessageOriginAutomation {
		t.Fatalf("annotation delivery origin = %q, want automation", got)
	}
}

func TestProjectConversationRebindsAcrossOrchestratorReplacement(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "project-chat")

	firstRecord := sampleRecord("project-chat")
	firstRecord.Kind = domain.KindOrchestrator
	firstRecord.Mode = domain.SessionModeChat
	first, err := s.CreateSession(ctx, firstRecord)
	if err != nil {
		t.Fatalf("create first orchestrator: %v", err)
	}
	conversation, err := s.CreateConversation(ctx, "project-conversation", domain.ConversationScopeProject,
		"project-chat", first.ID, histClock)
	if err != nil {
		t.Fatalf("create project conversation: %v", err)
	}

	secondRecord := sampleRecord("project-chat")
	secondRecord.Kind = domain.KindOrchestrator
	secondRecord.Mode = domain.SessionModeChat
	second, err := s.CreateSession(ctx, secondRecord)
	if err != nil {
		t.Fatalf("create replacement orchestrator: %v", err)
	}
	rebound, err := s.CreateConversation(ctx, "must-not-be-used", domain.ConversationScopeProject,
		"project-chat", second.ID, histClock.Add(time.Minute))
	if err != nil {
		t.Fatalf("rebind project conversation: %v", err)
	}
	if rebound.ID != conversation.ID || rebound.SessionID != second.ID {
		t.Fatalf("rebound = %+v, want conversation %s on session %s", rebound, conversation.ID, second.ID)
	}
	lookup, err := s.ConversationForSession(ctx, second.ID)
	if err != nil || lookup.ID != conversation.ID {
		t.Fatalf("replacement lookup = %+v, %v; want %s", lookup, err, conversation.ID)
	}
	if _, err := s.ConversationForSession(ctx, first.ID); !errors.Is(err, store.ErrConversationNotFound) {
		t.Fatalf("retired orchestrator still owns project conversation: %v", err)
	}
}

// Older builds opened a session-scoped row while an orchestrator provisioned and
// a project row when its controller started, binding both to the session (#6523).
// The project row holds the live transcript, so lookups must not return the
// older provisioning row that only kept the stranded opening prompt.
func TestConversationForSessionPrefersProjectNarrativeOverProvisioningRow(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "split-chat")

	record := sampleRecord("split-chat")
	record.Kind = domain.KindOrchestrator
	record.Mode = domain.SessionModeChat
	orchestrator, err := s.CreateSession(ctx, record)
	if err != nil {
		t.Fatalf("create orchestrator: %v", err)
	}
	provisioning, err := s.CreateConversation(ctx, "provisioning-row", domain.ConversationScopeSession,
		"split-chat", orchestrator.ID, histClock)
	if err != nil {
		t.Fatalf("create provisioning conversation: %v", err)
	}
	project, err := s.CreateConversation(ctx, "project-row", domain.ConversationScopeProject,
		"split-chat", orchestrator.ID, histClock.Add(time.Minute))
	if err != nil {
		t.Fatalf("create project conversation: %v", err)
	}
	if provisioning.ID == project.ID {
		t.Fatalf("fixture did not split the session: both rows are %s", project.ID)
	}

	lookup, err := s.ConversationForSession(ctx, orchestrator.ID)
	if err != nil {
		t.Fatalf("lookup split orchestrator: %v", err)
	}
	if lookup.ID != project.ID || lookup.Scope != domain.ConversationScopeProject {
		t.Fatalf("lookup = %s (%s), want project conversation %s", lookup.ID, lookup.Scope, project.ID)
	}
}

// A first orchestrator controller takes over the prompts queued while it
// provisioned (#6523). The rebind and the move are one transaction, the rows keep
// their IDs so a client's turn ids still resolve, and they land after the context
// boundary in queue order.
func TestFirstOrchestratorControllerMovesProvisioningQueue(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "adopt-chat")

	earlierRecord := sampleRecord("adopt-chat")
	earlierRecord.Kind = domain.KindOrchestrator
	earlierRecord.Mode = domain.SessionModeChat
	earlier, err := s.CreateSession(ctx, earlierRecord)
	if err != nil {
		t.Fatalf("create earlier orchestrator: %v", err)
	}
	project, err := s.CreateConversation(ctx, "project-row", domain.ConversationScopeProject,
		"adopt-chat", earlier.ID, histClock)
	if err != nil {
		t.Fatalf("create project conversation: %v", err)
	}
	if _, err := s.AppendUserMessage(ctx, project.ID, earlier.ID, "gen-earlier", domain.ConversationMessage{
		ID: "earlier-message", Text: "earlier orchestrator work", Origin: domain.MessageOriginHuman,
		ClientMessageID: "client-delivered",
	}, "earlier-turn", histClock); err != nil {
		t.Fatalf("seed project history: %v", err)
	}
	if err := s.SettleTurnByID(ctx, "earlier-turn", domain.TurnStateCompleted, "", histClock); err != nil {
		t.Fatalf("settle project history: %v", err)
	}

	record := sampleRecord("adopt-chat")
	record.Kind = domain.KindOrchestrator
	record.Mode = domain.SessionModeChat
	record.ProvisionState = domain.SessionProvisionProvisioning
	orchestrator, err := s.CreateSession(ctx, record)
	if err != nil {
		t.Fatalf("create orchestrator: %v", err)
	}
	provisioning, err := s.CreateConversation(ctx, "provisioning-row", domain.ConversationScopeSession,
		"adopt-chat", orchestrator.ID, histClock)
	if err != nil {
		t.Fatalf("create provisioning conversation: %v", err)
	}
	excerpt, err := json.Marshal([]ports.ChatContent{{Type: "excerpt", Excerpt: &ports.ChatExcerptContext{
		Reference: ports.ChatExcerptReference{ConversationID: provisioning.ID, MessageID: "queued-message-0", Text: "brief"},
	}}})
	if err != nil {
		t.Fatal(err)
	}
	for i, queued := range []struct{ text, clientID, content string }{
		{"opening brief", "client-0", string(excerpt)},
		{"follow-up", "client-1", ""},
		{"already delivered", "client-delivered", ""},
		{"interrupted drain", "client-3", ""},
	} {
		if _, err := s.AppendUserMessage(ctx, provisioning.ID, orchestrator.ID, "", domain.ConversationMessage{
			ID: fmt.Sprintf("queued-message-%d", i), Text: queued.text, Origin: domain.MessageOriginHuman,
			ClientMessageID: queued.clientID, DeliveryContentJSON: queued.content,
		}, fmt.Sprintf("queued-turn-%d", i), histClock.Add(time.Duration(i+1)*time.Second)); err != nil {
			t.Fatalf("queue %q: %v", queued.text, err)
		}
	}
	editReceipt := domain.ConversationQueuedEditDelivery{ClientMessageID: "edit-1", RequestHash: "edit-hash"}
	if err := s.UpdateQueuedTurnMessage(ctx, provisioning.ID, "queued-turn-1", "edited follow-up", "", 0,
		histClock.Add(10*time.Second), editReceipt); err != nil {
		t.Fatalf("edit queued follow-up: %v", err)
	}
	// A drain that reserved a turn and then died leaves promotion_started_at set.
	// That turn moves too, rather than staying where no lookup can find it.
	if _, err := s.ReserveQueuedTurnForPromotion(ctx, provisioning.ID, "queued-turn-3", histClock.Add(20*time.Second)); err != nil {
		t.Fatalf("reserve queued turn for an interrupted drain: %v", err)
	}

	reset := domain.ConversationActivity{
		ID: "context-reset", Kind: domain.ActivityKindSystem, Status: domain.ActivityStatusCompleted,
		Summary: "Agent context reset.", ProviderItemID: domain.ConversationContextResetProviderItemID(orchestrator.ID),
	}
	opened, err := s.CreateProjectConversationAdoptingQueue(ctx, "unused-id", "adopt-chat", orchestrator.ID,
		reset, histClock.Add(time.Minute))
	if err != nil {
		t.Fatalf("open project conversation adopting the queue: %v", err)
	}
	if opened.ID != project.ID {
		t.Fatalf("opened conversation = %s, want project row %s", opened.ID, project.ID)
	}
	if lookup, err := s.ConversationForSession(ctx, orchestrator.ID); err != nil || lookup.ID != project.ID {
		t.Fatalf("lookup after adoption = %s, %v; want project row", lookup.ID, err)
	}

	page, err := s.LoadConversationSnapshotPage(ctx, project.ID, 0, 50)
	if err != nil {
		t.Fatal(err)
	}
	var texts []string
	for _, message := range page.Messages {
		texts = append(texts, message.Text)
		if message.Sequence > opened.LatestSequence {
			t.Fatalf("message %s at sequence %d, past the returned latest %d", message.ID, message.Sequence, opened.LatestSequence)
		}
	}
	// The earlier orchestrator's history stays above the reset; the adopted
	// prompts follow it, in order.
	if !reflect.DeepEqual(texts, []string{"earlier orchestrator work", "opening brief", "edited follow-up", "interrupted drain"}) {
		t.Fatalf("visible project messages = %q, want the earlier history, then the queued prompts after the boundary, in order", texts)
	}
	var boundary int64
	for _, activity := range page.Activities {
		if activity.ID == reset.ID {
			boundary = activity.Sequence
		}
	}
	for _, message := range page.Messages[1:] {
		if boundary == 0 || message.Sequence <= boundary {
			t.Fatalf("adopted prompt %q at sequence %d, want after the reset at %d", message.Text, message.Sequence, boundary)
		}
	}
	for _, id := range []string{"queued-turn-0", "queued-turn-1", "queued-turn-3"} {
		turn, err := s.TurnByID(ctx, id)
		if err != nil || turn.ConversationID != project.ID || turn.State != domain.TurnStateQueued {
			t.Fatalf("turn %s after adoption = %+v, %v; want queued in the project row under the same id", id, turn, err)
		}
	}
	next, err := s.NextQueuedTurn(ctx, project.ID)
	if err != nil || next.TurnID != "queued-turn-0" {
		t.Fatalf("next queued turn = %+v, %v; want the opening brief first", next, err)
	}
	var moved []ports.ChatContent
	if err := json.Unmarshal([]byte(next.DeliveryContentJSON), &moved); err != nil || len(moved) != 1 ||
		moved[0].Excerpt == nil || moved[0].Excerpt.Reference.ConversationID != project.ID {
		t.Fatalf("moved excerpt content = %s (%v), want its reference on the project row", next.DeliveryContentJSON, err)
	}
	if err := s.UpdateQueuedTurnMessage(ctx, project.ID, "queued-turn-1", "edited follow-up", "", 0,
		histClock.Add(2*time.Minute), editReceipt); err != nil {
		t.Fatalf("retried edit after adoption = %v, want the receipt to keep it idempotent", err)
	}

	// The prompt that already reached the project row under its client id stays
	// behind, settled, so nothing queued is left in a row no lookup returns.
	duplicate, err := s.TurnByID(ctx, "queued-turn-2")
	if err != nil || duplicate.ConversationID != provisioning.ID || duplicate.State == domain.TurnStateQueued {
		t.Fatalf("duplicate turn = %+v, %v; want it settled in the provisioning row", duplicate, err)
	}
	source, err := s.LoadConversationSnapshot(ctx, provisioning.ID)
	if err != nil {
		t.Fatal(err)
	}
	if source.Conversation.SessionID != "" {
		t.Fatalf("provisioning row still bound to %s", source.Conversation.SessionID)
	}

	again, err := s.CreateProjectConversationAdoptingQueue(ctx, "unused-id", "adopt-chat", orchestrator.ID,
		reset, histClock.Add(3*time.Minute))
	if err != nil || again.LatestSequence != opened.LatestSequence {
		t.Fatalf("retried start = latest %d, %v; want nothing more to move (latest %d)",
			again.LatestSequence, err, opened.LatestSequence)
	}
}

// A Send can read the provisioning row just before the orchestrator's first
// controller moves the queue out of it. Appending there would accept a prompt
// that never drains or shows, so the append refuses and the caller looks again.
func TestQueuedAppendRefusesConversationTheSessionNoLongerHolds(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "rebound-chat")

	record := sampleRecord("rebound-chat")
	record.Kind = domain.KindOrchestrator
	record.Mode = domain.SessionModeChat
	record.ProvisionState = domain.SessionProvisionProvisioning
	orchestrator, err := s.CreateSession(ctx, record)
	if err != nil {
		t.Fatalf("create orchestrator: %v", err)
	}
	provisioning, err := s.CreateConversation(ctx, "provisioning-row", domain.ConversationScopeSession,
		"rebound-chat", orchestrator.ID, histClock)
	if err != nil {
		t.Fatalf("create provisioning conversation: %v", err)
	}
	if _, err := s.CreateProjectConversationAdoptingQueue(ctx, "project-row", "rebound-chat", orchestrator.ID,
		domain.ConversationActivity{}, histClock.Add(time.Second)); err != nil {
		t.Fatalf("open project conversation: %v", err)
	}

	created, err := s.AppendUserMessage(ctx, provisioning.ID, orchestrator.ID, "", domain.ConversationMessage{
		ID: "late-message", Text: "sent during start", Origin: domain.MessageOriginHuman,
	}, "late-turn", histClock.Add(2*time.Second))
	if !errors.Is(err, domain.ErrConversationRebound) || created {
		t.Fatalf("append to the moved-out row = created %v, %v; want ErrConversationRebound", created, err)
	}
}

func TestProviderArchiveAndProjectionCommitAtomically(t *testing.T) {
	s, session, conversation := conversationFixture(t)
	ctx := context.Background()
	projectionErr := errors.New("projection failed")

	_, err := s.ProjectProviderEvent(ctx, conversation, session, "gen-1", "event-1", "activity.started", `{}`,
		histClock, func(txCtx context.Context) error {
			if err := s.UpsertActivity(txCtx, conversation, "", domain.ConversationActivity{
				ID: "activity-1", Kind: domain.ActivityKindCommand,
				Status: domain.ActivityStatusRunning, Summary: "go test",
			}, histClock); err != nil {
				return err
			}
			return projectionErr
		})
	if !errors.Is(err, projectionErr) {
		t.Fatalf("ProjectProviderEvent error = %v, want projection failure", err)
	}
	events, err := s.ProviderEventsSince(ctx, conversation, 0, 10)
	if err != nil || len(events) != 0 {
		t.Fatalf("rolled-back archive = %+v, %v; want none", events, err)
	}
	snapshot, err := s.LoadConversationSnapshot(ctx, conversation)
	if err != nil || len(snapshot.Activities) != 0 {
		t.Fatalf("rolled-back projection activities = %+v, %v; want none", snapshot.Activities, err)
	}
}

func TestStaleControllerGenerationDropsArchiveAndProjection(t *testing.T) {
	s, session, conversation := conversationFixture(t)
	ctx := context.Background()
	projected := 0

	applied, err := s.ProjectProviderEvent(ctx, conversation, session, "stale-generation", "event-1",
		"message.delta", `{}`, histClock, func(context.Context) error {
			projected++
			return nil
		})
	if err != nil {
		t.Fatalf("ProjectProviderEvent: %v", err)
	}
	if applied || projected != 0 {
		t.Fatalf("stale event applied=%v projection count=%d, want false/0", applied, projected)
	}
	events, err := s.ProviderEventsSince(ctx, conversation, 0, 10)
	if err != nil || len(events) != 0 {
		t.Fatalf("stale archive = %+v, %v; want none", events, err)
	}
}

func TestProviderEventIdentityDeduplicatesTheWholeProjection(t *testing.T) {
	s, session, conversation := conversationFixture(t)
	ctx := context.Background()
	projected := 0
	project := func(context.Context) error {
		projected++
		return nil
	}
	for range 2 {
		if _, err := s.ProjectProviderEvent(ctx, conversation, session, "gen-1", "provider-event-1", "turn.started", `{}`,
			histClock, project); err != nil {
			t.Fatalf("ProjectProviderEvent: %v", err)
		}
	}
	if projected != 1 {
		t.Fatalf("projection count = %d, want 1", projected)
	}
	events, err := s.ProviderEventsSince(ctx, conversation, 0, 10)
	if err != nil || len(events) != 1 {
		t.Fatalf("events = %+v, %v; want one", events, err)
	}
}

func TestCommandOutputStopsChangingAfterTruncation(t *testing.T) {
	s, _, conversation := conversationFixture(t)
	ctx := context.Background()
	if err := s.UpsertActivity(ctx, conversation, "provider-turn-1", domain.ConversationActivity{
		ID:             "activity-output-cap",
		Kind:           domain.ActivityKindCommand,
		Status:         domain.ActivityStatusRunning,
		Summary:        "npm run dev",
		ProviderItemID: "exec-output-cap",
	}, histClock); err != nil {
		t.Fatalf("seed command activity: %v", err)
	}

	truncatedAt := histClock.Add(time.Second)
	found, err := s.AppendCommandOutput(ctx, conversation, "exec-output-cap",
		strings.Repeat("x", store.MaxCommandOutputChars+1), truncatedAt)
	if err != nil || !found {
		t.Fatalf("append output through cap: found=%v err=%v", found, err)
	}

	snapshot, err := s.LoadConversationSnapshot(ctx, conversation)
	if err != nil {
		t.Fatalf("load capped snapshot: %v", err)
	}
	if len(snapshot.Activities) != 1 {
		t.Fatalf("activities = %d, want 1", len(snapshot.Activities))
	}
	capped := snapshot.Activities[0]
	if len(capped.CommandOutput) != store.MaxCommandOutputChars || !capped.CommandOutputTruncated {
		t.Fatalf("capped output = %d chars truncated=%v, want %d/true",
			len(capped.CommandOutput), capped.CommandOutputTruncated, store.MaxCommandOutputChars)
	}
	cdcAfterCap, err := s.LatestSeq(ctx)
	if err != nil {
		t.Fatalf("read CDC head after cap: %v", err)
	}

	found, err = s.AppendCommandOutput(ctx, conversation, "exec-output-cap", "still running\n", truncatedAt.Add(time.Second))
	if err != nil || !found {
		t.Fatalf("append output after cap: found=%v err=%v", found, err)
	}
	snapshot, err = s.LoadConversationSnapshot(ctx, conversation)
	if err != nil {
		t.Fatalf("load snapshot after capped delta: %v", err)
	}
	after := snapshot.Activities[0]
	if after.CommandOutput != capped.CommandOutput || !after.CommandOutputTruncated {
		t.Fatalf("capped output changed after another delta: len=%d truncated=%v",
			len(after.CommandOutput), after.CommandOutputTruncated)
	}
	if after.Revision != capped.Revision {
		t.Errorf("revision after capped delta = %d, want unchanged %d", after.Revision, capped.Revision)
	}
	if !after.UpdatedAt.Equal(capped.UpdatedAt) {
		t.Errorf("updated_at after capped delta = %s, want unchanged %s", after.UpdatedAt, capped.UpdatedAt)
	}
	cdcAfterNoop, err := s.LatestSeq(ctx)
	if err != nil {
		t.Fatalf("read CDC head after capped delta: %v", err)
	}
	if cdcAfterNoop != cdcAfterCap {
		t.Errorf("CDC head after capped delta = %d, want unchanged %d", cdcAfterNoop, cdcAfterCap)
	}
}

func TestActivityStreamedTextStopsChangingAfterTruncation(t *testing.T) {
	s, _, conversation := conversationFixture(t)
	ctx := context.Background()
	if err := s.UpsertActivity(ctx, conversation, "provider-turn-1", domain.ConversationActivity{
		ID:             "activity-text-cap",
		Kind:           domain.ActivityKindReasoning,
		Status:         domain.ActivityStatusRunning,
		Summary:        "Reasoning",
		ProviderItemID: "reasoning-text-cap",
	}, histClock); err != nil {
		t.Fatalf("seed reasoning activity: %v", err)
	}

	truncatedAt := histClock.Add(time.Second)
	found, err := s.AppendActivityStreamedText(ctx, conversation, "reasoning-text-cap",
		strings.Repeat("x", store.MaxStreamedTextChars+1), truncatedAt)
	if err != nil || !found {
		t.Fatalf("append streamed text through cap: found=%v err=%v", found, err)
	}
	snapshot, err := s.LoadConversationSnapshot(ctx, conversation)
	if err != nil {
		t.Fatalf("load capped snapshot: %v", err)
	}
	if len(snapshot.Activities) != 1 {
		t.Fatalf("activities = %d, want 1", len(snapshot.Activities))
	}
	capped := snapshot.Activities[0]
	if len(capped.StreamedText) != store.MaxStreamedTextChars || !capped.StreamedTextTruncated {
		t.Fatalf("capped streamed text = %d chars truncated=%v, want %d/true",
			len(capped.StreamedText), capped.StreamedTextTruncated, store.MaxStreamedTextChars)
	}
	cdcAfterCap, err := s.LatestSeq(ctx)
	if err != nil {
		t.Fatalf("read CDC head after cap: %v", err)
	}

	found, err = s.AppendActivityStreamedText(ctx, conversation, "reasoning-text-cap",
		"still reasoning", truncatedAt.Add(time.Second))
	if err != nil || !found {
		t.Fatalf("append streamed text after cap: found=%v err=%v", found, err)
	}
	snapshot, err = s.LoadConversationSnapshot(ctx, conversation)
	if err != nil {
		t.Fatalf("load snapshot after capped delta: %v", err)
	}
	after := snapshot.Activities[0]
	if after.StreamedText != capped.StreamedText || !after.StreamedTextTruncated {
		t.Fatalf("capped streamed text changed after another delta: len=%d truncated=%v",
			len(after.StreamedText), after.StreamedTextTruncated)
	}
	if after.Revision != capped.Revision {
		t.Errorf("revision after capped delta = %d, want unchanged %d", after.Revision, capped.Revision)
	}
	if !after.UpdatedAt.Equal(capped.UpdatedAt) {
		t.Errorf("updated_at after capped delta = %s, want unchanged %s", after.UpdatedAt, capped.UpdatedAt)
	}
	cdcAfterNoop, err := s.LatestSeq(ctx)
	if err != nil {
		t.Fatalf("read CDC head after capped delta: %v", err)
	}
	if cdcAfterNoop != cdcAfterCap {
		t.Errorf("CDC head after capped delta = %d, want unchanged %d", cdcAfterNoop, cdcAfterCap)
	}
}

func TestConversationSnapshotPagesCombinedTimelineBySequence(t *testing.T) {
	s, session, conversation := conversationFixture(t)
	ctx := context.Background()
	for i, text := range []string{"one", "two", "three", "four", "five"} {
		turnID := fmt.Sprintf("turn-page-%d", i+1)
		created, err := s.AppendUserMessage(ctx, conversation, session, "gen-1", domain.ConversationMessage{
			ID: turnID + "-message", Text: text, Origin: domain.MessageOriginHuman,
		}, turnID, histClock.Add(time.Duration(i)*time.Second))
		if err != nil || !created {
			t.Fatalf("append %s: created=%v err=%v", text, created, err)
		}
	}

	newest, err := s.LoadConversationSnapshotPage(ctx, conversation, 0, 2)
	if err != nil {
		t.Fatalf("newest page: %v", err)
	}
	if got := []string{newest.Messages[0].Text, newest.Messages[1].Text}; !reflect.DeepEqual(got, []string{"four", "five"}) {
		t.Fatalf("newest messages = %v", got)
	}
	if !newest.HasMoreBefore || newest.OldestSequence != 4 {
		t.Fatalf("newest cursor = (%d, %v), want (4, true)", newest.OldestSequence, newest.HasMoreBefore)
	}

	older, err := s.LoadConversationSnapshotPage(ctx, conversation, newest.OldestSequence, 2)
	if err != nil {
		t.Fatalf("older page: %v", err)
	}
	if got := []string{older.Messages[0].Text, older.Messages[1].Text}; !reflect.DeepEqual(got, []string{"two", "three"}) {
		t.Fatalf("older messages = %v", got)
	}
}

// seedToolTurn records a dispatched turn: its prompt, a run of tool calls, then
// the agent's reply.
func seedToolTurn(t *testing.T, s *sqlite.Store, conversationID string, session domain.SessionID, turnID string, tools int, at time.Time) {
	t.Helper()
	ctx := context.Background()
	providerTurn := "provider-" + turnID
	created, err := s.AppendUserMessage(ctx, conversationID, session, "gen-1", domain.ConversationMessage{
		ID: turnID + "-prompt", Text: turnID + " prompt", Origin: domain.MessageOriginAutomation,
	}, turnID, at)
	if err != nil || !created {
		t.Fatalf("append prompt for %s: created=%v err=%v", turnID, created, err)
	}
	if err := s.BindTurnToProvider(ctx, turnID, providerTurn, at); err != nil {
		t.Fatalf("bind %s: %v", turnID, err)
	}
	for i := 0; i < tools; i++ {
		if err := s.UpsertActivity(ctx, conversationID, providerTurn, domain.ConversationActivity{
			ID: fmt.Sprintf("%s-tool-%d", turnID, i), Kind: domain.ActivityKindCommand,
			Status: domain.ActivityStatusCompleted, Summary: "go test", ProviderItemID: fmt.Sprintf("%s-exec-%d", turnID, i),
		}, at); err != nil {
			t.Fatalf("tool %d for %s: %v", i, turnID, err)
		}
	}
	if err := s.AppendAssistantDelta(ctx, conversationID, turnID+"-reply", providerTurn, turnID+" reply", turnID+"-reply", at); err != nil {
		t.Fatalf("reply for %s: %v", turnID, err)
	}
	if err := s.SettleTurn(ctx, conversationID, providerTurn, domain.TurnStateCompleted, "", at); err != nil {
		t.Fatalf("settle %s: %v", turnID, err)
	}
}

// A worker started by one orchestrator prompt and running hundreds of tools is a
// single turn. Its prompt belongs on the first page, not behind "Load earlier".
func TestConversationSnapshotPageDoesNotCountToolActivity(t *testing.T) {
	s, session, conversation := conversationFixture(t)
	seedToolTurn(t, s, conversation, session, "turn-worker", store.DefaultConversationPageSize+50, histClock)

	page, err := s.LoadConversationSnapshotPage(context.Background(), conversation, 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	if got := texts(page.Messages); !reflect.DeepEqual(got, []string{"turn-worker prompt", "turn-worker reply"}) {
		t.Fatalf("messages = %v, want the prompt and the reply", got)
	}
	if len(page.Activities) != store.DefaultConversationPageSize+50 || page.HasMoreBefore {
		t.Fatalf("activities=%d hasMore=%v, want every tool call and no older page", len(page.Activities), page.HasMoreBefore)
	}
}

// A page ends between two turns: a turn that does not fit moves whole to the
// older page instead of losing its prompt to it.
func TestConversationSnapshotPageCutsBetweenTurns(t *testing.T) {
	s, session, conversation := conversationFixture(t)
	ctx := context.Background()
	for i, turnID := range []string{"turn-1", "turn-2", "turn-3"} {
		seedToolTurn(t, s, conversation, session, turnID, 2, histClock.Add(time.Duration(i)*time.Second))
	}

	// Three messages reach into turn-2, so the page stops at turn-3's prompt.
	newest, err := s.LoadConversationSnapshotPage(ctx, conversation, 0, 3)
	if err != nil {
		t.Fatal(err)
	}
	if got := texts(newest.Messages); !reflect.DeepEqual(got, []string{"turn-3 prompt", "turn-3 reply"}) {
		t.Fatalf("newest messages = %v", got)
	}
	if len(newest.Activities) != 2 || !newest.HasMoreBefore || !reflect.DeepEqual(turnIDs(newest.Turns), []string{"turn-3"}) {
		t.Fatalf("newest activities=%d hasMore=%v turns=%v", len(newest.Activities), newest.HasMoreBefore, turnIDs(newest.Turns))
	}

	older, err := s.LoadConversationSnapshotPage(ctx, conversation, newest.OldestSequence, 3)
	if err != nil {
		t.Fatal(err)
	}
	if got := texts(older.Messages); !reflect.DeepEqual(got, []string{"turn-2 prompt", "turn-2 reply"}) || !older.HasMoreBefore {
		t.Fatalf("older messages = %v hasMore=%v", got, older.HasMoreBefore)
	}
}

func TestConversationSnapshotKeepsHumanPromptFactOutsidePage(t *testing.T) {
	s, session, conversation := conversationFixture(t)
	ctx := context.Background()
	// Three queued prompts, the human one first. Its tools run after the other
	// two prompts, so a one-message page holds the human turn's tools but cannot
	// reach back past two more prompts to its prompt.
	turns := []struct {
		id     string
		origin domain.MessageOrigin
	}{{"turn-human", domain.MessageOriginHuman}, {"turn-automation", domain.MessageOriginAutomation}, {"turn-automation-2", domain.MessageOriginAutomation}}
	for _, turn := range turns {
		created, err := s.AppendUserMessage(ctx, conversation, session, "gen-1", domain.ConversationMessage{
			ID: "message-" + turn.id, Text: "finish the task", Origin: turn.origin,
		}, turn.id, histClock)
		if err != nil || !created {
			t.Fatalf("append %s: created=%v err=%v", turn.id, created, err)
		}
		if err := s.BindTurnToProvider(ctx, turn.id, "provider-"+turn.id, histClock); err != nil {
			t.Fatal(err)
		}
	}
	for i := 0; i < store.DefaultConversationPageSize; i++ {
		providerID := "provider-turn-human"
		if i == store.DefaultConversationPageSize-1 {
			providerID = "provider-turn-automation-2"
		}
		if err := s.UpsertActivity(ctx, conversation, providerID, domain.ConversationActivity{
			ID: fmt.Sprintf("activity-%d", i), Kind: domain.ActivityKindCommand,
			Status: domain.ActivityStatusCompleted, Summary: "go test",
		}, histClock.Add(time.Duration(i+1)*time.Second)); err != nil {
			t.Fatal(err)
		}
	}
	for _, turn := range turns {
		if err := s.SettleTurnByID(ctx, turn.id, domain.TurnStateFailed, "Usage limit reached; resets in 1 hour", histClock); err != nil {
			t.Fatal(err)
		}
	}

	page, err := s.LoadConversationSnapshotPage(ctx, conversation, 0, 1)
	if err != nil {
		t.Fatal(err)
	}
	if got := page.Messages; len(got) != 1 || got[0].TurnID != "turn-automation-2" || len(page.Activities) != store.DefaultConversationPageSize || !page.HasMoreBefore {
		t.Fatalf("bounded page: messages=%v activities=%d hasMore=%v", texts(got), len(page.Activities), page.HasMoreBefore)
	}
	whole, err := s.LoadConversationSnapshot(ctx, conversation)
	if err != nil {
		t.Fatal(err)
	}
	if len(whole.Messages) != 3 {
		t.Fatalf("durable prompts: unbounded=%d", len(whole.Messages))
	}
	for name, snapshot := range map[string]store.ConversationSnapshot{"bounded page": page, "unbounded": whole} {
		want := map[string]bool{"turn-human": true, "turn-automation-2": false}
		if name == "unbounded" {
			want["turn-automation"] = false
		}
		if len(snapshot.Turns) != len(want) {
			t.Fatalf("%s turns=%v, want %d", name, turnIDs(snapshot.Turns), len(want))
		}
		for _, turn := range snapshot.Turns {
			wantHuman, ok := want[turn.ID]
			if !ok || turn.State != domain.TurnStateFailed || turn.HasHumanPrompt != wantHuman {
				t.Errorf("%s turn=%s state=%s hasHumanPrompt=%v, want failed/%v", name, turn.ID, turn.State, turn.HasHumanPrompt, wantHuman)
			}
			if turn.HasEventPrompt == wantHuman {
				t.Errorf("%s turn=%s hasEventPrompt=%v, want %v", name, turn.ID, turn.HasEventPrompt, !wantHuman)
			}
		}
	}
}

// Prompts queued while the agent works land before the replies they lead to. A
// page that ends among those replies reaches back to their prompts, as long as
// that costs no more than another page of messages.
func TestConversationSnapshotPageKeepsQueuedPromptsWithTheirTurns(t *testing.T) {
	for _, tc := range []struct{ turns, limit int }{{2, 2}, {101, 200}} {
		t.Run(fmt.Sprintf("%d-turns-limit-%d", tc.turns, tc.limit), func(t *testing.T) {
			s, session, conversation := conversationFixture(t)
			ctx := context.Background()
			for i := 0; i < tc.turns; i++ {
				id := fmt.Sprintf("turn-%d", i)
				if created, err := s.AppendUserMessage(ctx, conversation, session, "gen-1", domain.ConversationMessage{
					ID: id + "-prompt", Text: id + " prompt", Origin: domain.MessageOriginHuman,
				}, id, histClock); err != nil || !created {
					t.Fatalf("queue %s: created=%v err=%v", id, created, err)
				}
			}
			for i := 0; i < tc.turns; i++ {
				id := fmt.Sprintf("turn-%d", i)
				if err := s.BindTurnToProvider(ctx, id, "provider-"+id, histClock); err != nil {
					t.Fatal(err)
				}
				if err := s.SettleAssistantMessage(ctx, conversation, id+"-reply", "provider-"+id, id+" reply", id+"-reply", histClock); err != nil {
					t.Fatal(err)
				}
				if err := s.SettleTurn(ctx, conversation, "provider-"+id, domain.TurnStateCompleted, "", histClock); err != nil {
					t.Fatal(err)
				}
			}

			page, err := s.LoadConversationSnapshotPage(ctx, conversation, 0, int64(tc.limit))
			if err != nil {
				t.Fatal(err)
			}
			prompts := map[string]bool{}
			for _, message := range page.Messages {
				if message.Role == domain.MessageRoleUser {
					prompts[message.TurnID] = true
				}
			}
			for _, turn := range page.Turns {
				if !prompts[turn.ID] {
					t.Errorf("turn %s is on the page without its prompt", turn.ID)
				}
			}
			if len(page.Turns) != tc.turns || page.HasMoreBefore {
				t.Fatalf("turns=%d hasMore=%v, want all %d turns and nothing older", len(page.Turns), page.HasMoreBefore, tc.turns)
			}
		})
	}
}

// A long tool run with a prompt queued part way through fills a page at the
// activity bound inside the long turn. Reaching back to that turn's prompt may
// cost one more page, so the page still opens on the prompt.
func TestConversationSnapshotPageReachesPastTheActivityBoundForAPrompt(t *testing.T) {
	s, session, conversation := conversationFixture(t)
	ctx := context.Background()
	prompt := func(id string) {
		t.Helper()
		if created, err := s.AppendUserMessage(ctx, conversation, session, "gen-1", domain.ConversationMessage{
			ID: id + "-prompt", Text: id + " prompt", Origin: domain.MessageOriginHuman,
		}, id, histClock); err != nil || !created {
			t.Fatalf("prompt %s: created=%v err=%v", id, created, err)
		}
		if err := s.BindTurnToProvider(ctx, id, "provider-"+id, histClock); err != nil {
			t.Fatal(err)
		}
	}
	tools := func(id string, from, n int) {
		t.Helper()
		for i := from; i < from+n; i++ {
			if err := s.UpsertActivity(ctx, conversation, "provider-"+id, domain.ConversationActivity{
				ID: fmt.Sprintf("%s-tool-%d", id, i), Kind: domain.ActivityKindCommand, Status: domain.ActivityStatusCompleted,
				Summary: "go test", ProviderItemID: fmt.Sprintf("%s-exec-%d", id, i),
			}, histClock); err != nil {
				t.Fatal(err)
			}
		}
	}
	finish := func(id string) {
		t.Helper()
		if err := s.SettleAssistantMessage(ctx, conversation, id+"-reply", "provider-"+id, id+" reply", id+"-reply", histClock); err != nil {
			t.Fatal(err)
		}
		if err := s.SettleTurn(ctx, conversation, "provider-"+id, domain.TurnStateCompleted, "", histClock); err != nil {
			t.Fatal(err)
		}
	}
	prompt("turn-long")
	tools("turn-long", 0, 700)
	prompt("turn-queued")
	tools("turn-long", 700, 500)
	finish("turn-long")
	finish("turn-queued")

	page, err := s.LoadConversationSnapshotPage(ctx, conversation, 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	if got := texts(page.Messages); len(got) == 0 || got[0] != "turn-long prompt" || len(page.Activities) != 1200 || page.HasMoreBefore {
		t.Fatalf("messages=%v activities=%d hasMore=%v, want the long turn from its prompt", got, len(page.Activities), page.HasMoreBefore)
	}
}

// A project conversation keeps its history across orchestrators: the earlier
// orchestrator's messages stay above the new one's context reset, while only
// turns it finished show.
func TestProjectConversationKeepsHistoryAcrossContextReset(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "project-reset")

	firstRecord := sampleRecord("project-reset")
	firstRecord.Kind = domain.KindOrchestrator
	firstRecord.Mode = domain.SessionModeChat
	first, err := s.CreateSession(ctx, firstRecord)
	if err != nil {
		t.Fatalf("create first orchestrator: %v", err)
	}
	conversation, err := s.CreateConversation(ctx, "project-reset-conversation", domain.ConversationScopeProject,
		"project-reset", first.ID, histClock)
	if err != nil {
		t.Fatalf("create project conversation: %v", err)
	}
	if _, err := s.AppendUserMessage(ctx, conversation.ID, first.ID, "gen-1", domain.ConversationMessage{
		ID: "old-message", Text: "old orchestrator history", Origin: domain.MessageOriginHuman,
	}, "old-turn", histClock.Add(time.Second)); err != nil {
		t.Fatalf("append old message: %v", err)
	}
	if err := s.UpsertActivity(ctx, conversation.ID, "", domain.ConversationActivity{
		ID: "old-activity", Kind: domain.ActivityKindSystem, Status: domain.ActivityStatusCompleted,
		Summary: "old project activity", ProviderItemID: "old-project-history",
	}, histClock.Add(2*time.Second)); err != nil {
		t.Fatalf("append old activity: %v", err)
	}

	secondRecord := sampleRecord("project-reset")
	secondRecord.Kind = domain.KindOrchestrator
	secondRecord.Mode = domain.SessionModeChat
	second, err := s.CreateSession(ctx, secondRecord)
	if err != nil {
		t.Fatalf("create replacement orchestrator: %v", err)
	}
	rebound, err := s.CreateConversation(ctx, "unused-replacement-conversation", domain.ConversationScopeProject,
		"project-reset", second.ID, histClock.Add(3*time.Second))
	if err != nil {
		t.Fatalf("rebind project conversation: %v", err)
	}
	if rebound.ID != conversation.ID {
		t.Fatalf("rebound conversation = %q, want %q", rebound.ID, conversation.ID)
	}
	pending, err := s.LoadConversationSnapshotPage(ctx, conversation.ID, 0, 10)
	if err != nil {
		t.Fatalf("pending reset page: %v", err)
	}
	if got := texts(pending.Messages); !reflect.DeepEqual(got, []string{"old orchestrator history"}) {
		t.Fatalf("pending reset page messages = %v, want the earlier orchestrator's history", got)
	}
	if got := turnIDs(pending.Turns); len(got) != 0 {
		t.Fatalf("pending reset page turns = %v; the earlier orchestrator's unfinished turn is not the new one's", got)
	}
	if err := s.UpsertActivity(ctx, conversation.ID, "", domain.ConversationActivity{
		ID: "context-reset", Kind: domain.ActivityKindSystem, Status: domain.ActivityStatusCompleted,
		Summary:        "Started a fresh agent context.",
		ProviderItemID: domain.ConversationContextResetProviderItemID(second.ID),
	}, histClock.Add(4*time.Second)); err != nil {
		t.Fatalf("append reset boundary: %v", err)
	}
	if _, err := s.AppendUserMessage(ctx, conversation.ID, second.ID, "gen-2", domain.ConversationMessage{
		ID: "fresh-message", Text: "fresh orchestrator work", Origin: domain.MessageOriginHuman,
	}, "fresh-turn", histClock.Add(5*time.Second)); err != nil {
		t.Fatalf("append fresh message: %v", err)
	}

	page, err := s.LoadConversationSnapshotPage(ctx, conversation.ID, 0, 10)
	if err != nil {
		t.Fatalf("LoadConversationSnapshotPage: %v", err)
	}
	if got := texts(page.Messages); !reflect.DeepEqual(got, []string{"old orchestrator history", "fresh orchestrator work"}) {
		t.Fatalf("page messages = %v", got)
	}
	if got := activitySummaries(page.Activities); !reflect.DeepEqual(got, []string{"old project activity", "Started a fresh agent context."}) {
		t.Fatalf("page activities = %v, want the history above the reset divider", got)
	}
	if got := turnIDs(page.Turns); !reflect.DeepEqual(got, []string{"fresh-turn"}) {
		t.Fatalf("page turns = %v", got)
	}

	older, err := s.LoadConversationSnapshotPage(ctx, conversation.ID, page.OldestSequence, 10)
	if err != nil {
		t.Fatalf("older page: %v", err)
	}
	if len(older.Messages) != 0 || older.HasMoreBefore {
		t.Fatalf("older page = messages %#v hasMore %v, want nothing before the first message", older.Messages, older.HasMoreBefore)
	}
	if older.ActiveBranch.ID != conversation.ActiveBranchID {
		t.Fatalf("older page active branch = %q, want %q", older.ActiveBranch.ID, conversation.ActiveBranchID)
	}
}

func TestProjectConversationFreshContextRebindWritesResetBoundaryAtomically(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "project-atomic-reset")

	firstRecord := sampleRecord("project-atomic-reset")
	firstRecord.Kind = domain.KindOrchestrator
	firstRecord.Mode = domain.SessionModeChat
	first, err := s.CreateSession(ctx, firstRecord)
	if err != nil {
		t.Fatalf("create first orchestrator: %v", err)
	}
	conversation, err := s.CreateConversation(ctx, "project-atomic-conversation", domain.ConversationScopeProject,
		"project-atomic-reset", first.ID, histClock)
	if err != nil {
		t.Fatalf("create project conversation: %v", err)
	}
	if _, err := s.AppendUserMessage(ctx, conversation.ID, first.ID, "gen-1", domain.ConversationMessage{
		ID: "old-message", Text: "old orchestrator history", Origin: domain.MessageOriginHuman,
	}, "old-turn", histClock.Add(time.Second)); err != nil {
		t.Fatalf("append old message: %v", err)
	}

	secondRecord := sampleRecord("project-atomic-reset")
	secondRecord.Kind = domain.KindOrchestrator
	secondRecord.Mode = domain.SessionModeChat
	second, err := s.CreateSession(ctx, secondRecord)
	if err != nil {
		t.Fatalf("create replacement orchestrator: %v", err)
	}
	rebound, err := s.CreateProjectConversationWithContextReset(ctx, "unused-atomic-conversation",
		"project-atomic-reset", second.ID, domain.ConversationActivity{
			ID: "context-reset", Kind: domain.ActivityKindSystem, Status: domain.ActivityStatusCompleted,
			Summary:        "Agent context reset.",
			ProviderItemID: domain.ConversationContextResetProviderItemID(second.ID),
		}, histClock.Add(2*time.Second))
	if err != nil {
		t.Fatalf("atomic rebind: %v", err)
	}
	if rebound.ID != conversation.ID {
		t.Fatalf("rebound conversation = %q, want %q", rebound.ID, conversation.ID)
	}
	page, err := s.LoadConversationSnapshotPage(ctx, conversation.ID, 0, 10)
	if err != nil {
		t.Fatalf("LoadConversationSnapshotPage: %v", err)
	}
	// The reset divider is written with the rebind, under the history it follows.
	if got := texts(page.Messages); !reflect.DeepEqual(got, []string{"old orchestrator history"}) {
		t.Fatalf("page after atomic reset messages = %v", got)
	}
	if got := activitySummaries(page.Activities); !reflect.DeepEqual(got, []string{"Agent context reset."}) {
		t.Fatalf("page after atomic reset activities = %v, want the reset divider", got)
	}
	if got := turnIDs(page.Turns); len(got) != 0 {
		t.Fatalf("page after atomic reset turns = %v, want none of the earlier orchestrator's open turns", got)
	}
}

func TestReplacementOrchestratorDoesNotInheritTheQueueHold(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "project-held")

	firstRecord := sampleRecord("project-held")
	firstRecord.Kind = domain.KindOrchestrator
	firstRecord.Mode = domain.SessionModeChat
	first, err := s.CreateSession(ctx, firstRecord)
	if err != nil {
		t.Fatalf("create first orchestrator: %v", err)
	}
	conversation, err := s.CreateConversation(ctx, "project-held-conversation", domain.ConversationScopeProject,
		"project-held", first.ID, histClock)
	if err != nil {
		t.Fatalf("create project conversation: %v", err)
	}
	if _, err := s.AppendUserMessage(ctx, conversation.ID, first.ID, "gen-1", domain.ConversationMessage{
		ID: "limited-message", Text: "finish this task", Origin: domain.MessageOriginHuman,
	}, "limited-turn", histClock.Add(time.Second)); err != nil {
		t.Fatalf("append limited prompt: %v", err)
	}
	if _, err := s.AppendUserMessage(ctx, conversation.ID, first.ID, "gen-1", domain.ConversationMessage{
		ID: "late-message", Text: "one more thing", Origin: domain.MessageOriginHuman,
	}, "late-turn", histClock.Add(time.Second)); err != nil {
		t.Fatalf("append late prompt: %v", err)
	}
	if err := s.BindTurnToProvider(ctx, "late-turn", "provider-late", histClock.Add(time.Second)); err != nil {
		t.Fatalf("start late prompt: %v", err)
	}
	const refusal = "You've hit your session limit · resets 12pm (Asia/Calcutta)"
	if err := s.SettleTurnByID(ctx, "limited-turn", domain.TurnStateFailed, refusal, histClock.Add(2*time.Second)); err != nil {
		t.Fatalf("settle limited prompt: %v", err)
	}
	if held, err := s.ConversationQueueHeld(ctx, conversation.ID, histClock); err != nil || !held {
		t.Fatalf("queue held = %v, %v after the usage limit", held, err)
	}
	if _, err := s.CreateProjectConversationWithContextReset(ctx, "unused-same-owner", "project-held", first.ID,
		domain.ConversationActivity{
			ID: "same-owner-reset", Kind: domain.ActivityKindSystem, Status: domain.ActivityStatusCompleted,
			Summary:        "Agent context reset.",
			ProviderItemID: domain.ConversationContextResetProviderItemID(first.ID),
		}, histClock.Add(2*time.Second)); err != nil {
		t.Fatalf("rebind to the same orchestrator: %v", err)
	}
	if held, err := s.ConversationQueueHeld(ctx, conversation.ID, histClock); err != nil || !held {
		t.Fatalf("queue held = %v, %v after the same orchestrator rebound", held, err)
	}

	secondRecord := sampleRecord("project-held")
	secondRecord.Kind = domain.KindOrchestrator
	secondRecord.Mode = domain.SessionModeChat
	second, err := s.CreateSession(ctx, secondRecord)
	if err != nil {
		t.Fatalf("create replacement orchestrator: %v", err)
	}
	if _, err := s.CreateProjectConversationAdoptingQueue(ctx, "unused-held-conversation", "project-held", second.ID,
		domain.ConversationActivity{
			ID: "context-reset", Kind: domain.ActivityKindSystem, Status: domain.ActivityStatusCompleted,
			Summary:        "Agent context reset.",
			ProviderItemID: domain.ConversationContextResetProviderItemID(second.ID),
		}, histClock.Add(3*time.Second)); err != nil {
		t.Fatalf("rebind to replacement: %v", err)
	}
	if held, err := s.ConversationQueueHeld(ctx, conversation.ID, histClock); err != nil || held {
		t.Fatalf("queue held = %v, %v after a replacement orchestrator took over", held, err)
	}
	if err := s.SettleTurnByID(ctx, "late-turn", domain.TurnStateFailed, refusal, histClock.Add(4*time.Second)); err != nil {
		t.Fatalf("settle late prompt: %v", err)
	}
	if held, err := s.ConversationQueueHeld(ctx, conversation.ID, histClock); err != nil || held {
		t.Fatalf("queue held = %v, %v after the replaced orchestrator's late usage limit", held, err)
	}
}

func TestQueuedTurnPromotionReservationPreservesTheOtherQueueOrder(t *testing.T) {
	s, session, conversation := conversationFixture(t)
	ctx := context.Background()
	for i, text := range []string{"first queued", "second queued", "third queued"} {
		turnID := fmt.Sprintf("queued-%d", i+1)
		created, err := s.AppendUserMessage(ctx, conversation, session, "gen-1",
			domain.ConversationMessage{
				ID: turnID + "-message", Text: text, Origin: domain.MessageOriginHuman,
			}, turnID, histClock.Add(time.Duration(i)*time.Second))
		if err != nil || !created {
			t.Fatalf("append %s: created=%v err=%v", turnID, created, err)
		}
	}

	selected, err := s.ReserveQueuedTurnForPromotion(
		ctx, conversation, "queued-2", histClock.Add(time.Minute))
	if err != nil {
		t.Fatalf("reserve second queued turn: %v", err)
	}
	if selected.TurnID != "queued-2" || selected.Text != "second queued" {
		t.Fatalf("reserved = %+v, want queued-2 with its durable text", selected)
	}
	if _, err := s.ReserveQueuedTurnForPromotion(
		ctx, conversation, "queued-2", histClock.Add(2*time.Minute)); !errors.Is(err, store.ErrQueuedTurnNotAvailable) {
		t.Fatalf("second reservation error = %v, want ErrQueuedTurnNotAvailable", err)
	}

	next, err := s.NextQueuedTurn(ctx, conversation)
	if err != nil {
		t.Fatalf("next queued turn: %v", err)
	}
	if next.TurnID != "queued-1" {
		t.Fatalf("queue head = %q, want queued-1", next.TurnID)
	}
	if err := s.SettleTurnByID(ctx, "queued-1", domain.TurnStateCompleted, "", histClock); err != nil {
		t.Fatalf("remove queue head: %v", err)
	}
	next, err = s.NextQueuedTurn(ctx, conversation)
	if err != nil {
		t.Fatalf("next queued turn behind reservation: %v", err)
	}
	if next.TurnID != "queued-3" {
		t.Fatalf("queue behind reservation = %q, want queued-3", next.TurnID)
	}

	if err := s.ReleaseQueuedTurnPromotion(ctx, conversation, "queued-2"); err != nil {
		t.Fatalf("release reservation: %v", err)
	}
	next, err = s.NextQueuedTurn(ctx, conversation)
	if err != nil {
		t.Fatalf("next queued turn after release: %v", err)
	}
	if next.TurnID != "queued-2" {
		t.Fatalf("released queue head = %q, want queued-2 in its original order", next.TurnID)
	}
}

func TestRequeueFirstPromptOnlyBeforeTheAgentWorksOnIt(t *testing.T) {
	for _, tc := range []struct {
		name string
		work func(*sqlite.Store, string) error
		want bool
	}{
		{"no work", func(*sqlite.Store, string) error { return nil }, true},
		{"assistant text", func(s *sqlite.Store, conversation string) error {
			return s.AppendAssistantDelta(t.Context(), conversation, "reply", "provider-1", "ok", "reply-item", histClock)
		}, false},
		{"tool work", func(s *sqlite.Store, conversation string) error {
			return s.UpsertActivity(t.Context(), conversation, "provider-1", domain.ConversationActivity{
				ID: "tool", Kind: domain.ActivityKindCommand, Status: domain.ActivityStatusRunning, ProviderItemID: "tool-item",
			}, histClock)
		}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, session, conversation := conversationFixture(t)
			ctx := t.Context()
			if _, err := s.AppendUserMessage(ctx, conversation, session, "gen-1",
				domain.ConversationMessage{ID: "message", Text: "do it", Origin: domain.MessageOriginHuman}, "turn", histClock); err != nil {
				t.Fatal(err)
			}
			if err := s.BindTurnToProvider(ctx, "turn", "provider-1", histClock); err != nil {
				t.Fatal(err)
			}
			if err := tc.work(s, conversation); err != nil {
				t.Fatal(err)
			}
			if err := s.SettleTurnByID(ctx, "turn", domain.TurnStateInterrupted, "", histClock); err != nil {
				t.Fatal(err)
			}
			prompts, err := s.UnfinishedPrompts(ctx, histClock)
			if err != nil || len(prompts) != 1 || !prompts[0].First || prompts[0].TurnID != "turn" {
				t.Fatalf("unfinished prompts = %+v, %v", prompts, err)
			}
			requeued, err := s.RequeueFirstPrompt(ctx, prompts[0])
			if err != nil || requeued != tc.want {
				t.Fatalf("requeued = %v, %v, want %v", requeued, err, tc.want)
			}
			next, err := s.NextQueuedTurn(ctx, conversation)
			if tc.want && (err != nil || next.TurnID != "turn") || !tc.want && err == nil {
				t.Fatalf("queue head = %q, %v", next.TurnID, err)
			}
		})
	}
}

func TestReorderQueuedTurns(t *testing.T) {
	s, session, conversation := conversationFixture(t)
	ctx := context.Background()
	for i, text := range []string{"first queued", "second queued", "third queued"} {
		turnID := fmt.Sprintf("queued-%d", i+1)
		created, err := s.AppendUserMessage(ctx, conversation, session, "gen-1",
			domain.ConversationMessage{
				ID: turnID + "-message", Text: text, Origin: domain.MessageOriginHuman,
			}, turnID, histClock.Add(time.Duration(i)*time.Second))
		if err != nil || !created {
			t.Fatalf("append %s: created=%v err=%v", turnID, created, err)
		}
	}

	if err := s.ReorderQueuedTurns(ctx, conversation, []string{"queued-3", "queued-1", "queued-2"}); err != nil {
		t.Fatalf("reorder queued turns: %v", err)
	}
	next, err := s.NextQueuedTurn(ctx, conversation)
	if err != nil {
		t.Fatalf("next queued turn: %v", err)
	}
	if next.TurnID != "queued-3" || next.Text != "third queued" {
		t.Fatalf("queue head = %+v, want queued-3", next)
	}
}

// A provider switch released done, b and c from a held queue, and done has already left
// it. Moving c ahead of b, with an ordinary message first, must renumber b and c so the
// timeline shows them in the order the new agent now answers them, after done.
func TestReorderQueuedTurnsRenumbersTurnsASwitchReleased(t *testing.T) {
	dataDir := t.TempDir()
	s, session, conversation := conversationFixtureIn(t, sqlitetest.MustOpenAt(t, dataDir))
	ctx := context.Background()
	for i, turnID := range []string{"done", "b", "c", "ordinary"} {
		created, err := s.AppendUserMessage(ctx, conversation, session, "gen-1",
			domain.ConversationMessage{ID: turnID + "-message", Text: turnID, Origin: domain.MessageOriginHuman},
			turnID, histClock.Add(time.Duration(i)*time.Second))
		if err != nil || !created {
			t.Fatalf("append %s: created=%v err=%v", turnID, created, err)
		}
	}
	raw, err := sql.Open("sqlite", "file:"+filepath.Join(dataDir, "ao.db"))
	if err != nil {
		t.Fatalf("open raw sqlite: %v", err)
	}
	t.Cleanup(func() { _ = raw.Close() })
	for turnID, rank := range map[string]int{"done": 1, "b": 2, "c": 3} {
		if _, err := raw.ExecContext(ctx, `UPDATE conversation_turns SET released_after_sequence = 6, released_rank = ? WHERE id = ?`, rank, turnID); err != nil {
			t.Fatalf("stamp %s: %v", turnID, err)
		}
	}
	if _, err := raw.ExecContext(ctx, `UPDATE conversation_turns SET state = 'completed' WHERE id = 'done'`); err != nil {
		t.Fatalf("dispatch done: %v", err)
	}

	if err := s.ReorderQueuedTurns(ctx, conversation, []string{"ordinary", "c", "b"}); err != nil {
		t.Fatalf("reorder queued turns: %v", err)
	}
	ranks := map[string]sql.NullInt64{}
	rows, err := raw.QueryContext(ctx, `SELECT id, released_rank FROM conversation_turns WHERE conversation_id = ?`, conversation)
	if err != nil {
		t.Fatalf("read ranks: %v", err)
	}
	defer func() { _ = rows.Close() }()
	for rows.Next() {
		var id string
		var rank sql.NullInt64
		if err := rows.Scan(&id, &rank); err != nil {
			t.Fatalf("scan rank: %v", err)
		}
		ranks[id] = rank
	}
	if err := rows.Err(); err != nil {
		t.Fatalf("read ranks: %v", err)
	}
	want := map[string]sql.NullInt64{"done": {Int64: 1, Valid: true}, "c": {Int64: 2, Valid: true}, "b": {Int64: 3, Valid: true}, "ordinary": {}}
	if !reflect.DeepEqual(ranks, want) {
		t.Fatalf("ranks after reorder = %v, want %v", ranks, want)
	}
}

func TestReorderQueuedTurnsRejectsInvalidOrder(t *testing.T) {
	s, session, conversation := conversationFixture(t)
	ctx := context.Background()
	for i, text := range []string{"first queued", "second queued"} {
		turnID := fmt.Sprintf("queued-%d", i+1)
		created, err := s.AppendUserMessage(ctx, conversation, session, "gen-1",
			domain.ConversationMessage{
				ID: turnID + "-message", Text: text, Origin: domain.MessageOriginHuman,
			}, turnID, histClock.Add(time.Duration(i)*time.Second))
		if err != nil || !created {
			t.Fatalf("append %s: created=%v err=%v", turnID, created, err)
		}
	}

	err := s.ReorderQueuedTurns(ctx, conversation, []string{"queued-1", "missing"})
	if !errors.Is(err, store.ErrInvalidQueuedTurnOrder) {
		t.Fatalf("invalid reorder error = %v, want ErrInvalidQueuedTurnOrder", err)
	}
	errorstest.RequireOriginStack(t, err, "storage/sqlite/store")
	errorstest.RequireStackless(t, store.ErrInvalidQueuedTurnOrder)
}

func TestUpdateQueuedTurnMessage(t *testing.T) {
	s, session, conversation := conversationFixture(t)
	ctx := context.Background()
	created, err := s.AppendUserMessage(ctx, conversation, session, "gen-1",
		domain.ConversationMessage{
			ID: "queued-1-message", Text: "first draft", Origin: domain.MessageOriginHuman,
		}, "queued-1", histClock)
	if err != nil || !created {
		t.Fatalf("append queued turn: created=%v err=%v", created, err)
	}

	if err := s.UpdateQueuedTurnMessage(ctx, conversation, "queued-1", "edited draft", "", 0, histClock.Add(time.Minute), domain.ConversationQueuedEditDelivery{}); err != nil {
		t.Fatalf("update queued turn message: %v", err)
	}

	page, err := s.LoadConversationSnapshotPage(ctx, conversation, 0, 10)
	if err != nil {
		t.Fatalf("load snapshot: %v", err)
	}
	if got := texts(page.Messages); len(got) != 1 || got[0] != "edited draft" {
		t.Fatalf("messages after edit = %#v, want [edited draft]", got)
	}
	if err := s.UpdateQueuedTurnMessage(ctx, conversation, "missing", "nope", "", 0, histClock.Add(2*time.Minute), domain.ConversationQueuedEditDelivery{}); !errors.Is(err, store.ErrQueuedTurnNotAvailable) {
		t.Fatalf("missing turn error = %v, want ErrQueuedTurnNotAvailable", err)
	}
}

func TestCancelQueuedTurnByIDHidesMessageFromSnapshot(t *testing.T) {
	s, session, conversation := conversationFixture(t)
	ctx := context.Background()
	created, err := s.AppendUserMessage(ctx, conversation, session, "gen-1",
		domain.ConversationMessage{
			ID: "queued-1-message", Text: "delete me", Origin: domain.MessageOriginHuman,
		}, "queued-1", histClock)
	if err != nil || !created {
		t.Fatalf("append queued turn: created=%v err=%v", created, err)
	}

	if err := s.CancelQueuedTurnByID(ctx, conversation, "queued-1", histClock.Add(time.Minute)); err != nil {
		t.Fatalf("cancel queued turn: %v", err)
	}

	page, err := s.LoadConversationSnapshotPage(ctx, conversation, 0, 10)
	if err != nil {
		t.Fatalf("load snapshot: %v", err)
	}
	if got := texts(page.Messages); len(got) != 0 {
		t.Fatalf("messages after cancel = %#v, want none in timeline", got)
	}
	for _, turn := range page.Turns {
		if turn.ID != "queued-1" {
			continue
		}
		if turn.State != domain.TurnStateCancelled {
			t.Fatalf("cancelled turn state = %q, want cancelled", turn.State)
		}
		return
	}
	t.Fatal("cancelled turn row disappeared")
}

// seedTurn records one dispatched turn with a user message and an activity, which is
// the shape a real turn leaves behind.
func seedTurn(t *testing.T, s *sqlite.Store, conversationID string, session domain.SessionID, turnID, text string, at time.Time) {
	t.Helper()
	ctx := context.Background()
	created, err := s.AppendUserMessage(ctx, conversationID, session, "gen-1", domain.ConversationMessage{
		ID:     turnID + "-msg",
		Text:   text,
		Origin: domain.MessageOriginHuman,
	}, turnID, at)
	if err != nil || !created {
		t.Fatalf("append user message for %s: created=%v err=%v", turnID, created, err)
	}
	if err := s.BindTurnToProvider(ctx, turnID, "provider-"+turnID, at); err != nil {
		t.Fatalf("bind %s: %v", turnID, err)
	}
	if err := s.UpsertActivity(ctx, conversationID, "provider-"+turnID, domain.ConversationActivity{
		ID:             turnID + "-act",
		Kind:           domain.ActivityKindCommand,
		Status:         domain.ActivityStatusCompleted,
		Summary:        "git status",
		ProviderItemID: turnID + "-exec",
	}, at); err != nil {
		t.Fatalf("upsert activity for %s: %v", turnID, err)
	}
	if err := s.SettleTurn(ctx, conversationID, "provider-"+turnID,
		domain.TurnStateCompleted, "", at); err != nil {
		t.Fatalf("settle %s: %v", turnID, err)
	}
}

func TestSettleTurnStopsStreamingAssistantMessages(t *testing.T) {
	s, session, conversation := conversationFixture(t)
	ctx := context.Background()
	turnID := "turn-streaming"
	providerTurnID := "provider-" + turnID

	created, err := s.AppendUserMessage(ctx, conversation, session, "gen-1", domain.ConversationMessage{
		ID: turnID + "-msg", Text: "do the work", Origin: domain.MessageOriginHuman,
	}, turnID, histClock)
	if err != nil || !created {
		t.Fatalf("append user message: created=%v err=%v", created, err)
	}
	if err := s.BindTurnToProvider(ctx, turnID, providerTurnID, histClock); err != nil {
		t.Fatalf("bind turn: %v", err)
	}
	if err := s.AppendAssistantDelta(ctx, conversation, "assistant-item", providerTurnID, "the answer so far", "delta-1", histClock); err != nil {
		t.Fatalf("append assistant delta: %v", err)
	}

	if err := s.SettleTurn(ctx, conversation, providerTurnID, domain.TurnStateCompleted, "", histClock.Add(time.Minute)); err != nil {
		t.Fatalf("settle turn: %v", err)
	}
	snapshot, err := s.LoadConversationSnapshot(ctx, conversation)
	if err != nil {
		t.Fatalf("load snapshot: %v", err)
	}
	if len(snapshot.Messages) != 2 {
		t.Fatalf("messages = %+v, want user and assistant", snapshot.Messages)
	}
	for _, message := range snapshot.Messages {
		if message.Role == domain.MessageRoleAssistant && message.Streaming {
			t.Fatal("assistant message remained streaming after its turn completed")
		}
	}
}

// The core of the model: rollback hides what the agent forgot without destroying it.
// A turn's rows stay, marked; its prose leaves the timeline.
func TestRollbackHidesDiscardedProseAndKeepsTheTurnRows(t *testing.T) {
	s, session, conversation := conversationFixture(t)
	ctx := context.Background()

	seedTurn(t, s, conversation, session, "turn-1", "first", histClock)
	seedTurn(t, s, conversation, session, "turn-2", "second", histClock.Add(time.Minute))
	seedTurn(t, s, conversation, session, "turn-3", "third", histClock.Add(2*time.Minute))

	discarded, err := s.RollbackTurns(ctx, conversation, "turn-2", histClock.Add(3*time.Minute))
	if err != nil {
		t.Fatalf("RollbackTurns: %v", err)
	}
	if discarded != 2 {
		t.Fatalf("discarded = %d, want 2 (the named turn and the one after it)", discarded)
	}

	snapshot, err := s.LoadConversationSnapshot(ctx, conversation)
	if err != nil {
		t.Fatalf("load snapshot: %v", err)
	}

	// Every turn row survives. Deleting them would make "this was taken back"
	// indistinguishable from "this never happened".
	if len(snapshot.Turns) != 3 {
		t.Fatalf("turns = %d, want all 3 still readable", len(snapshot.Turns))
	}
	wantRolledBack := map[string]bool{"turn-1": false, "turn-2": true, "turn-3": true}
	for _, turn := range snapshot.Turns {
		if got := turn.RolledBackAt != nil; got != wantRolledBack[turn.ID] {
			t.Errorf("%s rolled back = %v, want %v", turn.ID, got, wantRolledBack[turn.ID])
		}
	}

	// The prose the agent no longer remembers is gone from the timeline.
	if len(snapshot.Messages) != 1 || snapshot.Messages[0].Text != "first" {
		t.Fatalf("messages = %+v, want only the surviving turn's message", snapshot.Messages)
	}
	if len(snapshot.Activities) != 1 || snapshot.Activities[0].TurnID != "turn-1" {
		t.Fatalf("activities = %+v, want only the surviving turn's activity", snapshot.Activities)
	}

	// Sequence is immutable, so the surviving row keeps the position it was given.
	if snapshot.Messages[0].Sequence != 1 {
		t.Errorf("surviving message sequence = %d, want its original 1",
			snapshot.Messages[0].Sequence)
	}
}

// Rolling back to the first turn empties the conversation as far as the agent is
// concerned, which has to be expressible: it is what "start over" means.
func TestRollbackToTheFirstTurnDiscardsEverything(t *testing.T) {
	s, session, conversation := conversationFixture(t)
	ctx := context.Background()

	seedTurn(t, s, conversation, session, "turn-1", "first", histClock)
	seedTurn(t, s, conversation, session, "turn-2", "second", histClock.Add(time.Minute))

	discarded, err := s.RollbackTurns(ctx, conversation, "turn-1", histClock.Add(2*time.Minute))
	if err != nil {
		t.Fatalf("RollbackTurns: %v", err)
	}
	if discarded != 2 {
		t.Fatalf("discarded = %d, want 2", discarded)
	}

	snapshot, err := s.LoadConversationSnapshot(ctx, conversation)
	if err != nil {
		t.Fatalf("load snapshot: %v", err)
	}
	if len(snapshot.Messages) != 0 || len(snapshot.Activities) != 0 {
		t.Fatalf("timeline = %d messages / %d activities, want empty",
			len(snapshot.Messages), len(snapshot.Activities))
	}
}

// A message still waiting to be sent must not be dispatched against a history it was
// never written for, so a rollback that sweeps past it settles it.
func TestRollbackInterruptsAQueuedTurnItDiscarded(t *testing.T) {
	s, session, conversation := conversationFixture(t)
	ctx := context.Background()

	seedTurn(t, s, conversation, session, "turn-1", "first", histClock)
	// Recorded but never dispatched, exactly as a mid-turn send is.
	if created, err := s.AppendUserMessage(ctx, conversation, session, "gen-1",
		domain.ConversationMessage{ID: "queued-msg", Text: "and also", Origin: domain.MessageOriginHuman},
		"turn-queued", histClock.Add(time.Minute)); err != nil || !created {
		t.Fatalf("append queued message: created=%v err=%v", created, err)
	}

	if _, err := s.RollbackTurns(ctx, conversation, "turn-1", histClock.Add(2*time.Minute)); err != nil {
		t.Fatalf("RollbackTurns: %v", err)
	}

	snapshot, err := s.LoadConversationSnapshot(ctx, conversation)
	if err != nil {
		t.Fatalf("load snapshot: %v", err)
	}
	for _, turn := range snapshot.Turns {
		if turn.ID != "turn-queued" {
			continue
		}
		if turn.State != domain.TurnStateInterrupted {
			t.Errorf("queued turn state = %q, want interrupted: nothing failed, the user undid it",
				turn.State)
		}
		if turn.RolledBackAt == nil {
			t.Error("queued turn was not marked rolled back")
		}
		return
	}
	t.Fatal("queued turn row disappeared")
}

// An approval inside a discarded turn can never be answered, so it must not be left
// looking actionable.
func TestRollbackFailsAPendingApprovalItDiscarded(t *testing.T) {
	s, session, conversation := conversationFixture(t)
	ctx := context.Background()

	seedTurn(t, s, conversation, session, "turn-1", "first", histClock)
	if err := s.UpsertActivity(ctx, conversation, "provider-turn-1", domain.ConversationActivity{
		ID:             "approval-1",
		Kind:           domain.ActivityKindApproval,
		Status:         domain.ActivityStatusPending,
		Summary:        "Run rm -rf",
		RequestID:      "req-1",
		ProviderItemID: "approval-item-1",
	}, histClock); err != nil {
		t.Fatalf("seed approval: %v", err)
	}

	if _, err := s.RollbackTurns(ctx, conversation, "turn-1", histClock.Add(time.Minute)); err != nil {
		t.Fatalf("RollbackTurns: %v", err)
	}

	// The row is hidden from the snapshot, so read it back through the archive-free
	// path the pending-approval query uses instead.
	pending, err := s.LoadConversationSnapshot(ctx, conversation)
	if err != nil {
		t.Fatalf("load snapshot: %v", err)
	}
	for _, activity := range pending.Activities {
		if activity.RequestID == "req-1" {
			t.Fatalf("discarded approval is still in the timeline: %+v", activity)
		}
	}
}

// A turn from a different conversation would anchor the rowid cut somewhere
// arbitrary in this one and discard a range nobody named.
func TestRollbackRefusesATurnFromAnotherConversation(t *testing.T) {
	s, session, conversation := conversationFixture(t)
	ctx := context.Background()
	seedTurn(t, s, conversation, session, "turn-1", "first", histClock)

	otherRec := sampleRecord("hist")
	otherRec.Mode = domain.SessionModeChat
	otherSession, err := s.CreateSession(ctx, otherRec)
	if err != nil {
		t.Fatalf("create second session: %v", err)
	}
	otherConversation, err := s.CreateConversation(ctx, "conv-2", domain.ConversationScopeSession, "hist", otherSession.ID, histClock)
	if err != nil {
		t.Fatalf("create second conversation: %v", err)
	}
	seedTurn(t, s, otherConversation.ID, otherSession.ID, "turn-elsewhere", "not mine", histClock)

	_, err = s.RollbackTurns(ctx, conversation, "turn-elsewhere", histClock.Add(time.Minute))
	if !errors.Is(err, store.ErrConversationTurnNotFound) {
		t.Fatalf("err = %v, want ErrConversationTurnNotFound", err)
	}

	// And nothing in the target conversation moved.
	snapshot, err := s.LoadConversationSnapshot(ctx, conversation)
	if err != nil {
		t.Fatalf("load snapshot: %v", err)
	}
	if len(snapshot.Messages) != 1 {
		t.Errorf("messages = %d, want the conversation untouched", len(snapshot.Messages))
	}
}

func TestRollbackRefusesAnUnknownTurn(t *testing.T) {
	s, _, conversation := conversationFixture(t)
	_, err := s.RollbackTurns(context.Background(), conversation, "turn-nope", histClock)
	if !errors.Is(err, store.ErrConversationTurnNotFound) {
		t.Fatalf("err = %v, want ErrConversationTurnNotFound", err)
	}
}

// A session nobody has named adopts the provider's title. This is the whole point of
// routing it through display_name: every surface that shows a session name gets it.
func TestApplyProviderTitleNamesAnUnnamedSession(t *testing.T) {
	s, session, conversation := conversationFixture(t)
	ctx := context.Background()

	applied, err := s.ApplyProviderTitle(ctx, conversation, session, "Fix OAuth Return URL Loss", histClock)
	if err != nil {
		t.Fatalf("ApplyProviderTitle: %v", err)
	}
	if !applied {
		t.Fatal("title was not applied to a session with no name")
	}

	rec, ok, err := s.GetSession(ctx, session)
	if err != nil || !ok {
		t.Fatalf("get session: ok=%v err=%v", ok, err)
	}
	if rec.DisplayName != "Fix OAuth Return URL Loss" {
		t.Errorf("display name = %q, want the provider title", rec.DisplayName)
	}
}

// The rule that matters most: a name a person chose is never overwritten, however
// late the provider's title turns up.
func TestApplyProviderTitleNeverOverwritesAManualName(t *testing.T) {
	s, session, conversation := conversationFixture(t)
	ctx := context.Background()

	if renamed, err := s.RenameSession(ctx, session, "My own name", histClock); err != nil || !renamed {
		t.Fatalf("rename: renamed=%v err=%v", renamed, err)
	}

	applied, err := s.ApplyProviderTitle(ctx, conversation, session, "Something The Model Chose", histClock)
	if err != nil {
		t.Fatalf("ApplyProviderTitle: %v", err)
	}
	if applied {
		t.Fatal("a provider title overwrote a name the user chose")
	}

	rec, ok, err := s.GetSession(ctx, session)
	if err != nil || !ok {
		t.Fatalf("get session: ok=%v err=%v", ok, err)
	}
	if rec.DisplayName != "My own name" {
		t.Errorf("display name = %q, want the user's name to have won", rec.DisplayName)
	}
}

// A later provider title may replace an earlier one AO applied itself: refining the
// name it chose is not the same as overruling the user.
func TestApplyProviderTitleReplacesTheTitleAOAppliedBefore(t *testing.T) {
	s, session, conversation := conversationFixture(t)
	ctx := context.Background()

	if _, err := s.ApplyProviderTitle(ctx, conversation, session, "First Guess", histClock); err != nil {
		t.Fatalf("first apply: %v", err)
	}
	applied, err := s.ApplyProviderTitle(ctx, conversation, session, "Better Second Guess",
		histClock.Add(time.Minute))
	if err != nil {
		t.Fatalf("second apply: %v", err)
	}
	if !applied {
		t.Fatal("a second provider title did not replace the first one AO applied")
	}

	rec, ok, err := s.GetSession(ctx, session)
	if err != nil || !ok {
		t.Fatalf("get session: ok=%v err=%v", ok, err)
	}
	if rec.DisplayName != "Better Second Guess" {
		t.Errorf("display name = %q, want the newer provider title", rec.DisplayName)
	}
}

func TestApplyProviderTitleNoOpPreservesSessionUpdatedAt(t *testing.T) {
	s, session, conversation := conversationFixture(t)
	ctx := context.Background()

	if _, err := s.ApplyProviderTitle(ctx, conversation, session, "Saved Title", histClock); err != nil {
		t.Fatalf("first apply: %v", err)
	}
	before, ok, err := s.GetSession(ctx, session)
	if err != nil || !ok {
		t.Fatalf("get session before: ok=%v err=%v", ok, err)
	}

	applied, err := s.ApplyProviderTitle(ctx, conversation, session, "Saved Title", histClock.Add(10*time.Minute))
	if err != nil {
		t.Fatalf("second apply: %v", err)
	}
	if !applied {
		t.Fatal("expected repeated identical title to report applied")
	}

	after, ok, err := s.GetSession(ctx, session)
	if err != nil || !ok {
		t.Fatalf("get session after: ok=%v err=%v", ok, err)
	}
	if !after.UpdatedAt.Equal(before.UpdatedAt) {
		t.Fatalf("repeating unchanged provider title bumped UpdatedAt from %v to %v", before.UpdatedAt, after.UpdatedAt)
	}
}

// A rename landing after AO applied a title still wins, because the witness no longer
// matches. This is the race the compare-and-set exists for.
func TestApplyProviderTitleLosesToARenameThatFollowedIt(t *testing.T) {
	s, session, conversation := conversationFixture(t)
	ctx := context.Background()

	if _, err := s.ApplyProviderTitle(ctx, conversation, session, "Model Title", histClock); err != nil {
		t.Fatalf("apply: %v", err)
	}
	if renamed, err := s.RenameSession(ctx, session, "Mine now", histClock.Add(time.Minute)); err != nil || !renamed {
		t.Fatalf("rename: renamed=%v err=%v", renamed, err)
	}

	applied, err := s.ApplyProviderTitle(ctx, conversation, session, "Another Model Title",
		histClock.Add(2*time.Minute))
	if err != nil {
		t.Fatalf("second apply: %v", err)
	}
	if applied {
		t.Fatal("a provider title overwrote a rename that came after AO's own title")
	}
}

// The provider's name for the thread is kept whether or not it became the label, so
// the conversation's own identity survives a manual override.
func TestSetProviderTitleIsRecordedIndependentlyOfTheLabel(t *testing.T) {
	s, session, conversation := conversationFixture(t)
	ctx := context.Background()

	if renamed, err := s.RenameSession(ctx, session, "Mine", histClock); err != nil || !renamed {
		t.Fatalf("rename: renamed=%v err=%v", renamed, err)
	}
	if err := s.SetProviderTitle(ctx, conversation, "What Codex Calls It", histClock); err != nil {
		t.Fatalf("SetProviderTitle: %v", err)
	}

	snapshot, err := s.LoadConversationSnapshot(ctx, conversation)
	if err != nil {
		t.Fatalf("load snapshot: %v", err)
	}
	if snapshot.Conversation.ProviderTitle != "What Codex Calls It" {
		t.Errorf("provider title = %q, want it kept even though the label is the user's",
			snapshot.Conversation.ProviderTitle)
	}
}

func TestQueuedTurnRetainsNativeDeliveryContent(t *testing.T) {
	s, session, conversation := conversationFixture(t)
	ctx := context.Background()
	want := `[{"type":"image","data":"aW1hZ2U=","mimeType":"image/png"}]`
	created, err := s.AppendUserMessage(ctx, conversation, session, "gen-1", domain.ConversationMessage{
		ID:                  "native-message",
		Text:                "inspect this image",
		Origin:              domain.MessageOriginHuman,
		DeliveryContentJSON: want,
	}, "native-turn", histClock)
	if err != nil || !created {
		t.Fatalf("append native message: created=%v err=%v", created, err)
	}

	queued, err := s.NextQueuedTurn(ctx, conversation)
	if err != nil {
		t.Fatalf("NextQueuedTurn: %v", err)
	}
	if queued.DeliveryContentJSON != want {
		t.Fatalf("delivery content = %q, want %q", queued.DeliveryContentJSON, want)
	}
}

func TestConversationSnapshotRetainsProviderCost(t *testing.T) {
	s, _, conversation := conversationFixture(t)
	cost := 1.25
	if err := s.RecordUsage(context.Background(), conversation, domain.ConversationUsage{
		ContextUsed:   25,
		ContextWindow: 100,
		Cost:          &cost,
		Currency:      "USD",
	}); err != nil {
		t.Fatalf("RecordUsage: %v", err)
	}

	snapshot, err := s.LoadConversationSnapshot(context.Background(), conversation)
	if err != nil {
		t.Fatalf("LoadConversationSnapshot: %v", err)
	}
	if snapshot.Conversation.Usage == nil || snapshot.Conversation.Usage.Cost == nil ||
		*snapshot.Conversation.Usage.Cost != cost || snapshot.Conversation.Usage.Currency != "USD" {
		t.Fatalf("usage = %#v", snapshot.Conversation.Usage)
	}
}

func TestFailPendingInputsDoesNotTouchApprovals(t *testing.T) {
	s, _, conversation := conversationFixture(t)
	ctx := context.Background()
	for _, activity := range []domain.ConversationActivity{
		{ID: "input", Kind: domain.ActivityKindUserInput, Status: domain.ActivityStatusPending,
			Summary: "Choose", RequestID: "input-request", ProviderItemID: "input-item"},
		{ID: "approval", Kind: domain.ActivityKindApproval, Status: domain.ActivityStatusPending,
			Summary: "Run command", RequestID: "approval-request", ProviderItemID: "approval-item"},
	} {
		if err := s.UpsertActivity(ctx, conversation, "", activity, histClock); err != nil {
			t.Fatalf("UpsertActivity(%s): %v", activity.ID, err)
		}
	}
	if err := s.FailPendingInputs(ctx, conversation, "", histClock.Add(time.Minute)); err != nil {
		t.Fatalf("FailPendingInputs: %v", err)
	}
	snapshot, err := s.LoadConversationSnapshot(ctx, conversation)
	if err != nil {
		t.Fatalf("LoadConversationSnapshot: %v", err)
	}
	states := make(map[string]domain.ActivityStatus, len(snapshot.Activities))
	for _, activity := range snapshot.Activities {
		states[activity.ID] = activity.Status
	}
	if states["input"] != domain.ActivityStatusFailed || states["approval"] != domain.ActivityStatusPending {
		t.Fatalf("activity states = %#v", states)
	}
}

func TestCleanupOwnedControllerWorkIsGenerationFenced(t *testing.T) {
	s, session, conversation := conversationFixture(t)
	ctx := context.Background()
	created, err := s.AppendUserMessage(ctx, conversation, session, "gen-1", domain.ConversationMessage{
		ID: "owned-cleanup-message", Text: "keep the replacement alive", Origin: domain.MessageOriginHuman,
		ClientMessageID: "owned-cleanup-client",
	}, "owned-cleanup-turn", histClock)
	if err != nil || !created {
		t.Fatalf("AppendUserMessage: created=%v err=%v", created, err)
	}
	if err := s.BindTurnToProvider(ctx, "owned-cleanup-turn", "owned-provider-turn", histClock); err != nil {
		t.Fatalf("BindTurnToProvider: %v", err)
	}
	for _, activity := range []domain.ConversationActivity{
		{ID: "owned-approval", Kind: domain.ActivityKindApproval, Status: domain.ActivityStatusPending,
			Summary: "Approve", RequestID: "owned-approval-request", ProviderItemID: "owned-approval-item"},
		{ID: "owned-input", Kind: domain.ActivityKindUserInput, Status: domain.ActivityStatusPending,
			Summary: "Answer", RequestID: "owned-input-request", ProviderItemID: "owned-input-item"},
	} {
		if err := s.UpsertActivity(ctx, conversation, "owned-provider-turn", activity, histClock); err != nil {
			t.Fatalf("UpsertActivity(%s): %v", activity.ID, err)
		}
	}

	owned, err := s.CleanupOwnedControllerWork(
		ctx, session, conversation, "stale-generation", true, histClock.Add(time.Minute))
	if err != nil || owned {
		t.Fatalf("stale CleanupOwnedControllerWork: owned=%v err=%v", owned, err)
	}
	assertCleanupState := func(wantTurn domain.TurnState, wantActivity domain.ActivityStatus) {
		t.Helper()
		snapshot, loadErr := s.LoadConversationSnapshot(ctx, conversation)
		if loadErr != nil {
			t.Fatalf("LoadConversationSnapshot: %v", loadErr)
		}
		turnState := domain.TurnState("")
		for _, turn := range snapshot.Turns {
			if turn.ID == "owned-cleanup-turn" {
				turnState = turn.State
			}
		}
		if turnState != wantTurn {
			t.Errorf("owned turn state = %q, want %q", turnState, wantTurn)
		}
		states := make(map[string]domain.ActivityStatus, len(snapshot.Activities))
		for _, activity := range snapshot.Activities {
			states[activity.ID] = activity.Status
		}
		for _, id := range []string{"owned-approval", "owned-input"} {
			if states[id] != wantActivity {
				t.Errorf("%s status = %q, want %q", id, states[id], wantActivity)
			}
		}
	}
	assertCleanupState(domain.TurnStateRunning, domain.ActivityStatusPending)

	owned, err = s.CleanupOwnedControllerWork(
		ctx, session, conversation, "gen-1", true, histClock.Add(2*time.Minute))
	if err != nil || !owned {
		t.Fatalf("owned CleanupOwnedControllerWork: owned=%v err=%v", owned, err)
	}
	assertCleanupState(domain.TurnStateFailed, domain.ActivityStatusFailed)
}

func TestCleanupOwnedControllerWorkForQuitIsGenerationFenced(t *testing.T) {
	s, session, conversation := conversationFixture(t)
	ctx := context.Background()
	created, err := s.AppendUserMessage(ctx, conversation, session, "gen-1", domain.ConversationMessage{
		ID: "quit-running-msg", Text: "running on quit", Origin: domain.MessageOriginHuman,
		ClientMessageID: "quit-running-client",
	}, "quit-running-turn", histClock)
	if err != nil || !created {
		t.Fatalf("AppendUserMessage(running): created=%v err=%v", created, err)
	}
	if err := s.BindTurnToProvider(ctx, "quit-running-turn", "quit-provider-turn", histClock); err != nil {
		t.Fatalf("BindTurnToProvider: %v", err)
	}
	created, err = s.AppendUserMessage(ctx, conversation, session, "gen-1", domain.ConversationMessage{
		ID: "quit-queued-msg", Text: "queued on quit", Origin: domain.MessageOriginHuman,
		ClientMessageID: "quit-queued-client",
	}, "quit-queued-turn", histClock.Add(time.Second))
	if err != nil || !created {
		t.Fatalf("AppendUserMessage(queued): created=%v err=%v", created, err)
	}
	created, err = s.AppendUserMessage(ctx, conversation, session, "gen-1", domain.ConversationMessage{
		ID: "quit-reserved-msg", Text: "reserved steer on quit", Origin: domain.MessageOriginHuman,
		ClientMessageID: "quit-reserved-client",
	}, "quit-reserved-turn", histClock.Add(2*time.Second))
	if err != nil || !created {
		t.Fatalf("AppendUserMessage(reserved): created=%v err=%v", created, err)
	}
	if _, err := s.ReserveQueuedTurnForPromotion(ctx, conversation, "quit-reserved-turn", histClock.Add(3*time.Second)); err != nil {
		t.Fatalf("ReserveQueuedTurnForPromotion: %v", err)
	}

	owned, err := s.CleanupOwnedControllerWorkForQuit(
		ctx, session, conversation, "stale-generation", histClock.Add(time.Minute))
	if err != nil || owned {
		t.Fatalf("stale CleanupOwnedControllerWorkForQuit: owned=%v err=%v", owned, err)
	}

	owned, err = s.CleanupOwnedControllerWorkForQuit(
		ctx, session, conversation, "gen-1", histClock.Add(2*time.Minute))
	if err != nil || !owned {
		t.Fatalf("owned CleanupOwnedControllerWorkForQuit: owned=%v err=%v", owned, err)
	}

	snapshot, err := s.LoadConversationSnapshot(ctx, conversation)
	if err != nil {
		t.Fatalf("LoadConversationSnapshot: %v", err)
	}
	turns := make(map[string]domain.ConversationTurn, len(snapshot.Turns))
	for _, turn := range snapshot.Turns {
		turns[turn.ID] = turn
	}
	if got := turns["quit-running-turn"]; got.State != domain.TurnStateInterrupted || got.ErrorMessage != "" {
		t.Errorf("running turn = (%q, %q), want (%q, \"\")", got.State, got.ErrorMessage, domain.TurnStateInterrupted)
	}
	if got := turns["quit-queued-turn"]; got.State != domain.TurnStateCancelled || got.ErrorMessage != "" {
		t.Errorf("queued turn = (%q, %q), want (%q, \"\")", got.State, got.ErrorMessage, domain.TurnStateCancelled)
	}
	if got := turns["quit-reserved-turn"]; got.State != domain.TurnStateInterrupted || got.ErrorMessage != "" {
		t.Errorf("reserved turn = (%q, %q), want (%q, \"\")", got.State, got.ErrorMessage, domain.TurnStateInterrupted)
	}
}

func TestSettleOrphanedTurnsFailsTurnlessCompaction(t *testing.T) {
	s, session, conversation := conversationFixture(t)
	ctx := context.Background()
	for _, activity := range []domain.ConversationActivity{
		{ID: "cycle-compaction", Kind: domain.ActivityKindSystem, Status: domain.ActivityStatusRunning,
			Summary: "Compacting conversation", Detail: []byte(`{"event":"compaction"}`), ProviderItemID: "cycle-compaction-item"},
		{ID: "cycle-tool", Kind: domain.ActivityKindCommand, Status: domain.ActivityStatusRunning,
			Summary: "Run", ProviderItemID: "cycle-tool-item"},
	} {
		if err := s.UpsertActivity(ctx, conversation, "", activity, histClock); err != nil {
			t.Fatalf("UpsertActivity(%s): %v", activity.ID, err)
		}
	}

	if err := s.SettleOrphanedTurns(ctx, session, "", histClock.Add(time.Minute)); err != nil {
		t.Fatalf("SettleOrphanedTurns: %v", err)
	}
	snapshot, err := s.LoadConversationSnapshot(ctx, conversation)
	if err != nil {
		t.Fatalf("LoadConversationSnapshot: %v", err)
	}
	states := map[string]domain.ActivityStatus{}
	for _, activity := range snapshot.Activities {
		states[activity.ID] = activity.Status
	}
	// Nothing settles a compaction row with no turn once its controller is gone.
	if states["cycle-compaction"] != domain.ActivityStatusFailed {
		t.Errorf("turn-less compaction = %q, want failed", states["cycle-compaction"])
	}
	if row := activitiesByID(t, s, conversation)["cycle-compaction"]; string(row.Detail) != `{"event":"compaction","error":"No result reported"}` {
		t.Fatalf("unreported compaction detail = %s", row.Detail)
	}
	// Other turn-less rows settle by their own updates, as before.
	if states["cycle-tool"] != domain.ActivityStatusRunning {
		t.Errorf("turn-less tool = %q, want running", states["cycle-tool"])
	}
}

func TestCleanupOwnedControllerWorkOnlySettlesReboundSessionWork(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "cleanup-rebind")

	createSession := func() domain.SessionID {
		t.Helper()
		rec := sampleRecord("cleanup-rebind")
		rec.Mode = domain.SessionModeChat
		created, err := s.CreateSession(ctx, rec)
		if err != nil {
			t.Fatalf("CreateSession: %v", err)
		}
		return created.ID
	}
	oldSession := createSession()
	conversation, err := s.CreateConversation(ctx, "cleanup-rebind-conversation",
		domain.ConversationScopeProject, "cleanup-rebind", oldSession, histClock)
	if err != nil {
		t.Fatalf("CreateConversation(old): %v", err)
	}
	if err := s.ClaimChatControllerGeneration(ctx, oldSession, "old-generation"); err != nil {
		t.Fatalf("ClaimChatControllerGeneration(old): %v", err)
	}

	seedWork := func(session domain.SessionID, generation, label string, at time.Time) {
		t.Helper()
		turnID := label + "-turn"
		providerTurnID := label + "-provider-turn"
		created, appendErr := s.AppendUserMessage(ctx, conversation.ID, session, generation,
			domain.ConversationMessage{
				ID: label + "-message", Text: label, Origin: domain.MessageOriginHuman,
				ClientMessageID: label + "-client-message",
			}, turnID, at)
		if appendErr != nil || !created {
			t.Fatalf("AppendUserMessage(%s): created=%v err=%v", label, created, appendErr)
		}
		if bindErr := s.BindTurnToProvider(ctx, turnID, providerTurnID, at); bindErr != nil {
			t.Fatalf("BindTurnToProvider(%s): %v", label, bindErr)
		}
		for _, activity := range []domain.ConversationActivity{
			{
				ID: label + "-approval", Kind: domain.ActivityKindApproval,
				Status: domain.ActivityStatusPending, Summary: "Approve",
				RequestID: label + "-approval-request", ProviderItemID: label + "-approval-item",
			},
			{
				ID: label + "-input", Kind: domain.ActivityKindUserInput,
				Status: domain.ActivityStatusPending, Summary: "Answer",
				RequestID: label + "-input-request", ProviderItemID: label + "-input-item",
			},
		} {
			if activityErr := s.UpsertActivity(ctx, conversation.ID, providerTurnID, activity, at); activityErr != nil {
				t.Fatalf("UpsertActivity(%s): %v", activity.ID, activityErr)
			}
		}
	}
	seedWork(oldSession, "old-generation", "old", histClock)

	newSession := createSession()
	if _, err := s.CreateConversation(ctx, "ignored", domain.ConversationScopeProject,
		"cleanup-rebind", newSession, histClock.Add(time.Minute)); err != nil {
		t.Fatalf("CreateConversation(new): %v", err)
	}
	if err := s.ClaimChatControllerGeneration(ctx, newSession, "new-generation"); err != nil {
		t.Fatalf("ClaimChatControllerGeneration(new): %v", err)
	}
	seedWork(newSession, "new-generation", "new", histClock.Add(time.Minute))

	owned, err := s.CleanupOwnedControllerWork(ctx, oldSession, conversation.ID,
		"old-generation", true, histClock.Add(2*time.Minute))
	if err != nil || !owned {
		t.Fatalf("CleanupOwnedControllerWork(old): owned=%v err=%v", owned, err)
	}

	snapshot, err := s.LoadConversationSnapshot(ctx, conversation.ID)
	if err != nil {
		t.Fatalf("LoadConversationSnapshot: %v", err)
	}
	turnStates := make(map[string]domain.TurnState, len(snapshot.Turns))
	for _, turn := range snapshot.Turns {
		turnStates[turn.ID] = turn.State
	}
	if turnStates["old-turn"] != domain.TurnStateFailed ||
		turnStates["new-turn"] != domain.TurnStateRunning {
		t.Fatalf("turn states = %#v", turnStates)
	}
	activityStates := make(map[string]domain.ActivityStatus, len(snapshot.Activities))
	for _, activity := range snapshot.Activities {
		activityStates[activity.ID] = activity.Status
	}
	for _, id := range []string{"old-approval", "old-input"} {
		if activityStates[id] != domain.ActivityStatusFailed {
			t.Errorf("%s status = %q, want failed", id, activityStates[id])
		}
	}
	for _, id := range []string{"new-approval", "new-input"} {
		if activityStates[id] != domain.ActivityStatusPending {
			t.Errorf("%s status = %q, want pending", id, activityStates[id])
		}
	}
}

func TestAppendUserMessagePersistsContinuation(t *testing.T) {
	s, sessionID, conversationID := conversationFixture(t)
	ctx := context.Background()

	if created, err := s.AppendUserMessage(ctx, conversationID, sessionID, "gen-1", domain.ConversationMessage{
		ID: "asked", Text: "write the migration", Origin: domain.MessageOriginHuman,
	}, "turn-asked", histClock.Add(time.Minute)); err != nil || !created {
		t.Fatalf("append question: created=%v err=%v", created, err)
	}
	if created, err := s.AppendUserMessage(ctx, conversationID, sessionID, "gen-1", domain.ConversationMessage{
		ID: "continued", Text: "Continue from where you stopped.", Origin: domain.MessageOriginHuman, Continuation: true,
	}, "turn-continued", histClock.Add(2*time.Minute)); err != nil || !created {
		t.Fatalf("append continuation: created=%v err=%v", created, err)
	}

	snapshot, err := s.LoadConversationSnapshot(ctx, conversationID)
	if err != nil {
		t.Fatalf("load conversation snapshot: %v", err)
	}
	continuation := map[string]bool{}
	for _, message := range snapshot.Messages {
		continuation[message.ID] = message.Continuation
	}
	if continuation["asked"] || !continuation["continued"] {
		t.Fatalf("continuation by message = %v, want only the continue marked", continuation)
	}
}

// The chat host replays a pending question after a reconnect, and a question
// reaches the store with only its request id. The replay must land on the row
// AO already stored rather than tripping the (conversation_id, request_id)
// index and stopping the whole projection with the turn still running (#7944).
func TestUpsertActivityReplayRefreshesTheStoredQuestionInsteadOfColliding(t *testing.T) {
	s, _, conversation := conversationFixture(t)
	ctx := context.Background()
	activity := domain.ConversationActivity{
		ID: "question", Kind: domain.ActivityKindUserInput, Status: domain.ActivityStatusPending,
		Summary: "Questions", RequestID: "replayed-request",
		Detail: []byte(`{"inputMode":"form","message":"Questions"}`),
	}
	if err := s.UpsertActivity(ctx, conversation, "", activity, histClock); err != nil {
		t.Fatalf("UpsertActivity: %v", err)
	}

	replay := activity
	replay.ID = "question-replay"
	if err := s.UpsertActivity(ctx, conversation, "", replay, histClock.Add(time.Minute)); err != nil {
		t.Fatalf("replayed UpsertActivity: %v", err)
	}

	snapshot, err := s.LoadConversationSnapshot(ctx, conversation)
	if err != nil {
		t.Fatalf("LoadConversationSnapshot: %v", err)
	}
	rows, status := questionRowsByRequest(snapshot, "replayed-request")
	if rows != 1 || status != domain.ActivityStatusPending {
		t.Fatalf("after replay: rows=%d status=%q, want one pending row", rows, status)
	}

	// A question the user answered is not reopened by a late replay.
	if err := s.ResolveApproval(ctx, conversation, "replayed-request",
		`{"resolvedBy":"user"}`, histClock.Add(2*time.Minute)); err != nil {
		t.Fatalf("ResolveApproval: %v", err)
	}
	late := activity
	late.ID = "question-late-replay"
	if err := s.UpsertActivity(ctx, conversation, "", late, histClock.Add(3*time.Minute)); err != nil {
		t.Fatalf("late replayed UpsertActivity: %v", err)
	}
	snapshot, err = s.LoadConversationSnapshot(ctx, conversation)
	if err != nil {
		t.Fatalf("LoadConversationSnapshot after late replay: %v", err)
	}
	rows, status = questionRowsByRequest(snapshot, "replayed-request")
	if rows != 1 || status != domain.ActivityStatusResolved {
		t.Fatalf("after late replay: rows=%d status=%q, want the one resolved row kept", rows, status)
	}
}

func questionRowsByRequest(
	snapshot store.ConversationSnapshot, requestID string,
) (int, domain.ActivityStatus) {
	rows := 0
	status := domain.ActivityStatus("")
	for _, activity := range snapshot.Activities {
		if activity.RequestID == requestID {
			rows++
			status = activity.Status
		}
	}
	return rows, status
}

// settleOrphanedWork fails a pending question and its turn in the same pass,
// so a replay that reopened it would leave a pending question on a failed
// turn — one the dock never shows, because latestPendingInteraction only
// docks a question linked to the running turn. A failed row stays failed.
func TestUpsertActivityReplayDoesNotReopenAFailedQuestion(t *testing.T) {
	s, _, conversation := conversationFixture(t)
	ctx := context.Background()
	activity := domain.ConversationActivity{
		ID: "question", Kind: domain.ActivityKindUserInput, Status: domain.ActivityStatusPending,
		Summary: "Questions", RequestID: "replayed-request",
		Detail: []byte(`{"inputMode":"form","message":"Questions"}`),
	}
	if err := s.UpsertActivity(ctx, conversation, "", activity, histClock); err != nil {
		t.Fatalf("UpsertActivity: %v", err)
	}
	if err := s.FailPendingInputs(ctx, conversation, "", histClock.Add(time.Minute)); err != nil {
		t.Fatalf("FailPendingInputs: %v", err)
	}

	replay := activity
	replay.ID = "question-replay"
	if err := s.UpsertActivity(ctx, conversation, "", replay, histClock.Add(2*time.Minute)); err != nil {
		t.Fatalf("replayed UpsertActivity: %v", err)
	}

	snapshot, err := s.LoadConversationSnapshot(ctx, conversation)
	if err != nil {
		t.Fatalf("LoadConversationSnapshot: %v", err)
	}
	rows, status := questionRowsByRequest(snapshot, "replayed-request")
	if rows != 1 || status != domain.ActivityStatusFailed {
		t.Fatalf("after replay: rows=%d status=%q, want the one failed row kept", rows, status)
	}
}
