package store_test

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/gen"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/sqlitetest"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/store"
)

// Older daemons stored a replayed provider notice ("You've hit your 5-hour
// limit…") as a running row on a turn that had already settled, so every client
// showed a spinner that never stopped. Starting the chat settles those rows the
// way their turn's settlement would have, and leaves finished rows alone.
func TestSettleStrandedActivitiesMatchesTurnSettlement(t *testing.T) {
	s, session, conversation := conversationFixture(t)
	ctx := context.Background()
	notice := "You've hit your 5-hour limit · resets 4:50pm (Asia/Calcutta)"
	later := histClock.Add(time.Hour)

	// Every settled turn state, so the SQL CASE cannot drift from terminalActivityStatus.
	states := []domain.TurnState{
		domain.TurnStateCompleted,
		domain.TurnStateRecovered,
		domain.TurnStateInterrupted,
		domain.TurnStateFailed,
		domain.TurnStateCancelled,
	}
	for _, state := range states {
		turnID := "turn-" + string(state)
		providerTurnID := "provider-" + turnID
		if created, err := s.AppendUserMessage(ctx, conversation, session, "gen-1", domain.ConversationMessage{
			ID: turnID + "-msg", Text: "do the work", Origin: domain.MessageOriginHuman,
		}, turnID, histClock); err != nil || !created {
			t.Fatalf("append prompt for %s: created=%v err=%v", turnID, created, err)
		}
		if err := s.BindTurnToProvider(ctx, turnID, providerTurnID, histClock); err != nil {
			t.Fatalf("bind %s: %v", turnID, err)
		}
		if err := s.SettleTurn(ctx, conversation, providerTurnID, state, "", histClock); err != nil {
			t.Fatalf("settle %s: %v", turnID, err)
		}
		// Rows that arrive after their turn settled, as a history replay stored them.
		for _, row := range []struct {
			suffix string
			status domain.ActivityStatus
		}{{"stranded", domain.ActivityStatusRunning}, {"finished", domain.ActivityStatusCompleted}} {
			id := row.suffix + "-" + string(state)
			if err := s.UpsertActivity(ctx, conversation, providerTurnID, domain.ConversationActivity{
				ID: id, Kind: domain.ActivityKindSystem, Status: row.status, Summary: notice,
				ProviderItemID: "session-failure:" + id,
				Detail:         []byte(`{"event":"provider.failure","category":"limit"}`),
			}, later); err != nil {
				t.Fatalf("upsert %s: %v", id, err)
			}
		}
	}
	// A handoff keeps turns another session handled in this conversation's timeline.
	otherRecord := sampleRecord("hist")
	otherRecord.Mode = domain.SessionModeChat
	other, err := s.CreateSession(ctx, otherRecord)
	if err != nil {
		t.Fatalf("create other session: %v", err)
	}
	if err := s.ClaimChatControllerGeneration(ctx, other.ID, "gen-other"); err != nil {
		t.Fatalf("claim other generation: %v", err)
	}
	if created, err := s.AppendUserMessage(ctx, conversation, other.ID, "gen-other", domain.ConversationMessage{
		ID: "turn-handoff-msg", Text: "earlier work", Origin: domain.MessageOriginHuman,
	}, "turn-handoff", histClock); err != nil || !created {
		t.Fatalf("append handed-off prompt: created=%v err=%v", created, err)
	}
	if err := s.BindTurnToProvider(ctx, "turn-handoff", "provider-turn-handoff", histClock); err != nil {
		t.Fatalf("bind handed-off turn: %v", err)
	}
	if err := s.SettleTurn(ctx, conversation, "provider-turn-handoff", domain.TurnStateInterrupted, "", histClock); err != nil {
		t.Fatalf("settle handed-off turn: %v", err)
	}
	if err := s.UpsertActivity(ctx, conversation, "provider-turn-handoff", domain.ConversationActivity{
		ID: "stranded-handoff", Kind: domain.ActivityKindSystem, Status: domain.ActivityStatusRunning, Summary: notice,
		ProviderItemID: "session-failure:stranded-handoff",
		Detail:         []byte(`{"event":"provider.failure","category":"limit"}`),
	}, later); err != nil {
		t.Fatalf("upsert handed-off row: %v", err)
	}
	turns := turnStates(t, s, conversation)
	for _, status := range []domain.ActivityStatus{domain.ActivityStatusRunning, domain.ActivityStatusCompleted} {
		if err := s.UpsertActivity(ctx, conversation, "", domain.ConversationActivity{
			ID: "idle-" + string(status), Kind: domain.ActivityKindSystem, Status: status,
			ProviderItemID: "idle-" + string(status), Detail: []byte(`{"event":"compaction","tokensBefore":200000}`),
		}, later); err != nil {
			t.Fatal(err)
		}
	}
	before := activitiesByID(t, s, conversation)

	if err := s.SettleStrandedActivities(ctx, conversation, later.Add(time.Minute)); err != nil {
		t.Fatalf("SettleStrandedActivities: %v", err)
	}

	after := activitiesByID(t, s, conversation)
	if row := after["idle-running"]; row.Status != domain.ActivityStatusFailed || string(row.Detail) != `{"event":"compaction","tokensBefore":200000,"error":"No result reported"}` {
		t.Fatalf("unreported idle compaction = %+v, want failed with unknown outcome", row)
	}
	if row := after["idle-completed"]; row.Status != domain.ActivityStatusCompleted || row.Revision != before[row.ID].Revision {
		t.Fatalf("completed idle compaction changed: %+v", row)
	}
	status := func(id string) domain.ActivityStatus {
		t.Helper()
		// Read the row itself: the snapshot leaves out a cancelled turn's items.
		got, found, err := s.ActivityStatusByProviderItem(ctx, conversation, "session-failure:"+id)
		if err != nil || !found {
			t.Fatalf("read %s: found=%v err=%v", id, found, err)
		}
		return got
	}
	if got := status("stranded-handoff"); got != store.TerminalActivityStatus(domain.TurnStateInterrupted) {
		t.Errorf("row stranded on a turn an earlier session handled = %q, want %q", got, store.TerminalActivityStatus(domain.TurnStateInterrupted))
	}
	for _, state := range states {
		if got := turns["turn-"+string(state)]; got != state {
			t.Fatalf("turn settled as %q, want %q", got, state)
		}
		want := store.TerminalActivityStatus(state)
		if got := status("stranded-" + string(state)); got != want {
			t.Errorf("row stranded on a %s turn = %q, want %q (terminalActivityStatus)", state, got, want)
		}
		id := "finished-" + string(state)
		if got := status(id); got != domain.ActivityStatusCompleted {
			t.Errorf("finished row on a %s turn = %q, want it left completed", state, got)
		}
		if shown, ok := before[id]; ok && after[id].Revision != shown.Revision {
			t.Errorf("finished row on a %s turn was rewritten: revision %d -> %d", state, shown.Revision, after[id].Revision)
		}
	}
}

func activitiesByID(t *testing.T, s *sqlite.Store, conversation string) map[string]domain.ConversationActivity {
	t.Helper()
	snapshot, err := s.LoadConversationSnapshot(context.Background(), conversation)
	if err != nil {
		t.Fatalf("load snapshot: %v", err)
	}
	byID := make(map[string]domain.ConversationActivity, len(snapshot.Activities))
	for _, activity := range snapshot.Activities {
		byID[activity.ID] = activity
	}
	return byID
}

func turnStates(t *testing.T, s *sqlite.Store, conversation string) map[string]domain.TurnState {
	t.Helper()
	snapshot, err := s.LoadConversationSnapshot(context.Background(), conversation)
	if err != nil {
		t.Fatalf("load snapshot: %v", err)
	}
	states := make(map[string]domain.TurnState, len(snapshot.Turns))
	for _, turn := range snapshot.Turns {
		states[turn.ID] = turn.State
	}
	return states
}

// An AO action recorded after its turn settled is still in flight, and its
// terminal update only reaches a row that is still running. The cleanup leaves
// it alone so the action's real outcome still lands.
func TestSettleStrandedActivitiesLeavesInFlightAOActions(t *testing.T) {
	s, session, conversation := conversationFixture(t)
	ctx := context.Background()
	if created, err := s.AppendUserMessage(ctx, conversation, session, "gen-1", domain.ConversationMessage{
		ID: "turn-stopped-msg", Text: "spawn a worker", Origin: domain.MessageOriginHuman,
	}, "turn-stopped", histClock); err != nil || !created {
		t.Fatalf("append prompt: created=%v err=%v", created, err)
	}
	if err := s.BindTurnToProvider(ctx, "turn-stopped", "provider-turn-stopped", histClock); err != nil {
		t.Fatalf("bind: %v", err)
	}
	if err := s.SettleTurn(ctx, conversation, "provider-turn-stopped", domain.TurnStateInterrupted, "", histClock); err != nil {
		t.Fatalf("settle: %v", err)
	}
	later := histClock.Add(time.Minute)
	upsert := func(id string, kind domain.ActivityKind, status domain.ActivityStatus) {
		t.Helper()
		if err := s.UpsertActivity(ctx, conversation, "provider-turn-stopped", domain.ConversationActivity{
			ID: id, Kind: kind, Status: status, Summary: id, ProviderItemID: "item:" + id,
		}, later); err != nil {
			t.Fatalf("upsert %s %s: %v", id, status, err)
		}
	}
	read := func(id string) domain.ActivityStatus {
		t.Helper()
		got, found, err := s.ActivityStatusByProviderItem(ctx, conversation, "item:"+id)
		if err != nil || !found {
			t.Fatalf("read %s: found=%v err=%v", id, found, err)
		}
		return got
	}
	upsert("action", domain.ActivityKindAOAction, domain.ActivityStatusRunning)
	upsert("notice", domain.ActivityKindSystem, domain.ActivityStatusRunning)

	if err := s.SettleStrandedActivities(ctx, conversation, later.Add(time.Minute)); err != nil {
		t.Fatalf("SettleStrandedActivities: %v", err)
	}
	if got := read("notice"); got != domain.ActivityStatusCancelled {
		t.Fatalf("stranded notice = %q, want cancelled", got)
	}
	if got := read("action"); got != domain.ActivityStatusRunning {
		t.Fatalf("in-flight AO action = %q, want it left running", got)
	}
	upsert("action", domain.ActivityKindAOAction, domain.ActivityStatusCompleted)
	if got := read("action"); got != domain.ActivityStatusCompleted {
		t.Fatalf("AO action after its terminal update = %q, want completed", got)
	}
}

// A background subagent's step runs on the child's clock, so the ACP driver files
// it with no turn (opencode_subagents.go). Settling the parent's turn while the
// step still runs leaves it running, and the child's own completion settles it.
func TestSettleTurnLeavesAChildStepWithNoTurnRunning(t *testing.T) {
	s, session, conversation := conversationFixture(t)
	ctx := context.Background()
	if created, err := s.AppendUserMessage(ctx, conversation, session, "gen-1", domain.ConversationMessage{
		ID: "turn-parent-msg", Text: "start a subagent", Origin: domain.MessageOriginHuman,
	}, "turn-parent", histClock); err != nil || !created {
		t.Fatalf("append prompt: created=%v err=%v", created, err)
	}
	if err := s.BindTurnToProvider(ctx, "turn-parent", "provider-turn-parent", histClock); err != nil {
		t.Fatalf("bind: %v", err)
	}
	upsert := func(status domain.ActivityStatus, at time.Time) {
		t.Helper()
		if err := s.UpsertActivity(ctx, conversation, "", domain.ConversationActivity{
			ID: "child-step", Kind: domain.ActivityKindCommand, Status: status, Summary: "sleep 14",
			ProviderItemID: "ses_child:call_sleep", Detail: []byte(`{"parentProviderItemId":"call_launch"}`),
		}, at); err != nil {
			t.Fatalf("upsert child step %s: %v", status, err)
		}
	}
	read := func() domain.ActivityStatus {
		t.Helper()
		got, found, err := s.ActivityStatusByProviderItem(ctx, conversation, "ses_child:call_sleep")
		if err != nil || !found {
			t.Fatalf("read child step: found=%v err=%v", found, err)
		}
		return got
	}
	upsert(domain.ActivityStatusRunning, histClock)

	later := histClock.Add(7 * time.Second)
	if err := s.SettleTurn(ctx, conversation, "provider-turn-parent", domain.TurnStateCompleted, "", later); err != nil {
		t.Fatalf("settle parent turn: %v", err)
	}
	if got := read(); got != domain.ActivityStatusRunning {
		t.Fatalf("child step after the parent turn settled = %q, want running", got)
	}
	upsert(domain.ActivityStatusCompleted, later.Add(7*time.Second))
	if got := read(); got != domain.ActivityStatusCompleted {
		t.Fatalf("child step after its own completion = %q, want completed", got)
	}
}

// Only the controller that saw a background child start can end its turn-less
// rows. When a new controller starts without that state, as on a reattach after
// the launching turn ended, the child's running rows are failed so its launch
// stops reading as working; a row the child ended is left as it ended, and so is
// a running row with no launch.
func TestSettleStrandedActivitiesFailsADetachedChildsRunningRows(t *testing.T) {
	s, session, conversation := conversationFixture(t)
	ctx := context.Background()
	if created, err := s.AppendUserMessage(ctx, conversation, session, "gen-1", domain.ConversationMessage{
		ID: "turn-parent-msg", Text: "start a subagent", Origin: domain.MessageOriginHuman,
	}, "turn-parent", histClock); err != nil || !created {
		t.Fatalf("append prompt: created=%v err=%v", created, err)
	}
	if err := s.BindTurnToProvider(ctx, "turn-parent", "provider-turn-parent", histClock); err != nil {
		t.Fatalf("bind: %v", err)
	}
	upsert := func(id string, status domain.ActivityStatus, detail string) {
		t.Helper()
		if err := s.UpsertActivity(ctx, conversation, "", domain.ConversationActivity{
			ID: id, Kind: domain.ActivityKindMCPTool, Status: status, Summary: id,
			ProviderItemID: id, Detail: []byte(detail),
		}, histClock); err != nil {
			t.Fatalf("upsert %s: %v", id, err)
		}
	}
	child := `{"parentProviderItemId":"call_launch"}`
	upsert("subagent-message", domain.ActivityStatusRunning, child)
	upsert("subagent-run", domain.ActivityStatusRunning, `{"parentProviderItemId":"call_launch","providerToolName":"SubagentRun"}`)
	upsert("subagent-read", domain.ActivityStatusCompleted, child)
	upsert("loose-step", domain.ActivityStatusRunning, `{}`)
	if err := s.SettleTurn(ctx, conversation, "provider-turn-parent", domain.TurnStateCompleted, "", histClock); err != nil {
		t.Fatalf("settle parent turn: %v", err)
	}

	if err := s.SettleStrandedActivities(ctx, conversation, histClock.Add(time.Minute)); err != nil {
		t.Fatalf("SettleStrandedActivities: %v", err)
	}
	for id, want := range map[string]domain.ActivityStatus{
		"subagent-message": domain.ActivityStatusFailed,
		"subagent-run":     domain.ActivityStatusFailed,
		"subagent-read":    domain.ActivityStatusCompleted,
		"loose-step":       domain.ActivityStatusRunning,
	} {
		got, found, err := s.ActivityStatusByProviderItem(ctx, conversation, id)
		if err != nil || !found {
			t.Fatalf("read %s: found=%v err=%v", id, found, err)
		}
		if got != want {
			t.Fatalf("%s = %q, want %q", id, got, want)
		}
	}
}

// A controller that reconnects live to the same provider starts with the same
// cleanup. A child whose launch has a run (SubagentRun) is one only the earlier
// controller could end, so its rows are failed. A child with no run, such as
// Claude Code's background subagent stepping in a provider cycle, is still
// filed by the reconnected controller, which ends its step when the child's
// next update arrives, so its running step is left running.
func TestSettleStrandedActivitiesOnLiveReconnectFailsOnlyChildrenWithARun(t *testing.T) {
	s, _, conversation := conversationFixture(t)
	ctx := context.Background()
	upsert := func(id string, status domain.ActivityStatus, detail string) {
		t.Helper()
		if err := s.UpsertActivity(ctx, conversation, "", domain.ConversationActivity{
			ID: id, Kind: domain.ActivityKindMCPTool, Status: status, Summary: id,
			ProviderItemID: id, Detail: []byte(detail),
		}, histClock); err != nil {
			t.Fatalf("upsert %s: %v", id, err)
		}
	}
	read := func(id string) domain.ActivityStatus {
		t.Helper()
		got, found, err := s.ActivityStatusByProviderItem(ctx, conversation, id)
		if err != nil || !found {
			t.Fatalf("read %s: found=%v err=%v", id, found, err)
		}
		return got
	}
	upsert("tracked-run", domain.ActivityStatusRunning, `{"parentProviderItemId":"call_tracked","providerToolName":"SubagentRun"}`)
	upsert("tracked-step", domain.ActivityStatusRunning, `{"parentProviderItemId":"call_tracked"}`)
	upsert("cycle-step", domain.ActivityStatusRunning, `{"parentProviderItemId":"call_cycle","nestedAgent":true}`)

	if err := s.SettleStrandedActivities(ctx, conversation, histClock.Add(time.Minute)); err != nil {
		t.Fatalf("SettleStrandedActivities: %v", err)
	}
	for id, want := range map[string]domain.ActivityStatus{
		"tracked-run":  domain.ActivityStatusFailed,
		"tracked-step": domain.ActivityStatusFailed,
		"cycle-step":   domain.ActivityStatusRunning,
	} {
		if got := read(id); got != want {
			t.Fatalf("%s after a live reconnect's cleanup = %q, want %q", id, got, want)
		}
	}
	upsert("cycle-step", domain.ActivityStatusCompleted, `{"parentProviderItemId":"call_cycle","nestedAgent":true}`)
	if got := read("cycle-step"); got != domain.ActivityStatusCompleted {
		t.Fatalf("cycle step after the reconnected controller filed its end = %q, want completed", got)
	}
}

// A project conversation rebound to a new session keeps one timeline, and its
// turn-less child rows carry no session. The old controller's cleanup must
// leave the replacement's running background child alone; the owner's own
// cleanup still fails it.
func TestCleanupOwnedControllerWorkLeavesAReboundConversationsDetachedRows(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "detached-rebind")
	createSession := func() domain.SessionID {
		t.Helper()
		rec := sampleRecord("detached-rebind")
		rec.Mode = domain.SessionModeChat
		created, err := s.CreateSession(ctx, rec)
		if err != nil {
			t.Fatalf("CreateSession: %v", err)
		}
		return created.ID
	}
	oldSession := createSession()
	conversation, err := s.CreateConversation(ctx, "detached-rebind-conversation",
		domain.ConversationScopeProject, "detached-rebind", oldSession, histClock)
	if err != nil {
		t.Fatalf("CreateConversation(old): %v", err)
	}
	if err := s.ClaimChatControllerGeneration(ctx, oldSession, "old-generation"); err != nil {
		t.Fatalf("ClaimChatControllerGeneration(old): %v", err)
	}
	newSession := createSession()
	if _, err := s.CreateConversation(ctx, "ignored", domain.ConversationScopeProject,
		"detached-rebind", newSession, histClock.Add(time.Minute)); err != nil {
		t.Fatalf("CreateConversation(new): %v", err)
	}
	if err := s.ClaimChatControllerGeneration(ctx, newSession, "new-generation"); err != nil {
		t.Fatalf("ClaimChatControllerGeneration(new): %v", err)
	}
	if err := s.UpsertActivity(ctx, conversation.ID, "", domain.ConversationActivity{
		ID: "subagent-run", Kind: domain.ActivityKindMCPTool, Status: domain.ActivityStatusRunning,
		Summary: "SubagentRun", ProviderItemID: "subagent-run",
		Detail: []byte(`{"parentProviderItemId":"call_launch","providerToolName":"SubagentRun"}`),
	}, histClock.Add(time.Minute)); err != nil {
		t.Fatalf("upsert run: %v", err)
	}
	read := func() domain.ActivityStatus {
		t.Helper()
		got, found, err := s.ActivityStatusByProviderItem(ctx, conversation.ID, "subagent-run")
		if err != nil || !found {
			t.Fatalf("read run: found=%v err=%v", found, err)
		}
		return got
	}

	if owned, err := s.CleanupOwnedControllerWork(ctx, oldSession, conversation.ID,
		"old-generation", true, histClock.Add(2*time.Minute)); err != nil || !owned {
		t.Fatalf("CleanupOwnedControllerWork(old): owned=%v err=%v", owned, err)
	}
	if got := read(); got != domain.ActivityStatusRunning {
		t.Fatalf("replacement's run after the old controller's cleanup = %q, want running", got)
	}
	if owned, err := s.CleanupOwnedControllerWork(ctx, newSession, conversation.ID,
		"new-generation", true, histClock.Add(3*time.Minute)); err != nil || !owned {
		t.Fatalf("CleanupOwnedControllerWork(new): owned=%v err=%v", owned, err)
	}
	if got := read(); got != domain.ActivityStatusFailed {
		t.Fatalf("run after its own controller's cleanup = %q, want failed", got)
	}
}

func TestStrandedActivityUpdatesFindRunningRowsInCoveringIndex(t *testing.T) {
	dir := t.TempDir()
	sqlitetest.MustOpenAt(t, dir)
	recorder := &planRecorder{DBTX: openRawDB(t, dir), t: t}
	q := gen.New(recorder)
	check := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
		plan := strings.Join(recorder.plans, "\n")
		if !strings.Contains(plan, "COVERING INDEX idx_conversation_activities_pending") {
			t.Errorf("expected running activities to be filtered in the index, got:\n%s", plan)
		}
		recorder.plans = nil
	}
	check(q.SettleStrandedConversationActivities(t.Context(), gen.SettleStrandedConversationActivitiesParams{
		ConversationID: "chat", UpdatedAt: histClock,
	}))
	check(q.FailDetachedSubagentActivities(t.Context(), gen.FailDetachedSubagentActivitiesParams{
		ConversationID: "chat", UpdatedAt: histClock,
	}))
}
