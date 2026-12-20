package chat_test

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	chatsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/chat"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/store"
)

const idleReviewID = "idle-review"

var idleReviewOwner = domain.ReviewConversationOwner(idleReviewID)

// idleReviewHarness is a hibernatable worker whose reviewer has answered one
// message. resumed is the provider the reviewer's next start opens.
func idleReviewHarness(t *testing.T, configure ...func(*chatsvc.Options)) (h *harness, reviewer, resumed *hibernationConversation) {
	t.Helper()
	ctx := context.Background()
	reviewer = &hibernationConversation{fakeConversation: newFakeConversation()}
	resumed = &hibernationConversation{fakeConversation: newFakeConversation()}
	resumed.turnSeq = 100 // provider turn ids are unique within a conversation
	h, _ = hibernationHarnessWith(t, domain.TurnStateCompleted, func(opts *chatsvc.Options) {
		opts.HibernationEnabled = func() bool { return true }
		worker := opts.Drivers.(fakeRegistry).driver.(fakeDriver).conv
		opts.Drivers = fakeRegistry{driver: fakeDriver{
			start: func(cfg ports.ChatStartConfig) (ports.ChatConversation, error) {
				if cfg.SessionID == testSession {
					return worker, nil
				}
				return reviewer, nil
			},
			resume: func(ports.ChatResumeConfig) (ports.ChatConversation, error) { return resumed, nil },
		}}
		for _, fn := range configure {
			fn(opts)
		}
	})
	t.Cleanup(func() { _ = h.svc.StopForOwner(context.Background(), idleReviewOwner) })
	if err := h.st.UpsertReview(ctx, domain.Review{ID: idleReviewID, SessionID: testSession, ProjectID: testProject,
		Harness: domain.ReviewerCodex, InterfaceMode: domain.ReviewerInterfaceChat, CreatedAt: h.now(), UpdatedAt: h.now()}); err != nil {
		t.Fatal(err)
	}
	startIdleReviewer(t, h, "")
	sendToIdleReviewer(t, h, reviewer, true)
	return h, reviewer, resumed
}

func startIdleReviewer(t *testing.T, h *harness, providerID string) {
	t.Helper()
	if _, err := h.svc.Start(context.Background(), chatsvc.StartConfig{Owner: idleReviewOwner, SessionID: testSession, ProjectID: testProject,
		Harness: domain.HarnessCodex, WorkspacePath: t.TempDir(), ProviderConversationID: providerID}); err != nil {
		t.Fatal(err)
	}
}

func sendToIdleReviewer(t *testing.T, h *harness, conv *hibernationConversation, finish bool) {
	t.Helper()
	ctx := context.Background()
	turnID := ""
	conv.onSend = func(id string) {
		turnID = id
		conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: id})
	}
	if _, err := h.svc.SendForOwner(ctx, idleReviewOwner, ports.ChatUserMessage{Text: "why?", Origin: domain.MessageOriginHuman}); err != nil {
		t.Fatal(err)
	}
	want := domain.TurnStateRunning
	if finish {
		want = domain.TurnStateCompleted
		conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: turnID, TurnState: want})
	}
	conversation, err := h.st.ConversationForReview(ctx, idleReviewID)
	if err != nil {
		t.Fatal(err)
	}
	awaitStoreSnapshot(t, h.st, conversation.ID, func(s store.ConversationSnapshot) bool {
		return len(s.Turns) > 0 && s.Turns[len(s.Turns)-1].State == want
	})
	// The projector still holds the send lock when the turn's row lands.
	if err := h.svc.DrainOwner(ctx, idleReviewOwner); err != nil {
		t.Fatal(err)
	}
}

func stopIdleReview(t *testing.T, h *harness) {
	t.Helper()
	if stopped, err := h.svc.StopIdleReview(context.Background(), idleReviewID, time.Minute); err != nil || !stopped {
		t.Fatalf("stop idle reviewer = %v, %v", stopped, err)
	}
}

func TestStopIdleReviewLeavesWorkInProgressRunning(t *testing.T) {
	for name, arrange := range map[string]func(*testing.T, *harness, *hibernationConversation){
		"used recently": func(*testing.T, *harness, *hibernationConversation) {},
		"turn running": func(t *testing.T, h *harness, reviewer *hibernationConversation) {
			sendToIdleReviewer(t, h, reviewer, false)
			h.advance(time.Hour)
		},
		"background work": func(_ *testing.T, h *harness, reviewer *hibernationConversation) {
			reviewer.backgroundRunning = true
			h.advance(time.Hour)
		},
	} {
		t.Run(name, func(t *testing.T) {
			h, reviewer, _ := idleReviewHarness(t)
			arrange(t, h, reviewer)
			stopped, err := h.svc.StopIdleReview(context.Background(), idleReviewID, time.Minute)
			if err != nil || stopped || reviewer.calls.Load() != 0 || !h.svc.HasLiveControllerForOwner(idleReviewOwner) {
				t.Fatalf("working reviewer: stopped=%v err=%v calls=%d", stopped, err, reviewer.calls.Load())
			}
		})
	}
}

func TestStoppedIdleReviewResumesOnTheNextUserMessage(t *testing.T) {
	ctx := context.Background()
	h, reviewer, resumed := idleReviewHarness(t)
	wakes := 0
	h.svc.SetReviewWakeCallback(func(_ context.Context, id string) error {
		wakes++
		review, _, err := h.st.GetReviewByID(ctx, id)
		if err != nil {
			return err
		}
		startIdleReviewer(t, h, review.ProviderConversationID)
		return nil
	})
	h.advance(time.Hour)
	stopIdleReview(t, h)
	if reviewer.calls.Load() != 1 || h.svc.HasLiveControllerForOwner(idleReviewOwner) || !h.svc.HasLiveChatController(testSession) {
		t.Fatalf("stop: calls=%d, want only the reviewer stopped", reviewer.calls.Load())
	}
	review, _, err := h.st.GetReviewByID(ctx, idleReviewID)
	if err != nil || review.ProviderConversationID != reviewer.ProviderConversationID() {
		t.Fatalf("stopped reviewer lost its conversation: %+v, %v", review, err)
	}
	// Claude's exit hook reports an idle stop too.
	if ok, err := h.st.UpdateReviewActivity(ctx, idleReviewID, domain.ActivityExited, "", ""); err != nil || !ok {
		t.Fatalf("record exit: %v, %v", ok, err)
	}
	snapshot, err := h.svc.SnapshotForReview(ctx, idleReviewID)
	if err != nil || snapshot.Controller != ports.ChatControllerHibernated || len(snapshot.Turns) != 1 {
		t.Fatalf("stopped reviewer snapshot = %q with %d turns, %v", snapshot.Controller, len(snapshot.Turns), err)
	}
	// The review engine sends while holding the lock a wake needs.
	if _, err := h.svc.SendForOwner(ctx, idleReviewOwner, ports.ChatUserMessage{Text: "review", Origin: domain.MessageOriginDaemon}); !errors.Is(err, chatsvc.ErrNoController) || wakes != 0 {
		t.Fatalf("daemon send = %v after %d wakes, want ErrNoController", err, wakes)
	}
	sendToIdleReviewer(t, h, resumed, true)
	if wakes != 1 || len(resumed.sentTexts()) != 1 {
		t.Fatalf("user message: wakes=%d sent=%v", wakes, resumed.sentTexts())
	}
}

// midSendStore runs midSend while a send is between picking its controller and
// handing it the message.
type midSendStore struct {
	*store.Store
	midSend func()
}

func (s *midSendStore) ConversationMessageByClientID(ctx context.Context, conversationID, clientMessageID string) (domain.ConversationMessage, bool, error) {
	if hook := s.midSend; hook != nil {
		s.midSend = nil
		hook()
	}
	return s.Store.ConversationMessageByClientID(ctx, conversationID, clientMessageID)
}

func TestUserMessageHoldsOffTheIdleStop(t *testing.T) {
	ctx := context.Background()
	sending := &midSendStore{}
	h, reviewer, _ := idleReviewHarness(t, func(opts *chatsvc.Options) {
		sending.Store = opts.Store.(*store.Store)
		opts.Store = sending
	})
	h.svc.SetReviewWakeCallback(func(context.Context, string) error { return nil })
	conversation, err := h.st.ConversationForReview(ctx, idleReviewID)
	if err != nil {
		t.Fatal(err)
	}
	h.advance(time.Hour)
	sending.midSend = func() {
		if stopped, err := h.svc.StopIdleReview(ctx, idleReviewID, time.Minute); err != nil || stopped {
			t.Errorf("idle stop during a send = %v, %v", stopped, err)
		}
	}
	if _, err := h.svc.SendForOwner(ctx, idleReviewOwner, ports.ChatUserMessage{
		Text: "about this", ClientMessageID: "about-this", Origin: domain.MessageOriginHuman,
		Excerpts: []ports.ChatExcerptReference{{ConversationID: conversation.ID, MessageID: "answer", Text: "x",
			Snapshot: &domain.ChatExcerptSnapshot{Version: 1, CaptureMode: "exact", RawText: "x"}}},
	}); err != nil {
		t.Fatalf("send during an idle stop: %v", err)
	}
	if sending.midSend != nil || reviewer.calls.Load() != 0 {
		t.Fatalf("reviewer stops = %d, want the send to hold it off", reviewer.calls.Load())
	}
}

func TestFailedIdleStopIsFinishedLater(t *testing.T) {
	for _, next := range []string{"idle sweep", "user message"} {
		t.Run(next, func(t *testing.T) {
			ctx := context.Background()
			hostErr := errors.New("host did not answer")
			var h *harness
			var reviewer, resumed *hibernationConversation
			h, reviewer, resumed = idleReviewHarness(t, func(opts *chatsvc.Options) {
				opts.StopProviderHost = func(_ context.Context, id domain.SessionID) error {
					if id != "review-"+idleReviewID {
						t.Errorf("stopped host %q", id)
					}
					if hostErr != nil {
						return hostErr
					}
					return reviewer.Close()
				}
			})
			h.svc.SetReviewWakeCallback(func(context.Context, string) error {
				if !h.svc.HasLiveControllerForOwner(idleReviewOwner) {
					startIdleReviewer(t, h, reviewer.ProviderConversationID())
				}
				return nil
			})
			h.advance(time.Hour)
			reviewer.shutdownErr = errors.New("provider did not stop")
			if stopped, err := h.svc.StopIdleReview(ctx, idleReviewID, time.Minute); stopped || !errors.Is(err, hostErr) {
				t.Fatalf("failed stop = %v, %v", stopped, err)
			}
			hostErr = nil
			if next == "idle sweep" {
				stopIdleReview(t, h)
			} else {
				sendToIdleReviewer(t, h, resumed, true)
				if len(resumed.sentTexts()) != 1 {
					t.Fatalf("resumed reviewer got %v", resumed.sentTexts())
				}
			}
			if live := h.svc.HasLiveControllerForOwner(idleReviewOwner); live != (next == "user message") {
				t.Fatalf("reviewer live = %v", live)
			}
		})
	}
}

func TestCrashedReviewReadsAsStoppedUntilItResumes(t *testing.T) {
	ctx := context.Background()
	h, reviewer, resumed := idleReviewHarness(t)
	h.svc.SetReviewWakeCallback(func(context.Context, string) error { return nil })
	wantState := func(want ports.ChatControllerState) {
		t.Helper()
		snapshot, err := h.svc.SnapshotForReview(ctx, idleReviewID)
		if err != nil || snapshot.Controller != want {
			t.Fatalf("reviewer snapshot = %q, %v; want %q", snapshot.Controller, err, want)
		}
	}
	controller, err := h.svc.ControllerForOwner(idleReviewOwner)
	if err != nil {
		t.Fatal(err)
	}
	if err := reviewer.Close(); err != nil {
		t.Fatal(err)
	}
	controller.Wait()
	for deadline := time.Now().Add(5 * time.Second); ; time.Sleep(time.Millisecond) {
		if _, err := h.svc.ControllerForOwner(idleReviewOwner); errors.Is(err, chatsvc.ErrNoController) {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("crashed controller was not removed")
		}
	}
	wantState(ports.ChatControllerStopped)

	startIdleReviewer(t, h, reviewer.ProviderConversationID())
	h.advance(time.Hour)
	stopIdleReview(t, h)
	if resumed.calls.Load() != 1 {
		t.Fatalf("resumed reviewer stops = %d, want 1", resumed.calls.Load())
	}
	wantState(ports.ChatControllerHibernated)
}

func TestFailedReviewReadsAsStopped(t *testing.T) {
	ctx := context.Background()
	h, _, _ := idleReviewHarness(t)
	h.svc.SetReviewWakeCallback(func(context.Context, string) error { return nil })
	h.advance(time.Hour)
	stopIdleReview(t, h)
	if _, err := h.st.RecordReviewChatControllerError(ctx, idleReviewID, "login expired", h.now()); err != nil {
		t.Fatal(err)
	}
	snapshot, err := h.svc.SnapshotForReview(ctx, idleReviewID)
	if err != nil || snapshot.Controller != ports.ChatControllerStopped {
		t.Fatalf("failed reviewer snapshot = %q, %v", snapshot.Controller, err)
	}
}

func TestHibernatingWorkerStopsItsIdleReviewer(t *testing.T) {
	for name, running := range map[string]bool{"idle reviewer": false, "working reviewer": true} {
		t.Run(name, func(t *testing.T) {
			ctx := context.Background()
			h, reviewer, _ := idleReviewHarness(t)
			if running {
				sendToIdleReviewer(t, h, reviewer, false)
			}
			h.advance(time.Hour)
			var hibernated []domain.SessionID
			h.svc.SetHibernatedCallback(func(ctx context.Context, id domain.SessionID) {
				hibernated = append(hibernated, id)
				if _, err := h.svc.StopIdleReview(ctx, idleReviewID, chatsvc.IdleReviewGrace); err != nil {
					t.Error(err)
				}
			})
			if stopped, err := h.svc.HibernateChat(ctx, testSession); err != nil || !stopped {
				t.Fatalf("hibernate worker = %v, %v", stopped, err)
			}
			if len(hibernated) != 1 || hibernated[0] != testSession {
				t.Fatalf("hibernated callbacks = %v", hibernated)
			}
			if live := h.svc.HasLiveControllerForOwner(idleReviewOwner); live != running {
				t.Fatalf("reviewer live = %v, want %v", live, running)
			}
		})
	}
}
