package store_test

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// A batched queued turn is left out of the snapshot's turns, so the snapshot has
// to carry where it was delivered: with a drain's other members, or by a steer.
func TestSnapshotCarriesBatchedDeliveries(t *testing.T) {
	s, session, conversation := conversationFixture(t)
	ctx := context.Background()
	appendQueued := func(id string, origin domain.MessageOrigin, at time.Duration) {
		t.Helper()
		if created, err := s.AppendUserMessage(ctx, conversation, session, "gen-1",
			domain.ConversationMessage{ID: "message-" + id, Text: id, ClientMessageID: id, Origin: origin}, id, histClock.Add(at)); err != nil || !created {
			t.Fatalf("append %s: created=%v err=%v", id, created, err)
		}
	}

	// Queue drain: a report and a human message start one provider turn together.
	appendQueued("report-1", domain.MessageOriginAutomation, time.Second)
	appendQueued("human-1", domain.MessageOriginHuman, 2*time.Second)
	batch, err := s.ClaimQueuedBatch(ctx, conversation, true, 0, histClock.Add(time.Minute))
	if err != nil || len(batch) != 2 {
		t.Fatalf("claim = %+v, %v", batch, err)
	}
	if rec, _, err := s.GetSession(ctx, session); err != nil || !rec.Metadata.EngagedAt.Equal(histClock.Add(time.Minute)) {
		t.Fatalf("engaged at %v, %v; want the moment the queued human message ran", rec.Metadata.EngagedAt, err)
	}
	if err := s.BindTurnToProvider(ctx, batch[0].TurnID, "p-lead", histClock.Add(time.Minute)); err != nil {
		t.Fatal(err)
	}
	if err := s.CompleteQueuedBatch(ctx, conversation, []string{batch[1].TurnID}, "p-lead", "", histClock.Add(time.Minute)); err != nil {
		t.Fatal(err)
	}

	// A follow-up whose wake waited in that queue belongs to the turn that took it.
	rec, _, err := s.GetSession(ctx, session)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.CreateOrchestratorFollowUp(ctx, domain.OrchestratorFollowUp{
		ID: "follow-up-1", ProjectID: rec.ProjectID, Kind: domain.FollowUpTimer, DueAt: histClock, Instruction: "look again", CreatedAt: histClock,
	}); err != nil {
		t.Fatal(err)
	}
	if err := s.SetOrchestratorFollowUpFiredTurn(ctx, "follow-up-1", batch[1].TurnID); err != nil {
		t.Fatal(err)
	}
	if followUps, err := s.ListOrchestratorFollowUps(ctx, rec.ProjectID); err != nil || len(followUps) != 1 || followUps[0].FiredTurnID != batch[0].TurnID {
		t.Fatalf("follow-ups = %+v, %v; want fired turn %s", followUps, err, batch[0].TurnID)
	}

	// A row with no detail at all, as a provider's reasoning step can be, must not
	// break reading the steers.
	reasoning := domain.ConversationActivity{ID: "reasoning-1", Kind: domain.ActivityKindReasoning, Status: domain.ActivityStatusCompleted}
	if err := s.UpsertActivity(ctx, conversation, "p-lead", reasoning, histClock.Add(time.Minute)); err != nil {
		t.Fatal(err)
	}

	// Steer: a queued report rides a steer into the running turn.
	appendQueued("report-2", domain.MessageOriginAutomation, 3*time.Second)
	steered, err := s.ClaimQueuedBatch(ctx, conversation, false, 0, histClock.Add(2*time.Minute))
	if err != nil || len(steered) != 1 {
		t.Fatalf("claim steer batch = %+v, %v", steered, err)
	}
	detail, _ := json.Marshal(map[string]any{"event": "steer", "text": "also this", "providerInputSourceTurnIds": []string{steered[0].TurnID}})
	steer := domain.ConversationActivity{ID: "steer-1", Kind: domain.ActivityKindSystem, Status: domain.ActivityStatusCompleted, Summary: "Steer", Detail: detail}
	if err := s.UpsertActivity(ctx, conversation, "p-lead", steer, histClock.Add(2*time.Minute)); err != nil {
		t.Fatal(err)
	}
	if err := s.CompleteQueuedBatch(ctx, conversation, []string{steered[0].TurnID}, "p-lead", "steer-1", histClock.Add(2*time.Minute)); err != nil {
		t.Fatal(err)
	}

	want := map[string]domain.ConversationBatchedDelivery{
		batch[1].TurnID:   {TurnID: batch[1].TurnID, DeliveredWithTurnID: batch[0].TurnID},
		steered[0].TurnID: {TurnID: steered[0].TurnID, DeliveredWithTurnID: batch[0].TurnID, SteerActivityID: "steer-1"},
	}
	full, err := s.LoadConversationSnapshot(ctx, conversation)
	if err != nil {
		t.Fatal(err)
	}
	page, err := s.LoadConversationSnapshotPage(ctx, conversation, 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	for name, got := range map[string][]domain.ConversationBatchedDelivery{"full": full.BatchedDeliveries, "page": page.BatchedDeliveries} {
		if len(got) != len(want) {
			t.Fatalf("%s deliveries = %+v", name, got)
		}
		for _, delivery := range got {
			if delivery != want[delivery.TurnID] {
				t.Fatalf("%s delivery = %+v, want %+v", name, delivery, want[delivery.TurnID])
			}
		}
	}
}

// Rolling back does not undo a spawn or a kill, so an AO action filed under a
// rolled-back turn stays in the snapshot while that turn's own work leaves it.
// A steer takes the queue into the running turn. A message sent to another
// agent, and those behind it, are not the running agent's to take.
func TestClaimStopsAtAMessageSentToAnotherAgent(t *testing.T) {
	s, session, conversation := conversationFixture(t)
	ctx := context.Background()
	for i, queued := range []domain.ConversationMessage{
		{ID: "message-ahead", Text: "ahead", ClientMessageID: "ahead", Origin: domain.MessageOriginHuman},
		{ID: "message-switch", Text: "for the other agent", ClientMessageID: "switch", Origin: domain.MessageOriginHuman, ProviderSwitchJSON: `{"targetHarness":"codex"}`},
		{ID: "message-behind", Text: "behind", ClientMessageID: "behind", Origin: domain.MessageOriginHuman},
		{ID: "message-reset", Text: "reset", ClientMessageID: "reset", Origin: domain.MessageOriginHuman, ProviderSwitchJSON: `{"targetHarness":"claude-code","resetContext":true}`},
		{ID: "message-later", Text: "later", ClientMessageID: "later", Origin: domain.MessageOriginHuman, ProviderSwitchJSON: `{"targetHarness":"codex"}`},
	} {
		if created, err := s.AppendUserMessage(ctx, conversation, session, "gen-1", queued, queued.ClientMessageID, histClock.Add(time.Duration(i+1)*time.Second)); err != nil || !created {
			t.Fatalf("append %s: created=%v err=%v", queued.ClientMessageID, created, err)
		}
	}
	steered, err := s.ClaimQueuedBatch(ctx, conversation, false, 0, histClock.Add(time.Minute))
	if err != nil || len(steered) != 1 || steered[0].TurnID != "ahead" {
		t.Fatalf("claim = %+v, %v, want only the message ahead of the switch", steered, err)
	}
	next, err := s.NextQueuedTurn(ctx, conversation)
	if err != nil || next.TurnID != "switch" || next.ProviderSwitchJSON != `{"targetHarness":"codex"}` {
		t.Fatalf("next queued = %+v, %v, want the message waiting on its switch", next, err)
	}
	if err := s.ReleaseQueuedComposerSwitch(ctx, conversation, next.ProviderSwitchJSON); err != nil {
		t.Fatal(err)
	}
	released, err := s.ClaimQueuedBatch(ctx, conversation, false, 0, histClock.Add(2*time.Minute))
	if err != nil || len(released) != 2 || released[0].TurnID != "switch" || released[1].TurnID != "behind" {
		t.Fatalf("claim after the switch = %+v, %v, want the message and the one behind it", released, err)
	}
	remaining, err := s.ListQueuedBatch(ctx, conversation, 0)
	if err != nil || len(remaining) != 2 || remaining[0].TurnID != "reset" || remaining[1].ProviderSwitchJSON != next.ProviderSwitchJSON {
		t.Fatalf("waiting after release = %+v, %v, want reset and the later switch", remaining, err)
	}
}

func TestAOActionOutlivesItsRolledBackTurn(t *testing.T) {
	s, session, conversation := conversationFixture(t)
	ctx := context.Background()
	seedTurn(t, s, conversation, session, "turn-1", "first", histClock)
	seedTurn(t, s, conversation, session, "turn-2", "second", histClock.Add(time.Minute))
	action := domain.ConversationActivity{
		ID: "ao-action:session.spawned:proj-9", Kind: domain.ActivityKindAOAction, Status: domain.ActivityStatusCompleted,
		Summary: "Spawned an agent", ProviderItemID: "ao-action:session.spawned:proj-9",
		Detail: json.RawMessage(`{"action":"session.spawned","operationId":"proj-9"}`),
	}
	if err := s.UpsertActivity(ctx, conversation, "provider-turn-2", action, histClock.Add(time.Minute)); err != nil {
		t.Fatal(err)
	}
	if _, err := s.RollbackTurns(ctx, conversation, "turn-2", histClock.Add(2*time.Minute)); err != nil {
		t.Fatal(err)
	}
	full, err := s.LoadConversationSnapshot(ctx, conversation)
	if err != nil {
		t.Fatal(err)
	}
	page, err := s.LoadConversationSnapshotPage(ctx, conversation, 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	for name, activities := range map[string][]domain.ConversationActivity{"full": full.Activities, "page": page.Activities} {
		ids := make([]string, 0, len(activities))
		for _, activity := range activities {
			ids = append(ids, activity.ID)
		}
		if len(ids) != 2 || ids[0] != "turn-1-act" || ids[1] != action.ID {
			t.Fatalf("%s activities = %v, want turn-1's step and the action", name, ids)
		}
	}
}

// A page carries only the deliveries of batches its own messages belong to, so a
// long orchestrator history does not ride along on every live poll.
func TestPagedSnapshotCarriesOnlyItsOwnBatches(t *testing.T) {
	s, session, conversation := conversationFixture(t)
	ctx := context.Background()
	const batches = 12
	followers := make([]string, 0, batches)
	for i := range batches {
		at := histClock.Add(time.Duration(i) * time.Minute)
		for _, msg := range []struct {
			id     string
			origin domain.MessageOrigin
		}{{fmt.Sprintf("report-%d", i), domain.MessageOriginAutomation}, {fmt.Sprintf("human-%d", i), domain.MessageOriginHuman}} {
			if created, err := s.AppendUserMessage(ctx, conversation, session, "gen-1",
				domain.ConversationMessage{ID: "message-" + msg.id, Text: msg.id, ClientMessageID: msg.id, Origin: msg.origin}, msg.id, at); err != nil || !created {
				t.Fatalf("append %s: created=%v err=%v", msg.id, created, err)
			}
		}
		batch, err := s.ClaimQueuedBatch(ctx, conversation, true, 0, at)
		if err != nil || len(batch) != 2 {
			t.Fatalf("claim %d = %+v, %v", i, batch, err)
		}
		provider := fmt.Sprintf("p-%d", i)
		if err := s.BindTurnToProvider(ctx, batch[0].TurnID, provider, at); err != nil {
			t.Fatal(err)
		}
		if err := s.CompleteQueuedBatch(ctx, conversation, []string{batch[1].TurnID}, provider, "", at); err != nil {
			t.Fatal(err)
		}
		if err := s.SettleTurnByID(ctx, batch[0].TurnID, domain.TurnStateCompleted, "", at); err != nil {
			t.Fatal(err)
		}
		followers = append(followers, batch[1].TurnID)
	}

	full, err := s.LoadConversationSnapshot(ctx, conversation)
	if err != nil || len(full.BatchedDeliveries) != batches {
		t.Fatalf("full deliveries = %d, %v", len(full.BatchedDeliveries), err)
	}
	// Four messages a page: two batches each, newest first.
	seen := map[string]bool{}
	before := int64(0)
	for page := 0; page < batches/2; page++ {
		snapshot, err := s.LoadConversationSnapshotPage(ctx, conversation, before, 4)
		if err != nil {
			t.Fatal(err)
		}
		want := map[string]bool{followers[batches-2*page-1]: true, followers[batches-2*page-2]: true}
		if len(snapshot.BatchedDeliveries) != len(want) {
			t.Fatalf("page %d deliveries = %+v, want %v", page, snapshot.BatchedDeliveries, want)
		}
		for _, delivery := range snapshot.BatchedDeliveries {
			if !want[delivery.TurnID] || seen[delivery.TurnID] {
				t.Fatalf("page %d delivery %+v, want one of %v", page, delivery, want)
			}
			seen[delivery.TurnID] = true
		}
		before = snapshot.OldestSequence
	}
}

// Someone may move a late message ahead of an early one, so that the page holds
// only the batch's leading message.
func TestPageCarriesABatchWhoseEarlierMessageIsFarBack(t *testing.T) {
	s, session, conversation := conversationFixture(t)
	ctx := context.Background()
	appendQueued := func(id string, at time.Duration) {
		t.Helper()
		if created, err := s.AppendUserMessage(ctx, conversation, session, "gen-1",
			domain.ConversationMessage{ID: "message-" + id, Text: id, ClientMessageID: id, Origin: domain.MessageOriginHuman}, id, histClock.Add(at)); err != nil || !created {
			t.Fatalf("append %s: created=%v err=%v", id, created, err)
		}
	}
	appendQueued("early", time.Second)
	const limit = 20
	for i := range limit {
		id := fmt.Sprintf("between-%d", i)
		seedTurn(t, s, conversation, session, id, id, histClock.Add(2*time.Second))
	}
	appendQueued("late", 3*time.Second)
	if err := s.ReorderQueuedTurns(ctx, conversation, []string{"late", "early"}); err != nil {
		t.Fatal(err)
	}
	batch, err := s.ClaimQueuedBatch(ctx, conversation, true, 0, histClock.Add(time.Minute))
	if err != nil || len(batch) != 2 || batch[0].TurnID != "late" {
		t.Fatalf("claim = %+v, %v", batch, err)
	}
	if err := s.BindTurnToProvider(ctx, "late", "p-late", histClock.Add(time.Minute)); err != nil {
		t.Fatal(err)
	}
	if err := s.CompleteQueuedBatch(ctx, conversation, []string{"early"}, "p-late", "", histClock.Add(time.Minute)); err != nil {
		t.Fatal(err)
	}
	page, err := s.LoadConversationSnapshotPage(ctx, conversation, 0, limit)
	if err != nil {
		t.Fatal(err)
	}
	for _, message := range page.Messages {
		if message.TurnID == "early" {
			t.Fatal("the early message is on the page too")
		}
	}
	want := domain.ConversationBatchedDelivery{TurnID: "early", DeliveredWithTurnID: "late"}
	if len(page.BatchedDeliveries) != 1 || page.BatchedDeliveries[0] != want {
		t.Fatalf("deliveries = %+v, want %+v", page.BatchedDeliveries, want)
	}
}

func TestQueuedBatchKeepsUserAuthoredAutomation(t *testing.T) {
	s, session, conversation := conversationFixture(t)
	ctx := context.Background()
	if created, err := s.AppendUserMessage(ctx, conversation, session, "gen-1", domain.ConversationMessage{
		ID: "message-feedback", Text: "move this control", ClientMessageID: "feedback",
		Origin: domain.MessageOriginAutomation, AuthoredByUser: true,
	}, "feedback", histClock.Add(time.Second)); err != nil || !created {
		t.Fatalf("append: created=%v err=%v", created, err)
	}

	preview, err := s.ListQueuedBatch(ctx, conversation, 0)
	if err != nil || len(preview) != 1 || !preview[0].AuthoredByUser {
		t.Fatalf("list = %+v, %v; want the user-authored message", preview, err)
	}
	batch, err := s.ClaimQueuedBatch(ctx, conversation, true, 0, histClock.Add(time.Minute))
	if err != nil || len(batch) != 1 || !batch[0].AuthoredByUser {
		t.Fatalf("claim = %+v, %v; want the user-authored message", batch, err)
	}
}

func TestUnsentTurnsNeverLookLikeUnclearFailures(t *testing.T) {
	s, session, conversation, dbPath := guardedConversationFixture(t)
	ctx := context.Background()
	for i, id := range []string{"lead", "follower"} {
		if created, err := s.AppendUserMessage(ctx, conversation, session, "gen-1", domain.ConversationMessage{
			ID: "message-" + id, Text: id, ClientMessageID: id, Origin: domain.MessageOriginAutomation,
		}, id, histClock.Add(time.Duration(i)*time.Second)); err != nil || !created {
			t.Fatalf("append %s: created=%v err=%v", id, created, err)
		}
	}
	if batch, err := s.ClaimQueuedBatch(ctx, conversation, false, 0, histClock.Add(time.Minute)); err != nil || len(batch) != 2 {
		t.Fatalf("claim = %+v, %v", batch, err)
	}
	raw, err := sql.Open("sqlite", "file:"+dbPath+failureStorePragmas)
	mustNoError(t, err)
	t.Cleanup(func() { _ = raw.Close() })
	_, err = raw.ExecContext(ctx, `CREATE TRIGGER reject_never_sent BEFORE UPDATE ON conversation_turns
WHEN OLD.id = 'follower' AND NEW.failure_code = 'never_sent'
BEGIN SELECT RAISE(ABORT, 'injected write failure'); END;`)
	mustNoError(t, err)
	fail := func() error {
		return s.FailUnsentTurn(ctx, "lead", []string{"follower"}, "start failed", "batch start failed", histClock.Add(2*time.Minute))
	}
	check := func(state domain.TurnState, end domain.ConversationQueueEnd) {
		t.Helper()
		for _, id := range []string{"lead", "follower"} {
			if turn, err := s.TurnByID(ctx, id); err != nil || turn.State != state || turn.QueueEnd != end {
				t.Fatalf("%s = %s %q, %v, want %s %q", id, turn.State, turn.QueueEnd, err, state, end)
			}
		}
	}
	if err := fail(); err == nil {
		t.Fatal("the turns were failed without recording that they were never sent")
	}
	check(domain.TurnStateQueued, "")
	_, err = raw.ExecContext(ctx, `DROP TRIGGER reject_never_sent`)
	mustNoError(t, err)
	mustNoError(t, fail())
	check(domain.TurnStateFailed, domain.ConversationQueueEndNeverSent)
}

func TestATurnThatCouldNotBeBoundIsNotMarkedAsStarting(t *testing.T) {
	s, session, conversation, dbPath := guardedConversationFixture(t)
	ctx := context.Background()
	if created, err := s.AppendUserMessage(ctx, conversation, session, "gen-1", domain.ConversationMessage{
		ID: "message-wake", Text: "wake", ClientMessageID: "wake", Origin: domain.MessageOriginAutomation,
	}, "wake", histClock); err != nil || !created {
		t.Fatalf("append: created=%v err=%v", created, err)
	}
	raw, err := sql.Open("sqlite", "file:"+dbPath+failureStorePragmas)
	mustNoError(t, err)
	t.Cleanup(func() { _ = raw.Close() })
	_, err = raw.ExecContext(ctx, `CREATE TRIGGER reject_binding BEFORE UPDATE OF provider_turn_id ON conversation_turns
WHEN NEW.provider_turn_id <> '' BEGIN SELECT RAISE(ABORT, 'injected write failure'); END;`)
	mustNoError(t, err)
	if err := s.BindDeferredTurnToProvider(ctx, "wake", "p", histClock); err == nil {
		t.Fatal("the turn was bound despite the write failure")
	}
	mustNoError(t, s.CancelQueuedTurnByID(ctx, conversation, "wake", histClock))
	if turn, err := s.TurnByID(ctx, "wake"); err != nil || turn.State != domain.TurnStateCancelled || turn.QueueEnd == domain.ConversationQueueEndUnconfirmed {
		t.Fatalf("turn = %+v, %v, want a plain cancellation", turn, err)
	}
}

func TestATurnThatAlreadyEndedIsNotFailedAsUnsent(t *testing.T) {
	s, session, conversation := conversationFixture(t)
	ctx := context.Background()
	if created, err := s.AppendUserMessage(ctx, conversation, session, "gen-1", domain.ConversationMessage{
		ID: "message-wake", Text: "wake", ClientMessageID: "wake", Origin: domain.MessageOriginAutomation,
	}, "wake", histClock); err != nil || !created {
		t.Fatalf("append: created=%v err=%v", created, err)
	}
	mustNoError(t, s.CancelQueuedTurnByID(ctx, conversation, "wake", histClock))
	mustNoError(t, s.FailUnsentTurn(ctx, "wake", nil, "not sent", "", histClock))
	if turn, err := s.TurnByID(ctx, "wake"); err != nil || turn.State != domain.TurnStateCancelled || turn.QueueEnd == domain.ConversationQueueEndNeverSent {
		t.Fatalf("turn = %+v, %v, want it left cancelled", turn, err)
	}
}
