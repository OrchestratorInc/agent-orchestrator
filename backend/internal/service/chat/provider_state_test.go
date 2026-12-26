package chat_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	chatsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/chat"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/store"
)

// Projection of the provider signal AO used to drop: reasoning streams, plans,
// terminal input, auto-approval reviews, model reroutes, account state, thread
// state and MCP server health.
//
// Against the real store, like the rest of this package: the claim is that these
// land as durable rows a snapshot can serve, which a mock store cannot show.

/* ---- reasoning --------------------------------------------------------- */

// Reasoning streams into the activity's own text and is then replaced by the
// provider's settled summary. Replacing rather than appending is what makes a
// dropped delta cosmetic.
func TestReasoningStreamsThenSettles(t *testing.T) {
	h := newHarness(t)

	h.conv.emit(
		ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: "pt-1"},
		ports.ChatEvent{
			Kind: ports.ChatEventActivityStarted, ProviderTurnID: "pt-1", ProviderItemID: "rs_1",
			ActivityKind: domain.ActivityKindReasoning, ActivityStatus: domain.ActivityStatusRunning,
			Summary: "Reasoning",
		},
		ports.ChatEvent{Kind: ports.ChatEventReasoningDelta, ProviderItemID: "rs_1", Delta: "**Checking"},
		ports.ChatEvent{Kind: ports.ChatEventReasoningDelta, ProviderItemID: "rs_1", Delta: " the plan**"},
	)

	snapshot := h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		return activityByItem(s, "rs_1").StreamedText == "**Checking the plan**"
	})
	activity := activityByItem(snapshot, "rs_1")
	if activity.Kind != domain.ActivityKindReasoning {
		t.Fatalf("kind = %q", activity.Kind)
	}
	// Reasoning is not command output. A reader must be able to tell "the agent
	// thought this" from "the program printed this".
	if activity.CommandOutput != "" {
		t.Errorf("reasoning landed in command output: %q", activity.CommandOutput)
	}

	h.conv.emit(ports.ChatEvent{
		Kind: ports.ChatEventActivityCompleted, ProviderTurnID: "pt-1", ProviderItemID: "rs_1",
		ActivityKind: domain.ActivityKindReasoning, ActivityStatus: domain.ActivityStatusCompleted,
		Summary: "Reasoning", Text: "**Checked the plan**",
	})

	settled := h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		return activityByItem(s, "rs_1").StreamedText == "**Checked the plan**"
	})
	if got := activityByItem(settled, "rs_1").Status; got != domain.ActivityStatusCompleted {
		t.Fatalf("status = %q", got)
	}
	// One row, not one per delta.
	if n := countActivities(settled, domain.ActivityKindReasoning); n != 1 {
		t.Fatalf("reasoning activities = %d, want 1", n)
	}
}

// A completion carrying no settled text must not wipe what streamed. A reasoning
// item with an empty summary array is the normal shape on a provider that streams
// no summaries, and erasing the accumulation on it would delete reasoning the user
// watched arrive.
func TestEmptySettleKeepsStreamedReasoning(t *testing.T) {
	h := newHarness(t)

	h.conv.emit(
		ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: "pt-1"},
		ports.ChatEvent{
			Kind: ports.ChatEventActivityStarted, ProviderTurnID: "pt-1", ProviderItemID: "rs_1",
			ActivityKind: domain.ActivityKindReasoning, ActivityStatus: domain.ActivityStatusRunning,
		},
		ports.ChatEvent{Kind: ports.ChatEventReasoningDelta, ProviderItemID: "rs_1", Delta: "thought"},
		ports.ChatEvent{
			Kind: ports.ChatEventActivityCompleted, ProviderTurnID: "pt-1", ProviderItemID: "rs_1",
			ActivityKind: domain.ActivityKindReasoning, ActivityStatus: domain.ActivityStatusCompleted,
			Text: "",
		},
	)

	snapshot := h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		return activityByItem(s, "rs_1").Status == domain.ActivityStatusCompleted
	})
	if got := activityByItem(snapshot, "rs_1").StreamedText; got != "thought" {
		t.Fatalf("streamed text = %q, want it kept", got)
	}
}

/* ---- terminal input ---------------------------------------------------- */

// The keystrokes the agent sent into a PTY are kept apart from the program's
// output. The PTY echoes what is typed, so one shared stream would show every
// typed line twice.
func TestTerminalInputStaysOutOfCommandOutput(t *testing.T) {
	h := newHarness(t)

	h.conv.emit(
		ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: "pt-1"},
		ports.ChatEvent{
			Kind: ports.ChatEventActivityStarted, ProviderTurnID: "pt-1", ProviderItemID: "exec-1",
			ActivityKind: domain.ActivityKindCommand, ActivityStatus: domain.ActivityStatusRunning,
			Summary: "python3",
		},
		ports.ChatEvent{Kind: ports.ChatEventCommandOutputDelta, ProviderItemID: "exec-1", Delta: "Python 3.13.0\n"},
		ports.ChatEvent{Kind: ports.ChatEventCommandInput, ProviderItemID: "exec-1", Delta: "print(6*7)\n"},
		ports.ChatEvent{Kind: ports.ChatEventCommandOutputDelta, ProviderItemID: "exec-1", Delta: "42\n"},
	)

	snapshot := h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		activity := activityByItem(s, "exec-1")
		return activity.StreamedText == "print(6*7)\n" &&
			activity.CommandOutput == "Python 3.13.0\n42\n"
	})
	activity := activityByItem(snapshot, "exec-1")
	if activity.CommandOutput != "Python 3.13.0\n42\n" {
		t.Fatalf("command output = %q", activity.CommandOutput)
	}
}

/* ---- plan -------------------------------------------------------------- */

// The plan lands as turn state AND as one timeline row that mutates in place. The
// column answers "what is the plan now" without walking the timeline; the row
// answers "where in the conversation did the agent plan", which the column cannot.
func TestPlanUpdatesOverwriteTurnStateAndOneRow(t *testing.T) {
	h := newHarness(t)

	if _, err := h.svc.Send(context.Background(), testSession, ports.ChatUserMessage{
		Text: "do three things", Origin: domain.MessageOriginHuman,
	}); err != nil {
		t.Fatalf("Send: %v", err)
	}

	first := domain.ConversationPlan{Steps: []domain.ConversationPlanStep{
		{Text: "one", Status: domain.PlanStepInProgress},
		{Text: "two", Status: domain.PlanStepPending},
	}}
	second := domain.ConversationPlan{Steps: []domain.ConversationPlanStep{
		{Text: "one", Status: domain.PlanStepCompleted},
		{Text: "two", Status: domain.PlanStepCompleted},
	}}

	h.conv.emit(
		ports.ChatEvent{Kind: ports.ChatEventPlanUpdated, ProviderTurnID: "provider-turn-1",
			Plan: &first, Summary: "Plan 0/2: one"},
		ports.ChatEvent{Kind: ports.ChatEventPlanUpdated, ProviderTurnID: "provider-turn-1",
			Plan: &second, Summary: "Plan 2/2 steps done"},
	)

	snapshot := h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		for _, turn := range s.Turns {
			if turn.Plan != nil && len(turn.Plan.Steps) == 2 &&
				turn.Plan.Steps[1].Status == domain.PlanStepCompleted {
				return true
			}
		}
		return false
	})

	// Two updates, one row: the provider re-sends the whole plan, so a row per
	// update would read as though the agent had planned twice.
	if n := countActivities(snapshot, domain.ActivityKindPlan); n != 1 {
		t.Fatalf("plan activities = %d, want 1", n)
	}
	row := firstActivityOfKind(snapshot, domain.ActivityKindPlan)
	if row.Summary != "Plan 2/2 steps done" {
		t.Errorf("summary = %q, want the latest", row.Summary)
	}
	if row.Status != domain.ActivityStatusCompleted {
		t.Errorf("status = %q: every step is done", row.Status)
	}

	var detail struct {
		Event string `json:"event"`
		Steps []struct {
			Text   string `json:"text"`
			Status string `json:"status"`
		} `json:"steps"`
	}
	if err := json.Unmarshal(row.Detail, &detail); err != nil {
		t.Fatalf("plan detail is not an object: %v (%s)", err, row.Detail)
	}
	if detail.Event != "plan" {
		t.Errorf("detail event = %q", detail.Event)
	}
	// Structure, not prose: a client that wants checkboxes needs the per-step status,
	// and joining steps into text is not reversible.
	if len(detail.Steps) != 2 || detail.Steps[0].Status != string(domain.PlanStepCompleted) {
		t.Fatalf("detail steps = %+v", detail.Steps)
	}
}

// A plan with work left is not a completed thing. Reporting it as one would tick
// off steps the agent is still on.
func TestPlanInProgressStaysRunning(t *testing.T) {
	h := newHarness(t)
	plan := domain.ConversationPlan{Steps: []domain.ConversationPlanStep{
		{Text: "one", Status: domain.PlanStepCompleted},
		{Text: "two", Status: domain.PlanStepInProgress},
	}}
	h.conv.emit(
		ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: "pt-1"},
		ports.ChatEvent{Kind: ports.ChatEventPlanUpdated, ProviderTurnID: "pt-1", Plan: &plan},
	)
	snapshot := h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		return countActivities(s, domain.ActivityKindPlan) == 1
	})
	if got := firstActivityOfKind(snapshot, domain.ActivityKindPlan).Status; got != domain.ActivityStatusRunning {
		t.Fatalf("status = %q, want running", got)
	}
}

// A provider is allowed to omit a final plan notification. Successful turn
// completion is AO's durable proof that the remaining plan work finished, so
// both copies of the plan must settle with the turn instead of leaving a
// completed answer beside a permanent "0 / N" plan.
func TestSuccessfulCompletionFinalizesPlanWhenProviderOmitsTerminalPlan(t *testing.T) {
	h := newHarness(t)

	if _, err := h.svc.Send(context.Background(), testSession, ports.ChatUserMessage{
		Text: "do four things", Origin: domain.MessageOriginHuman,
	}); err != nil {
		t.Fatalf("Send: %v", err)
	}
	plan := domain.ConversationPlan{Steps: []domain.ConversationPlanStep{
		{Text: "one", Status: domain.PlanStepInProgress},
		{Text: "two", Status: domain.PlanStepPending},
		{Text: "three", Status: domain.PlanStepPending},
		{Text: "four", Status: domain.PlanStepPending},
	}}
	h.conv.emit(
		ports.ChatEvent{Kind: ports.ChatEventPlanUpdated, ProviderTurnID: "provider-turn-1",
			Plan: &plan, Summary: "Plan 0/4: one"},
		ports.ChatEvent{Kind: ports.ChatEventMessageCompleted, ProviderTurnID: "provider-turn-1",
			ProviderItemID: "message-1", Text: "Done."},
		ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: "provider-turn-1",
			TurnState: domain.TurnStateCompleted},
	)

	snapshot := h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		return len(s.Turns) == 1 && s.Turns[0].State == domain.TurnStateCompleted
	})
	turn := snapshot.Turns[0]
	if turn.Plan == nil || len(turn.Plan.Steps) != 4 {
		t.Fatalf("turn plan = %#v, want four steps", turn.Plan)
	}
	for i, step := range turn.Plan.Steps {
		if step.Status != domain.PlanStepCompleted {
			t.Errorf("turn plan step %d status = %q, want completed", i, step.Status)
		}
	}

	activity := firstActivityOfKind(snapshot, domain.ActivityKindPlan)
	if activity.Status != domain.ActivityStatusCompleted {
		t.Errorf("plan activity status = %q, want completed", activity.Status)
	}
	if activity.Summary != "Plan 4/4 steps done" {
		t.Errorf("plan activity summary = %q, want completed count", activity.Summary)
	}
	var detail struct {
		Steps []domain.ConversationPlanStep `json:"steps"`
	}
	if err := json.Unmarshal(activity.Detail, &detail); err != nil {
		t.Fatalf("decode plan activity detail: %v", err)
	}
	for i, step := range detail.Steps {
		if step.Status != domain.PlanStepCompleted {
			t.Errorf("plan activity step %d status = %q, want completed", i, step.Status)
		}
	}
}

func TestSuccessfulCompletionKeepsProviderPlanStepStatuses(t *testing.T) {
	h := newHarness(t)
	if _, err := h.svc.Send(t.Context(), testSession, ports.ChatUserMessage{
		Text: "report a partial plan", Origin: domain.MessageOriginHuman,
	}); err != nil {
		t.Fatalf("Send: %v", err)
	}
	plan := domain.ConversationPlan{
		PreserveStepStatuses: true,
		Steps: []domain.ConversationPlanStep{
			{Text: "Alfa", Status: domain.PlanStepCompleted},
			{Text: "Beta", Status: domain.PlanStepPending},
			{Text: "Gama", Status: domain.PlanStepInProgress},
			{Text: "Delta", Status: domain.PlanStepPending},
		},
	}
	const providerID = "provider-turn-1"
	const summary = "Plan 1/4: Gama"
	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventPlanUpdated, ProviderTurnID: providerID, Plan: &plan, Summary: summary})
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		return len(s.Turns) == 1 && s.Turns[0].Plan != nil
	})
	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: providerID, TurnState: domain.TurnStateCompleted})
	snapshot := h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		return len(s.Turns) == 1 && s.Turns[0].State == domain.TurnStateCompleted
	})
	got := snapshot.Turns[0].Plan
	if got == nil || got.SpansTurns || !slices.Equal(got.Steps, plan.Steps) {
		t.Fatalf("settled turn plan = %#v, want the last turn-scoped provider plan", got)
	}

	activity := firstActivityOfKind(snapshot, domain.ActivityKindPlan)
	var detail struct {
		Steps []domain.ConversationPlanStep `json:"steps"`
	}
	if err := json.Unmarshal(activity.Detail, &detail); err != nil {
		t.Fatalf("decode plan activity: %v", err)
	}
	if activity.Summary != summary || !slices.Equal(detail.Steps, plan.Steps) {
		t.Fatalf("settled activity = %q / %s, want the same provider plan", activity.Summary, activity.Detail)
	}
}

// A list the agent keeps across turns (Claude's task list) is not this turn's
// plan, so the turn ending is no proof its open tasks finished. The stored copy
// keeps the provider's statuses rather than reading "4/4" with work still open.
func TestSuccessfulCompletionKeepsPlanThatSpansTurns(t *testing.T) {
	h := newHarness(t)

	if _, err := h.svc.Send(context.Background(), testSession, ports.ChatUserMessage{
		Text: "start on the tasks", Origin: domain.MessageOriginHuman,
	}); err != nil {
		t.Fatalf("Send: %v", err)
	}
	plan := domain.ConversationPlan{SpansTurns: true, Steps: []domain.ConversationPlanStep{
		{Text: "one", Status: domain.PlanStepCompleted},
		{Text: "two", Status: domain.PlanStepInProgress},
		{Text: "three", Status: domain.PlanStepPending},
		{Text: "four", Status: domain.PlanStepPending},
	}}
	h.conv.emit(
		ports.ChatEvent{Kind: ports.ChatEventPlanUpdated, ProviderTurnID: "provider-turn-1",
			Plan: &plan, Summary: "Plan 1/4: two"},
		ports.ChatEvent{Kind: ports.ChatEventMessageCompleted, ProviderTurnID: "provider-turn-1",
			ProviderItemID: "message-1", Text: "Started; more next turn."},
		ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: "provider-turn-1",
			TurnState: domain.TurnStateCompleted},
	)

	snapshot := h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		return len(s.Turns) == 1 && s.Turns[0].State == domain.TurnStateCompleted
	})
	turn := snapshot.Turns[0]
	if turn.Plan == nil || !turn.Plan.SpansTurns {
		t.Fatalf("turn plan = %#v, want the cross-turn list", turn.Plan)
	}
	for i, step := range turn.Plan.Steps {
		if step.Status != plan.Steps[i].Status {
			t.Errorf("turn plan step %d status = %q, want %q", i, step.Status, plan.Steps[i].Status)
		}
	}

	activity := firstActivityOfKind(snapshot, domain.ActivityKindPlan)
	if activity.Summary != "Plan 1/4: two" {
		t.Errorf("plan activity summary = %q, want the provider's count", activity.Summary)
	}
	var detail struct {
		Steps      []domain.ConversationPlanStep `json:"steps"`
		SpansTurns bool                          `json:"spansTurns"`
	}
	if err := json.Unmarshal(activity.Detail, &detail); err != nil {
		t.Fatalf("decode plan activity detail: %v", err)
	}
	for i, step := range detail.Steps {
		if step.Status != plan.Steps[i].Status {
			t.Errorf("plan activity step %d status = %q, want %q", i, step.Status, plan.Steps[i].Status)
		}
	}
	// A plan row no turn holds is the only copy a client gets, so every row of a
	// cross-turn list must say the list spans turns as the turn's copy does.
	if !detail.SpansTurns {
		t.Errorf("plan activity detail = %s, want spansTurns", activity.Detail)
	}
}

// Claude can keep working on its own after a turn has ended. Those plan updates
// carry no turn. One run of them rewrites one row, even when the user sends a turn
// before the agent picks it up, and work after a later turn gets a row of its own.
func TestTurnlessPlanRevisionsRewriteOneRowPerRun(t *testing.T) {
	h := newHarness(t)

	completeTurn(t, h, "A", "provider-turn-1")
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool { return len(s.Messages) == 2 })
	h.conv.emit(turnlessPlan(0), turnlessPlan(1))
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		plans := turnlessPlanRows(s)
		return len(plans) == 1 && plans[0].Summary == "Plan 1/3"
	})

	// The user sends B while the run goes on; the agent has not started B yet.
	if _, err := h.svc.Send(context.Background(), testSession, ports.ChatUserMessage{
		Text: "B", Origin: domain.MessageOriginHuman,
	}); err != nil {
		t.Fatalf("Send B: %v", err)
	}
	h.conv.emit(turnlessPlan(2))
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		plans := turnlessPlanRows(s)
		return len(plans) == 1 && plans[0].Summary == "Plan 2/3"
	})

	h.conv.emit(
		ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: "provider-turn-2"},
		ports.ChatEvent{Kind: ports.ChatEventMessageCompleted, ProviderTurnID: "provider-turn-2",
			ProviderItemID: "msg-provider-turn-2", Text: "reply to B"},
		ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: "provider-turn-2",
			TurnState: domain.TurnStateCompleted},
	)
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool { return len(s.Messages) == 4 })
	h.conv.emit(turnlessPlan(3))
	snapshot := h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		rows := turnlessPlanRows(s)
		return len(rows) == 2 && rows[1].Summary == "Plan 3/3" && planRowDetail(t, rows[0]).Superseded
	})

	plans := turnlessPlanRows(snapshot)
	if plans[0].Summary != "Plan 2/3" || plans[1].Summary != "Plan 3/3" {
		t.Fatalf("turnless plan rows = %q, %q; want each run's newest revision", plans[0].Summary, plans[1].Summary)
	}
	if replyB := snapshot.Messages[3]; plans[1].Sequence < replyB.Sequence {
		t.Errorf("second run's plan sequence = %d, want after turn B's reply (%d)", plans[1].Sequence, replyB.Sequence)
	}
	if first, second := planRowDetail(t, plans[0]), planRowDetail(t, plans[1]); !first.Superseded || second.Superseded {
		t.Errorf("superseded = %v, %v; want only the second run's row current", first.Superseded, second.Superseded)
	}
}

// Every turn and run holds a copy of a list that spans turns. The daemon marks the
// copy written last as the current one, wherever it is, so no client has to date
// the copies itself.
func TestSpanningPlanCopyWrittenLastIsCurrent(t *testing.T) {
	h := newHarness(t)
	turnPlan := func(providerTurn string, done int) ports.ChatEvent {
		event := turnlessPlan(done)
		event.ProviderTurnID = providerTurn
		return event
	}

	if _, err := h.svc.Send(context.Background(), testSession, ports.ChatUserMessage{
		Text: "A", Origin: domain.MessageOriginHuman,
	}); err != nil {
		t.Fatalf("Send A: %v", err)
	}
	h.conv.emit(
		ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: "provider-turn-1"},
		turnPlan("provider-turn-1", 1),
		ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: "provider-turn-1",
			TurnState: domain.TurnStateCompleted},
		turnlessPlan(2),
	)
	// A snapshot reads turns and activities separately, so wait for both halves of
	// the one projection rather than only the row that appears.
	snapshot := h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		return len(turnlessPlanRows(s)) == 1 && len(s.Turns) == 1 && s.Turns[0].Plan != nil && s.Turns[0].Plan.Superseded
	})
	if plan := snapshot.Turns[0].Plan; plan == nil || !plan.Superseded {
		t.Errorf("turn A plan = %#v, want superseded by the later run's copy", plan)
	}
	if row := planRowDetail(t, turnlessPlanRows(snapshot)[0]); row.Superseded {
		t.Errorf("run's plan row superseded, want it current")
	}

	// A later turn's copy supersedes the run's row in turn.
	if _, err := h.svc.Send(context.Background(), testSession, ports.ChatUserMessage{
		Text: "B", Origin: domain.MessageOriginHuman,
	}); err != nil {
		t.Fatalf("Send B: %v", err)
	}
	h.conv.emit(
		ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: "provider-turn-2"},
		turnPlan("provider-turn-2", 3),
	)
	snapshot = h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		rows := turnlessPlanRows(s)
		return len(s.Turns) == 2 && s.Turns[1].Plan != nil && len(rows) == 1 && planRowDetail(t, rows[0]).Superseded
	})
	if plan := snapshot.Turns[1].Plan; plan.Superseded {
		t.Errorf("turn B plan superseded, want it current")
	}
	if plan := snapshot.Turns[0].Plan; plan == nil || !plan.Superseded {
		t.Errorf("turn A plan = %#v, want still superseded", plan)
	}
	if row := planRowDetail(t, turnlessPlanRows(snapshot)[0]); !row.Superseded {
		t.Errorf("run's plan row current, want superseded by turn B's copy")
	}
}

// turnlessPlan is a revision of a three-step list that spans turns, with done
// steps finished, sent with no turn.
func turnlessPlan(done int) ports.ChatEvent {
	plan := domain.ConversationPlan{SpansTurns: true}
	for i := range 3 {
		step := domain.ConversationPlanStep{Text: fmt.Sprintf("step %d", i+1), Status: domain.PlanStepPending}
		if i < done {
			step.Status = domain.PlanStepCompleted
		}
		plan.Steps = append(plan.Steps, step)
	}
	return ports.ChatEvent{Kind: ports.ChatEventPlanUpdated, Plan: &plan, Summary: fmt.Sprintf("Plan %d/3", done)}
}

func turnlessPlanRows(s store.ConversationSnapshot) []domain.ConversationActivity {
	var plans []domain.ConversationActivity
	for _, activity := range s.Activities {
		if activity.Kind == domain.ActivityKindPlan && activity.TurnID == "" {
			plans = append(plans, activity)
		}
	}
	return plans
}

type planRowFlags struct {
	SpansTurns bool `json:"spansTurns"`
	Superseded bool `json:"superseded"`
}

func planRowDetail(t *testing.T, activity domain.ConversationActivity) planRowFlags {
	t.Helper()
	var detail planRowFlags
	if err := json.Unmarshal(activity.Detail, &detail); err != nil {
		t.Fatalf("decode plan activity detail: %v", err)
	}
	if !detail.SpansTurns {
		t.Errorf("plan activity detail = %s, want spansTurns", activity.Detail)
	}
	return detail
}

/* ---- model reroute ----------------------------------------------------- */

// A reroute becomes conversation state AND a timeline row. The state says what is
// answering now; the row says where the line falls, which state alone cannot.
func TestModelRerouteIsRecordedAndPlacedInTheTimeline(t *testing.T) {
	h := newHarness(t)

	h.conv.emit(
		ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: "pt-1"},
		ports.ChatEvent{
			Kind: ports.ChatEventModelRerouted, ProviderTurnID: "pt-1",
			Reroute: &ports.ChatModelReroute{
				FromModel: "gpt-5.6-sol",
				ToModel:   "gpt-5.6-safety",
				Reason:    "highRiskCyberActivity",
			},
		},
	)

	// Both halves, because the state and the timeline row are two writes: waiting only
	// on the state would race the row this test then reads.
	snapshot := h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		return s.Conversation.ModelReroute != nil &&
			countActivities(s, domain.ActivityKindSystem) == 1
	})
	reroute := snapshot.Conversation.ModelReroute
	if reroute.FromModel != "gpt-5.6-sol" || reroute.ToModel != "gpt-5.6-safety" {
		t.Fatalf("reroute = %+v", reroute)
	}
	if reroute.Reason != "highRiskCyberActivity" {
		t.Errorf("reason = %q", reroute.Reason)
	}
	if reroute.ProviderTurnID != "pt-1" {
		t.Errorf("turn = %q", reroute.ProviderTurnID)
	}
	if reroute.At.IsZero() {
		t.Error("reroute has no timestamp")
	}

	row := firstActivityOfKind(snapshot, domain.ActivityKindSystem)
	if row.Summary != "Provider answered with gpt-5.6-safety instead of gpt-5.6-sol" {
		t.Fatalf("summary = %q", row.Summary)
	}
}

/* ---- account ----------------------------------------------------------- */

// Account reports arrive in pieces, so they merge. Writing each straight through
// would mean a session whose tokens expired lost its plan label, and one that
// changed plan looked like its credentials were fine again.
func TestAccountReportsMergeRatherThanReplace(t *testing.T) {
	h := newHarness(t)

	h.conv.emit(ports.ChatEvent{
		Kind:    ports.ChatEventAccountChanged,
		Account: &ports.ChatAccount{AuthMode: "chatgpt", PlanLabel: "pro"},
	})
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		return s.Conversation.Account != nil && s.Conversation.Account.PlanLabel == "pro"
	})

	h.conv.emit(ports.ChatEvent{
		Kind:    ports.ChatEventAccountChanged,
		Account: &ports.ChatAccount{ReauthRequired: true, ReauthReason: "unauthorized"},
	})

	snapshot := h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		return s.Conversation.Account != nil && s.Conversation.Account.ReauthRequiredAt != nil &&
			countActivities(s, domain.ActivityKindSystem) == 1
	})
	account := snapshot.Conversation.Account
	if account.AuthMode != "chatgpt" || account.PlanLabel != "pro" {
		t.Fatalf("a credential demand blanked what AO already knew: %+v", account)
	}
	if account.ReauthReason != "unauthorized" {
		t.Errorf("reason = %q", account.ReauthReason)
	}

	// The one account fact the user has to act on gets a row: a turn that failed
	// because the provider wanted a login it could not get is otherwise
	// indistinguishable from any other failed turn.
	row := firstActivityOfKind(snapshot, domain.ActivityKindSystem)
	if row.Summary != "The provider needs you to sign in again" {
		t.Fatalf("summary = %q", row.Summary)
	}
	if row.Status != domain.ActivityStatusFailed {
		t.Errorf("status = %q", row.Status)
	}

	// A repeated demand updates the notice rather than filling the timeline with it.
	h.conv.emit(ports.ChatEvent{
		Kind:    ports.ChatEventAccountChanged,
		Account: &ports.ChatAccount{ReauthRequired: true, ReauthReason: "unauthorized"},
	})
	time.Sleep(100 * time.Millisecond)
	again, err := h.st.LoadConversationSnapshot(context.Background(), h.ctrl.ConversationID())
	if err != nil {
		t.Fatalf("load: %v", err)
	}
	if n := countActivities(again, domain.ActivityKindSystem); n != 1 {
		t.Fatalf("system rows = %d, want the notice to be updated in place", n)
	}
}

func TestAccountRecoveryClearsPersistentReauthenticationState(t *testing.T) {
	h := newHarness(t)
	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventAccountChanged, Account: &ports.ChatAccount{
		ReauthRequired: true, ReauthReason: "expired",
	}})
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		return s.Conversation.Account != nil && s.Conversation.Account.ReauthRequiredAt != nil
	})
	h.advance(time.Second)
	h.conv.emit(
		ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: "recovery"},
		ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: "recovery", TurnState: domain.TurnStateCompleted},
	)
	snapshot := h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		return s.Conversation.Account != nil && s.Conversation.Account.ReauthRequiredAt == nil
	})
	account := snapshot.Conversation.Account
	if account.ReauthReason != "" || account.AuthenticationState != "authenticated" || account.AuthVerifiedAt == nil {
		t.Fatalf("recovered account = %+v", account)
	}
	if account.LastAuthFailureReason != "expired" || account.LastAuthFailureAt == nil || countActivities(snapshot, domain.ActivityKindSystem) != 1 {
		t.Fatalf("recovery lost failure history: %+v", snapshot)
	}
}

// A repeated auth mode is an account refresh, not a credential change. Its
// timestamp must not fence off a completed recovery when a persisted demand is
// reconciled later on the read path.
func TestAccountRefreshPreservesAuthenticationRecoveryEvidence(t *testing.T) {
	h := newHarness(t)
	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventAccountChanged, Account: &ports.ChatAccount{
		AuthMode: "chatgpt", PlanLabel: "pro", ReauthRequired: true, ReauthReason: "expired",
	}})
	failed := h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		return s.Conversation.Account != nil && s.Conversation.Account.ReauthRequiredAt != nil
	}).Conversation.Account
	if failed.AuthChangedAt == nil {
		t.Fatal("initial auth mode did not establish a cutoff")
	}
	h.advance(time.Second)
	h.conv.emit(
		ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: "recovery"},
		ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: "recovery", TurnState: domain.TurnStateCompleted},
	)
	recovered := h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		return s.Conversation.Account.ReauthRequiredAt == nil
	}).Conversation.Account
	h.advance(time.Second)
	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventAccountChanged, Account: &ports.ChatAccount{
		AuthMode: "chatgpt", PlanLabel: "team",
	}})
	refreshed := h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		return s.Conversation.Account.PlanLabel == "team"
	}).Conversation.Account
	if refreshed.AuthChangedAt == nil || !refreshed.AuthChangedAt.Equal(*failed.AuthChangedAt) {
		t.Fatalf("unchanged mode moved the recovery cutoff: before=%v after=%v", failed.AuthChangedAt, refreshed.AuthChangedAt)
	}
	if refreshed.AuthVerifiedAt == nil || !refreshed.AuthVerifiedAt.Equal(*recovered.AuthVerifiedAt) || refreshed.AuthenticationState != "authenticated" {
		t.Fatalf("account refresh lost verified authentication: %+v", refreshed)
	}
	// Model the outstanding demand in a persisted projection awaiting lazy
	// reconciliation, retaining the later account refresh's cutoff and plan.
	refreshed.ReauthRequiredAt = failed.ReauthRequiredAt
	refreshed.ReauthReason = failed.ReauthReason
	refreshed.AuthenticationState = "required"
	refreshed.AuthVerifiedAt = nil
	if err := h.st.RecordAccount(context.Background(), h.ctrl.ConversationID(), *refreshed, h.now()); err != nil {
		t.Fatal(err)
	}
	snapshot, err := h.st.LoadConversationSnapshotPage(context.Background(), h.ctrl.ConversationID(), 0, 1)
	if err != nil {
		t.Fatal(err)
	}
	account := snapshot.Conversation.Account
	if account.ReauthRequiredAt != nil || account.AuthenticationState != "authenticated" || account.PlanLabel != "team" || account.LastAuthFailureReason != "expired" {
		t.Fatalf("late account refresh prevented persisted recovery: %+v", account)
	}
	// A real mode change still invalidates earlier verification and establishes
	// a new barrier that excludes that recovery turn.
	h.advance(time.Second)
	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventAccountChanged, Account: &ports.ChatAccount{
		AuthMode: "apikey", PlanLabel: "api",
	}})
	changed := h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		return s.Conversation.Account.AuthMode == "apikey"
	}).Conversation.Account
	if changed.AuthChangedAt == nil || !changed.AuthChangedAt.After(*recovered.AuthVerifiedAt) || changed.AuthVerifiedAt != nil || changed.AuthenticationState != "unknown" {
		t.Fatalf("changed auth mode retained stale verification: %+v", changed)
	}
}

func TestAuthenticationRecoveryRejectsOldAndUnverifiedSuccess(t *testing.T) {
	h := newHarness(t)
	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: "old"})
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool { return len(s.Turns) == 1 })
	h.advance(time.Second)
	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventError, Err: ports.ErrChatAuthRequired})
	snapshot := h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		return s.Conversation.Account != nil && s.Conversation.Account.ReauthRequiredAt != nil
	})
	failureID := snapshot.Conversation.Account.AuthFailureID
	h.advance(time.Second)
	h.conv.emit(
		ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: "old", TurnState: domain.TurnStateCompleted},
		ports.ChatEvent{Kind: ports.ChatEventAccountChanged, Account: &ports.ChatAccount{ReauthRecovered: true}},
		ports.ChatEvent{Kind: ports.ChatEventAccountChanged, Account: &ports.ChatAccount{PlanLabel: "new-plan"}},
	)
	snapshot = h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		return s.Conversation.Account.PlanLabel == "new-plan"
	})
	if snapshot.Conversation.Account.AuthFailureID != failureID || snapshot.Conversation.Account.ReauthRequiredAt == nil {
		t.Fatalf("old success/partial report cleared failure: %+v", snapshot.Conversation.Account)
	}
	h.conv.emit(
		ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: "child", ProviderConversationID: "child-thread"},
		ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: "child", ProviderConversationID: "child-thread", TurnState: domain.TurnStateCompleted},
		ports.ChatEvent{Kind: ports.ChatEventThreadState, ThreadState: &ports.ChatThreadState{Status: domain.ThreadStatusIdle}},
	)
	snapshot = h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool { return s.Conversation.ThreadState != nil })
	if snapshot.Conversation.Account.ReauthRequiredAt == nil {
		t.Fatal("child-thread success cleared root authentication failure")
	}
}

func TestNewAuthenticationFailureAfterRecoveryHasNewIdentity(t *testing.T) {
	h := newHarness(t)
	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventError, Err: ports.ErrChatAuthRequired})
	s := h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool { return s.Conversation.Account != nil })
	firstID := s.Conversation.Account.AuthFailureID
	h.advance(time.Second)
	h.conv.emit(
		ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: "ok"},
		ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: "ok", TurnState: domain.TurnStateCompleted},
	)
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool { return s.Conversation.Account.ReauthRequiredAt == nil })
	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventError, Err: ports.ErrChatAuthRequired})
	s = h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool { return s.Conversation.Account.ReauthRequiredAt != nil })
	if s.Conversation.Account.AuthFailureID == firstID || s.Conversation.Account.AuthenticationState != "required" {
		t.Fatalf("new failure = %+v", s.Conversation.Account)
	}
}

/* ---- thread state ----------------------------------------------------- */

// Each report updates only what it spoke about. An ordinary idle report must not
// un-archive a thread, and an archive report must not blank the status.
func TestThreadStateReportsAreTriState(t *testing.T) {
	h := newHarness(t)

	archived := true
	h.conv.emit(
		ports.ChatEvent{Kind: ports.ChatEventThreadState, ThreadState: &ports.ChatThreadState{
			Status:    domain.ThreadStatusActive,
			WaitingOn: []string{"waiting_on_approval"},
		}},
		ports.ChatEvent{Kind: ports.ChatEventThreadState, ThreadState: &ports.ChatThreadState{
			Archived: &archived,
		}},
	)

	snapshot := h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		return s.Conversation.ThreadState != nil && s.Conversation.ThreadState.ArchivedAt != nil
	})
	state := snapshot.Conversation.ThreadState
	if state.Status != domain.ThreadStatusActive {
		t.Fatalf("an archive report blanked the status: %+v", state)
	}
	if len(state.WaitingOn) != 1 {
		t.Errorf("waiting on = %+v", state.WaitingOn)
	}

	// A later active report with no flags clears them: a thread no longer blocked
	// must not keep looking blocked.
	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventThreadState,
		ThreadState: &ports.ChatThreadState{Status: domain.ThreadStatusIdle}})

	settled := h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		return s.Conversation.ThreadState.Status == domain.ThreadStatusIdle
	})
	if len(settled.Conversation.ThreadState.WaitingOn) != 0 {
		t.Errorf("waiting on = %+v, want cleared", settled.Conversation.ThreadState.WaitingOn)
	}
	if settled.Conversation.ThreadState.ArchivedAt == nil {
		t.Error("a status report un-archived the thread")
	}
}

// A closed thread is recorded, not acted on. Tearing a controller down on a
// notification no probe has ever seen would turn a provider quirk into a lost
// session.
func TestClosedThreadDoesNotStopTheController(t *testing.T) {
	h := newHarness(t)

	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventThreadState,
		ThreadState: &ports.ChatThreadState{Closed: true, Status: domain.ThreadStatusClosed}})

	snapshot := h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		return s.Conversation.ThreadState != nil && s.Conversation.ThreadState.ClosedAt != nil
	})
	if snapshot.Conversation.ThreadState.Status != domain.ThreadStatusClosed {
		t.Fatalf("status = %q", snapshot.Conversation.ThreadState.Status)
	}
	if got := h.ctrl.State(); got == ports.ChatControllerStopped {
		t.Fatal("a closed thread stopped the controller")
	}
}

/* ---- provider state ---------------------------------------------------- */

func awaitActivityEvent(t *testing.T, activity *recordingActivity, event string, state domain.ActivityState) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		for _, signal := range activity.snapshot() {
			if signal.Event == event && signal.State == state {
				return
			}
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("no %s %q signal: %+v", state, event, activity.snapshot())
}

// Claude Code runs cycles on its own after a turn, for example to answer a
// finished background task. AO has no turn for them, so the provider's own
// running and idle reports are what keep the session from reading idle while
// the agent works.
func TestProviderStateReportsWorkOutsideAOTurns(t *testing.T) {
	h := newHarness(t)

	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventProviderState,
		ThreadState: &ports.ChatThreadState{Status: domain.ThreadStatusActive}})
	awaitActivityEvent(t, h.activity, "chat.provider.running", domain.ActivityActive)

	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventProviderState,
		ThreadState: &ports.ChatThreadState{Status: domain.ThreadStatusIdle}})
	awaitActivityEvent(t, h.activity, "chat.provider.idle", domain.ActivityIdle)
}

// While AO's own turn runs, its turn events own the activity. A provider idle
// can lag behind the next turn's start, so it must not end that turn early.
func TestProviderStateLeavesAOTurnsToTurnEvents(t *testing.T) {
	h := newHarness(t)

	h.conv.emit(
		ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: "turn-1"},
		ports.ChatEvent{Kind: ports.ChatEventProviderState,
			ThreadState: &ports.ChatThreadState{Status: domain.ThreadStatusIdle}},
		ports.ChatEvent{Kind: ports.ChatEventProviderState,
			ThreadState: &ports.ChatThreadState{Status: domain.ThreadStatusActive}},
		ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: "turn-1", TurnState: domain.TurnStateCompleted},
	)
	awaitActivityEvent(t, h.activity, "chat.turn.completed", domain.ActivityIdle)
	for _, signal := range h.activity.snapshot() {
		if signal.Event == "chat.provider.running" || signal.Event == "chat.provider.idle" {
			t.Fatalf("provider state overrode a running AO turn: %+v", h.activity.snapshot())
		}
	}
}

/* ---- MCP servers ------------------------------------------------------- */

// Servers are announced one at a time and re-announced every turn, so reports
// merge by name and keep first-seen order. A list that reshuffles between polls is
// unreadable.
func TestMCPServerReportsMergeByName(t *testing.T) {
	h := newHarness(t)

	h.conv.emit(
		ports.ChatEvent{Kind: ports.ChatEventMCPServers,
			MCPServers: []ports.ChatMCPServer{{Name: "probe", Status: "starting"}}},
		ports.ChatEvent{Kind: ports.ChatEventMCPServers,
			MCPServers: []ports.ChatMCPServer{{Name: "github", Status: "failed",
				Error: "connection refused", FailureReason: "reauthenticationRequired"}}},
		ports.ChatEvent{Kind: ports.ChatEventMCPServers,
			MCPServers: []ports.ChatMCPServer{{Name: "probe", Status: "ready"}}},
	)

	snapshot := h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		servers := s.Conversation.MCPServers
		return len(servers) == 2 && servers[0].Status == "ready"
	})
	servers := snapshot.Conversation.MCPServers
	if servers[0].Name != "probe" || servers[1].Name != "github" {
		t.Fatalf("order = %+v, want first-seen", servers)
	}
	// The classification is what makes a failure actionable.
	if servers[1].FailureReason != "reauthenticationRequired" {
		t.Errorf("failure reason = %q", servers[1].FailureReason)
	}
	if servers[1].Error != "connection refused" {
		t.Errorf("error = %q", servers[1].Error)
	}
}

func TestMCPServerOriginsPreservedAndFilledOnSnapshot(t *testing.T) {
	h := newHarness(t)
	h.svc.SetMCPServerOrigins(func(_ context.Context, _ domain.SessionID, _ domain.AgentHarness, _, _ string) map[string]string {
		return map[string]string{
			"arena":  "https://mcp.are.na",
			"workos": "https://mcp.workos.com",
		}
	})

	h.conv.emit(
		ports.ChatEvent{Kind: ports.ChatEventMCPServers, MCPServers: []ports.ChatMCPServer{
			{Name: "arena", Status: "starting", Origin: "https://mcp.are.na"},
			{Name: "workos", Status: "ready"},
		}},
		ports.ChatEvent{Kind: ports.ChatEventMCPServers, MCPServers: []ports.ChatMCPServer{
			{Name: "arena", Status: "ready"},
		}},
	)

	stored := h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		return len(s.Conversation.MCPServers) == 2 && s.Conversation.MCPServers[0].Status == "ready"
	})
	if stored.Conversation.MCPServers[0].Origin != "https://mcp.are.na" {
		t.Fatalf("stored origin = %q, want preserved origin", stored.Conversation.MCPServers[0].Origin)
	}

	snap, err := h.svc.Snapshot(context.Background(), testSession)
	if err != nil {
		t.Fatalf("Snapshot: %v", err)
	}
	if len(snap.Conversation.MCPServers) != 2 ||
		snap.Conversation.MCPServers[0].Origin != "https://mcp.are.na" ||
		snap.Conversation.MCPServers[1].Origin != "https://mcp.workos.com" {
		t.Fatalf("snapshot MCPServers = %+v", snap.Conversation.MCPServers)
	}
}

// A driver whose provider cannot reload gets a permanent answer, so a client stops
// offering the control rather than retrying something that will never work.
func TestReloadMCPServersUnsupportedIsPermanent(t *testing.T) {
	h := newHarness(t)
	_, err := h.svc.ReloadMCPServers(context.Background(), testSession)
	if !errors.Is(err, chatsvc.ErrMCPReloadUnsupported) {
		t.Fatalf("err = %v, want ErrMCPReloadUnsupported", err)
	}
}

// A reload tears down and re-establishes every tool the agent has, so it is
// refused mid-turn rather than pulling tools out from under work in flight.
func TestReloadMCPServersRefusedWhileBusy(t *testing.T) {
	reloader := &mcpReloadRecorder{fakeConversation: newFakeConversation()}
	h := newHarnessWithConversation(t, reloader)

	if _, err := h.svc.Send(context.Background(), testSession, ports.ChatUserMessage{
		Text: "work", Origin: domain.MessageOriginHuman,
	}); err != nil {
		t.Fatalf("Send: %v", err)
	}

	if _, err := h.svc.ReloadMCPServers(context.Background(), testSession); !errors.Is(err, chatsvc.ErrTurnRunning) {
		t.Fatalf("err = %v, want ErrTurnRunning", err)
	}
	if reloader.calls() != 0 {
		t.Fatal("the reload reached the provider while a turn was running")
	}
}

// The servers a reload reports are merged into conversation state, so the outcome
// is durable rather than only being returned to whoever asked.
func TestReloadMCPServersRecordsWhatCameBack(t *testing.T) {
	reloader := &mcpReloadRecorder{
		fakeConversation: newFakeConversation(),
		result: ports.ChatMCPReloadResult{
			Servers:       []ports.ChatMCPServer{{Name: "probe", Status: "ready"}},
			Authoritative: true,
		},
	}
	h := newHarnessWithConversation(t, reloader)

	servers, err := h.svc.ReloadMCPServers(context.Background(), testSession)
	if err != nil {
		t.Fatalf("ReloadMCPServers: %v", err)
	}
	if len(servers) != 1 || servers[0].Name != "probe" {
		t.Fatalf("servers = %+v", servers)
	}

	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		return len(s.Conversation.MCPServers) == 1 &&
			s.Conversation.MCPServers[0].Status == "ready"
	})
}

// A complete inventory is a replacement, not another startup delta. Servers no
// longer present in configuration must not survive merely because they failed in
// an earlier provider generation.
func TestReloadMCPServersRemovesServersMissingFromAuthoritativeInventory(t *testing.T) {
	reloader := &mcpReloadRecorder{
		fakeConversation: newFakeConversation(),
		result: ports.ChatMCPReloadResult{
			Servers:       []ports.ChatMCPServer{{Name: "still-enabled", Status: "ready"}},
			Authoritative: true,
		},
	}
	h := newHarnessWithConversation(t, reloader)
	reloader.emit(ports.ChatEvent{Kind: ports.ChatEventMCPServers, MCPServers: []ports.ChatMCPServer{
		{Name: "removed", Status: "failed"},
		{Name: "still-enabled", Status: "failed"},
	}})
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		return len(s.Conversation.MCPServers) == 2
	})

	servers, err := h.svc.ReloadMCPServers(context.Background(), testSession)
	if err != nil {
		t.Fatalf("ReloadMCPServers: %v", err)
	}
	if len(servers) != 1 || servers[0].Name != "still-enabled" || servers[0].Status != "ready" {
		t.Fatalf("servers = %+v, want only the current ready server", servers)
	}
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		servers := s.Conversation.MCPServers
		return len(servers) == 1 && servers[0].Name == "still-enabled" && servers[0].Status == "ready"
	})
}

func TestReloadMCPServersAuthoritativeEmptyClearsKnownServers(t *testing.T) {
	reloader := &mcpReloadRecorder{
		fakeConversation: newFakeConversation(),
		result:           ports.ChatMCPReloadResult{Authoritative: true},
	}
	h := newHarnessWithConversation(t, reloader)
	reloader.emit(ports.ChatEvent{Kind: ports.ChatEventMCPServers,
		MCPServers: []ports.ChatMCPServer{{Name: "disabled", Status: "failed"}}})
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		return len(s.Conversation.MCPServers) == 1
	})

	servers, err := h.svc.ReloadMCPServers(context.Background(), testSession)
	if err != nil {
		t.Fatalf("ReloadMCPServers: %v", err)
	}
	if len(servers) != 0 {
		t.Fatalf("servers = %+v, want authoritative empty", servers)
	}
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		return len(s.Conversation.MCPServers) == 0
	})
}

func TestReloadMCPServersUnavailableInventoryRetainsKnownState(t *testing.T) {
	reloader := &mcpReloadRecorder{fakeConversation: newFakeConversation()}
	h := newHarnessWithConversation(t, reloader)
	reloader.emit(ports.ChatEvent{Kind: ports.ChatEventMCPServers,
		MCPServers: []ports.ChatMCPServer{{Name: "unknown", Status: "failed"}}})
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		return len(s.Conversation.MCPServers) == 1
	})

	servers, err := h.svc.ReloadMCPServers(context.Background(), testSession)
	if err != nil {
		t.Fatalf("ReloadMCPServers: %v", err)
	}
	if len(servers) != 1 || servers[0].Name != "unknown" || servers[0].Status != "failed" {
		t.Fatalf("servers = %+v, want retained state", servers)
	}
}

func TestReloadMCPServersKeepsStartupNotificationsFromCurrentReload(t *testing.T) {
	reloader := &mcpReloadRecorder{
		fakeConversation: newFakeConversation(),
		result: ports.ChatMCPReloadResult{
			Servers:       []ports.ChatMCPServer{{Name: "still-enabled", Status: "ready"}},
			Authoritative: true,
		},
	}
	h := newHarnessWithConversation(t, reloader)
	reloader.onReload = func() {
		reloader.emit(ports.ChatEvent{Kind: ports.ChatEventMCPServers,
			MCPServers: []ports.ChatMCPServer{{Name: "still-enabled", Status: "failed"}}})
		// Make the race deterministic: the current reload's notification has been
		// applied before its authoritative inventory is reconciled.
		h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
			servers := s.Conversation.MCPServers
			return len(servers) == 2 && servers[1].Name == "still-enabled"
		})
	}
	reloader.emit(ports.ChatEvent{Kind: ports.ChatEventMCPServers,
		MCPServers: []ports.ChatMCPServer{{Name: "removed", Status: "failed"}}})
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		return len(s.Conversation.MCPServers) == 1
	})

	if _, err := h.svc.ReloadMCPServers(context.Background(), testSession); err != nil {
		t.Fatalf("ReloadMCPServers: %v", err)
	}
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		servers := s.Conversation.MCPServers
		return len(servers) == 1 && servers[0].Name == "still-enabled" && servers[0].Status == "failed"
	})
}

/* ---- auto-approval review ---------------------------------------------- */

// An auto-review is its own kind, not an approval. An approval is a question
// waiting on a person; this is a decision already made for them, and the two must
// not render as the same thing.
func TestAutoReviewIsItsOwnActivityKind(t *testing.T) {
	h := newHarness(t)

	h.conv.emit(
		ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: "pt-1"},
		ports.ChatEvent{
			Kind: ports.ChatEventActivityStarted, ProviderTurnID: "pt-1",
			ProviderItemID: "ao-review-r1",
			ActivityKind:   domain.ActivityKindAutoReview,
			ActivityStatus: domain.ActivityStatusRunning,
			Summary:        "Reviewing curl -s https://example.com",
		},
		ports.ChatEvent{
			Kind: ports.ChatEventActivityCompleted, ProviderTurnID: "pt-1",
			ProviderItemID: "ao-review-r1",
			ActivityKind:   domain.ActivityKindAutoReview,
			ActivityStatus: domain.ActivityStatusCompleted,
			Summary:        "Auto-approved curl -s https://example.com (low risk)",
			Detail:         []byte(`{"riskLevel":"low","rationale":"low-risk allow"}`),
		},
	)

	snapshot := h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		return activityByItem(s, "ao-review-r1").Status == domain.ActivityStatusCompleted
	})
	row := activityByItem(snapshot, "ao-review-r1")
	if row.Kind != domain.ActivityKindAutoReview {
		t.Fatalf("kind = %q, want %q", row.Kind, domain.ActivityKindAutoReview)
	}
	// One row: started and completed name the same synthetic key, so the review
	// mutates rather than appearing twice.
	if n := countActivities(snapshot, domain.ActivityKindAutoReview); n != 1 {
		t.Fatalf("auto review rows = %d, want 1", n)
	}
	if row.Summary != "Auto-approved curl -s https://example.com (low risk)" {
		t.Errorf("summary = %q", row.Summary)
	}
}

/* ---- helpers ----------------------------------------------------------- */

// mcpReloadRecorder is a provider double that can reload its tool servers.
type mcpReloadRecorder struct {
	*fakeConversation
	result   ports.ChatMCPReloadResult
	onReload func()

	mu    sync.Mutex
	count int
}

func (r *mcpReloadRecorder) ReloadMCPServers(context.Context) (ports.ChatMCPReloadResult, error) {
	r.mu.Lock()
	r.count++
	r.mu.Unlock()
	if r.onReload != nil {
		r.onReload()
	}
	return r.result, nil
}

func (r *mcpReloadRecorder) calls() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.count
}

func activityByItem(s store.ConversationSnapshot, itemID string) domain.ConversationActivity {
	for _, activity := range s.Activities {
		if activity.ProviderItemID == itemID {
			return activity
		}
	}
	return domain.ConversationActivity{}
}

func countActivities(s store.ConversationSnapshot, kind domain.ActivityKind) int {
	count := 0
	for _, activity := range s.Activities {
		if activity.Kind == kind {
			count++
		}
	}
	return count
}

func firstActivityOfKind(s store.ConversationSnapshot, kind domain.ActivityKind) domain.ConversationActivity {
	for _, activity := range s.Activities {
		if activity.Kind == kind {
			return activity
		}
	}
	return domain.ConversationActivity{}
}

func TestATurnAfterARefusedLoginReadsTheAccountAgain(t *testing.T) {
	h := newHarness(t)
	countsAfter := func(changes, rechecks int32) {
		t.Helper()
		deadline := time.Now().Add(2 * time.Second)
		for h.accountChanges.Load() != changes || h.accountRechecks.Load() != rechecks {
			if time.Now().After(deadline) {
				t.Fatalf("account changes, rechecks = %d, %d; want %d, %d",
					h.accountChanges.Load(), h.accountRechecks.Load(), changes, rechecks)
			}
			time.Sleep(5 * time.Millisecond)
		}
	}
	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: "first"})
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool { return len(s.Turns) == 1 })
	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: "first", TurnState: domain.TurnStateFailed, Err: ports.ErrChatAuthRequired})
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		return s.Conversation.Account != nil && s.Conversation.Account.ReauthRequiredAt != nil
	})
	countsAfter(1, 0) // the refusal is an account change; the first turn had no demand
	// The user signed in again, maybe with the CLI outside AO, and sent a message.
	// That is a recheck, not another refusal: it must not invalidate readiness.
	h.advance(time.Second)
	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: "second"})
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool { return len(s.Turns) == 2 })
	countsAfter(1, 1)
}

// An agent's own cycle after a turn (Antigravity or Claude Code answering a
// background command that finished) is turn-less. The ACP driver gives each
// cycle its own items and settles them when it ends, so the rows stop
// streaming and a later cycle is a message of its own, not more text on an
// earlier one.
func TestProviderCycleItemsSettleAsTheirOwnRows(t *testing.T) {
	h := newHarness(t)
	cycle := func(id, text string) {
		h.conv.emit(
			ports.ChatEvent{Kind: ports.ChatEventProviderState, ThreadState: &ports.ChatThreadState{Status: domain.ThreadStatusActive}},
			ports.ChatEvent{Kind: ports.ChatEventActivityStarted, ProviderItemID: "thought-" + id,
				ActivityKind: domain.ActivityKindReasoning, ActivityStatus: domain.ActivityStatusRunning, Summary: "Reasoning"},
			ports.ChatEvent{Kind: ports.ChatEventReasoningDelta, ProviderItemID: "thought-" + id, Delta: "thinking"},
			ports.ChatEvent{Kind: ports.ChatEventMessageDelta, ProviderItemID: "assistant-" + id, Delta: text},
			ports.ChatEvent{Kind: ports.ChatEventMessageCompleted, ProviderItemID: "assistant-" + id, Text: text},
			ports.ChatEvent{Kind: ports.ChatEventActivityCompleted, ProviderItemID: "thought-" + id,
				ActivityKind: domain.ActivityKindReasoning, ActivityStatus: domain.ActivityStatusCompleted,
				Summary: "Reasoning", Text: "thinking"},
			ports.ChatEvent{Kind: ports.ChatEventProviderState, ThreadState: &ports.ChatThreadState{Status: domain.ThreadStatusIdle}},
		)
	}
	cycle("cycle-1", "All checks passed.")
	awaitActivityEvent(t, h.activity, "chat.provider.idle", domain.ActivityIdle)
	cycle("cycle-2", "Second note.")

	// Each event commits on its own, and the reasoning completes after the
	// message, so wait for both.
	snapshot := h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		return len(s.Messages) == 2 && !s.Messages[1].Streaming &&
			activityByItem(s, "thought-cycle-1").Status == domain.ActivityStatusCompleted &&
			activityByItem(s, "thought-cycle-2").Status == domain.ActivityStatusCompleted
	})
	for i, want := range []string{"All checks passed.", "Second note."} {
		message := snapshot.Messages[i]
		if message.Text != want || message.Streaming || message.TurnID != "" {
			t.Fatalf("cycle message %d = %+v, want settled turn-less %q", i, message, want)
		}
	}
	for _, id := range []string{"thought-cycle-1", "thought-cycle-2"} {
		if activity := activityByItem(snapshot, id); activity.Status != domain.ActivityStatusCompleted || activity.TurnID != "" {
			t.Fatalf("cycle reasoning %s = %+v, want completed and turn-less", id, activity)
		}
	}
}
