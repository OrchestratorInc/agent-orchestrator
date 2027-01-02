package orchestratorevent

import (
	"context"
	"encoding/json"
	"fmt"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/notify"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	reportsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/report"
	"github.com/aoagents/agent-orchestrator/backend/pkg/askuser"
	"github.com/aoagents/agent-orchestrator/backend/pkg/needsyou"
	"github.com/aoagents/agent-orchestrator/backend/pkg/secretrequest"
)

const workerPRLink = "https://github.com/acme/web/pull/7"

// needsRig is a worker with a PR, and an orchestrator whose chat the test writes.
type needsRig struct {
	*prRig
	home string
	mode domain.OrchestratorMode
	n    int
	// connectors are the connectors agents ask for.
	connectors []domain.OpenInteraction
}

func newNeedsRig(t *testing.T) *needsRig {
	t.Helper()
	r := &needsRig{prRig: newPRRig(t), mode: domain.OrchestratorModeV2}
	r.home = r.chat(r.orchestratorID(), domain.ConversationScopeProject)
	return r
}

func (r *needsRig) must(err error) {
	r.t.Helper()
	if err != nil {
		r.t.Fatal(err)
	}
}

func (r *needsRig) next(prefix string) string {
	r.n++
	r.now = r.now.Add(time.Second)
	return prefix + strconv.Itoa(r.n)
}

func (r *needsRig) chat(id domain.SessionID, scope domain.ConversationScope) string {
	r.t.Helper()
	if chat, err := r.store.ConversationForSession(r.ctx, id); err == nil {
		return chat.ID
	}
	c, err := r.store.CreateConversation(r.ctx, "conv-"+string(id), scope, "proj", id, r.now)
	r.must(err)
	return c.ID
}

func (r *needsRig) turn(conversation string, id domain.SessionID, turn string, msg domain.ConversationMessage) {
	r.t.Helper()
	msg.ID, msg.ClientMessageID = r.next("m"), r.next("client")
	msg.Role, msg.Text = domain.MessageRoleUser, "text"
	_, err := r.store.AppendUserMessage(r.ctx, conversation, id, "gen", msg, turn, r.now)
	r.must(err)
	r.must(r.store.BindTurnToProvider(r.ctx, turn, "p-"+turn, r.now))
}

func (r *needsRig) settleTurn(conversation, turn string, state domain.TurnState) {
	r.t.Helper()
	r.now = r.now.Add(time.Second)
	r.must(r.store.SettleTurn(r.ctx, conversation, "p-"+turn, state, "the agent crashed. See the log.", r.now))
}

// user sends the orchestrator a message, which may quote others, and returns its turn.
func (r *needsRig) user(quotes ...string) string {
	r.t.Helper()
	var content []ports.ChatContent
	for _, id := range quotes {
		content = append(content, ports.ChatContent{Type: "excerpt", Excerpt: &ports.ChatExcerptContext{Reference: ports.ChatExcerptReference{ID: "bot-reaction:" + id, MessageID: id}}})
	}
	raw, err := json.Marshal(content)
	r.must(err)
	turn := r.next("user-turn")
	r.turn(r.home, r.orchestratorID(), turn, domain.ConversationMessage{Origin: domain.MessageOriginHuman, DeliveryContentJSON: string(raw)})
	r.settleTurn(r.home, turn, domain.TurnStateCompleted)
	return turn
}

// says writes the orchestrator's reply in a turn.
func (r *needsRig) says(turn, text string) string {
	r.t.Helper()
	id := r.next("a")
	r.must(r.store.SettleAssistantMessage(r.ctx, r.home, "item-"+id, "p-"+turn, text, id, r.now))
	return id
}

// tells ends the orchestrator's last wake with a message to the user.
func (r *needsRig) tells(text string) string {
	r.t.Helper()
	turn := "turn-" + strconv.Itoa(len(r.delivery.sent))
	r.turn(r.home, r.orchestratorID(), turn, domain.ConversationMessage{Origin: domain.MessageOriginAutomation})
	r.says(turn, text)
	r.settleTurn(r.home, turn, domain.TurnStateCompleted)
	return r.tellsIn(turn, text)
}

func (r *needsRig) tellsIn(turn, text string) string {
	r.t.Helper()
	detail, err := json.Marshal(map[string]any{"event": "orchestrator_message", "orchestratorMessage": domain.OrchestratorMessage{Kind: domain.OrchestratorMessageTell, Text: text}})
	r.must(err)
	id := r.next("tell")
	r.must(r.store.UpsertActivity(r.ctx, r.home, "p-"+turn, domain.ConversationActivity{
		ID: id, Kind: domain.ActivityKindSystem, Status: domain.ActivityStatusCompleted, Detail: detail, ProviderItemID: id,
	}, r.now))
	return id
}

// queues writes a message of the user's that waits for the running turn, and returns its turn.
func (r *needsRig) queues() string {
	r.t.Helper()
	queued := r.next("queued-turn")
	_, err := r.store.AppendUserMessage(r.ctx, r.home, r.orchestratorID(), "gen", domain.ConversationMessage{
		ID: r.next("m"), ClientMessageID: "client-" + queued, Role: domain.MessageRoleUser, Text: "text", Origin: domain.MessageOriginHuman,
	}, queued, r.now)
	r.must(err)
	return queued
}

// joins sends a queued message into the running turn, which may answer it and ends.
func (r *needsRig) joins(queued, turn string, answers ...string) {
	r.t.Helper()
	id := r.next("steer")
	_, err := r.store.ReserveQueuedTurnForPromotion(r.ctx, r.home, queued, r.now)
	r.must(err)
	r.must(r.store.CompleteQueuedTurnPromotion(r.ctx, r.home, queued, "p-"+turn, domain.ConversationActivity{
		ID: id, Kind: domain.ActivityKindSystem, Status: domain.ActivityStatusCompleted, ProviderItemID: id,
		Detail: []byte(`{"event":"steer","origin":"human","clientMessageId":"client-` + queued + `"}`),
	}, r.now))
	for _, answer := range answers {
		r.says(turn, answer)
	}
	r.settleTurn(r.home, turn, domain.TurnStateCompleted)
}

// wakeJoined is a wake that said text before the user's message joined it, and nothing after.
func (r *needsRig) wakeJoined(text string) {
	r.t.Helper()
	wake := "turn-" + strconv.Itoa(len(r.delivery.sent))
	r.turn(r.home, r.orchestratorID(), wake, domain.ConversationMessage{Origin: domain.MessageOriginAutomation})
	r.says(wake, text)
	r.joins(r.queues(), wake)
}

// forks moves the chat to a new branch that starts before everything said so far.
func (r *needsRig) forks() {
	r.t.Helper()
	chat, err := r.store.ConversationForSession(r.ctx, r.orchestratorID())
	r.must(err)
	r.must(r.store.CreateAndActivateConversationBranch(r.ctx, r.orchestratorID(), domain.ConversationBranch{
		ID: r.next("branch"), ConversationID: r.home, SessionID: r.orchestratorID(), ParentBranchID: chat.ActiveBranchID, ProviderConversationID: "fork",
	}, "gen", r.now))
}

func (r *needsRig) asks(conversation string, kind domain.ActivityKind, questions ...askuser.Question) string {
	r.t.Helper()
	if kind == domain.ActivityKindUserInput {
		message, schema := askuser.Form(questions)
		return r.opens(conversation, kind, message, map[string]any{"schema": schema})
	}
	return r.opens(conversation, kind, "Run gh issue create", map[string]any{})
}

func (r *needsRig) asksSecret(conversation string) string {
	r.t.Helper()
	message, schema := secretrequest.Form(secretrequest.Request{Label: "Shop token", Reason: "To read the orders."})
	return r.opens(conversation, domain.ActivityKindUserInput, message, map[string]any{"message": message, "schema": schema})
}

func (r *needsRig) opens(conversation string, kind domain.ActivityKind, summary string, form map[string]any) string {
	r.t.Helper()
	id := r.next("ask")
	detail, err := json.Marshal(form)
	r.must(err)
	r.must(r.store.UpsertActivity(r.ctx, conversation, "", domain.ConversationActivity{
		ID: id, Kind: kind, Status: domain.ActivityStatusPending, Summary: summary, Detail: detail, RequestID: id, ProviderItemID: id,
	}, r.now))
	return id
}

func (r *needsRig) needsYou() *NeedsYou {
	n := NewNeedsYou(r.store, func(context.Context) domain.OrchestratorMode { return r.mode }, func() time.Time { return r.now })
	n.SetConnectorRequests(func(context.Context) []domain.OpenInteraction { return r.connectors })
	return n
}

// waited lets the orchestrator's time to answer its workers' questions pass.
func (r *needsRig) waited() { r.now = r.now.Add(needsyou.QuestionWait) }

func (r *needsRig) items() []domain.NeedsYouItem {
	r.t.Helper()
	items, err := r.needsYou().List(r.ctx, "proj")
	r.must(err)
	return items
}

func (r *needsRig) wants(when string, want ...domain.NeedsYouKind) {
	r.t.Helper()
	got := []domain.NeedsYouKind{}
	for _, item := range r.items() {
		got = append(got, item.Kind)
	}
	if !slices.Equal(got, append([]domain.NeedsYouKind{}, want...)) {
		r.t.Fatalf("%s: items = %v, want %v", when, got, want)
	}
}

// readyToMerge makes the worker's PR ready and wakes the orchestrator about it.
func (r *needsRig) readyToMerge() {
	r.t.Helper()
	r.observe(domain.CIPassing, domain.ReviewApproved, domain.MergeMergeable)
	r.look(time.Minute, len(r.delivery.sent)+1, "ready to merge")
}

func TestNeedsYouListsWhatWaitsPermissionsFirst(t *testing.T) {
	r := newNeedsRig(t)
	r.wants("checks still run")
	r.observe(domain.CIFailing, domain.ReviewNone, domain.MergeBlocked)
	r.look(time.Minute, 0, "the worker fixes its checks")
	r.wants("the worker fixes its checks")
	r.readyToMerge()

	asking, failing := r.session(domain.KindWorker), r.session(domain.KindWorker)
	askChat, failChat := r.chat(asking, domain.ConversationScopeSession), r.chat(failing, domain.ConversationScopeSession)
	r.turn(failChat, failing, "fail-turn", domain.ConversationMessage{Origin: domain.MessageOriginHuman})
	r.wants("a worker at work", domain.NeedsYouMerge)
	r.settleTurn(failChat, "fail-turn", domain.TurnStateFailed)
	long := "Which database should the new service use? It has to survive a region failure."
	r.asks(r.home, domain.ActivityKindUserInput, askuser.Question{Question: "Now?"})
	r.asks(askChat, domain.ActivityKindUserInput,
		askuser.Question{Question: long, Header: "Database", Options: []askuser.Option{{Label: "Postgres"}, {Label: "MySQL"}}}, askuser.Question{Question: "When?"})
	r.asks(askChat, domain.ActivityKindApproval)
	r.waited()
	r.wants("all of it but the orchestrator's own question", domain.NeedsYouPermission, domain.NeedsYouMerge, domain.NeedsYouFailed, domain.NeedsYouQuestion)

	items := r.items()
	if items[2].Title != "the agent crashed." {
		t.Fatalf("title = %q", items[2].Title)
	}
	if asked := items[3]; asked.Title != "Database" || asked.Text != long+"\nWhen?" || asked.More != 1 || asked.SessionID != asking || asked.ActivityID == "" {
		t.Fatalf("the question = %+v", asked)
	}
	if items[1].PRURL != workerPRLink || items[1].Since.IsZero() || items[0].SessionID != asking {
		t.Fatalf("merge = %+v, permission = %+v", items[1], items[0])
	}
}

func TestNeedsYouClearsWhenTheUserAnswersInTheChat(t *testing.T) {
	link := "[acme/web#7](" + workerPRLink + ") is ready to merge."
	for name, tc := range map[string]struct {
		chat    func(r *needsRig)
		cleared bool
	}{
		"nothing said":                        {chat: func(r *needsRig) { r.tells(link) }},
		"the next message":                    {chat: func(r *needsRig) { r.tells(link); r.user() }, cleared: true},
		"the next message, without a link":    {chat: func(r *needsRig) { r.tells("The fix is ready to merge."); r.user() }, cleared: true},
		"a reaction":                          {chat: func(r *needsRig) { r.user(r.tells(link)) }, cleared: true},
		"a reaction long after":               {chat: func(r *needsRig) { id := r.tells(link); r.says(r.user("other"), "Sure."); r.user(id) }, cleared: true},
		"a reaction to another message":       {chat: func(r *needsRig) { r.tells(link); r.user("other") }},
		"a message sent before it was raised": {chat: func(r *needsRig) { r.user(); r.tells(link) }},
		"a message after another one":         {chat: func(r *needsRig) { r.tells(link); r.says(r.user("other"), "Something else."); r.user() }},
		"a message after it was raised again": {chat: func(r *needsRig) {
			r.tells(link)
			r.says(r.user("other"), "Something else.")
			r.says(r.user("other"), link)
			r.user()
		}, cleared: true},
		"a message queued before the hidden news": {chat: func(r *needsRig) {
			wake := "turn-" + strconv.Itoa(len(r.delivery.sent))
			r.turn(r.home, r.orchestratorID(), wake, domain.ConversationMessage{Origin: domain.MessageOriginAutomation})
			queued := r.queues()
			r.says(wake, link)
			r.joins(queued, wake, "Sure.")
			r.user()
		}},
		"a reply queued before it was raised again": {chat: func(r *needsRig) {
			r.turn(r.home, r.orchestratorID(), "busy", domain.ConversationMessage{Origin: domain.MessageOriginHuman})
			r.says("busy", link)
			queued := r.queues()
			r.says("busy", link)
			r.joins(queued, "busy", "Sure.")
		}, cleared: true},
		"a message that joined a hidden notice":              {chat: func(r *needsRig) { r.wakeJoined(link) }},
		"the next message after a wake left them its notice": {chat: func(r *needsRig) { r.wakeJoined(link); r.user() }, cleared: true},
		"a message on a branch without the notice":           {chat: func(r *needsRig) { r.tells(link); r.forks(); r.user() }},
		"a reaction from before the chat branched":           {chat: func(r *needsRig) { r.user(r.tells(link)); r.forks() }, cleared: true},
		"another PR whose number starts the same":            {chat: func(r *needsRig) { r.says(r.user(), "See "+workerPRLink+"1."); r.user() }},
		"the next message after a reply to theirs":           {chat: func(r *needsRig) { r.says(r.user(), link); r.user() }, cleared: true},
		"an unlinked reply in the user's own turn":           {chat: func(r *needsRig) { r.says(r.user(), "It is ready."); r.user() }},
		"a message before anything raised it":                {chat: func(r *needsRig) { r.user() }},
	} {
		t.Run(name, func(t *testing.T) {
			r := newNeedsRig(t)
			r.readyToMerge()
			r.wants("raised", domain.NeedsYouMerge)
			tc.chat(r)
			if tc.cleared {
				r.wants("dealt with")
				return
			}
			r.wants("still open", domain.NeedsYouMerge)
		})
	}
}

func TestNeedsYouKeepsAPRWhenAnOlderQueuedMessageJoinsLater(t *testing.T) {
	r := newNeedsRig(t)
	r.turn(r.home, r.orchestratorID(), "busy", domain.ConversationMessage{Origin: domain.MessageOriginHuman})
	queued := r.queues()
	r.readyToMerge()
	r.says("busy", "Ready: "+workerPRLink)
	r.joins(queued, "busy", "Sure.")
	r.wants("the message was written before the news", domain.NeedsYouMerge)
}

func TestNeedsYouKeepsAPRWhenTheUsersOwnOlderTurnTellsThemSomething(t *testing.T) {
	r := newNeedsRig(t)
	turn := "turn-" + strconv.Itoa(len(r.delivery.sent)+1)
	r.turn(r.home, r.orchestratorID(), turn, domain.ConversationMessage{Origin: domain.MessageOriginHuman})
	r.readyToMerge()
	r.user(r.tellsIn(turn, "The report you asked for is done."))
	r.wants("the user reacted to something else", domain.NeedsYouMerge)
}

func TestNeedsYouBringsAClearedPRBackOnlyOnNews(t *testing.T) {
	r := newNeedsRig(t)
	r.readyToMerge()
	r.user(r.tells("Ready: " + workerPRLink))
	r.wants("reacted to")
	orchestrator, _, err := r.store.GetSession(r.ctx, r.orchestratorID())
	r.must(err)
	orchestrator.IsTerminated = true
	r.must(r.store.UpdateSession(r.ctx, orchestrator))
	r.wants("the orchestrator stopped")
	orchestrator.IsTerminated = false
	r.must(r.store.UpdateSession(r.ctx, orchestrator))
	wakes := len(r.delivery.sent)
	r.look(48*time.Hour, wakes, "two days pass")
	r.wants("time passed")
	r.observe(domain.CIPending, domain.ReviewApproved, domain.MergeUnknown)
	r.look(time.Minute, wakes, "a check runs again")
	r.observe(domain.CIPassing, domain.ReviewApproved, domain.MergeMergeable)
	r.look(time.Minute, wakes, "and passes")
	r.wants("the same commit is ready again")
	r.pr.HeadSHA = "two"
	r.observe(domain.CIPending, domain.ReviewApproved, domain.MergeUnknown)
	r.look(time.Minute, wakes, "new commits")
	r.wants("not ready yet")
	r.observe(domain.CIPassing, domain.ReviewApproved, domain.MergeMergeable)
	r.look(time.Minute, wakes, "the new commits are ready")
	r.wants("new commits made it ready again", domain.NeedsYouMerge)
	r.pr.Merged = true
	r.observe(domain.CIPassing, domain.ReviewApproved, domain.MergeUnknown)
	r.wants("merged")
}

func TestNeedsYouGivesNoWaitForWhatAnEndedWatchDidNotSee(t *testing.T) {
	r := newNeedsRig(t)
	r.observe(domain.CIFailing, domain.ReviewNone, domain.MergeBlocked)
	r.look(time.Minute, 0, "the worker fixes its checks")
	watches, err := r.store.ListOpenPRWatches(r.ctx)
	r.must(err)
	for _, watch := range watches {
		_, err := r.store.CloseOrchestratorFollowUp(r.ctx, watch.ID, domain.FollowUpCanceled, r.now)
		r.must(err)
	}
	r.observe(domain.CIPassing, domain.ReviewApproved, domain.MergeMergeable)
	r.wants("ready after the watch ended", domain.NeedsYouMerge)
	if len(watches) == 0 || !r.items()[0].Since.IsZero() {
		t.Fatalf("watches = %d, since = %v", len(watches), r.items()[0].Since)
	}
}

func TestNeedsYouKeepsAPermissionUntilItIsDecided(t *testing.T) {
	r := newNeedsRig(t)
	chat := r.chat(r.worker, domain.ConversationScopeSession)
	asked := r.asks(chat, domain.ActivityKindApproval)
	r.asks(r.home, domain.ActivityKindApproval)
	said := r.says(r.user(), fmt.Sprintf("[The worker](ao://sessions/proj/%s) waits for your permission.", r.worker))
	r.user(said, asked)
	r.user()
	r.wants("reacted, replied and wrote on; the orchestrator's own is not listed", domain.NeedsYouPermission)
	r.must(r.store.ResolveApproval(r.ctx, chat, asked, `{}`, r.now))
	r.wants("decided")
}

func TestNeedsYouKeepsAQuestionUntilItIsAnswered(t *testing.T) {
	r := newNeedsRig(t)
	chat := r.chat(r.worker, domain.ConversationScopeSession)
	note := func(when string, want ...string) {
		t.Helper()
		got, _ := r.needsYou().UserMessage(r.ctx, domain.SessionRecord{ID: r.orchestratorID(), ProjectID: "proj"})
		if (got == "") != (len(want) == 0) {
			t.Fatalf("%s: note = %q", when, got)
		}
		for _, text := range want {
			if !strings.Contains(got, text) {
				t.Fatalf("%s: note = %q, want %q", when, got, text)
			}
		}
	}
	region := r.asks(chat, domain.ActivityKindUserInput, askuser.Question{Question: "Which region?", Options: []askuser.Option{{Label: "Mumbai"}, {Label: "Ohio"}}})
	r.waited()
	r.wants("asked", domain.NeedsYouQuestion)
	r.user(r.says(r.user(), fmt.Sprintf("[The worker](ao://sessions/proj/%s) asks for a region.", r.worker)))
	r.user()
	r.wants("the user reacted, replied and wrote on", domain.NeedsYouQuestion)
	note("one is open", "requestId "+region, "sessionId "+string(r.worker), "Which region?", "Ohio")

	zone := r.asks(chat, domain.ActivityKindUserInput, askuser.Question{Question: "Which zone?"})
	r.asks(chat, domain.ActivityKindApproval)
	r.waited()
	note("two are open", "requestId "+region, "requestId "+zone, "Which zone?")
	if got, _ := r.needsYou().UserMessage(r.ctx, domain.SessionRecord{ID: r.orchestratorID(), ProjectID: "proj"}); strings.Contains(got, "Run gh issue create") {
		t.Fatalf("a permission request is the user's alone: %q", got)
	}
	r.must(r.store.ResolveApproval(r.ctx, chat, region, `{}`, r.now))
	r.wants("one was answered", domain.NeedsYouPermission, domain.NeedsYouQuestion)
	r.must(r.store.ResolveApproval(r.ctx, chat, zone, `{}`, r.now))
	r.wants("both were answered", domain.NeedsYouPermission)
	note("both were answered")
}

func TestNeedsYouShowsABlockedWorkerOnceNothingHandlesIt(t *testing.T) {
	r := newNeedsRig(t)
	blocked := func(note string) {
		r.v2report(reportsvc.CreateInput{SessionID: r.worker, State: domain.ReportBlocked, Note: note})
	}
	blocked("No access to the billing repo.")
	r.wants("the orchestrator is about to hear of it")
	r.afterGather()
	r.wants("the orchestrator heard of it and said nothing", domain.NeedsYouStuck)
	r.user(r.tells("The worker has no access to the billing repo."))
	r.wants("reacted to")
	blocked("Still no access.")
	r.afterGather()
	r.wants("blocked again", domain.NeedsYouStuck)
	r.now = r.now.Add(time.Minute)
	r.flow.turn(r.worker, r.now, time.Time{})
	r.wants("the worker went on")
}

// questionRig runs a worker's questions through the health pass, the real store and the real notification writer.
type questionRig struct {
	*needsRig
	chatID string
	alerts *notify.Manager
	q      *WorkerQuestions
	cards  []string
}

func newQuestionRig(t *testing.T) *questionRig {
	t.Helper()
	r := &questionRig{needsRig: newNeedsRig(t)}
	r.chatID = r.chat(r.worker, domain.ConversationScopeSession)
	r.restart()
	return r
}

// restart drops everything the daemon holds in memory.
func (r *questionRig) restart() {
	r.alerts = notify.New(notify.Deps{Store: r.store, Clock: func() time.Time { return r.now }})
	r.h = r.healthLoop(r.mode)
	r.q = NewWorkerQuestions(WorkerQuestionDeps{
		Store: r.store, NeedsYou: r.needsYou(), Report: r.reports.FileForSubagent, Notify: r.alerts.Notify, Poke: func() {},
		AskReport: func(ctx context.Context, id domain.SessionID, reportID, text string) error {
			r.cards = append(r.cards, text)
			message, schema := askuser.Form([]askuser.Question{{Question: text}})
			detail, err := json.Marshal(map[string]any{"schema": schema})
			r.must(err)
			request := domain.ReportQuestionPrefix + reportID
			return r.store.UpsertActivity(ctx, r.chatID, "", domain.ConversationActivity{
				ID: request, Kind: domain.ActivityKindUserInput, Status: domain.ActivityStatusPending, Summary: message, Detail: detail, RequestID: request, ProviderItemID: request,
			}, r.now)
		},
	})
	r.alerts.SetQuestionHeld(r.q.Held)
	r.h.AddAnyModeTickHook(r.q)
}

// question opens a card in the worker's chat, as the lifecycle and the health loop see it.
func (r *questionRig) question(text string) string {
	r.t.Helper()
	id := r.asks(r.chatID, domain.ActivityKindUserInput, askuser.Question{Question: text})
	r.must(r.alerts.Notify(r.ctx, ports.NotificationIntent{Type: domain.NotificationNeedsInput, SessionID: r.worker, ProjectID: "proj"}))
	r.pass()
	return id
}

func (r *questionRig) pass() {
	r.t.Helper()
	r.now = r.now.Add(time.Second)
	r.tick(r.h)
	if _, err := r.coordinator.RunDue(r.ctx); err != nil && r.delivery.err == nil {
		r.t.Fatal(err)
	}
}

// wakeTurn starts the orchestrator's turn for its last wake.
func (r *questionRig) wakeTurn() string {
	r.t.Helper()
	turn := "turn-" + strconv.Itoa(len(r.delivery.sent))
	r.turn(r.home, r.orchestratorID(), turn, domain.ConversationMessage{Origin: domain.MessageOriginAutomation})
	return turn
}

func (r *questionRig) userSees(when string, rows, notifications int) {
	r.t.Helper()
	page, err := r.store.ListNotifications(r.ctx, domain.NotificationListAll, time.Time{}, "", 10)
	r.must(err)
	open := len(page)
	if got := len(r.items()); got != rows || open != notifications {
		r.t.Fatalf("%s: %d rows and %d notifications, want %d and %d", when, got, open, rows, notifications)
	}
}

func (r *questionRig) wakes(when string, want int) {
	r.t.Helper()
	if len(r.delivery.sent) != want {
		r.t.Fatalf("%s: %d wakes, want %d: %+v", when, len(r.delivery.sent), want, r.delivery.sent)
	}
}

func TestWorkerQuestionGoesToItsOrchestratorFirst(t *testing.T) {
	t.Run("answered", func(t *testing.T) {
		r := newQuestionRig(t)
		id := r.question("Which region?")
		r.wakes("asked", 1)
		if wake := r.delivery.sent[0].message; !strings.Contains(wake, "Which region?") || !strings.Contains(wake, "requestId "+id) {
			t.Fatalf("wake = %s", wake)
		}
		turn := r.wakeTurn()
		r.pass()
		r.userSees("the orchestrator reads it", 0, 0)
		r.must(r.store.ResolveApproval(r.ctx, r.chatID, id, `{}`, r.now))
		r.settleTurn(r.home, turn, domain.TurnStateCompleted)
		r.pass()
		r.waited()
		r.pass()
		r.userSees("answered", 0, 0)
	})
	t.Run("left to the user", func(t *testing.T) {
		r := newQuestionRig(t)
		id := r.question("Which region?")
		r.settleTurn(r.home, r.wakeTurn(), domain.TurnStateCompleted)
		r.pass()
		r.userSees("the turn ended without an answer", 1, 1)
		r.pass()
		r.restart()
		r.pass()
		r.userSees("later passes", 1, 1)
		r.wakes("later passes", 1)
		r.must(r.store.ResolveApproval(r.ctx, r.chatID, id, `{}`, r.now))
		r.userSees("the user answered", 0, 1)
	})
	t.Run("no answer in time, across a restart", func(t *testing.T) {
		r := newQuestionRig(t)
		r.question("Which region?")
		r.wakeTurn()
		if wait := r.h.NextWait(r.ctx); wait > HealthInterval {
			t.Fatalf("next pass in %v", wait)
		}
		r.restart()
		r.now = r.now.Add(needsyou.QuestionWait - 20*time.Second)
		r.pass()
		r.userSees("just before", 0, 0)
		if wait := r.h.NextWait(r.ctx); wait <= 0 || wait > 20*time.Second {
			t.Fatalf("next pass in %v, want it when the wait ends", wait)
		}
		r.now = r.now.Add(20 * time.Second)
		if wait := r.h.NextWait(r.ctx); wait > time.Second {
			t.Fatalf("next pass in %v, want it at once: the wait ended during the last one", wait)
		}
		r.pass()
		r.userSees("after 3 minutes", 1, 1)
		r.wakes("after 3 minutes", 1)
	})
	t.Run("the wake fails", func(t *testing.T) {
		r := newQuestionRig(t)
		r.delivery.err = errors.New("the orchestrator is gone")
		r.question("Which region?")
		r.userSees("still trying", 0, 0)
		r.waited()
		r.pass()
		r.userSees("never delivered", 1, 1)
		r.delivery.err = nil
		r.now = r.now.Add(time.Hour)
		r.pass()
		r.wakes("the question is the user's now", 0)
	})
	for name, leave := range map[string]func(*questionRig){
		"the user switches to V1": func(r *questionRig) { r.mode = domain.OrchestratorModeV1; r.restart() },
		"the orchestrator exits":  func(r *questionRig) { r.setActivity(r.orchestratorID(), domain.ActivityExited) },
	} {
		t.Run(name, func(t *testing.T) {
			r := newQuestionRig(t)
			r.question("Which region?")
			r.userSees("held", 0, 0)
			leave(r)
			r.pass()
			r.userSees("handed over", 1, 1)
			r.pass()
			r.userSees("later passes", 1, 1)
		})
	}
	t.Run("the orchestrator exits before it hears of it", func(t *testing.T) {
		r := newQuestionRig(t)
		r.asks(r.chatID, domain.ActivityKindUserInput, askuser.Question{Question: "Which region?"})
		r.must(r.alerts.Notify(r.ctx, ports.NotificationIntent{Type: domain.NotificationNeedsInput, SessionID: r.worker, ProjectID: "proj"}))
		r.userSees("held", 0, 0)
		r.setActivity(r.orchestratorID(), domain.ActivityExited)
		r.pass()
		r.userSees("handed over", 1, 1)
	})
	t.Run("the user answers first", func(t *testing.T) {
		r := newQuestionRig(t)
		r.delivery.err = reportsvc.ErrOrchestratorBusy
		id := r.question("Which region?")
		r.must(r.store.ResolveApproval(r.ctx, r.chatID, id, `{}`, r.now))
		r.tick(r.h)
		r.delivery.err = nil
		r.now = r.now.Add(time.Hour)
		r.pass()
		r.wakes("nothing is left to answer", 0)
		r.userSees("answered", 0, 0)
	})
}

func TestAWorkerThatAskedAndThenStoppedSilentlyIsNoticed(t *testing.T) {
	for name, tc := range map[string]struct {
		reports bool
		silent  int
	}{
		"without a report":               {silent: 1},
		"after a report before it asked": {reports: true},
	} {
		t.Run(name, func(t *testing.T) {
			r := newQuestionRig(t)
			started := r.now
			if tc.reports {
				r.v2report(reportsvc.CreateInput{SessionID: r.worker, State: domain.ReportWaiting, Note: "CI running"})
			}
			id := r.question("Which region?")
			r.wakes("asked", 1)
			r.must(r.store.ResolveApproval(r.ctx, r.chatID, id, `{}`, r.now))
			r.flow.turn(r.worker, started, r.now.Add(time.Second))
			r.now = r.now.Add(SilentStopAfter + time.Minute)
			r.pass()
			r.pass()
			if got := r.silentReports(r.worker); len(got) != tc.silent {
				t.Fatalf("silent reports = %+v, want %d", got, tc.silent)
			}
		})
	}
}

// works runs a turn of the worker with a message from someone, or a turn of its own without one, and leaves it running.
func (r *questionRig) works(turn string, msg *domain.ConversationMessage) {
	r.t.Helper()
	r.now = r.now.Add(time.Second)
	if msg == nil {
		r.must(r.store.AdoptProviderTurn(r.ctx, r.chatID, r.worker, "gen", turn, "p-"+turn, r.now))
		return
	}
	r.chatTurn(r.chatID, r.worker, turn, *msg)
}

// joinsWork sends a message straight into the worker's running turn.
func (r *questionRig) joinsWork(turn, sender string) {
	r.t.Helper()
	id := r.next("join")
	detail, err := json.Marshal(map[string]any{"event": "steer", "origin": "human", "senderSessionId": sender, "authoredByUser": sender != "", "clientMessageId": id})
	r.must(err)
	r.must(r.store.UpsertActivity(r.ctx, r.chatID, "p-"+turn, domain.ConversationActivity{
		ID: id, Kind: domain.ActivityKindSystem, Status: domain.ActivityStatusCompleted, Detail: detail, ProviderItemID: id,
	}, r.now))
}

func TestWorkerQuestionGoesToWhoeverTheWorkIsFor(t *testing.T) {
	user := &domain.ConversationMessage{Origin: domain.MessageOriginHuman}
	automatic := &domain.ConversationMessage{Origin: domain.MessageOriginAutomation}
	for name, tc := range map[string]struct {
		work   func(r *questionRig, orchestrator *domain.ConversationMessage)
		toUser bool
	}{
		"the user's message": {toUser: true, work: func(r *questionRig, _ *domain.ConversationMessage) { r.works("user", user) }},
		"the orchestrator's message after it": {work: func(r *questionRig, orchestrator *domain.ConversationMessage) {
			r.works("user", user)
			r.settleTurn(r.chatID, "user", domain.TurnStateCompleted)
			r.works("orchestrator", orchestrator)
		}},
		"an automatic message after the user's turn": {work: func(r *questionRig, _ *domain.ConversationMessage) {
			r.works("user", user)
			r.settleTurn(r.chatID, "user", domain.TurnStateCompleted)
			r.works("ci", automatic)
		}},
		"an automatic message during the user's turn": {toUser: true, work: func(r *questionRig, _ *domain.ConversationMessage) {
			r.works("user", user)
			r.must(r.store.UpsertActivity(r.ctx, r.chatID, "p-user", domain.ConversationActivity{
				ID: "ci", Kind: domain.ActivityKindSystem, Status: domain.ActivityStatusCompleted, ProviderItemID: "ci", Detail: []byte(`{"event":"steer","origin":"automation"}`),
			}, r.now))
		}},
		"a background command of the user's work": {toUser: true, work: func(r *questionRig, _ *domain.ConversationMessage) {
			r.works("user", user)
			r.settleTurn(r.chatID, "user", domain.TurnStateCompleted)
			r.works("ci", automatic)
			r.settleTurn(r.chatID, "ci", domain.TurnStateCompleted)
			r.works("background", nil)
		}},
		"a background command of the orchestrator's work": {work: func(r *questionRig, _ *domain.ConversationMessage) { r.works("background", nil) }},
		"the answer to a card in the user's turn": {toUser: true, work: func(r *questionRig, _ *domain.ConversationMessage) {
			r.works("user", user)
			r.settleTurn(r.chatID, "user", domain.TurnStateCompleted)
			r.works("answer", &domain.ConversationMessage{Origin: domain.MessageOriginHuman, ClientMessageID: ports.ChatInputAnswerPrefix + "1"})
		}},
		"the user joined the orchestrator's turn": {toUser: true, work: func(r *questionRig, orchestrator *domain.ConversationMessage) {
			r.works("orchestrator", orchestrator)
			r.joinsWork("orchestrator", "")
		}},
		"the turn after one the user joined": {work: func(r *questionRig, orchestrator *domain.ConversationMessage) {
			r.works("orchestrator", orchestrator)
			r.joinsWork("orchestrator", "")
			r.settleTurn(r.chatID, "orchestrator", domain.TurnStateCompleted)
			r.works("ci", automatic)
		}},
		"the orchestrator joined its own turn": {work: func(r *questionRig, orchestrator *domain.ConversationMessage) {
			r.works("orchestrator", orchestrator)
			r.joinsWork("orchestrator", string(r.orchestratorID()))
		}},
	} {
		t.Run(name, func(t *testing.T) {
			r := newQuestionRig(t)
			tc.work(r, &domain.ConversationMessage{Origin: domain.MessageOriginHuman, AuthoredByUser: true, SenderSessionID: string(r.orchestratorID())})
			r.now = r.now.Add(time.Second)
			r.question("Which region?")
			for _, when := range []string{"asked", "after a restart"} {
				if tc.toUser {
					r.userSees(when, 1, 1)
					r.wakes(when, 0)
				} else {
					r.userSees(when, 0, 0)
					r.wakes(when, 1)
				}
				r.restart()
				r.pass()
			}
		})
	}
	t.Run("the user writes while the orchestrator has it", func(t *testing.T) {
		r := newQuestionRig(t)
		r.works("ci", automatic)
		r.question("Which region?")
		r.userSees("held", 0, 0)
		r.now = r.now.Add(time.Second)
		r.joinsWork("ci", "")
		r.pass()
		r.userSees("handed over", 1, 1)
		r.restart()
		r.settleTurn(r.chatID, "ci", domain.TurnStateCompleted)
		r.works("next", automatic)
		r.pass()
		r.userSees("stays the user's", 1, 1)
		r.wakes("woken once, before the user wrote", 1)
	})
}

func TestBlockedReportOnTheUsersWorkIsOnlyTheirs(t *testing.T) {
	r := newQuestionRig(t)
	r.works("user", &domain.ConversationMessage{Origin: domain.MessageOriginHuman})
	r.v2report(reportsvc.CreateInput{SessionID: r.worker, State: domain.ReportBlocked, Note: "Need the staging API key."})
	r.wants("at once", domain.NeedsYouStuck)
	r.settleTurn(r.chatID, "user", domain.TurnStateCompleted)
	r.pass()
	r.restart()
	r.afterGather()
	r.pass()
	r.userSees("asked once", 1, 1)
	r.wants("asked once", domain.NeedsYouQuestion)
	if len(r.cards) != 1 {
		t.Fatalf("cards = %q", r.cards)
	}
	r.wakes("the user's own business", 0)
	r.v2report(reportsvc.CreateInput{SessionID: r.session(domain.KindWorker), State: domain.ReportBlocked, Note: "No disk space."})
	r.afterGather()
	r.wakes("another worker is blocked", 1)
	wantContextOnly(t, r.delivery.sent[0].message, []string{"No disk space."}, []string{"Need the staging API key."})
}

func TestBlockedReportTheUserAlreadyAnsweredDoesNotWakeTheOrchestrator(t *testing.T) {
	r := newQuestionRig(t)
	r.works("ci", &domain.ConversationMessage{Origin: domain.MessageOriginAutomation})
	r.v2report(reportsvc.CreateInput{SessionID: r.worker, State: domain.ReportBlocked, Note: "Need the staging API key."})
	r.now = r.now.Add(time.Second)
	r.joinsWork("ci", "")
	r.pass()
	r.afterGather()
	r.pass()
	r.wakes("the user wrote before the wake", 0)
	r.userSees("answered", 0, 0)
	if len(r.cards) != 0 {
		t.Fatalf("cards = %q", r.cards)
	}
}

func TestWorkerQuestionGoesStraightToTheUser(t *testing.T) {
	for name, setUp := range map[string]func(*questionRig){
		"a worker the user started": func(r *questionRig) {
			r.worker = r.userWorker()
			r.chatID = r.chat(r.worker, domain.ConversationScopeSession)
		},
		"a paused orchestrator": func(r *questionRig) { r.setPaused(true) },
		"no orchestrator":       func(r *questionRig) { r.setActivity(r.orchestratorID(), domain.ActivityExited) },
	} {
		t.Run(name, func(t *testing.T) {
			r := newQuestionRig(t)
			setUp(r)
			r.question("Which region?")
			r.userSees("asked", 1, 1)
			r.wakes("asked", 0)
		})
	}
	t.Run("whether to review a pull request", func(t *testing.T) {
		r := newQuestionRig(t)
		r.must(r.store.UpsertActivity(r.ctx, r.chatID, "", domain.ConversationActivity{
			ID: "review", Kind: domain.ActivityKindUserInput, Status: domain.ActivityStatusPending, Summary: "Want it reviewed?", RequestID: "review", ProviderItemID: "review",
			Detail: []byte(`{"schema":{"_meta":{"ao/review":{"prs":[]}},"properties":{"question_0":{"type":"string"}}}}`),
		}, r.now))
		r.must(r.alerts.Notify(r.ctx, ports.NotificationIntent{Type: domain.NotificationNeedsInput, SessionID: r.worker, ProjectID: "proj"}))
		r.pass()
		r.userSees("asked", 1, 1)
		r.wakes("asked", 0)
		orchestrator, _, err := r.store.GetSession(r.ctx, r.orchestratorID())
		r.must(err)
		if note, _ := r.needsYou().UserMessage(r.ctx, orchestrator); note != "" {
			t.Fatalf("the orchestrator is asked to pass on an answer only the user gives: %s", note)
		}
	})
	t.Run("a permission request", func(t *testing.T) {
		r := newQuestionRig(t)
		r.question("Which region?")
		r.asks(r.chatID, domain.ActivityKindApproval)
		r.pass()
		r.userSees("beside a question the orchestrator has", 1, 1)
		r.wants("beside a question the orchestrator has", domain.NeedsYouPermission)
	})
	t.Run("a secret card", func(t *testing.T) {
		r := newQuestionRig(t)
		r.asksSecret(r.chatID)
		r.must(r.alerts.Notify(r.ctx, ports.NotificationIntent{Type: domain.NotificationNeedsInput, SessionID: r.worker, ProjectID: "proj"}))
		r.pass()
		r.userSees("asked", 1, 1)
		r.wakes("asked", 0)
		if item := r.items()[0]; item.Kind != domain.NeedsYouQuestion || item.Title != "Shop token" {
			t.Fatalf("item = %+v", item)
		}
		if note, _ := r.needsYou().UserMessage(r.ctx, domain.SessionRecord{ID: r.orchestratorID(), ProjectID: "proj"}); note != "" {
			t.Fatalf("the orchestrator is asked to pass a secret on: %q", note)
		}
	})
}

func TestBlockedReportLeftByTheOrchestratorBecomesAQuestion(t *testing.T) {
	r := newQuestionRig(t)
	r.v2report(reportsvc.CreateInput{SessionID: r.worker, State: domain.ReportBlocked, Note: "Need the staging API key. The e2e suite cannot run."})
	r.afterGather()
	r.wakes("blocked", 1)
	turn := r.wakeTurn()
	r.pass()
	r.userSees("the orchestrator reads it", 0, 0)
	r.settleTurn(r.home, turn, domain.TurnStateCompleted)
	r.pass()
	r.pass()
	if len(r.cards) != 1 || !strings.HasPrefix(r.cards[0], "Need the staging API key.") {
		t.Fatalf("cards = %q", r.cards)
	}
	r.userSees("left to the user", 1, 1)
	r.wants("left to the user", domain.NeedsYouQuestion)
	r.wakes("a question of Orchestrator's own", 1)
	if items := r.items(); items[0].Title != "Need the staging API key." {
		t.Fatalf("title = %q", items[0].Title)
	}
}

// Each form is what that agent's driver stores for its own question tool.
func TestEveryWayAWorkerAsksShowsARow(t *testing.T) {
	forms := map[string]struct {
		detail, title string
		more          int
	}{
		"Claude, one question":   {`{"message":"Which region should it use?","schema":{"properties":{"question_0":{"title":"Region","oneOf":[{"title":"eu"}]},"question_0_custom":{"title":"Other"}}}}`, "Region", 0},
		"Claude, two questions":  {`{"message":"Please answer.","schema":{"properties":{"question_0":{"title":"Region","description":"Which region should it use?"},"question_1":{"title":"Disk","description":"How big?"}}}}`, "Region", 1},
		"Codex":                  {`{"message":"Which region should it use?","schema":{"properties":{"disk":{"title":"Disk","description":"How big?"},"region":{"title":"Region","description":"Which region should it use?"},"codex_other_0":{"title":"Region — other","description":"Which region should it use?"}}}}`, "Region", 1},
		"Antigravity":            {`{"message":"The agent has a question.","schema":{"properties":{"q1":{"title":"Which region should it use?"},"q1_other":{"title":"Other"}}}}`, "Which region should it use?", 0},
		"Cursor":                 {`{"message":"Which region should it use?","schema":{"properties":{"r-1":{"title":"Which region should it use?"}}}}`, "Which region should it use?", 0},
		"Qwen, without a header": {`{"message":"Question","schema":{"properties":{"question_0":{"title":"Which region should it use?","description":"Which region should it use?"}}}}`, "Which region should it use?", 0},
		"an MCP server's form":   {`{"message":"Which region should it use?","schema":{"properties":{"org":{"title":"Organization"}}}}`, "Which region should it use?", 0},
	}
	for name, form := range forms {
		t.Run(name, func(t *testing.T) {
			ask := domain.OpenInteraction{Summary: "Which region should it use?", Detail: []byte(form.detail)}
			if title, more := needsyou.QuestionTitle(askSchema(ask.Detail), ask.Summary); title != form.title || more != form.more {
				t.Errorf("title = %q +%d, want %q +%d", title, more, form.title, form.more)
			}
			if body := needsyou.QuestionBody(askSchema(ask.Detail), ask.Summary); !strings.Contains(body, "Which region should it use?") {
				t.Errorf("the orchestrator is told %q", body)
			}
		})
	}

	r := newQuestionRig(t)
	seen := func(when string, want ...domain.NeedsYouKind) {
		t.Helper()
		r.wants(when, want...)
		for _, item := range r.items() {
			if item.SessionID != r.worker || item.Since.IsZero() {
				t.Fatalf("%s: %+v", when, item)
			}
		}
	}
	r.works("mine", &domain.ConversationMessage{Origin: domain.MessageOriginHuman})
	add := func(id string, kind domain.ActivityKind) {
		r.must(r.store.UpsertActivity(r.ctx, r.chatID, "", domain.ConversationActivity{
			ID: id, Kind: kind, Status: domain.ActivityStatusPending, Summary: "Approve Cursor plan: checkout", Detail: []byte(`{}`), RequestID: id, ProviderItemID: id,
		}, r.now))
	}
	add("ao-ask-1", domain.ActivityKindUserInput)
	seen("ask_user", domain.NeedsYouQuestion)
	add("native", domain.ActivityKindUserInput)
	add("plan", domain.ActivityKindApproval)
	seen("its own question tool and a plan to approve", domain.NeedsYouPermission, domain.NeedsYouQuestion, domain.NeedsYouQuestion)
	// What the chat service does when the worker's process is gone: those cards close in the chat too.
	r.must(r.store.FailPendingApprovals(r.ctx, r.chatID, r.now))
	r.must(r.store.FailPendingInputs(r.ctx, r.chatID, "ao-ask-", r.now))
	r.restart()
	seen("reopened after a restart", domain.NeedsYouQuestion)
	r.must(r.store.ResolveApproval(r.ctx, r.chatID, "ao-ask-1", `{}`, r.now))
	seen("answered")

	connector := r.connector()
	items := r.items()
	if len(items) != 1 || items[0].Kind != domain.NeedsYouPermission || items[0].Title != connector.Summary || items[0].ActivityID != "" {
		t.Fatalf("a connector it asks for = %+v", items)
	}
	r.editWorker(func(s *domain.SessionRecord) { s.IsTerminated = true })
	r.wants("the worker ended")
}

// connector has the worker ask the user for a connector.
func (r *needsRig) connector() domain.OpenInteraction {
	ask := domain.OpenInteraction{SessionID: r.worker, ID: r.next("connector"), Kind: domain.ActivityKindApproval, Summary: "Linear: read the ticket.", CreatedAt: r.now}
	r.connectors = append(r.connectors, ask)
	return ask
}

// subagent starts one for a session, or the user's own chat tab beside it, and returns its chat.
func (r *needsRig) subagent(parent domain.SessionID, tab bool) string {
	r.t.Helper()
	rec, err := r.store.CreateSession(r.ctx, domain.SessionRecord{
		ProjectID: "proj", Kind: domain.KindSubagent, Harness: domain.HarnessCodex, Mode: domain.SessionModeChat,
		ParentSessionID: parent, StartedByUser: tab, CreatedAt: r.now, UpdatedAt: r.now,
	})
	r.must(err)
	return r.chat(rec.ID, domain.ConversationScopeSession)
}

func TestASubagentsRequestShowsAsItsWorkers(t *testing.T) {
	r := newQuestionRig(t)
	working, tab, home := r.subagent(r.worker, false), r.subagent(r.worker, true), r.subagent(r.orchestratorID(), false)
	r.asks(home, domain.ActivityKindApproval)
	r.wants("the orchestrator's own subagent, which asks it")
	r.asks(working, domain.ActivityKindUserInput, askuser.Question{Question: "Which region?"})
	r.wants("a question its parent answers")
	r.asks(working, domain.ActivityKindApproval)
	r.asks(tab, domain.ActivityKindUserInput, askuser.Question{Question: "Which zone?"})
	r.wants("a permission request, and the user's own tab", domain.NeedsYouPermission, domain.NeedsYouQuestion)
	for _, item := range r.items() {
		if item.SessionID != r.worker || item.ActivityID != "" {
			t.Fatalf("item = %+v", item)
		}
	}
	r.asksSecret(working)
	r.wants("a secret only the user can give", domain.NeedsYouPermission, domain.NeedsYouQuestion, domain.NeedsYouQuestion)
}

func TestATerminalWorkersPromptShowsARow(t *testing.T) {
	r := newNeedsRig(t)
	add := func(state domain.ActivityState, checkpoint domain.ConversationCheckpointState) {
		_, err := r.store.CreateSession(r.ctx, domain.SessionRecord{
			ProjectID: "proj", Kind: domain.KindWorker, Harness: domain.HarnessCodex, Mode: domain.SessionModeTUI, CreatedAt: r.now, UpdatedAt: r.now,
			Activity: domain.Activity{State: state, LastActivityAt: r.now}, Metadata: domain.SessionMetadata{ConversationCheckpointState: checkpoint},
		})
		r.must(err)
	}
	add(domain.ActivityWaitingInput, domain.ConversationCheckpointComplete)
	r.wants("a finished turn")
	add(domain.ActivityWaitingInput, domain.ConversationCheckpointPrompt)
	r.wants("a question in the terminal", domain.NeedsYouQuestion)
	add(domain.ActivityBlocked, domain.ConversationCheckpointPrompt)
	r.wants("a permission prompt too", domain.NeedsYouPermission, domain.NeedsYouQuestion)
}

func TestARequestBesideTheWorkersWorkDoesNotHideItsBlock(t *testing.T) {
	for name, tc := range map[string]struct {
		ask  func(*questionRig)
		kind domain.NeedsYouKind
	}{
		"a connector": {func(r *questionRig) { r.connector() }, domain.NeedsYouPermission},
		"the user's tab": {func(r *questionRig) {
			r.asks(r.subagent(r.worker, true), domain.ActivityKindUserInput, askuser.Question{Question: "Which zone?"})
		}, domain.NeedsYouQuestion},
	} {
		t.Run(name, func(t *testing.T) {
			r := newQuestionRig(t)
			tc.ask(r)
			r.v2report(reportsvc.CreateInput{SessionID: r.worker, State: domain.ReportBlocked, Note: "Need the staging API key."})
			r.afterGather()
			turn := r.wakeTurn()
			r.settleTurn(r.home, turn, domain.TurnStateCompleted)
			r.pass()
			r.pass()
			if len(r.cards) != 1 {
				t.Fatalf("cards = %q", r.cards)
			}
			r.userSees("left to the user", 2, 1)
			r.wants("left to the user", tc.kind, domain.NeedsYouQuestion)
		})
	}
}
