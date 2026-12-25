package chat_test

import (
	"context"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/lifecycle"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	chatsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/chat"
)

// scopedHistoryConversation puts its scope before every id, as the real drivers do.
type scopedHistoryConversation struct {
	*nativeHistoryConversation
	scope string
}

func (c scopedHistoryConversation) InheritedHistory(_ context.Context, ancestor domain.ConversationBranch, events []ports.ChatEvent) ([]ports.ChatEvent, error) {
	if ancestor.ProviderConversationID != c.providerConversationID {
		return nil, nil
	}
	mapped := append([]ports.ChatEvent(nil), events...)
	for i := range mapped {
		mapped[i].ProviderTurnID = strings.Replace(mapped[i].ProviderTurnID, c.scope, ancestor.ProviderScopeID, 1)
		mapped[i].ProviderItemID = strings.Replace(mapped[i].ProviderItemID, c.scope, ancestor.ProviderScopeID, 1)
	}
	return mapped, nil
}

// An orchestrator that comes back from Cloud brings its whole conversation, in a new session. The chat has the first
// part already, so only what is new is added, and nothing says that the conversation changed.
func TestAConversationThatComesBackAddsOnlyWhatIsNew(t *testing.T) {
	ctx := context.Background()
	type said struct{ id, question, answer string }
	first, second := said{"1", "first question", "first answer"}, said{"2", "second question", "second answer"}
	third := said{"3", "asked in Cloud", "answered in Cloud"}
	halfSecond := said{"2", "second question", "second"}
	for name, tc := range map[string]struct {
		here, back []said
		want       string
	}{
		"nothing was said there": {[]said{first, second}, []said{first, second}, "first question|first answer|second question|second answer"},
		"it went on there":       {[]said{first, second}, []said{first, second, third}, "first question|first answer|second question|second answer|asked in Cloud|answered in Cloud"},
		"its last reply was cut short here": {
			[]said{first, halfSecond}, []said{first, second, third},
			"first question|first answer|second question|second|second question|second answer|asked in Cloud|answered in Cloud",
		},
	} {
		t.Run(name, func(t *testing.T) {
			f := seedHistoricalProviderFixture(t)
			lcm := lifecycle.New(f.store, nil)
			var replay []said
			driver := fakeDriver{resume: func(cfg ports.ChatResumeConfig) (ports.ChatConversation, error) {
				provider := scopedHistoryConversation{&nativeHistoryConversation{fakeConversation: newFakeConversation()}, cfg.ProviderScopeID}
				provider.providerConversationID = historicalTargetThread
				for _, turn := range replay {
					id := cfg.ProviderScopeID + turn.id
					provider.events = append(provider.events,
						ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderEventID: id + "started", ProviderTurnID: id},
						ports.ChatEvent{Kind: ports.ChatEventUserMessageCompleted, ProviderEventID: id + "asked", ProviderTurnID: id, ProviderItemID: id + "question", Text: turn.question},
						ports.ChatEvent{Kind: ports.ChatEventMessageCompleted, ProviderEventID: id + "answered", ProviderTurnID: id, ProviderItemID: id + "answer", Text: turn.answer},
						ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderEventID: id + "done", ProviderTurnID: id, TurnState: domain.TurnStateRecovered})
				}
				return provider, nil
			}}
			svc := chatsvc.New(chatsvc.Options{Store: f.store, Sessions: f.store, Reader: snapshotReader(f.store), Drivers: fakeRegistry{driver: driver}, NewID: uuid.NewString})
			t.Cleanup(func() { svc.StopAll(ctx) })
			start := func(session domain.SessionRecord, handoff *domain.ChatProviderHandoff) {
				t.Helper()
				if _, err := svc.Start(ctx, chatsvc.StartConfig{
					SessionID: session.ID, ProjectID: testProject, Kind: domain.KindOrchestrator, Harness: domain.HarnessQwen,
					ProviderConversationID: historicalTargetThread, ProviderHandoff: handoff, ExpectedControllerOwner: session.ControllerOwner(),
					ControllerReady: func(started chatsvc.StartResult) (chatsvc.ControllerCommit, error) {
						session.Metadata.ControllerGeneration = started.ControllerGeneration
						if handoff == nil {
							return chatsvc.ControllerCommit{Conversation: started.Conversation}, lcm.MarkSpawned(ctx, session.ID, session.Metadata)
						}
						committed := started.Conversation
						committed.ActiveBranchID, committed.SessionID = handoff.BoundaryID, session.ID
						return chatsvc.ControllerCommit{Conversation: committed}, lcm.MarkChatSpawnedPrepared(ctx, session.ID, session.Metadata, *started.ProviderBoundary, handoff, started.CommitProviderHistory)
					},
				}); err != nil {
					t.Fatal(err)
				}
			}
			var previous domain.SessionRecord
			arrive := func(boundary string, conversation []said) domain.SessionRecord {
				t.Helper()
				replay = conversation
				if err := svc.Stop(ctx, previous.ID); err != nil {
					t.Fatal(err)
				}
				ended, _, err := f.store.GetSession(ctx, previous.ID)
				if err != nil {
					t.Fatal(err)
				}
				ended.IsTerminated = true
				if err := f.store.UpdateSession(ctx, ended); err != nil {
					t.Fatal(err)
				}
				next := f.target
				next.IsTerminated, next.Harness, next.CreatedAt = false, domain.HarnessQwen, previous.CreatedAt.Add(time.Hour)
				if next, err = f.store.CreateSession(ctx, next); err != nil {
					t.Fatal(err)
				}
				chat, err := f.store.ProjectConversation(ctx, testProject)
				if err != nil {
					t.Fatal(err)
				}
				start(next, &domain.ChatProviderHandoff{
					BoundaryID: boundary, ConversationID: chat.ID, PreviousSessionID: chat.SessionID, PreviousBranchID: chat.ActiveBranchID,
					PreviousSequence: chat.LatestSequence, ExpectedControllerOwner: next.ControllerOwner(),
				})
				previous = next
				return next
			}
			check := func(when string) {
				t.Helper()
				rows, err := f.store.LoadConversationSnapshot(ctx, f.conversation.ID)
				if err != nil {
					t.Fatal(err)
				}
				var texts []string
				for _, message := range rows.Messages {
					texts = append(texts, message.Text)
				}
				if got := strings.Join(slices.DeleteFunc(texts, func(text string) bool { return strings.HasPrefix(text, "preserve the old") }), "|"); got != tc.want {
					t.Errorf("%s: the chat reads\n%s\nwant\n%s", when, got, tc.want)
				}
				changed := 0
				for _, activity := range rows.Activities {
					if strings.Contains(string(activity.Detail), "context.boundary") {
						changed++
					}
				}
				if changed != 1 {
					t.Errorf("%s: %d lines say the conversation changed, want only the one for the conversation before this one", when, changed)
				}
			}

			f.source.IsTerminated = true
			if err := f.store.UpdateSession(ctx, f.source); err != nil {
				t.Fatal(err)
			}
			previous = f.target // the fixture's chat belongs to it
			arrive("first:provider", tc.here)
			back := arrive("second:provider", tc.back)
			check("back here")

			if err := svc.Stop(ctx, back.ID); err != nil {
				t.Fatal(err)
			}
			restarted, _, err := f.store.GetSession(ctx, back.ID)
			if err != nil {
				t.Fatal(err)
			}
			start(restarted, nil)
			check("after a restart")
		})
	}
}
