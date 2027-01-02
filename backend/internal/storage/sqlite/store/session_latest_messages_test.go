package store_test

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/storage/sqlite/sqlitetest"
	"github.com/OrchestratorInc/agent-orchestrator/backend/pkg/orchestratorv2"
)

// A chat row's line is the person's prompt until the agent replies, then the
// reply; a session with no transcript text is left out.
func TestSessionLatestMessagesPrefersReplyOverPrompt(t *testing.T) {
	s, session, conversation := conversationFixture(t)
	ctx := context.Background()
	ids := []domain.SessionID{session, "missing"}

	got, err := s.SessionLatestMessages(ctx, ids)
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 0 {
		t.Fatalf("empty conversation = %v, want none", got)
	}

	msg := domain.ConversationMessage{ID: "u1", Text: "Fix the flaky build", Origin: domain.MessageOriginHuman}
	if _, err := s.AppendUserMessage(ctx, conversation, session, "gen-1", msg, "turn-u1", histClock); err != nil {
		t.Fatal(err)
	}
	got, err = s.SessionLatestMessages(ctx, ids)
	if err != nil {
		t.Fatal(err)
	}
	if got[session] != "Fix the flaky build" || len(got) != 1 {
		t.Fatalf("before a reply = %v, want the prompt", got)
	}

	if err := s.AdoptProviderTurn(ctx, conversation, session, "gen-1", "turn-a1", "provider-turn", histClock.Add(time.Second)); err != nil {
		t.Fatal(err)
	}
	if err := s.AppendAssistantDelta(ctx, conversation, "item", "provider-turn", "The build is green now.", "a1", histClock.Add(2*time.Second)); err != nil {
		t.Fatal(err)
	}
	got, err = s.SessionLatestMessages(ctx, ids)
	if err != nil {
		t.Fatal(err)
	}
	if got[session] != "The build is green now." {
		t.Fatalf("after a reply = %v, want the reply", got)
	}
}

// An Orchestrator V2 orchestrator's chat is its project's conversation, owned
// by whichever session currently drives it: that session's line is its reply.
func TestSessionLatestMessagesReadsTheProjectConversationItDrives(t *testing.T) {
	s := sqlitetest.MustOpenAt(t, t.TempDir())
	ctx := context.Background()
	seedProject(t, s, "bot")
	rec := sampleRecord("bot")
	rec.Mode = domain.SessionModeChat
	session, err := s.CreateSession(ctx, rec)
	if err != nil {
		t.Fatal(err)
	}
	conversation, err := s.CreateConversation(ctx, "conv-bot", domain.ConversationScopeProject, "bot", session.ID, histClock)
	if err != nil {
		t.Fatal(err)
	}
	if err := s.ClaimChatControllerGeneration(ctx, session.ID, "gen-1"); err != nil {
		t.Fatal(err)
	}
	msg := domain.ConversationMessage{ID: "u1", Text: "[now] explain this tag", Origin: domain.MessageOriginHuman}
	if _, err := s.AppendUserMessage(ctx, conversation.ID, session.ID, "gen-1", msg, "turn-u1", histClock); err != nil {
		t.Fatal(err)
	}
	if got, err := s.SessionLatestMessages(ctx, []domain.SessionID{session.ID}); err != nil || got[session.ID] != "[now] explain this tag" {
		t.Fatalf("preview = %v, %v; want the person's prompt as they wrote it", got, err)
	}
	if err := s.AdoptProviderTurn(ctx, conversation.ID, session.ID, "gen-1", "turn-a1", "provider-turn", histClock.Add(time.Second)); err != nil {
		t.Fatal(err)
	}
	if err := s.AppendAssistantDelta(ctx, conversation.ID, "item", "provider-turn", "You're welcome.", "a1", histClock.Add(2*time.Second)); err != nil {
		t.Fatal(err)
	}
	got, err := s.SessionLatestMessages(ctx, []domain.SessionID{session.ID})
	if err != nil {
		t.Fatal(err)
	}
	if got[session.ID] != "You're welcome." {
		t.Fatalf("project conversation = %v, want the reply", got)
	}

	// A wake's reply is hidden in the chat; only what is delivered from it shows.
	at := histClock.Add(time.Minute)
	expect := func(when, want string) {
		t.Helper()
		got, err := s.SessionLatestMessages(ctx, []domain.SessionID{session.ID})
		if err != nil {
			t.Fatal(err)
		}
		if got[session.ID] != want {
			t.Fatalf("%s: preview = %q, want %q", when, got[session.ID], want)
		}
	}
	turn := func(n string, origin domain.MessageOrigin, reply string) {
		t.Helper()
		at = at.Add(time.Minute)
		prompt := domain.ConversationMessage{ID: "wake-" + n, Text: "Why you woke: a worker reported", Origin: origin}
		if _, err := s.AppendUserMessage(ctx, conversation.ID, session.ID, "gen-1", prompt, "turn-wake-"+n, at); err != nil {
			t.Fatal(err)
		}
		if err := s.BindTurnToProvider(ctx, "turn-wake-"+n, "provider-wake-"+n, at); err != nil {
			t.Fatal(err)
		}
		if err := s.AppendAssistantDelta(ctx, conversation.ID, "item-wake-"+n, "provider-wake-"+n, reply, "reply-wake-"+n, at); err != nil {
			t.Fatal(err)
		}
		if err := s.SettleTurn(ctx, conversation.ID, "provider-wake-"+n, domain.TurnStateCompleted, "", at); err != nil {
			t.Fatal(err)
		}
	}
	wake := func(n, reply string) {
		t.Helper()
		turn(n, domain.MessageOriginAutomation, reply)
	}
	deliver := func(n, summary, detail string) {
		t.Helper()
		at = at.Add(time.Minute)
		if err := s.UpsertActivity(ctx, conversation.ID, "provider-wake-"+n, domain.ConversationActivity{
			ID: "message-" + n, Kind: domain.ActivityKindSystem, Status: domain.ActivityStatusCompleted, Summary: summary,
			Detail: json.RawMessage(`{"event":"orchestrator_message","orchestratorMessage":` + detail + `}`), ProviderItemID: "orchestrator-message:" + n,
		}, at); err != nil {
			t.Fatal(err)
		}
	}
	wake("1", "[digest] A merged the schema change.")
	expect("Orchestrator V1 hides only the tag", "A merged the schema change.")
	if err := s.SetOrchestratorMode(ctx, domain.OrchestratorModeV2, at); err != nil {
		t.Fatal(err)
	}
	expect("digest pending or dropped", "You're welcome.")
	wake("2", "[digest] B is green.")
	deliver("2", "While you were away", `{"kind":"digest","text":"While you were away","items":["B is green.","C started."]}`)
	expect("digest delivered", "B is green.")
	wake("3", "Checkout is blocked, telling the user.")
	expect("tell held", "B is green.")
	deliver("3", "Checkout is blocked.", `{"kind":"tell","text":"Checkout is blocked."}`)
	expect("tell delivered", "Checkout is blocked.")
	turn("4", domain.MessageOriginHuman, "> **[Digest]** Nothing new since the merge.")
	expect("digest-marked reply in the user's turn", "Checkout is blocked.")
	turn("silent", domain.MessageOriginHuman, "[silent] Nothing here needs them.")
	expect("silent reply", "Checkout is blocked.")
	turn("5", domain.MessageOriginHuman, "Nothing new since the merge.")
	expect("plain reply in the user's turn", "Nothing new since the merge.")
	turn("dots", domain.MessageOriginHuman, "**…**")
	expect("reply of only an ellipsis", "Nothing new since the merge.")
	wake("told-dots", "…")
	deliver("told-dots", "…", `{"kind":"tell","text":"…"}`)
	expect("tell of only an ellipsis", "Nothing new since the merge.")
	wake("told-misspelled", "[silit]")
	deliver("told-misspelled", "[silit] placeholder", `{"kind":"tell","text":"[silit] placeholder"}`)
	turn("misspelled", domain.MessageOriginHuman, "**[silit]** Nothing new.")
	expect("misspelled silent tag", "Nothing new since the merge.")
	wake("told-after-dots", "…")
	deliver("told-after-dots", "…", `{"kind":"tell","text":"…","detail":"Nightly is green."}`)
	expect("tell that opens with an ellipsis", "Nightly is green.")
	wake("digest-dots", "…")
	deliver("digest-dots", "While you were away", `{"kind":"digest","text":"While you were away","items":["…","Audit is clean."]}`)
	expect("digest whose first line is only an ellipsis", "Audit is clean.")
	wake("digest-only-dots", "…")
	deliver("digest-only-dots", "While you were away", `{"kind":"digest","text":"While you were away","items":["…","..."]}`)
	expect("digest of only ellipses", "Audit is clean.")
	turn("code-dots", domain.MessageOriginHuman, "    ...")
	expect("ellipsis indented as code", "    ...")
	turn("ends-in-dots", domain.MessageOriginHuman, "Nothing new since the merge.")

	open := func(n string) {
		t.Helper()
		at = at.Add(time.Minute)
		prompt := domain.ConversationMessage{ID: "wake-" + n, Text: "Why you woke: a worker reported", Origin: domain.MessageOriginAutomation}
		if _, err := s.AppendUserMessage(ctx, conversation.ID, session.ID, "gen-1", prompt, "turn-wake-"+n, at); err != nil {
			t.Fatal(err)
		}
		if err := s.BindTurnToProvider(ctx, "turn-wake-"+n, "provider-wake-"+n, at); err != nil {
			t.Fatal(err)
		}
		if err := s.UpsertActivity(ctx, conversation.ID, "provider-wake-"+n, domain.ConversationActivity{
			ID: "card-" + n, Kind: domain.ActivityKindUserInput, Status: domain.ActivityStatusPending, Summary: "Merge now?",
			Detail: json.RawMessage(`{"message":"PR #12 is green.","schema":{"options":[{"const":"Wait"}]}}`), ProviderItemID: "card-" + n,
		}, at); err != nil {
			t.Fatal(err)
		}
	}
	say := func(n, text string) {
		t.Helper()
		if err := s.AppendAssistantDelta(ctx, conversation.ID, "item-wake-"+n, "provider-wake-"+n, text, "reply-wake-"+n, at); err != nil {
			t.Fatal(err)
		}
	}
	wake("reacted", "Checking the workers.")
	if err := s.UpsertActivity(ctx, conversation.ID, "provider-wake-reacted", domain.ConversationActivity{
		ID: "reaction", Kind: domain.ActivityKindSystem, Status: domain.ActivityStatusCompleted, Summary: "👎", ProviderItemID: "reaction",
		Detail: json.RawMessage(`{"event":"steer","origin":"human","text":"👎","content":[{"type":"excerpt","excerpt":{"reference":{"id":"bot-reaction:1"}}}]}`),
	}, at); err != nil {
		t.Fatal(err)
	}
	expect("words before a reaction joined", "Nothing new since the merge.")
	if err := s.AppendAssistantDelta(ctx, conversation.ID, "item-reacted-after", "provider-wake-reacted", "What would you change?", "reply-reacted-after", at); err != nil {
		t.Fatal(err)
	}
	expect("words after a reaction joined", "What would you change?")
	turn("before-late", domain.MessageOriginHuman, "Nothing new since the merge.")
	sent := at.Add(1500 * time.Millisecond)
	wake("late", "Checking the workers.")
	late := func(sentAt time.Time) {
		t.Helper()
		if err := s.UpsertActivity(ctx, conversation.ID, "provider-wake-late", domain.ConversationActivity{
			ID: "reaction-late", Kind: domain.ActivityKindSystem, Status: domain.ActivityStatusCompleted, Summary: "👎", ProviderItemID: "reaction-late",
			Detail: json.RawMessage(`{"event":"steer","origin":"human","text":"👎","sentAt":"` + sentAt.UTC().Format(time.RFC3339Nano) + `","content":[{"type":"excerpt","excerpt":{"reference":{"id":"bot-reaction:2"}}}]}`),
		}, at); err != nil {
			t.Fatal(err)
		}
	}
	late(at.Add(500 * time.Millisecond))
	expect("a reply begun before a reaction recorded after it was sent", "Nothing new since the merge.")
	late(sent)
	expect("a reply begun after a reaction recorded late was sent", "Checking the workers.")
	turn("after-reaction", domain.MessageOriginHuman, "Nothing new since the merge.")

	open("6")
	say("6", "Should I merge now?")
	expect("reply repeating an open question card", "Nothing new since the merge.")
	if card, err := s.OpenQuestionText(ctx, "turn-wake-6"); err != nil || card != "Merge now?\nPR #12 is green.\nWait" {
		t.Fatalf("open card = %q, %v; want its question, context and options", card, err)
	}
	if err := s.UpsertActivity(ctx, conversation.ID, "provider-wake-6", domain.ConversationActivity{
		ID: "steer-6", Kind: domain.ActivityKindSystem, Status: domain.ActivityStatusCompleted, Summary: "Status?", ProviderItemID: "steer-6",
		Detail: json.RawMessage(`{"event":"steer","origin":"automation","authoredByUser":true,"senderSessionId":"bot-2"}`),
	}, at); err != nil {
		t.Fatal(err)
	}
	expect("the user's message, sent through a session, joined it", "Should I merge now?")
	if err := s.SettleTurn(ctx, conversation.ID, "provider-wake-6", domain.TurnStateCompleted, "", at); err != nil {
		t.Fatal(err)
	}

	at = at.Add(time.Minute)
	if _, err := s.AppendUserMessage(ctx, conversation.ID, session.ID, "gen-1", domain.ConversationMessage{ID: "u7", Text: "Status?", Origin: domain.MessageOriginHuman}, "turn-wake-7", at); err != nil {
		t.Fatal(err)
	}
	if err := s.BindTurnToProvider(ctx, "turn-wake-7", "provider-wake-7", at); err != nil {
		t.Fatal(err)
	}
	say("7", "[n")
	expect("start of a tag", "Should I merge now?")
	open("8-silit")
	say("8-silit", "[sili")
	expect("start of a misspelled tag", "Should I merge now?")
	say("7", "ote] All green.")
	expect("bracketed text that is no tag", "[note] All green.")
	at = at.Add(time.Minute)
	results := domain.ConversationMessage{ID: "sub", Text: "Why you woke: Research finished.\n\n" + orchestratorv2.SubagentNote, Origin: domain.MessageOriginAutomation}
	if _, err := s.AppendUserMessage(ctx, conversation.ID, session.ID, "gen-1", results, "turn-sub", at); err != nil {
		t.Fatal(err)
	}
	for id, want := range map[string]bool{"turn-sub": true, "turn-wake-6": false} {
		if got, err := s.TurnFromSubagent(ctx, id); err != nil || got != want {
			t.Fatalf("TurnFromSubagent(%s) = %v, %v; want %v", id, got, err, want)
		}
	}
	switched := func(n, event, item string) {
		t.Helper()
		at = at.Add(time.Minute)
		if err := s.UpsertActivity(ctx, conversation.ID, "", domain.ConversationActivity{
			ID: "switch-" + n, Kind: domain.ActivityKindSystem, Status: domain.ActivityStatusCompleted, Summary: event,
			Detail: json.RawMessage(`{"event":"` + event + `"}`), ProviderItemID: domain.OrchestratorMarkerProviderItemID(item, int64(len(n))),
		}, at); err != nil {
			t.Fatal(err)
		}
	}
	turn("9", domain.MessageOriginHuman, "[digest] D is green.")
	switched("1", domain.OrchestratorV1Event, domain.OrchestratorV1ProviderItemID)
	if err := s.SetOrchestratorMode(ctx, domain.OrchestratorModeV1, at); err != nil {
		t.Fatal(err)
	}
	expect("a digest reply from V2, back in V1", "[note] All green.")
	wake("10", "[digest] E merged.")
	expect("a reply tagged in V1", "E merged.")
	switched("22", domain.OrchestratorV2Event, domain.OrchestratorV2ProviderItemID)
	if err := s.SetOrchestratorMode(ctx, domain.OrchestratorModeV2, at); err != nil {
		t.Fatal(err)
	}
	expect("the same reply, back in V2", "E merged.")
	turn("8", domain.MessageOriginHuman, "[silent](https://x.dev) is documented.")
	expect("a link that reads like a tag", "[silent](https://x.dev) is documented.")
}
