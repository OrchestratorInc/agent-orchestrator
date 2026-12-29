package orchestratorevent

import (
	"encoding/json"
	"fmt"
	"slices"
	"strconv"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	reportsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/report"
	"github.com/aoagents/agent-orchestrator/backend/pkg/askuser"
)

const workerPRLink = "https://github.com/acme/web/pull/7"

// needsRig is a worker with a PR, and an orchestrator whose chat the test writes.
type needsRig struct {
	*prRig
	home string
	n    int
}

func newNeedsRig(t *testing.T) *needsRig {
	t.Helper()
	r := &needsRig{prRig: newPRRig(t)}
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
	id, summary, detail := r.next("ask"), "Run gh issue create", []byte(`{}`)
	if kind == domain.ActivityKindUserInput {
		message, schema := askuser.Form(questions)
		raw, err := json.Marshal(map[string]any{"schema": schema})
		r.must(err)
		summary, detail = message, raw
	}
	r.must(r.store.UpsertActivity(r.ctx, conversation, "", domain.ConversationActivity{
		ID: id, Kind: kind, Status: domain.ActivityStatusPending, Summary: summary, Detail: detail, RequestID: id, ProviderItemID: id,
	}, r.now))
	return id
}

func (r *needsRig) items() []domain.NeedsYouItem {
	r.t.Helper()
	items, err := NewNeedsYou(r.store, func() time.Time { return r.now }).List(r.ctx, "proj")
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
	r.asks(askChat, domain.ActivityKindUserInput, askuser.Question{Question: long})
	r.asks(r.home, domain.ActivityKindUserInput,
		askuser.Question{Question: long, Header: "Database", Options: []askuser.Option{{Label: "Postgres"}, {Label: "MySQL"}}}, askuser.Question{Question: "When?"})
	r.asks(askChat, domain.ActivityKindApproval)
	r.wants("all of it", domain.NeedsYouPermission, domain.NeedsYouMerge, domain.NeedsYouFailed, domain.NeedsYouQuestion, domain.NeedsYouQuestion)

	items := r.items()
	if items[2].Title != "the agent crashed." || items[3].Title != "Which database should the new service use?" || items[3].Text != long {
		t.Fatalf("titles = %q, %q (%q)", items[2].Title, items[3].Title, items[3].Text)
	}
	if own := items[4]; own.Title != "Database" || own.Text != long+"\nWhen?" || !own.FromOrchestrator || own.ActivityID == "" {
		t.Fatalf("the orchestrator's question = %+v", own)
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
	own := r.asks(r.home, domain.ActivityKindApproval)
	said := r.says(r.user(), fmt.Sprintf("[The worker](ao://sessions/proj/%s) waits for your permission.", r.worker))
	r.user(said, own, asked)
	r.user()
	r.wants("reacted, replied and wrote on", domain.NeedsYouPermission, domain.NeedsYouPermission)
	r.must(r.store.ResolveApproval(r.ctx, chat, asked, `{}`, r.now))
	r.must(r.store.ResolveApproval(r.ctx, r.home, own, `{}`, r.now))
	r.wants("decided")
}

func TestNeedsYouClearsAQuestion(t *testing.T) {
	r := newNeedsRig(t)
	chat := r.chat(r.worker, domain.ConversationScopeSession)
	link := fmt.Sprintf("[The worker](ao://sessions/proj/%s)", r.worker)
	r.asks(r.home, domain.ActivityKindUserInput, askuser.Question{Question: "Now?"})
	r.wants("asked", domain.NeedsYouQuestion)
	r.user()
	r.wants("the user wrote on after the card")
	first := r.asks(chat, domain.ActivityKindUserInput, askuser.Question{Question: "Which region?"})
	r.says(r.user(), link+" opened "+workerPRLink)
	r.user()
	r.wants("a message about its PR", domain.NeedsYouQuestion)
	r.user(r.says(r.user("other"), link+" asks for a region."))
	r.wants("reacted to")
	r.must(r.store.ResolveApproval(r.ctx, chat, first, `{}`, r.now))
	r.asks(chat, domain.ActivityKindUserInput, askuser.Question{Question: "Which zone?"})
	r.wants("a new question", domain.NeedsYouQuestion)
	r.asks(chat, domain.ActivityKindUserInput, askuser.Question{Question: "Which disk?"})
	r.user(r.says(r.user("other"), link+" asks for a zone."))
	r.wants("a reaction that may be about either", domain.NeedsYouQuestion, domain.NeedsYouQuestion)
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
