package chat_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	chatsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/chat"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/store"
)

// Steering scenarios.
//
// The promise under test is not "the provider was called". It is that guidance goes
// to the turn the user is actually watching, that it shows up on the timeline so
// they can see it landed, and that every refusal is a typed answer rather than a
// failure — because the moment someone steers is the moment a turn is ending
// underneath them.

/* ---- a provider double that can be steered ----------------------------- */

type steerCall struct {
	turnID string
	msg    ports.ChatUserMessage
}

type steerRecorder struct {
	*fakeConversation

	mu     sync.Mutex
	calls  []steerCall
	err    error
	landed string
	taken  bool
	// onSteer runs while the agent takes the text, before the call returns.
	onSteer func()
	// onWithdraw runs when a stop aimed at a turn begins, before it reaches the provider.
	onWithdraw   func()
	interruptErr error
}

func (s *steerRecorder) WithdrawPendingSteersFor(string) func() {
	if s.onWithdraw != nil {
		s.onWithdraw()
	}
	return nil
}

func (s *steerRecorder) Interrupt(ctx context.Context, id string) error {
	s.mu.Lock()
	err := s.interruptErr
	s.interruptErr = nil
	s.mu.Unlock()
	if err != nil {
		return err
	}
	return s.fakeConversation.Interrupt(ctx, id)
}

type cancelAfterSteerRecorder struct {
	*steerRecorder
	cancel context.CancelFunc
}

func (s *cancelAfterSteerRecorder) Steer(
	ctx context.Context,
	providerTurnID string,
	msg ports.ChatUserMessage,
) (ports.ChatTurnRef, error) {
	ref, err := s.steerRecorder.Steer(ctx, providerTurnID, msg)
	s.cancel()
	return ref, err
}

func newSteerRecorder() *steerRecorder {
	conv := newFakeConversation()
	caps := productionCaps()
	caps[ports.ChatCapabilitySteer] = true
	conv.setCapabilities(caps)
	return &steerRecorder{fakeConversation: conv}
}

func (s *steerRecorder) Steer(
	_ context.Context,
	providerTurnID string,
	msg ports.ChatUserMessage,
) (ports.ChatTurnRef, error) {
	if s.onSteer != nil {
		s.onSteer()
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.calls = append(s.calls, steerCall{turnID: providerTurnID, msg: msg})
	if s.err != nil {
		return ports.ChatTurnRef{}, s.err
	}
	landed := s.landed
	if landed == "" {
		landed = providerTurnID
	}
	return ports.ChatTurnRef{ProviderTurnID: landed, Taken: s.taken}, nil
}

func (s *steerRecorder) steers() []steerCall {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]steerCall(nil), s.calls...)
}

func (s *steerRecorder) failWith(err error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.err = err
}

// steerHarness starts a session whose provider can be steered, and puts a turn in
// flight — the only state steering is meaningful in.
func steerHarness(t *testing.T) (*harness, *steerRecorder) {
	t.Helper()
	return steerHarnessWithStore(t, func(st *store.Store) chatsvc.Store { return st })
}

func steerHarnessWithStore(
	t *testing.T,
	wrapStore func(*store.Store) chatsvc.Store,
) (*harness, *steerRecorder) {
	t.Helper()
	provider := newSteerRecorder()
	h := newHarnessWithConversationAndStore(t, provider, wrapStore)

	if _, err := h.svc.Send(context.Background(), testSession, ports.ChatUserMessage{
		Text:            "do the long thing",
		ClientMessageID: "turn-1",
		Origin:          domain.MessageOriginHuman,
	}); err != nil {
		t.Fatalf("Send: %v", err)
	}
	// The provider's own acknowledgement. Steering is refused for a turn the provider
	// has not announced, so nothing can be steered before this arrives.
	provider.emit(ports.ChatEvent{
		Kind: ports.ChatEventTurnStarted, ProviderTurnID: "provider-turn-1",
	})
	return h, provider
}

func restartSteerService(
	t *testing.T,
	h *harness,
	provider *steerRecorder,
) *chatsvc.Service {
	t.Helper()
	if err := h.svc.Stop(context.Background(), testSession); err != nil {
		t.Fatalf("stop original service: %v", err)
	}
	var (
		idMu sync.Mutex
		id   int
	)
	svc := chatsvc.New(chatsvc.Options{
		Store: h.st, Sessions: h.st,
		Drivers: fakeRegistry{driver: fakeDriver{conv: provider}},
		Log:     slog.New(slog.DiscardHandler),
		NewID: func() string {
			idMu.Lock()
			defer idMu.Unlock()
			id++
			return fmt.Sprintf("restart-steer-%d", id)
		},
		Now: h.now,
	})
	if _, err := svc.Start(context.Background(), chatsvc.StartConfig{
		SessionID: testSession, ProjectID: testProject, Harness: domain.HarnessCodex,
		WorkspacePath: t.TempDir(), ProviderConversationID: "thread-1",
	}); err != nil {
		t.Fatalf("restart service: %v", err)
	}
	t.Cleanup(func() { _ = svc.Stop(context.Background(), testSession) })
	return svc
}

type failSteerCompletionStore struct {
	chatsvc.Store
}

func (s *failSteerCompletionStore) CompleteSteerDelivery(
	context.Context,
	string,
	string,
	string,
	domain.ConversationActivity,
	time.Time,
) error {
	return errors.New("injected steer completion failure")
}

// steerMarkers reads the steer entries out of a timeline the way a renderer must: by
// the discriminator in the detail payload. `system` is a general bucket, so the
// activity kind alone does not identify one.
func steerMarkers(s store.ConversationSnapshot) []struct {
	activity domain.ConversationActivity
	detail   struct {
		Event           string `json:"event"`
		Text            string `json:"text"`
		Origin          string `json:"origin"`
		ClientMessageID string `json:"clientMessageId"`
	}
} {
	type marker = struct {
		activity domain.ConversationActivity
		detail   struct {
			Event           string `json:"event"`
			Text            string `json:"text"`
			Origin          string `json:"origin"`
			ClientMessageID string `json:"clientMessageId"`
		}
	}
	var found []marker
	for _, a := range s.Activities {
		if a.Kind != domain.ActivityKindSystem || len(a.Detail) == 0 {
			continue
		}
		var m marker
		if err := json.Unmarshal(a.Detail, &m.detail); err != nil {
			continue
		}
		if m.detail.Event != "steer" {
			continue
		}
		m.activity = a
		found = append(found, m)
	}
	return found
}

/* ---- tests ------------------------------------------------------------- */

// The whole feature: guidance reaches the running turn and the timeline says so.
func TestSteerReachesTheRunningTurnAndLandsOnTheTimeline(t *testing.T) {
	h, provider := steerHarness(t)
	ctx := context.Background()

	result, err := h.svc.Steer(ctx, testSession, ports.ChatUserMessage{
		Text:            "actually, just summarize what you have",
		ClientMessageID: "steer-1",
		Origin:          domain.MessageOriginHuman,
	})
	if err != nil {
		t.Fatalf("Steer: %v", err)
	}
	if result.ProviderTurnID != "provider-turn-1" {
		t.Errorf("steered turn = %q, want provider-turn-1", result.ProviderTurnID)
	}
	if result.ActivityID == "" {
		t.Error("no activity id reported; a client cannot reconcile its own bubble")
	}

	calls := provider.steers()
	if len(calls) != 1 {
		t.Fatalf("provider saw %d steers, want 1", len(calls))
	}
	// The turn is named as a precondition rather than left to the provider to guess,
	// which is what stops a correction landing on work the user was not watching.
	if calls[0].turnID != "provider-turn-1" {
		t.Errorf("steered turn id = %q, want provider-turn-1", calls[0].turnID)
	}
	if calls[0].msg.Text != "actually, just summarize what you have" {
		t.Errorf("steer text = %q", calls[0].msg.Text)
	}
	if calls[0].msg.ClientMessageID != "steer-1" {
		t.Errorf("idempotency handle = %q, want steer-1", calls[0].msg.ClientMessageID)
	}

	snapshot := h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		return len(steerMarkers(s)) == 1
	})
	markers := steerMarkers(snapshot)
	if markers[0].detail.Text != "actually, just summarize what you have" {
		t.Errorf("recorded text = %q", markers[0].detail.Text)
	}
	if markers[0].detail.Origin != string(domain.MessageOriginHuman) {
		t.Errorf("recorded origin = %q, want human", markers[0].detail.Origin)
	}
	if markers[0].detail.ClientMessageID != "steer-1" {
		t.Errorf("recorded client message id = %q", markers[0].detail.ClientMessageID)
	}
	if markers[0].activity.Summary == "" {
		t.Error("the row has no summary; a collapsed timeline would show an empty entry")
	}

	// Bound to the turn it steered, not floating: an unattached row would leave the
	// guidance rendering outside the conversation it changed.
	var running string
	for _, turn := range snapshot.Turns {
		if turn.ProviderTurnID == "provider-turn-1" {
			running = turn.ID
		}
	}
	if running == "" {
		t.Fatalf("no turn row for provider-turn-1:\n%+v", snapshot.Turns)
	}
	if markers[0].activity.TurnID != running {
		t.Errorf("steer recorded on turn %q, want the running turn %q",
			markers[0].activity.TurnID, running)
	}

	// And it must not have opened a turn of its own. A second turn row would be
	// dispatched by the drain loop later, sending the correction twice.
	if len(snapshot.Turns) != 1 {
		t.Errorf("steering produced %d turns, want 1:\n%+v", len(snapshot.Turns), snapshot.Turns)
	}
}

func TestSteerOrSendSteersAndRecoversOneAtomicOutcome(t *testing.T) {
	h, provider := steerHarness(t)
	msg := ports.ChatUserMessage{
		Text: "correct the active work", ClientMessageID: "atomic-steer-1",
		Origin: domain.MessageOriginHuman,
	}

	first, err := h.svc.SteerOrSend(context.Background(), testSession, msg, false)
	if err != nil {
		t.Fatalf("SteerOrSend: %v", err)
	}
	if !first.Steered || first.Steer.ProviderTurnID != "provider-turn-1" {
		t.Fatalf("result = %+v, want steered active turn", first)
	}
	recovered, err := h.svc.SteerOrSend(context.Background(), testSession,
		ports.ChatUserMessage{ClientMessageID: msg.ClientMessageID}, true)
	if err != nil {
		t.Fatalf("recover SteerOrSend: %v", err)
	}
	if !recovered.Steered || !recovered.Duplicate || !recovered.Steer.Replayed || withoutReplay(recovered.Steer) != first.Steer {
		t.Fatalf("recovered = %+v, want %+v", recovered, first)
	}
	if calls := provider.steers(); len(calls) != 1 {
		t.Fatalf("provider received %d steers, want one", len(calls))
	}
}

func TestSteerOrSendSendsWhenIdleAndRecoversWithoutRedispatch(t *testing.T) {
	provider := newSteerRecorder()
	h := newHarnessWithConversation(t, provider)
	msg := ports.ChatUserMessage{
		Text: "start the next work", ClientMessageID: "atomic-send-1",
		Origin: domain.MessageOriginHuman,
	}

	first, err := h.svc.SteerOrSend(context.Background(), testSession, msg, false)
	if err != nil {
		t.Fatalf("SteerOrSend: %v", err)
	}
	if first.Steered || first.Turn.ID == "" || first.Turn.State != domain.TurnStateRunning {
		t.Fatalf("result = %+v, want running normal turn", first)
	}
	recovered, err := h.svc.SteerOrSend(context.Background(), testSession,
		ports.ChatUserMessage{ClientMessageID: msg.ClientMessageID}, true)
	if err != nil {
		t.Fatalf("recover SteerOrSend: %v", err)
	}
	if recovered.Steered || !recovered.Duplicate || recovered.Turn.ID != first.Turn.ID {
		t.Fatalf("recovered = %+v, want sent turn %s", recovered, first.Turn.ID)
	}
	for _, changed := range []ports.ChatUserMessage{
		{Text: "different work", ClientMessageID: msg.ClientMessageID, Origin: msg.Origin},
		{Text: msg.Text, ClientMessageID: msg.ClientMessageID, Origin: msg.Origin,
			Content: []ports.ChatContent{{Type: "image", Data: "aGVsbG8=", MIMEType: "image/png"}}},
		{Text: msg.Text, ClientMessageID: msg.ClientMessageID, Origin: msg.Origin, AuthoredByUser: true},
		{Text: msg.Text, ClientMessageID: msg.ClientMessageID, Origin: msg.Origin,
			Settings: ports.ChatTurnSettings{Model: "different-model"}},
	} {
		if _, err := h.svc.SteerOrSend(context.Background(), testSession, changed, false); !errors.Is(err, domain.ErrClientMessageConflict) {
			t.Fatalf("changed retry error = %v, want client message conflict", err)
		}
	}
	if calls := provider.sendCallCount(); calls != 1 {
		t.Fatalf("provider received %d sends, want one", calls)
	}
	if calls := provider.steers(); len(calls) != 0 {
		t.Fatalf("provider received %d steers, want none", len(calls))
	}
}

func TestSteerOrSendFallsBackWithoutLeavingAQueuedTurn(t *testing.T) {
	h, provider := steerHarness(t)
	provider.failWith(ports.ErrChatNoSteerableTurn)
	msg := ports.ChatUserMessage{
		Text: "continue as the next turn", ClientMessageID: "atomic-race-1",
		Origin: domain.MessageOriginHuman,
	}

	result, err := h.svc.SteerOrSend(context.Background(), testSession, msg, false)
	if err != nil {
		t.Fatalf("SteerOrSend: %v", err)
	}
	if result.Steered || result.Turn.ID == "" || result.Turn.State != domain.TurnStateRunning {
		t.Fatalf("result = %+v, want definitive running fallback", result)
	}
	recovered, err := h.svc.SteerOrSend(context.Background(), testSession,
		ports.ChatUserMessage{ClientMessageID: msg.ClientMessageID}, true)
	if err != nil {
		t.Fatalf("recover SteerOrSend: %v", err)
	}
	if recovered.Steered || recovered.Turn.ID != result.Turn.ID || !recovered.Duplicate {
		t.Fatalf("recovered = %+v, want sent turn %s", recovered, result.Turn.ID)
	}
	if calls := provider.sendCallCount(); calls != 2 {
		t.Fatalf("provider send calls = %d, want initial turn plus one fallback", calls)
	}
}

// A retry with the same handle is the same guidance, not a second piece of it.
func TestSteerIsIdempotentOnTheClientHandle(t *testing.T) {
	h, provider := steerHarness(t)
	ctx := context.Background()

	msg := ports.ChatUserMessage{Text: "narrow the search", ClientMessageID: "steer-retry"}
	first, err := h.svc.Steer(ctx, testSession, msg)
	if err != nil {
		t.Fatalf("first Steer: %v", err)
	}
	replayed, err := h.svc.Steer(ctx, testSession, msg)
	if err != nil {
		t.Fatalf("retried Steer: %v", err)
	}
	// Usage counting relies on the flag: only the accepted original is new.
	if first.Replayed || !replayed.Replayed {
		t.Fatalf("Replayed = %v then %v, want false then true", first.Replayed, replayed.Replayed)
	}
	replayed.Replayed = false
	if replayed != first {
		t.Fatalf("replayed result = %+v, want original %+v", replayed, first)
	}
	if calls := provider.steers(); len(calls) != 1 {
		t.Fatalf("provider received %d steer attempts, want one", len(calls))
	}

	snapshot := h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		return len(steerMarkers(s)) >= 1
	})
	if got := len(steerMarkers(snapshot)); got != 1 {
		t.Errorf("a retried steer produced %d timeline entries, want 1", got)
	}
}

func TestAcceptedSteerReplaysAfterControllerRestartWithoutProviderRedispatch(t *testing.T) {
	h, provider := steerHarness(t)
	msg := ports.ChatUserMessage{Text: "narrow the search", ClientMessageID: "steer-restart"}

	first, err := h.svc.Steer(context.Background(), testSession, msg)
	if err != nil {
		t.Fatalf("first Steer: %v", err)
	}
	if calls := provider.steers(); len(calls) != 1 {
		t.Fatalf("original provider received %d steer attempts, want one", len(calls))
	}

	restartedProvider := newSteerRecorder()
	restarted := restartSteerService(t, h, restartedProvider)
	replayed, err := restarted.Steer(context.Background(), testSession, msg)
	if err != nil {
		t.Fatalf("Steer after restart: %v", err)
	}
	// A retry after a daemon restart is still the original steer.
	if !replayed.Replayed || withoutReplay(replayed) != first {
		t.Fatalf("replayed result = %+v, want original %+v", replayed, first)
	}
	if calls := restartedProvider.steers(); len(calls) != 0 {
		t.Fatalf("restarted provider received %d steer attempts, want none", len(calls))
	}
}

func TestReservedSteerStaysUncertainAcrossRetryAndRestart(t *testing.T) {
	var flaky *failSteerCompletionStore
	h, provider := steerHarnessWithStore(t, func(st *store.Store) chatsvc.Store {
		flaky = &failSteerCompletionStore{Store: st}
		return flaky
	})
	msg := ports.ChatUserMessage{Text: "narrow the search", ClientMessageID: "steer-unknown"}

	_, err := h.svc.Steer(context.Background(), testSession, msg)
	if !errors.Is(err, chatsvc.ErrSteerDeliveryUncertain) {
		t.Fatalf("first Steer error = %v, want ErrSteerDeliveryUncertain", err)
	}
	_, err = h.svc.Steer(context.Background(), testSession, msg)
	if !errors.Is(err, chatsvc.ErrSteerDeliveryUncertain) {
		t.Fatalf("same-process retry error = %v, want ErrSteerDeliveryUncertain", err)
	}
	if calls := provider.steers(); len(calls) != 1 {
		t.Fatalf("provider received %d steer attempts after retry, want one", len(calls))
	}

	restartedProvider := newSteerRecorder()
	restarted := restartSteerService(t, h, restartedProvider)
	_, err = restarted.Steer(context.Background(), testSession, msg)
	if !errors.Is(err, chatsvc.ErrSteerDeliveryUncertain) {
		t.Fatalf("restart retry error = %v, want ErrSteerDeliveryUncertain", err)
	}
	if calls := restartedProvider.steers(); len(calls) != 0 {
		t.Fatalf("restarted provider received %d steer attempts, want none", len(calls))
	}
}

func TestSteerClientHandleCannotBeReusedForDifferentGuidance(t *testing.T) {
	h, provider := steerHarness(t)
	if _, err := h.svc.Steer(context.Background(), testSession, ports.ChatUserMessage{
		Text: "narrow the search", ClientMessageID: "steer-collision",
	}); err != nil {
		t.Fatalf("first Steer: %v", err)
	}
	_, err := h.svc.Steer(context.Background(), testSession, ports.ChatUserMessage{
		Text: "search everything", ClientMessageID: "steer-collision",
	})
	if !errors.Is(err, chatsvc.ErrSteerIdempotencyConflict) {
		t.Fatalf("changed retry error = %v, want ErrSteerIdempotencyConflict", err)
	}
	if calls := provider.steers(); len(calls) != 1 {
		t.Fatalf("provider received %d steer attempts, want one", len(calls))
	}
}

// A handoff refusal belongs to the original delivery handle. If the 409 response
// is lost, retrying after the source controller reopens or a new controller starts
// must replay that refusal rather than steering whichever turn happens to be live.
func TestSteerDuringInterfaceTransitionDurablyReplaysWithoutProviderDispatch(t *testing.T) {
	h, provider := steerHarness(t)
	msg := ports.ChatUserMessage{
		Text: "guidance typed during the switch", ClientMessageID: "steer-handoff",
		Origin: domain.MessageOriginHuman,
	}
	if err := h.ctrl.ArmHandoff(
		context.Background(), domain.SessionInterfaceTransitionDrain); err != nil {
		t.Fatalf("ArmHandoff: %v", err)
	}

	_, err := h.svc.Steer(context.Background(), testSession, msg)
	if !errors.Is(err, chatsvc.ErrControllerHandoff) {
		t.Fatalf("Steer during handoff error = %v, want ErrControllerHandoff", err)
	}
	if calls := provider.steers(); len(calls) != 0 {
		t.Fatalf("provider received %d steers during handoff, want none", len(calls))
	}

	// Model a lost 409: the caller did not observe it and retries only after the
	// transition was abandoned. The durable result still wins over current state.
	h.svc.AbortChatHandoff(testSession)
	_, err = h.svc.Steer(context.Background(), testSession, msg)
	if !errors.Is(err, chatsvc.ErrControllerHandoff) {
		t.Fatalf("same-controller replay error = %v, want durable ErrControllerHandoff", err)
	}
	if calls := provider.steers(); len(calls) != 0 {
		t.Fatalf("provider received %d steers after handoff reopened, want none", len(calls))
	}

	restartedProvider := newSteerRecorder()
	restarted := restartSteerService(t, h, restartedProvider)
	_, err = restarted.Steer(context.Background(), testSession, msg)
	if !errors.Is(err, chatsvc.ErrControllerHandoff) {
		t.Fatalf("new-controller replay error = %v, want durable ErrControllerHandoff", err)
	}
	if calls := restartedProvider.steers(); len(calls) != 0 {
		t.Fatalf("new provider received %d steers for prior handoff refusal, want none", len(calls))
	}
}

// Nothing in flight is an ordinary outcome — the turn finished while the user was
// typing — and the provider must not be asked.
func TestSteerWithNothingInFlightIsTypedAndNeverReachesTheProvider(t *testing.T) {
	provider := newSteerRecorder()
	h := newHarnessWithConversation(t, provider)
	msg := ports.ChatUserMessage{Text: "too late", ClientMessageID: "steer-no-active"}

	_, err := h.svc.Steer(context.Background(), testSession, msg)
	if !errors.Is(err, chatsvc.ErrNoActiveTurn) {
		t.Fatalf("err = %v, want ErrNoActiveTurn", err)
	}
	if len(provider.steers()) != 0 {
		t.Error("asked the provider to steer with no turn in flight")
	}

	// Even if a different turn starts before recovery, the original handle owns the
	// durable refusal. A lost 409 must not turn into guidance for later work.
	if _, err := h.svc.Send(context.Background(), testSession, ports.ChatUserMessage{
		Text: "later work", ClientMessageID: "later-turn",
	}); err != nil {
		t.Fatalf("start later turn: %v", err)
	}
	provider.emit(ports.ChatEvent{
		Kind: ports.ChatEventTurnStarted, ProviderTurnID: "provider-turn-1",
	})
	_, err = h.svc.Steer(context.Background(), testSession, msg)
	if !errors.Is(err, chatsvc.ErrNoActiveTurn) {
		t.Fatalf("retry after later turn error = %v, want durable ErrNoActiveTurn", err)
	}
	if len(provider.steers()) != 0 {
		t.Error("a recovered refusal was delivered into a later turn")
	}
}

func TestSteerOrSendIdleCrossSessionUsesAutomationOrigin(t *testing.T) {
	provider := newSteerRecorder()
	h := newHarnessWithConversation(t, provider)

	_, err := h.svc.SteerOrSend(context.Background(), testSession, ports.ChatUserMessage{
		Text:              "[from worker-1] use the simpler approach",
		ClientMessageID:   "idle-cross-session-steer",
		Origin:            domain.MessageOriginHuman,
		SenderSessionID:   "worker-1",
		SenderProjectID:   "project-1",
		SenderDisplayName: "Backend worker",
	}, false)
	if err != nil {
		t.Fatalf("SteerOrSend: %v", err)
	}

	snapshot, err := h.st.LoadConversationSnapshot(context.Background(), h.ctrl.ConversationID())
	if err != nil {
		t.Fatalf("load snapshot: %v", err)
	}
	if len(snapshot.Messages) == 0 {
		t.Fatal("idle steer did not persist a message")
	}
	message := snapshot.Messages[len(snapshot.Messages)-1]
	if message.Origin != domain.MessageOriginAutomation {
		t.Fatalf("idle cross-session steer origin = %q, want automation", message.Origin)
	}
	if message.SenderSessionID != "worker-1" || message.SenderProjectID != "project-1" || message.SenderDisplayName != "Backend worker" {
		t.Fatalf("idle cross-session sender metadata = (%q, %q, %q)", message.SenderSessionID, message.SenderProjectID, message.SenderDisplayName)
	}
}

// The provider is the authority on whether its turn is still steerable, and losing
// that race must read as "nothing to steer", not as a failure.
func TestSteerRaceLostToTheProviderIsReportedAsNoActiveTurn(t *testing.T) {
	h, provider := steerHarness(t)
	provider.failWith(ports.ErrChatNoSteerableTurn)
	msg := ports.ChatUserMessage{Text: "guidance", ClientMessageID: "steer-refused"}

	_, err := h.svc.Steer(context.Background(), testSession, msg)
	if !errors.Is(err, chatsvc.ErrNoActiveTurn) {
		t.Fatalf("err = %v, want ErrNoActiveTurn", err)
	}
	_, err = h.svc.Steer(context.Background(), testSession, msg)
	if !errors.Is(err, chatsvc.ErrNoActiveTurn) {
		t.Fatalf("retried err = %v, want ErrNoActiveTurn", err)
	}
	if calls := provider.steers(); len(calls) != 1 {
		t.Fatalf("provider received %d refused steer attempts, want one", len(calls))
	}

	// Nothing recorded: a timeline claiming guidance the agent never received would
	// have the user waiting for an answer to something it never heard.
	snapshot, loadErr := h.st.LoadConversationSnapshot(context.Background(), h.ctrl.ConversationID())
	if loadErr != nil {
		t.Fatalf("load snapshot: %v", loadErr)
	}
	if got := len(steerMarkers(snapshot)); got != 0 {
		t.Errorf("recorded %d steers for a refused one", got)
	}

	restartedProvider := newSteerRecorder()
	restarted := restartSteerService(t, h, restartedProvider)
	_, err = restarted.Steer(context.Background(), testSession, msg)
	if !errors.Is(err, chatsvc.ErrNoActiveTurn) {
		t.Fatalf("restart retry error = %v, want ErrNoActiveTurn", err)
	}
	if calls := restartedProvider.steers(); len(calls) != 0 {
		t.Fatalf("restarted provider received %d refused steer attempts, want none", len(calls))
	}
}

// A turn that is running but cannot take guidance (a compaction, a review) is a
// different answer: retryable once it ends, so it keeps its own sentinel.
func TestSteerOfAnUnsteerableTurnKeepsItsOwnOutcome(t *testing.T) {
	h, provider := steerHarness(t)
	provider.failWith(ports.ErrChatTurnNotSteerable)

	_, err := h.svc.Steer(context.Background(), testSession,
		ports.ChatUserMessage{Text: "guidance"})
	if !errors.Is(err, chatsvc.ErrTurnNotSteerable) {
		t.Fatalf("err = %v, want ErrTurnNotSteerable", err)
	}
	if errors.Is(err, chatsvc.ErrNoActiveTurn) {
		t.Error("an unsteerable running turn was reported as no turn at all")
	}
}

// A definitive provider refusal (for example ACP JSON-RPC method-not-found for
// an optional steering extension) must settle the reserved delivery handle. Retry
// and recover-only must replay that refusal without another provider call.
func TestSteerProviderRefusalSettlesAndRecoversWithoutRedispatch(t *testing.T) {
	h, provider := steerHarness(t)
	provider.failWith(refusedError{msg: `"Method not found": _session/steering`})
	msg := ports.ChatUserMessage{Text: "guidance", ClientMessageID: "steer-refused-provider"}

	_, err := h.svc.Steer(context.Background(), testSession, msg)
	if !errors.Is(err, chatsvc.ErrProviderRefused) {
		t.Fatalf("err = %v, want ErrProviderRefused", err)
	}
	_, err = h.svc.Steer(context.Background(), testSession, msg)
	if !errors.Is(err, chatsvc.ErrProviderRefused) {
		t.Fatalf("retried err = %v, want ErrProviderRefused", err)
	}
	if calls := provider.steers(); len(calls) != 1 {
		t.Fatalf("provider received %d refused steer attempts, want one", len(calls))
	}

	recovered, recoverErr := h.svc.RecoverSteer(context.Background(), testSession, msg.ClientMessageID)
	if !errors.Is(recoverErr, chatsvc.ErrProviderRefused) {
		t.Fatalf("RecoverSteer error = %v, want ErrProviderRefused", recoverErr)
	}
	if recovered != (chatsvc.SteerResult{}) {
		t.Fatalf("RecoverSteer result = %+v, want empty settled refusal", recovered)
	}
	if calls := provider.steers(); len(calls) != 1 {
		t.Fatalf("provider received %d attempts after recover, want one", len(calls))
	}

	restartedProvider := newSteerRecorder()
	restarted := restartSteerService(t, h, restartedProvider)
	_, err = restarted.Steer(context.Background(), testSession, msg)
	if !errors.Is(err, chatsvc.ErrProviderRefused) {
		t.Fatalf("restart retry error = %v, want ErrProviderRefused", err)
	}
	if calls := restartedProvider.steers(); len(calls) != 0 {
		t.Fatalf("restarted provider received %d refused steer attempts, want none", len(calls))
	}
}

// Ambiguous transport failures must leave the reserved handle uncertain so AO
// neither claims delivery nor automatically resends guidance that may already
// have reached the provider.
func TestSteerTransportFailureStaysUncertain(t *testing.T) {
	h, provider := steerHarness(t)
	transportErr := errors.New("connection reset while waiting for steer reply")
	provider.failWith(transportErr)
	msg := ports.ChatUserMessage{Text: "guidance", ClientMessageID: "steer-transport"}

	_, err := h.svc.Steer(context.Background(), testSession, msg)
	if !errors.Is(err, chatsvc.ErrSteerDeliveryUncertain) {
		t.Fatalf("err = %v, want ErrSteerDeliveryUncertain", err)
	}
	if !errors.Is(err, transportErr) {
		t.Fatalf("err = %v, want transport cause preserved", err)
	}
	_, err = h.svc.Steer(context.Background(), testSession, msg)
	if !errors.Is(err, chatsvc.ErrSteerDeliveryUncertain) {
		t.Fatalf("retried err = %v, want ErrSteerDeliveryUncertain", err)
	}
	if calls := provider.steers(); len(calls) != 1 {
		t.Fatalf("provider received %d steer attempts after retry, want one", len(calls))
	}

	_, recoverErr := h.svc.RecoverSteer(context.Background(), testSession, msg.ClientMessageID)
	if !errors.Is(recoverErr, chatsvc.ErrSteerDeliveryUncertain) {
		t.Fatalf("RecoverSteer error = %v, want ErrSteerDeliveryUncertain", recoverErr)
	}
	if calls := provider.steers(); len(calls) != 1 {
		t.Fatalf("provider received %d attempts after recover, want one", len(calls))
	}
}

// A provider with no steering at all: a permanent answer, so a client hides the
// control instead of retrying.
func TestSteerIsRefusedWhenTheDriverCannotDoIt(t *testing.T) {
	h := newHarness(t)
	ctx := context.Background()
	msg := ports.ChatUserMessage{Text: "guidance", ClientMessageID: "steer-unsupported"}

	if _, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
		Text: "do the long thing", ClientMessageID: "turn-1",
	}); err != nil {
		t.Fatalf("Send: %v", err)
	}
	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: "provider-turn-1"})

	_, err := h.svc.Steer(ctx, testSession, msg)
	if !errors.Is(err, chatsvc.ErrSteerUnsupported) {
		t.Fatalf("err = %v, want ErrSteerUnsupported", err)
	}

	restartedProvider := newSteerRecorder()
	restarted := restartSteerService(t, h, restartedProvider)
	_, err = restarted.Steer(ctx, testSession, msg)
	if !errors.Is(err, chatsvc.ErrSteerUnsupported) {
		t.Fatalf("restart retry error = %v, want durable ErrSteerUnsupported", err)
	}
	if calls := restartedProvider.steers(); len(calls) != 0 {
		t.Fatalf("restarted capable provider received %d attempts for a prior refusal, want none", len(calls))
	}
}

// The ACP driver implements Steer for every agent, but only an agent that
// advertised the extension can take it. Without the capability AO refuses before
// reserving a delivery, so the agent is never called and the answer is not
// "uncertain".
func TestSteerIsRefusedWhenTheProviderDidNotAdvertiseIt(t *testing.T) {
	h, provider := steerHarness(t)
	provider.setCapabilities(productionCaps())
	ctx := context.Background()

	_, err := h.svc.Steer(ctx, testSession, ports.ChatUserMessage{
		Text: "guidance", ClientMessageID: "steer-unadvertised",
	})
	if !errors.Is(err, chatsvc.ErrSteerUnsupported) {
		t.Fatalf("Steer err = %v, want ErrSteerUnsupported", err)
	}

	queued, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
		Text: "queued", ClientMessageID: "queued-1", Origin: domain.MessageOriginHuman,
	})
	if err != nil {
		t.Fatalf("queue: %v", err)
	}
	if _, err := h.svc.PromoteQueuedTurn(ctx, testSession, queued.ID); !errors.Is(err, chatsvc.ErrSteerUnsupported) {
		t.Fatalf("PromoteQueuedTurn err = %v, want ErrSteerUnsupported", err)
	}
	if calls := provider.steers(); len(calls) != 0 {
		t.Fatalf("provider received %d steer attempts, want none", len(calls))
	}
}

func TestSteerRejectsEmptyText(t *testing.T) {
	h, provider := steerHarness(t)

	_, err := h.svc.Steer(context.Background(), testSession,
		ports.ChatUserMessage{Text: "  \n "})
	if !errors.Is(err, chatsvc.ErrSteerTextRequired) {
		t.Fatalf("err = %v, want ErrSteerTextRequired", err)
	}
	if len(provider.steers()) != 0 {
		t.Error("sent an empty steer to the provider")
	}
}

// The trap this waits for is real: the provider refuses a steer for a turn it has
// accepted but not yet announced, and steering is most useful in exactly that
// window. So a steer that arrives between dispatch and acknowledgement must WAIT for
// the acknowledgement rather than being refused or fired early.
func TestSteerWaitsForTheProviderToAcknowledgeTheTurn(t *testing.T) {
	provider := newSteerRecorder()
	h := newHarnessWithConversation(t, provider)
	ctx := context.Background()

	if _, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
		Text: "do the long thing", ClientMessageID: "turn-1",
	}); err != nil {
		t.Fatalf("Send: %v", err)
	}
	// Dispatched but NOT acknowledged: no turn/started has arrived.

	done := make(chan error, 1)
	go func() {
		_, err := h.svc.Steer(ctx, testSession, ports.ChatUserMessage{Text: "guidance"})
		done <- err
	}()

	select {
	case err := <-done:
		t.Fatalf("steer resolved before the provider acknowledged the turn (err=%v); "+
			"the provider would have refused it", err)
	case <-time.After(150 * time.Millisecond):
	}

	provider.emit(ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: "provider-turn-1"})

	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("Steer after acknowledgement: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("steer never completed after the turn was acknowledged")
	}

	calls := provider.steers()
	if len(calls) != 1 || calls[0].turnID != "provider-turn-1" {
		t.Fatalf("provider saw %+v, want one steer for provider-turn-1", calls)
	}
}

// The provider names the turn its guidance joined, and AO attributes the row to
// that turn rather than to the one it asked about. Same id in practice; asserted so
// a provider that answered differently could not be silently misfiled.
func TestSteerRecordsTheTurnTheProviderNames(t *testing.T) {
	h, provider := steerHarness(t)
	provider.mu.Lock()
	provider.landed = "provider-turn-1"
	provider.mu.Unlock()

	result, err := h.svc.Steer(context.Background(), testSession,
		ports.ChatUserMessage{Text: "guidance"})
	if err != nil {
		t.Fatalf("Steer: %v", err)
	}
	if result.ProviderTurnID != "provider-turn-1" {
		t.Errorf("reported turn = %q, want the one the provider named", result.ProviderTurnID)
	}
}

// Promoting a selected queued turn must use AO's durable content, attach it to
// the running provider turn, and remove only that source turn from the visible
// queue. If this regresses to queue-head-only behavior, the second message below
// is never the one the provider receives.
func TestPromoteSelectedQueuedTurnIntoTheRunningTurn(t *testing.T) {
	h, provider := steerHarness(t)
	ctx := context.Background()

	first, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
		Text: "first queued", ClientMessageID: "queued-1", Origin: domain.MessageOriginHuman,
	})
	if err != nil {
		t.Fatalf("queue first: %v", err)
	}
	selected, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
		Text: "second queued", ClientMessageID: "queued-2", Origin: domain.MessageOriginHuman,
		Content: []ports.ChatContent{{Type: "image", Data: "aGVsbG8=", MIMEType: "image/png"}},
	})
	if err != nil {
		t.Fatalf("queue selected: %v", err)
	}

	result, err := h.svc.PromoteQueuedTurn(ctx, testSession, selected.ID)
	if err != nil {
		t.Fatalf("PromoteQueuedTurn: %v", err)
	}
	if result.SourceTurnID != selected.ID || result.ProviderTurnID != "provider-turn-1" || result.ActivityID == "" {
		t.Fatalf("promotion result = %+v", result)
	}
	calls := provider.steers()
	if len(calls) != 1 {
		t.Fatalf("provider steers = %+v, want one", calls)
	}
	if calls[0].msg.Text != "second queued" || calls[0].msg.ClientMessageID != "queued-2" {
		t.Fatalf("provider message = %+v, want selected durable message", calls[0].msg)
	}
	if len(calls[0].msg.Content) != 1 || calls[0].msg.Content[0].MIMEType != "image/png" {
		t.Fatalf("provider content = %+v, want stored image", calls[0].msg.Content)
	}

	snapshot := h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		return len(steerMarkers(s)) == 1
	})
	for _, turn := range snapshot.Turns {
		if turn.ID == selected.ID {
			t.Fatalf("promoted source turn remains visible: %+v", turn)
		}
	}
	next, err := h.st.NextQueuedTurn(ctx, h.ctrl.ConversationID())
	if err != nil {
		t.Fatalf("remaining queue: %v", err)
	}
	if next.TurnID != first.ID {
		t.Fatalf("remaining queue head = %q, want %q", next.TurnID, first.ID)
	}
}

// failSteerHarnessTurn ends the harness's running turn as failed, which holds
// whatever is queued behind it with no turn running.
func failSteerHarnessTurn(t *testing.T, h *harness, provider *steerRecorder) {
	t.Helper()
	provider.emit(ports.ChatEvent{
		Kind: ports.ChatEventTurnCompleted, ProviderTurnID: "provider-turn-1",
		TurnState: domain.TurnStateFailed,
	})
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		return turnStateByText(t, s)["do the long thing"] == domain.TurnStateFailed
	})
}

// With no turn running there is nothing to steer into, and a failed turn holds
// the queue. Sending the queued message now starts it as the next turn.
func TestPromoteQueuedTurnWithNothingRunningSendsItAsTheNextTurn(t *testing.T) {
	h, provider := steerHarness(t)
	ctx := context.Background()
	queued, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
		Text: "update all four workers", ClientMessageID: "queued-idle", Origin: domain.MessageOriginHuman,
	})
	if err != nil {
		t.Fatalf("queue: %v", err)
	}
	failSteerHarnessTurn(t, h, provider)
	assertTurnStaysQueued(t, h, "update all four workers")

	result, err := h.svc.PromoteQueuedTurn(ctx, testSession, queued.ID)
	if err != nil {
		t.Fatalf("PromoteQueuedTurn: %v", err)
	}
	if result.SourceTurnID != queued.ID || result.ActivityID != "" {
		t.Fatalf("result = %+v, want the queued turn sent as a turn of its own", result)
	}
	if calls := provider.steers(); len(calls) != 0 {
		t.Fatalf("provider steers = %+v, want none", calls)
	}
	if got := provider.sentTexts(); len(got) != 2 || got[1] != "update all four workers" {
		t.Fatalf("provider received %v, want the queued message as the next turn", got)
	}
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		return turnStateByText(t, s)["update all four workers"] == domain.TurnStateRunning
	})
}

func TestPromoteQueuedTurnWithNothingRunningBatchesHeldMessages(t *testing.T) {
	h, provider := steerHarness(t)
	ctx := context.Background()
	texts := []string{"use the staging DB", "and skip the migration", "then open a PR"}
	var firstID string
	for i, text := range texts {
		queued, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
			Text: text, ClientMessageID: fmt.Sprintf("queued-batch-%d", i), Origin: domain.MessageOriginHuman,
		})
		if err != nil {
			t.Fatalf("queue %q: %v", text, err)
		}
		if i == 0 {
			firstID = queued.ID
		}
	}
	failSteerHarnessTurn(t, h, provider)
	for _, text := range texts {
		assertTurnStaysQueued(t, h, text)
	}

	result, err := h.svc.PromoteQueuedTurn(ctx, testSession, firstID)
	if err != nil {
		t.Fatalf("PromoteQueuedTurn: %v", err)
	}
	if result.SourceTurnID != firstID {
		t.Fatalf("SourceTurnID = %q, want %q", result.SourceTurnID, firstID)
	}
	got := provider.sentTexts()
	if len(got) != 2 {
		t.Fatalf("provider received %d prompts (%v), want the failed turn and one combined batch", len(got), got)
	}
	for _, text := range texts {
		if !strings.Contains(got[1], text) {
			t.Fatalf("combined prompt %q missing %q", got[1], text)
		}
	}
	if _, err := h.st.NextQueuedTurn(ctx, h.ctrl.ConversationID()); !errors.Is(err, domain.ErrNoQueuedTurn) {
		t.Fatalf("NextQueuedTurn = %v, want ErrNoQueuedTurn after batch promotion", err)
	}
}

// Starting the queue sends its earliest message, so a later one cannot jump it.
func TestPromoteQueuedTurnWithNothingRunningRefusesALaterMessage(t *testing.T) {
	h, provider := steerHarness(t)
	ctx := context.Background()
	for _, id := range []string{"queued-first", "queued-later"} {
		if _, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
			Text: id, ClientMessageID: id, Origin: domain.MessageOriginHuman,
		}); err != nil {
			t.Fatalf("queue %s: %v", id, err)
		}
	}
	failSteerHarnessTurn(t, h, provider)
	snapshot, err := h.st.LoadConversationSnapshot(ctx, h.ctrl.ConversationID())
	if err != nil {
		t.Fatalf("load snapshot: %v", err)
	}
	var later string
	for _, msg := range snapshot.Messages {
		if msg.Role == domain.MessageRoleUser && msg.Text == "queued-later" {
			later = msg.TurnID
		}
	}

	_, err = h.svc.PromoteQueuedTurn(ctx, testSession, later)
	if !errors.Is(err, chatsvc.ErrTurnNotNextQueued) {
		t.Fatalf("promotion error = %v, want ErrTurnNotNextQueued", err)
	}
	if got := provider.sentTexts(); len(got) != 1 {
		t.Fatalf("provider received %v, want only the failed turn", got)
	}
	assertTurnStaysQueued(t, h, "queued-first")
	assertTurnStaysQueued(t, h, "queued-later")
}

// The user can send their own words now, not an automation item they did not write.
func TestPromoteQueuedTurnWithNothingRunningRefusesAnAutomationItem(t *testing.T) {
	h, provider := steerHarness(t)
	ctx := context.Background()
	queued, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
		Text: "ci failed", ClientMessageID: "queued-ci", Origin: domain.MessageOriginAutomation,
	})
	if err != nil {
		t.Fatalf("queue: %v", err)
	}
	failSteerHarnessTurn(t, h, provider)

	_, err = h.svc.PromoteQueuedTurn(ctx, testSession, queued.ID)
	if !errors.Is(err, chatsvc.ErrTurnNotQueued) {
		t.Fatalf("promotion error = %v, want ErrTurnNotQueued", err)
	}
	assertTurnStaysQueued(t, h, "ci failed")
}

// An automation item the user wrote, such as a relayed message, is theirs to send now.
func TestPromoteQueuedTurnWithNothingRunningSendsAUserAuthoredAutomationItem(t *testing.T) {
	h, provider := steerHarness(t)
	ctx := context.Background()
	queued, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
		Text: "relayed by me", ClientMessageID: "queued-relay",
		Origin: domain.MessageOriginAutomation, AuthoredByUser: true,
	})
	if err != nil {
		t.Fatalf("queue: %v", err)
	}
	failSteerHarnessTurn(t, h, provider)

	if _, err := h.svc.PromoteQueuedTurn(ctx, testSession, queued.ID); err != nil {
		t.Fatalf("PromoteQueuedTurn: %v", err)
	}
	if got := provider.sentTexts(); len(got) != 2 || got[1] != "relayed by me" {
		t.Fatalf("provider received %v, want the relayed message as the next turn", got)
	}
}

// A selected message that cannot be sent fails on its own: Send now reports it,
// and the message behind it stays held instead of going in its place.
func TestPromoteQueuedTurnWithNothingRunningReportsAMessageThatFailedToStart(t *testing.T) {
	var changed *changedExcerptStore
	provider := newSteerRecorder()
	h := newHarnessWithConversationAndStore(t, provider, func(st *store.Store) chatsvc.Store {
		changed = &changedExcerptStore{Store: st, mode: "revision"}
		return changed
	})
	ctx := context.Background()
	send := func(msg ports.ChatUserMessage) domain.ConversationTurn {
		t.Helper()
		msg.ClientMessageID, msg.Origin = msg.Text, domain.MessageOriginHuman
		turn, err := h.svc.Send(ctx, testSession, msg)
		if err != nil {
			t.Fatalf("send %q: %v", msg.Text, err)
		}
		return turn
	}
	seed := send(ports.ChatUserMessage{Text: "seed"})
	provider.emit(
		ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: seed.ProviderTurnID},
		ports.ChatEvent{Kind: ports.ChatEventMessageCompleted, ProviderTurnID: seed.ProviderTurnID,
			ProviderItemID: "source", Text: "Selected source text."},
		ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: seed.ProviderTurnID,
			TurnState: domain.TurnStateCompleted},
	)
	snapshot := h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		return len(s.Messages) == 2 && s.Turns[0].State == domain.TurnStateCompleted
	})
	source := snapshot.Messages[1]
	active := send(ports.ChatUserMessage{Text: "active"})
	stale := send(ports.ChatUserMessage{Text: "stale excerpt", Excerpts: []ports.ChatExcerptReference{{
		ConversationID: h.ctrl.ConversationID(), MessageID: source.ID,
		Revision: source.Revision, Text: "Selected source",
	}}})
	behind := send(ports.ChatUserMessage{Text: "still valid"})
	changed.changed.Store(true)
	provider.emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted,
		ProviderTurnID: active.ProviderTurnID, TurnState: domain.TurnStateFailed})
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		return turnStateByText(t, s)["active"] == domain.TurnStateFailed
	})
	assertTurnStaysQueued(t, h, "stale excerpt")

	_, err := h.svc.PromoteQueuedTurn(ctx, testSession, stale.ID)
	if !errors.Is(err, chatsvc.ErrTurnNotQueued) {
		t.Fatalf("promotion error = %v, want ErrTurnNotQueued", err)
	}
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		return turnStateByText(t, s)["stale excerpt"] == domain.TurnStateFailed
	})
	if got := provider.sentTexts(); len(got) != 2 {
		t.Fatalf("provider received %v, want only seed and active", got)
	}
	assertTurnStaysQueued(t, h, "still valid")

	if _, err := h.svc.PromoteQueuedTurn(ctx, testSession, behind.ID); err != nil {
		t.Fatalf("send the message behind it: %v", err)
	}
	if got := provider.sentTexts(); len(got) != 3 || got[2] != "still valid" {
		t.Fatalf("provider received %v, want the message behind it once it is chosen", got)
	}
}

// While a stopped turn's subagents are cleaned up the queue waits, and goes when that
// ends. Send now in between is accepted: the message is on its way.
func TestPromoteQueuedTurnIsAcceptedWhileAStoppedTurnIsCleanedUp(t *testing.T) {
	h, provider := steerHarness(t)
	ctx := context.Background()
	running, err := h.st.TurnByProviderID(ctx, h.ctrl.ConversationID(), "provider-turn-1")
	if err != nil {
		t.Fatal(err)
	}
	err = h.svc.InterruptTurnWithCleanup(ctx, testSession, running.ID, func() error {
		h.advance(time.Second)
		queued, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
			Text: "after the stop", ClientMessageID: "after-stop", Origin: domain.MessageOriginHuman,
		})
		if err != nil || queued.State != domain.TurnStateQueued {
			t.Fatalf("queue after Stop = %+v, %v; want queued", queued, err)
		}
		provider.emit(ports.ChatEvent{
			Kind: ports.ChatEventTurnCompleted, ProviderTurnID: "provider-turn-1", TurnState: domain.TurnStateInterrupted,
		})
		h.awaitSnapshot(t, func(store.ConversationSnapshot) bool { return h.ctrl.QueuedSwitchDeferred() })

		result, err := h.svc.PromoteQueuedTurn(ctx, testSession, queued.ID)
		if err != nil {
			t.Fatalf("PromoteQueuedTurn: %v", err)
		}
		if !h.svc.ChatDrainPending(testSession) {
			t.Fatal("expected ChatDrainPending while promoted turn waits for stop cleanup")
		}
		if result.SourceTurnID != queued.ID || result.ProviderTurnID != "" {
			t.Fatalf("result = %+v, want the message accepted and not yet sent", result)
		}
		if got := provider.sentTexts(); len(got) != 1 {
			t.Fatalf("provider received %v during the cleanup, want only the stopped turn", got)
		}
		return nil
	})
	if err != nil {
		t.Fatalf("InterruptTurnWithCleanup: %v", err)
	}
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		return turnStateByText(t, s)["after the stop"] == domain.TurnStateRunning &&
			!h.svc.ChatDrainPending(testSession) &&
			len(provider.sentTexts()) == 2
	})
	if got := provider.sentTexts(); len(got) != 2 || got[1] != "after the stop" {
		t.Fatalf("provider received %v, want the message once after the cleanup", got)
	}
}

// Starting an idle queue is an ordinary send, so an agent that cannot steer can
// do it. Into a running turn it is still refused.
func TestPromoteQueuedTurnWithNothingRunningNeedsNoSteering(t *testing.T) {
	h, provider := steerHarness(t)
	provider.setCapabilities(productionCaps())
	ctx := context.Background()
	queued, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
		Text: "no steering here", ClientMessageID: "queued-no-steer", Origin: domain.MessageOriginHuman,
	})
	if err != nil {
		t.Fatalf("queue: %v", err)
	}
	if _, err := h.svc.PromoteQueuedTurn(ctx, testSession, queued.ID); !errors.Is(err, chatsvc.ErrSteerUnsupported) {
		t.Fatalf("promotion into the running turn = %v, want ErrSteerUnsupported", err)
	}
	failSteerHarnessTurn(t, h, provider)

	if _, err := h.svc.PromoteQueuedTurn(ctx, testSession, queued.ID); err != nil {
		t.Fatalf("PromoteQueuedTurn: %v", err)
	}
	if got := provider.sentTexts(); len(got) != 2 || got[1] != "no steering here" {
		t.Fatalf("provider received %v, want the queued message as the next turn", got)
	}
	if calls := provider.steers(); len(calls) != 0 {
		t.Fatalf("provider steers = %+v, want none", calls)
	}
}

type releaseHookStore struct {
	*store.Store
	mu             sync.Mutex
	onStarted      func()
	separateCalled bool
}

func (s *releaseHookStore) ReleaseConversationQueue(ctx context.Context, conversationID string) error {
	s.mu.Lock()
	s.separateCalled = true
	s.mu.Unlock()
	return s.Store.ReleaseConversationQueue(ctx, conversationID)
}

func (s *releaseHookStore) ReleaseQueueAndClaimQueuedBatch(ctx context.Context, conversationID, expectedFirstTurnID string, limit int, now time.Time) ([]domain.QueuedTurn, error) {
	batch, err := s.Store.ReleaseQueueAndClaimQueuedBatch(ctx, conversationID, expectedFirstTurnID, limit, now)
	if err != nil {
		return nil, err
	}
	s.mu.Lock()
	hook := s.onStarted
	s.onStarted = nil
	s.mu.Unlock()
	if hook != nil {
		hook()
	}
	return batch, nil
}

func TestPromoteQueuedTurnFencesConcurrentFailureBetweenReleaseAndClaim(t *testing.T) {
	const usageLimitErr = "You've hit your usage limit."
	for _, tc := range []struct {
		name       string
		promote    bool
		wantFailed bool
	}{
		{name: "unpromoted held message stays exempt", promote: false, wantFailed: true},
		{name: "promoted message starts atomically and stays fenced", promote: true, wantFailed: false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var hookStore *releaseHookStore
			h, provider := steerHarnessWithStore(t, func(st *store.Store) chatsvc.Store {
				hookStore = &releaseHookStore{Store: st}
				return hookStore
			})
			ctx := context.Background()
			queued, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
				Text: "queued behind failure", ClientMessageID: "queued-held", Origin: domain.MessageOriginHuman,
			})
			if err != nil {
				t.Fatalf("queue: %v", err)
			}
			now := h.now()
			provider.emit(ports.ChatEvent{
				Kind: ports.ChatEventTurnCompleted, ProviderTurnID: "provider-turn-1",
				TurnState: domain.TurnStateFailed, Err: errors.New(usageLimitErr),
				UsageLimitResetsAt: now.Add(time.Hour),
			})
			h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
				if turnStateByText(t, s)["do the long thing"] != domain.TurnStateFailed {
					return false
				}
				sess, ok, err := h.st.GetSession(ctx, testSession)
				return err == nil && ok && sess.Activity.State == domain.ActivityIdle
			})
			if held, err := h.st.ConversationQueueHeld(ctx, h.ctrl.ConversationID(), now.Add(time.Minute)); err != nil || !held {
				t.Fatalf("expected held queue: held=%v err=%v", held, err)
			}
			if _, err := h.st.CreateAutomation(ctx, domain.Automation{
				ID: "automation-promote", ProjectID: testProject, DisplayName: "Daily", Prompt: "Review",
				Kind: domain.KindWorker, RRuleText: "FREQ=DAILY", Timezone: "UTC", Enabled: true,
				NextRunAt: now.Add(24 * time.Hour), CreatedAt: now, UpdatedAt: now,
			}); err != nil {
				t.Fatal(err)
			}
			runID := domain.AutomationRunID("run-promote")
			if _, _, err := h.st.CreateAutomationRun(ctx, domain.AutomationRun{
				ID: runID, AutomationID: "automation-promote", ScheduledFor: now,
				Status: domain.AutomationRunPending, CreatedAt: now, UpdatedAt: now,
			}); err != nil {
				t.Fatal(err)
			}
			if _, ok, err := h.st.ClaimNextAutomationRun(ctx, now, now.Add(time.Minute)); err != nil || !ok {
				t.Fatalf("claim ok=%v err=%v", ok, err)
			}
			if ok, err := h.st.MarkAutomationRunRunning(ctx, runID, testSession, now); err != nil || !ok {
				t.Fatalf("mark running ok=%v err=%v", ok, err)
			}
			if !tc.promote {
				_, failed, err := h.st.FailAutomationRunIfTurnFailed(ctx, runID, testSession, false, now.Add(time.Minute), nil)
				if err != nil {
					t.Fatalf("FailAutomationRunIfTurnFailed: %v", err)
				}
				if failed != tc.wantFailed {
					t.Fatalf("failed=%v, want %v", failed, tc.wantFailed)
				}
				return
			}
			var (
				called     bool
				hookFailed bool
				hookErr    error
			)
			hookStore.mu.Lock()
			hookStore.onStarted = func() {
				called = true
				_, hookFailed, hookErr = h.st.FailAutomationRunIfTurnFailed(ctx, runID, testSession, false, now.Add(time.Minute), nil)
			}
			hookStore.mu.Unlock()
			if _, err := h.svc.PromoteQueuedTurn(ctx, testSession, queued.ID); err != nil {
				t.Fatalf("PromoteQueuedTurn: %v", err)
			}
			hookStore.mu.Lock()
			separate := hookStore.separateCalled
			hookStore.mu.Unlock()
			if separate {
				t.Fatal("immediate promotion called ReleaseConversationQueue separately")
			}
			if !called || hookErr != nil || hookFailed != tc.wantFailed {
				t.Fatalf("hook called=%v failed=%v err=%v, want called=true failed=%v err=nil", called, hookFailed, hookErr, tc.wantFailed)
			}
			run, ok, err := h.st.GetAutomationRun(ctx, runID)
			if err != nil || !ok || run.Status != domain.AutomationRunRunning {
				t.Fatalf("run=%+v ok=%v err=%v, want still running", run, ok, err)
			}
			if got := provider.sentTexts(); len(got) != 2 || got[1] != "queued behind failure" {
				t.Fatalf("provider received %v, want promoted message dispatched", got)
			}
		})
	}
}

type nextQueuedHookStore struct {
	*store.Store
	mu     sync.Mutex
	onNext func()
}

func (s *nextQueuedHookStore) NextQueuedTurn(ctx context.Context, conversationID string) (domain.QueuedTurn, error) {
	turn, err := s.Store.NextQueuedTurn(ctx, conversationID)
	s.mu.Lock()
	hook := s.onNext
	s.onNext = nil
	s.mu.Unlock()
	if hook != nil {
		hook()
	}
	return turn, err
}

func TestPromoteQueuedTurnRejectsForcedHandoffAfterInitialCheck(t *testing.T) {
	var hookStore *nextQueuedHookStore
	h, provider := steerHarnessWithStore(t, func(st *store.Store) chatsvc.Store {
		hookStore = &nextQueuedHookStore{Store: st}
		return hookStore
	})
	ctx := context.Background()
	queued, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
		Text: "do not dispatch", ClientMessageID: "queued-handoff", Origin: domain.MessageOriginHuman,
	})
	if err != nil {
		t.Fatal(err)
	}
	failSteerHarnessTurn(t, h, provider)
	handoffDone := make(chan struct{})
	hookStore.mu.Lock()
	hookStore.onNext = func() {
		go func() {
			defer close(handoffDone)
			_, _ = h.ctrl.BeginForcedBranchHandoff(ctx)
		}()
		deadline := time.Now().Add(2 * time.Second)
		for !h.ctrl.HandoffActive() && time.Now().Before(deadline) {
			time.Sleep(time.Millisecond)
		}
	}
	hookStore.mu.Unlock()

	if _, err := h.svc.PromoteQueuedTurn(ctx, testSession, queued.ID); !errors.Is(err, chatsvc.ErrControllerHandoff) {
		t.Fatalf("PromoteQueuedTurn = %v, want ErrControllerHandoff", err)
	}
	<-handoffDone
	h.ctrl.AbortHandoff()
	if got := provider.sentTexts(); len(got) != 1 {
		t.Fatalf("provider received %v, want queued message fenced by forced handoff", got)
	}
}

// A provider refusal has not delivered anything, so the exact selected message
// must return to its original queue position instead of being lost or failed.
func TestPromoteQueuedTurnRefusalRestoresItsQueuePosition(t *testing.T) {
	h, provider := steerHarness(t)
	ctx := context.Background()
	queued, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
		Text: "keep me queued", ClientMessageID: "queued-refused", Origin: domain.MessageOriginHuman,
	})
	if err != nil {
		t.Fatalf("queue: %v", err)
	}
	provider.failWith(ports.ErrChatTurnNotSteerable)

	_, err = h.svc.PromoteQueuedTurn(ctx, testSession, queued.ID)
	if !errors.Is(err, chatsvc.ErrTurnNotSteerable) {
		t.Fatalf("promotion error = %v, want ErrTurnNotSteerable", err)
	}
	next, err := h.st.NextQueuedTurn(ctx, h.ctrl.ConversationID())
	if err != nil || next.TurnID != queued.ID {
		t.Fatalf("restored queue head = %+v, %v; want %s", next, err, queued.ID)
	}
}

// Only human-originated queue items are eligible for mid-turn guidance. The
// service must enforce that boundary even when a caller bypasses the frontend,
// without consuming or reordering the automation item.
func TestPromoteQueuedTurnRejectsNonHumanSourceWithoutContactingProvider(t *testing.T) {
	h, provider := steerHarness(t)
	ctx := context.Background()
	queued, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
		Text: "automation follow-up", ClientMessageID: "queued-automation", Origin: domain.MessageOriginAutomation,
	})
	if err != nil {
		t.Fatalf("queue automation turn: %v", err)
	}

	_, err = h.svc.PromoteQueuedTurn(ctx, testSession, queued.ID)
	if !errors.Is(err, chatsvc.ErrTurnNotQueued) {
		t.Fatalf("promotion error = %v, want ErrTurnNotQueued", err)
	}
	if calls := provider.steers(); len(calls) != 0 {
		t.Fatalf("provider received %d steer attempts, want none", len(calls))
	}
	next, err := h.st.NextQueuedTurn(ctx, h.ctrl.ConversationID())
	if err != nil {
		t.Fatalf("load queue after rejection: %v", err)
	}
	if next.TurnID != queued.ID || next.Origin != domain.MessageOriginAutomation {
		t.Fatalf("queue head after rejection = %+v, want unchanged automation turn %s", next, queued.ID)
	}
}

// Browser annotations are the user's own words relayed as automation. Their
// queued turn keeps its attribution but can be steered like a typed message.
func TestPromoteQueuedUserAuthoredAutomationTurnIntoTheRunningTurn(t *testing.T) {
	h, provider := steerHarness(t)
	ctx := context.Background()
	queued, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
		Text: "<browser_annotations>fix the label</browser_annotations>", ClientMessageID: "queued-annotation",
		Origin: domain.MessageOriginAutomation, AuthoredByUser: true,
	})
	if err != nil {
		t.Fatalf("queue annotation turn: %v", err)
	}
	snapshot := h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		for _, msg := range s.Messages {
			if msg.TurnID == queued.ID {
				return true
			}
		}
		return false
	})
	for _, msg := range snapshot.Messages {
		if msg.TurnID == queued.ID && (!msg.AuthoredByUser || msg.Origin != domain.MessageOriginAutomation) {
			t.Fatalf("queued annotation message = %+v, want automation origin authored by the user", msg)
		}
	}

	if _, err := h.svc.PromoteQueuedTurn(ctx, testSession, queued.ID); err != nil {
		t.Fatalf("PromoteQueuedTurn: %v", err)
	}
	calls := provider.steers()
	if len(calls) != 1 || calls[0].msg.ClientMessageID != "queued-annotation" ||
		calls[0].msg.Origin != domain.MessageOriginAutomation {
		t.Fatalf("provider steers = %+v, want the queued annotation as automation", calls)
	}
	if rec, _, err := h.st.GetSession(ctx, testSession); err != nil || rec.Metadata.EngagedAt.IsZero() {
		t.Fatalf("engaged at = %v (err %v), want the promotion recorded as the user's", rec.Metadata.EngagedAt, err)
	}
}

// The annotation text is generated from the Browser panel, so it is not
// editable even though the user may steer or cancel it.
func TestQueuedUserAuthoredAutomationTurnCanBeCancelledButNotEdited(t *testing.T) {
	h, _ := steerHarness(t)
	ctx := context.Background()
	queued, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
		Text: "<browser_annotations>fix the label</browser_annotations>", ClientMessageID: "queued-annotation-edit",
		Origin: domain.MessageOriginAutomation, AuthoredByUser: true,
	})
	if err != nil {
		t.Fatalf("queue annotation turn: %v", err)
	}
	if err := h.svc.EditQueuedTurn(ctx, testSession, queued.ID, chatsvc.QueuedMessageEdit{Text: "rewritten"}); err == nil {
		t.Fatal("EditQueuedTurn accepted a user-authored automation turn")
	}
	if err := h.svc.CancelQueuedTurn(ctx, testSession, queued.ID); err != nil {
		t.Fatalf("CancelQueuedTurn: %v", err)
	}
	if next, err := h.st.NextQueuedTurn(ctx, h.ctrl.ConversationID()); err == nil {
		t.Fatalf("queue head after cancel = %+v, want empty", next)
	}
}

// A transport failure after the request leaves delivery unknowable. Returning the
// source to the queue would let drain send guidance the provider may already have
// accepted, so it must settle failed and require an explicit user decision.
func TestPromoteQueuedTurnAmbiguousProviderFailureSettlesUncertainWithoutRedelivery(t *testing.T) {
	requestCtx, cancelRequest := context.WithCancel(context.Background())
	t.Cleanup(cancelRequest)
	provider := &cancelAfterSteerRecorder{steerRecorder: newSteerRecorder(), cancel: cancelRequest}
	h := newHarnessWithConversation(t, provider)
	storeCtx := context.Background()
	if _, err := h.svc.Send(storeCtx, testSession, ports.ChatUserMessage{
		Text: "do the long thing", ClientMessageID: "turn-1", Origin: domain.MessageOriginHuman,
	}); err != nil {
		t.Fatalf("start running turn: %v", err)
	}
	provider.emit(ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: "provider-turn-1"})
	queued, err := h.svc.Send(storeCtx, testSession, ports.ChatUserMessage{
		Text: "deliver me at most once", ClientMessageID: "queued-uncertain", Origin: domain.MessageOriginHuman,
	})
	if err != nil {
		t.Fatalf("queue: %v", err)
	}
	transportErr := errors.New("connection lost after request write")
	provider.failWith(transportErr)

	_, err = h.svc.PromoteQueuedTurn(requestCtx, testSession, queued.ID)
	if !errors.Is(err, chatsvc.ErrPromotionUncertain) {
		t.Fatalf("promotion error = %v, want ErrPromotionUncertain", err)
	}
	if !errors.Is(err, transportErr) {
		t.Fatalf("promotion error = %v, want transport cause", err)
	}

	snapshot, err := h.st.LoadConversationSnapshot(storeCtx, h.ctrl.ConversationID())
	if err != nil {
		t.Fatalf("load snapshot: %v", err)
	}
	var source *domain.ConversationTurn
	for index := range snapshot.Turns {
		if snapshot.Turns[index].ID == queued.ID {
			source = &snapshot.Turns[index]
			break
		}
	}
	if source == nil {
		t.Fatalf("uncertain source turn %s is not visible", queued.ID)
		return
	}
	if source.State != domain.TurnStateFailed || source.ErrorMessage != chatsvc.ErrPromotionUncertain.Error() {
		t.Fatalf("uncertain source = %+v, want failed with promotion-uncertain error", *source)
	}
	if _, err := h.st.NextQueuedTurn(storeCtx, h.ctrl.ConversationID()); !errors.Is(err, domain.ErrNoQueuedTurn) {
		t.Fatalf("uncertain source remained drainable: %v", err)
	}

	_, retryErr := h.svc.PromoteQueuedTurn(storeCtx, testSession, queued.ID)
	if !errors.Is(retryErr, chatsvc.ErrTurnNotQueued) {
		t.Fatalf("retry error = %v, want ErrTurnNotQueued", retryErr)
	}
	if calls := provider.steers(); len(calls) != 1 {
		t.Fatalf("provider received %d steer attempts, want one", len(calls))
	}
}

func TestRecoverImageSteerWithoutControllerNeverRedispatches(t *testing.T) {
	for _, tc := range []struct {
		name          string
		providerError error
		wantError     error
	}{
		{name: "accepted"},
		{name: "rejected", providerError: ports.ErrChatNoSteerableTurn, wantError: chatsvc.ErrNoActiveTurn},
		{name: "uncertain", providerError: errors.New("response lost"), wantError: chatsvc.ErrSteerDeliveryUncertain},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h, provider := steerHarness(t)
			provider.failWith(tc.providerError)
			ctx := context.Background()
			original, err := h.svc.Steer(ctx, testSession, ports.ChatUserMessage{
				Text: "use this image", ClientMessageID: "image-steer",
				Content: []ports.ChatContent{{Type: "image", MIMEType: "image/png", Data: "aW1hZ2U="}},
			})
			if !errors.Is(err, tc.wantError) {
				t.Fatalf("steer error = %v, want %v", err, tc.wantError)
			}
			if err := h.svc.Stop(ctx, testSession); err != nil {
				t.Fatal(err)
			}
			for range 2 {
				recovered, err := h.svc.RecoverSteer(ctx, testSession, "image-steer")
				if !errors.Is(err, tc.wantError) || withoutReplay(recovered) != original {
					t.Fatalf("recovery = %+v, %v; want %+v, %v", recovered, err, original, tc.wantError)
				}
			}
			for _, id := range []string{"", "never-reserved"} {
				if _, err := h.svc.RecoverSteer(ctx, testSession, id); !errors.Is(err, chatsvc.ErrSteerDeliveryUncertain) {
					t.Fatalf("missing receipt: %v", err)
				}
			}
			if len(provider.steers()) != 1 {
				t.Fatal("recovery redispatched guidance")
			}
		})
	}
}

// withoutReplay compares a replayed steer receipt with the original: they
// differ only in Replayed, which marks the retry.
func withoutReplay(r chatsvc.SteerResult) chatsvc.SteerResult {
	r.Replayed = false
	return r
}

func TestASteerTheUserWritesCountsAsTheirReply(t *testing.T) {
	h, _ := steerHarness(t)
	ctx := context.Background()
	rec, _, err := h.st.GetSession(ctx, testSession)
	if err != nil {
		t.Fatal(err)
	}
	rec.Kind = domain.KindOrchestrator
	if err := h.st.UpdateSession(ctx, rec); err != nil {
		t.Fatal(err)
	}
	var heard []bool
	h.svc.SetOrchestratorUserMessage(func(context.Context, domain.SessionRecord) (string, func(bool)) {
		return "repo note", func(noteSent bool) { heard = append(heard, noteSent) }
	})

	if _, err := h.svc.Steer(ctx, testSession, ports.ChatUserMessage{Text: "use region B", ClientMessageID: "steer-user", Origin: domain.MessageOriginHuman}); err != nil {
		t.Fatalf("Steer: %v", err)
	}
	if len(heard) != 1 || heard[0] {
		t.Fatalf("heard = %v, want one accepted steer without the note", heard)
	}
	if _, err := h.svc.Steer(ctx, testSession, ports.ChatUserMessage{Text: "worker update", ClientMessageID: "steer-worker", Origin: domain.MessageOriginAutomation}); err != nil {
		t.Fatalf("Steer: %v", err)
	}
	if len(heard) != 1 {
		t.Fatalf("heard = %v, want an automation steer left out", heard)
	}
}

func TestEachDigestIsItsOwnTimelineRow(t *testing.T) {
	h, _ := steerHarness(t)
	ctx := context.Background()
	for i, items := range [][]string{{"first batch"}, {"second batch"}} {
		if err := h.svc.RecordOrchestratorMessage(ctx, testSession, domain.OrchestratorMessage{
			ID: "orchestrator_digest:dg_" + strconv.Itoa(i), Kind: domain.OrchestratorMessageDigest, Text: "While you were away", Items: items,
		}); err != nil {
			t.Fatal(err)
		}
	}
	snapshot := h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		n := 0
		for _, a := range s.Activities {
			if strings.HasPrefix(a.ProviderItemID, "orchestrator-message:digest:") {
				n++
			}
		}
		return n == 2
	})
	var bodies []string
	for _, a := range snapshot.Activities {
		if strings.HasPrefix(a.ProviderItemID, "orchestrator-message:digest:") {
			bodies = append(bodies, string(a.Detail))
		}
	}
	if len(bodies) != 2 || !strings.Contains(bodies[0], "first batch") || !strings.Contains(bodies[1], "second batch") {
		t.Fatalf("digest rows = %v, want two, each with its own items", bodies)
	}
}

func TestFreshSessionQueuedMessageCannotBeSteeredIntoTheOldContext(t *testing.T) {
	h, provider := steerHarness(t)
	ctx := context.Background()
	queued, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{Text: "new context", Origin: domain.MessageOriginHuman, ClientMessageID: "fresh-queued", QueuedProviderSwitch: `{"targetHarness":"codex","resetContext":true,"idempotencyKey":"fresh:queued"}`})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := h.svc.PromoteQueuedTurn(ctx, testSession, queued.ID); !errors.Is(err, chatsvc.ErrSteerUnsupported) {
		t.Fatalf("promotion: %v", err)
	}
	if calls := provider.steers(); len(calls) != 0 {
		t.Fatalf("old context received reset message: %+v", calls)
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

func TestABotReplyStaysWithTheQueuedMessageThatMentionedIt(t *testing.T) {
	h, _ := steerHarness(t)
	ctx := context.Background()
	queued, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{Text: "@Bo look", Origin: domain.MessageOriginHuman, ClientMessageID: "mention-1"})
	if err != nil {
		t.Fatal(err)
	}
	if err := h.svc.RecordBotReply(ctx, testSession, queued.ID, "mention-1:final", domain.BotReply{Status: domain.BotReplyAnswered, Text: "Done."}); err != nil {
		t.Fatal(err)
	}
	snapshot := h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		return slices.ContainsFunc(s.Activities, func(a domain.ConversationActivity) bool { return a.ProviderItemID == "bot-reply:mention-1:final" })
	})
	for _, a := range snapshot.Activities {
		if a.ProviderItemID == "bot-reply:mention-1:final" && a.TurnID != queued.ID {
			t.Fatalf("bot reply is on turn %q, want the queued turn %q", a.TurnID, queued.ID)
		}
	}
}

func TestSteerCarriesAReplyExcerptToTheRunningTurn(t *testing.T) {
	h, provider := steerHarness(t)
	ctx := context.Background()
	ref := ports.ChatExcerptReference{
		ID: "bot-reply:assistant:1", ConversationID: h.ctrl.ConversationID(), MessageID: "source-message", Revision: 3,
		Text: "use the cache here", Snapshot: &domain.ChatExcerptSnapshot{Version: 1, RawText: "use the **cache** here", CaptureMode: "exact"},
	}
	msg := ports.ChatUserMessage{Text: "no, skip that", ClientMessageID: "steer-reply", Origin: domain.MessageOriginHuman, Excerpts: []ports.ChatExcerptReference{ref}}

	first, err := h.svc.Steer(ctx, testSession, msg)
	if err != nil {
		t.Fatalf("Steer: %v", err)
	}
	calls := provider.steers()
	if len(calls) != 1 {
		t.Fatalf("provider saw %d steers, want 1", len(calls))
	}
	if got := calls[0].msg.Text; !strings.HasPrefix(got, "no, skip that") || !strings.Contains(got, ref.Text) || !strings.Contains(got, ref.Snapshot.RawText) {
		t.Fatalf("provider text = %q, want the typed text and the selection", got)
	}
	if slices.ContainsFunc(calls[0].msg.Content, func(c ports.ChatContent) bool { return c.Type == "excerpt" }) {
		t.Fatalf("provider content kept a raw excerpt block: %+v", calls[0].msg.Content)
	}

	snapshot := h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool { return len(steerMarkers(s)) == 1 })
	var detail struct {
		Content []ports.ChatContent `json:"content"`
	}
	if err := json.Unmarshal(steerMarkers(snapshot)[0].activity.Detail, &detail); err != nil {
		t.Fatal(err)
	}
	if len(detail.Content) != 1 || detail.Content[0].Excerpt == nil || detail.Content[0].Excerpt.Reference.ID != ref.ID {
		t.Fatalf("timeline content = %+v, want the reply excerpt", detail.Content)
	}

	replayed, err := h.svc.Steer(ctx, testSession, msg)
	if err != nil || !replayed.Replayed || replayed.ActivityID != first.ActivityID {
		t.Fatalf("retry = %+v, %v, want a replay of %+v", replayed, err, first)
	}
	changed := msg
	changed.Excerpts = []ports.ChatExcerptReference{{ID: ref.ID, ConversationID: ref.ConversationID, MessageID: ref.MessageID, Revision: ref.Revision, Text: "another selection", Snapshot: ref.Snapshot}}
	if _, err := h.svc.Steer(ctx, testSession, changed); !errors.Is(err, chatsvc.ErrSteerIdempotencyConflict) {
		t.Fatalf("changed excerpt retry = %v, want ErrSteerIdempotencyConflict", err)
	}

	foreign := ports.ChatUserMessage{Text: "and this", ClientMessageID: "steer-foreign", Origin: domain.MessageOriginHuman,
		Excerpts: []ports.ChatExcerptReference{{ConversationID: "another-conversation", MessageID: "m", Text: "x"}}}
	if _, err := h.svc.Steer(ctx, testSession, foreign); !errors.Is(err, chatsvc.ErrExcerptInvalid) {
		t.Fatalf("foreign excerpt = %v, want ErrExcerptInvalid", err)
	}
	if got := len(provider.steers()); got != 1 {
		t.Fatalf("provider saw %d steers, want 1", got)
	}
}

// The agent asked during its turn and goes on working: the answer joins that turn
// rather than waiting behind it.
func TestAnAnswerToAQuestionAskedMidTurnSteersThatTurn(t *testing.T) {
	h, provider := steerHarness(t)
	ctx := context.Background()
	provider.emit(ports.ChatEvent{
		Kind: ports.ChatEventInputRequested, ProviderItemID: "q1", RequestID: "q1",
		Input: &ports.ChatInputRequest{Mode: ports.ChatInputModeForm, Message: "Let me know when you're in"},
	})
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		return len(s.Activities) == 1 && s.Activities[0].Status == domain.ActivityStatusPending
	})
	var outcome error
	finished := false
	provider.fakeConversation.mu.Lock()
	provider.inputErr = &ports.ChatInputAnswerMessage{Text: "done", FinishSend: func(err error) { outcome, finished = err, true }}
	provider.fakeConversation.mu.Unlock()
	response := ports.ChatInputResponse{Action: ports.ChatInputActionAccept, Content: map[string]any{"question_0": "done"}}
	if err := h.svc.ResolveInput(ctx, testSession, "q1", response); err != nil {
		t.Fatalf("ResolveInput: %v", err)
	}
	if !finished || outcome != nil {
		t.Fatalf("answer delivery reported %v (finished %v)", outcome, finished)
	}
	steers := provider.steers()
	if len(steers) != 1 || steers[0].turnID != "provider-turn-1" || !strings.Contains(steers[0].msg.Text, "done") {
		t.Fatalf("steers = %+v, want the answer in the running turn", steers)
	}
	answer, found, err := h.st.ConversationMessageByClientID(ctx, h.ctrl.ConversationID(), ports.ChatInputAnswerPrefix+"q1")
	if err != nil || !found {
		t.Fatalf("answer message found=%v err=%v", found, err)
	}
	source, err := h.st.TurnByID(ctx, answer.TurnID)
	if err != nil {
		t.Fatal(err)
	}
	if source.State != domain.TurnStateCompleted {
		t.Fatalf("answer turn state = %q, want it taken into the running turn", source.State)
	}
	snapshot, err := h.st.LoadConversationSnapshot(ctx, h.ctrl.ConversationID())
	if err != nil {
		t.Fatal(err)
	}
	markers := steerMarkers(snapshot)
	if len(markers) != 1 || markers[0].detail.ClientMessageID != ports.ChatInputAnswerPrefix+"q1" {
		t.Fatalf("steer markers = %+v", markers)
	}
	for _, activity := range snapshot.Activities {
		if activity.RequestID == "q1" && activity.Status != domain.ActivityStatusResolved {
			t.Fatalf("question still open after its answer was steered: %+v", activity)
		}
	}
}

type fileSteerFailureStore struct {
	*store.Store
	failRead bool
}

func (s *fileSteerFailureStore) SteerDelivery(ctx context.Context, id, key string) (domain.ConversationSteerDelivery, bool, error) {
	if s.failRead {
		return domain.ConversationSteerDelivery{}, false, errors.New("injected receipt read failure")
	}
	return s.Store.SteerDelivery(ctx, id, key)
}

func (*fileSteerFailureStore) CompleteSteerDelivery(context.Context, string, string, string, domain.ConversationActivity, time.Time) error {
	return errors.New("injected receipt write failure")
}

func TestSteerOrSendRetainsFilesOnlyAfterDispatch(t *testing.T) {
	for _, failRead := range []bool{true, false} {
		h, provider := steerHarnessWithStore(t, func(st *store.Store) chatsvc.Store {
			return &fileSteerFailureStore{Store: st, failRead: failRead}
		})
		ctx := t.Context()
		const name = "attachment-orbit.txt"
		if err := h.st.LeaseChatAttachment(ctx, testSession, name, time.Now()); err != nil {
			t.Fatal(err)
		}
		_, err := h.svc.SteerOrSend(ctx, testSession, ports.ChatUserMessage{
			Text: "Read .ao/attachments/" + name, ClientMessageID: "file-steer", UploadedFiles: true, Origin: domain.MessageOriginHuman,
		}, false)
		if !errors.Is(err, chatsvc.ErrSteerDeliveryUncertain) {
			t.Fatalf("steer: %v", err)
		}
		if err := h.st.ReleaseChatAttachmentLeases(ctx, testSession, []string{name}, time.Now()); err != nil {
			t.Fatal(err)
		}
		reclaim, err := h.st.ClaimChatAttachmentLease(ctx, testSession, name, time.Now())
		if err != nil || reclaim != failRead || (len(provider.steers()) == 0) != failRead {
			t.Fatalf("read failed %v, provider calls %d, reclaim %v, err %v", failRead, len(provider.steers()), reclaim, err)
		}
	}
}

func TestSteerOrSendRejectedUploadCanBeReclaimed(t *testing.T) {
	h, provider := steerHarness(t)
	provider.failWith(refusedError{msg: "steer refused"})
	const name = "attachment-rejected.txt"
	ctx := t.Context()
	if err := h.st.LeaseChatAttachment(ctx, testSession, name, time.Now()); err != nil {
		t.Fatal(err)
	}
	msg := ports.ChatUserMessage{
		Text: "Read .ao/attachments/" + name, ClientMessageID: "rejected-upload",
		UploadedFiles: true, Origin: domain.MessageOriginHuman,
	}
	for range 2 {
		if _, err := h.svc.SteerOrSend(ctx, testSession, msg, false); !errors.Is(err, chatsvc.ErrProviderRefused) {
			t.Fatalf("steer: %v", err)
		}
	}
	msg.Text += " different"
	if _, err := h.svc.SteerOrSend(ctx, testSession, msg, false); !errors.Is(err, chatsvc.ErrSteerIdempotencyConflict) {
		t.Fatalf("changed request: %v", err)
	}
	if err := h.st.ReleaseChatAttachmentLeases(ctx, testSession, []string{name}, time.Now()); err != nil {
		t.Fatal(err)
	}
	reclaim, err := h.st.ClaimChatAttachmentLease(ctx, testSession, name, time.Now())
	if err != nil || !reclaim || len(provider.steers()) != 1 {
		t.Fatalf("provider calls %d, reclaim %v, err %v", len(provider.steers()), reclaim, err)
	}
}

func TestPromoteQueuedTurnFallsBackToStagedFile(t *testing.T) {
	h, provider := steerHarness(t)
	ctx := t.Context()
	const text = "Read .ao/attachments/attachment-orbit.png"
	selected, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
		Text: text, ClientMessageID: "queued-image", Origin: domain.MessageOriginHuman,
		Content: []ports.ChatContent{{Type: "image", Data: "aGVsbG8=", MIMEType: "image/png", StagedImage: true}},
	})
	if err != nil {
		t.Fatal(err)
	}
	before, err := h.st.NextQueuedTurn(ctx, h.ctrl.ConversationID())
	if err != nil || before.DeliveryContentJSON == "" {
		t.Fatalf("queued content: %+v, %v", before, err)
	}
	provider.failWith(ports.ErrChatTurnNotSteerable)
	if _, err := h.svc.PromoteQueuedTurn(ctx, testSession, selected.ID); !errors.Is(err, chatsvc.ErrTurnNotSteerable) {
		t.Fatalf("promotion: %v", err)
	}
	calls := provider.steers()
	if len(calls) != 1 || calls[0].msg.Text != text || len(calls[0].msg.Content) != 0 {
		t.Fatalf("file-only provider got %+v", calls)
	}
	after, err := h.st.NextQueuedTurn(ctx, h.ctrl.ConversationID())
	if err != nil || after.DeliveryContentJSON != before.DeliveryContentJSON {
		t.Fatalf("promotion changed queued image: %+v, %v", after, err)
	}
	provider.failWith(nil)
	if _, err := h.svc.PromoteQueuedTurn(ctx, testSession, selected.ID); err != nil {
		t.Fatal(err)
	}
	snapshot := h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool { return len(steerMarkers(s)) == 1 })
	var detail struct {
		Content         []ports.ChatContent `json:"content"`
		Captured        bool                `json:"providerInputCaptured"`
		ProviderContent []ports.ChatContent `json:"providerInputContent"`
		ProviderText    string              `json:"providerInputText"`
	}
	if err := json.Unmarshal(steerMarkers(snapshot)[0].activity.Detail, &detail); err != nil {
		t.Fatal(err)
	}
	if len(detail.Content) != 1 || !detail.Content[0].StagedImage || !detail.Captured || len(detail.ProviderContent) != 0 || detail.ProviderText != text {
		t.Fatalf("preview and recorded input: %+v", detail)
	}
}

func TestSteerQueuedCISteersPureCIBatchAndFiresTurnEndHook(t *testing.T) {
	h, provider := steerHarness(t)
	ctx := context.Background()

	doneCh := make(chan []string, 1)
	h.svc.SetCISteerTurnEndedHook(func(_ context.Context, _ domain.SessionID, clientIDs []string) {
		doneCh <- append([]string(nil), clientIDs...)
	})

	ciClientID := domain.PRNudgeClientID("ci:https://github.com/o/r/pull/1", "sigtag.abc")
	relayParked(t, h, "CI is failing on PR #1", ciClientID)

	steered, err := h.svc.SteerQueuedCI(ctx, testSession, nil)
	if err != nil || !steered {
		t.Fatalf("SteerQueuedCI = (%v, %v), want (true, nil)", steered, err)
	}
	steers := provider.steers()
	if len(steers) != 1 || steers[0].turnID != "provider-turn-1" {
		t.Fatalf("steers = %+v, want 1 steer on provider-turn-1", steers)
	}
	if !strings.Contains(steers[0].msg.Text, "Automated CI update delivered mid-turn") ||
		!strings.Contains(steers[0].msg.Text, "CI is failing on PR #1") {
		t.Fatalf("steered text missing framing or CI body: %q", steers[0].msg.Text)
	}

	provider.emit(ports.ChatEvent{
		Kind:           ports.ChatEventTurnCompleted,
		ProviderTurnID: "provider-turn-1",
		TurnState:      domain.TurnStateCompleted,
	})
	select {
	case got := <-doneCh:
		if len(got) != 1 || got[0] != ciClientID {
			t.Fatalf("turn-end hook clientIDs = %v, want [%s]", got, ciClientID)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for CI steer turn-end hook")
	}
}

func TestSteerQueuedCIFallsBackToQueueOnRefusalAgyMixedAndStale(t *testing.T) {
	t.Run("definitive refusal keeps turn queued", func(t *testing.T) {
		h, provider := steerHarness(t)
		ctx := context.Background()
		provider.failWith(ports.ErrChatTurnNotSteerable)

		ciClientID := domain.PRNudgeClientID("ci:https://github.com/o/r/pull/2", "sig.1")
		relayParked(t, h, "CI is failing", ciClientID)

		steered, err := h.svc.SteerQueuedCI(ctx, testSession, nil)
		if err != nil || steered {
			t.Fatalf("SteerQueuedCI = (%v, %v), want (false, nil)", steered, err)
		}
		provider.emit(ports.ChatEvent{
			Kind:           ports.ChatEventTurnCompleted,
			ProviderTurnID: "provider-turn-1",
			TurnState:      domain.TurnStateCompleted,
		})
		h.awaitSnapshot(t, func(store.ConversationSnapshot) bool { return len(provider.sentTexts()) == 2 })
		if got := provider.sentTexts()[1]; !strings.Contains(got, "CI is failing") {
			t.Fatalf("queued fallback delivered %q", got)
		}
	})

	t.Run("agy stays on queue", func(t *testing.T) {
		provider := newSteerRecorder()
		h := newHarnessWithConversationAndStoreForHarness(t, provider, func(st *store.Store) chatsvc.Store { return st }, domain.HarnessAgy)
		ctx := context.Background()
		if _, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
			Text: "work", ClientMessageID: "turn-1", Origin: domain.MessageOriginHuman,
		}); err != nil {
			t.Fatal(err)
		}
		provider.emit(ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: "provider-turn-1"})
		relayParked(t, h, "CI is failing", domain.PRNudgeClientID("ci:https://github.com/o/r/pull/3", "sig.1"))

		steered, err := h.svc.SteerQueuedCI(ctx, testSession, nil)
		if err != nil || steered {
			t.Fatalf("SteerQueuedCI(agy) = (%v, %v), want (false, nil)", steered, err)
		}
		if len(provider.steers()) != 0 {
			t.Fatalf("agy should not receive mid-turn CI steer: %+v", provider.steers())
		}
	})

	t.Run("mixed queue preserves ordering", func(t *testing.T) {
		h, provider := steerHarness(t)
		ctx := context.Background()
		relayParked(t, h, "CI is failing", domain.PRNudgeClientID("ci:https://github.com/o/r/pull/4", "sig.1"))
		if _, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
			Text: "human follow-up", ClientMessageID: "human-1", Origin: domain.MessageOriginHuman,
		}); err != nil {
			t.Fatal(err)
		}

		steered, err := h.svc.SteerQueuedCI(ctx, testSession, nil)
		if err != nil || steered {
			t.Fatalf("SteerQueuedCI(mixed) = (%v, %v), want (false, nil)", steered, err)
		}
		if len(provider.steers()) != 0 {
			t.Fatalf("mixed queue should not steer: %+v", provider.steers())
		}
	})

	t.Run("stale CI is dropped before steering", func(t *testing.T) {
		h, provider := steerHarness(t)
		ctx := context.Background()
		ciClientID := domain.PRNudgeClientID("ci:https://github.com/o/r/pull/5", "sig.1")
		var dropped []string
		h.svc.SetQueuedDeliveryCheck(
			func(context.Context, domain.SessionID, string) (bool, string, error) {
				return true, "CI is green", nil
			},
			func(_ context.Context, _ domain.SessionID, id string) error {
				dropped = append(dropped, id)
				return nil
			},
		)
		relayParked(t, h, "CI is failing", ciClientID)

		steered, err := h.svc.SteerQueuedCI(ctx, testSession, nil)
		if err != nil || steered {
			t.Fatalf("SteerQueuedCI(stale) = (%v, %v), want (false, nil)", steered, err)
		}
		if len(provider.steers()) != 0 {
			t.Fatalf("stale CI should not steer: %+v", provider.steers())
		}
		if len(dropped) != 1 || dropped[0] != ciClientID {
			t.Fatalf("dropped = %v, want [%s]", dropped, ciClientID)
		}
	})

	t.Run("waiting for input stays queued", func(t *testing.T) {
		h, provider := steerHarness(t)
		ctx := context.Background()
		record, found, err := h.st.GetSession(ctx, testSession)
		if err != nil || !found {
			t.Fatalf("GetSession: found=%v err=%v", found, err)
		}
		record.Activity.State = domain.ActivityWaitingInput
		if err := h.st.UpdateSession(ctx, record); err != nil {
			t.Fatal(err)
		}
		relayParked(t, h, "CI is failing", domain.PRNudgeClientID("ci:https://github.com/o/r/pull/6", "sig.1"))

		steered, err := h.svc.SteerQueuedCI(ctx, testSession, nil)
		if err != nil || steered {
			t.Fatalf("SteerQueuedCI(waiting_input) = (%v, %v), want (false, nil)", steered, err)
		}
		if len(provider.steers()) != 0 {
			t.Fatalf("waiting_input session should not steer: %+v", provider.steers())
		}
	})
}

func TestSteerQueuedCIUncertainErrorTracksTurnEndWithoutResending(t *testing.T) {
	t.Run("completed turn fires post-turn verification hook", func(t *testing.T) {
		h, provider := steerHarness(t)
		ctx := context.Background()
		provider.failWith(errors.New("connection reset"))

		doneCh := make(chan []string, 1)
		h.svc.SetCISteerTurnEndedHook(func(_ context.Context, _ domain.SessionID, clientIDs []string) {
			doneCh <- append([]string(nil), clientIDs...)
		})

		ciClientID := domain.PRNudgeClientID("ci:https://github.com/o/r/pull/7", "sig.uncertain")
		relayParked(t, h, "CI is failing", ciClientID)

		steered, err := h.svc.SteerQueuedCI(ctx, testSession, nil)
		if !steered || !errors.Is(err, chatsvc.ErrSteerDeliveryUncertain) {
			t.Fatalf("SteerQueuedCI = (%v, %v), want (true, ErrSteerDeliveryUncertain)", steered, err)
		}

		provider.emit(ports.ChatEvent{
			Kind:           ports.ChatEventTurnCompleted,
			ProviderTurnID: "provider-turn-1",
			TurnState:      domain.TurnStateCompleted,
		})
		select {
		case got := <-doneCh:
			if len(got) != 1 || got[0] != ciClientID {
				t.Fatalf("turn-end hook clientIDs = %v, want [%s]", got, ciClientID)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for post-turn verification hook after uncertain steer error")
		}
		settleBriefly()
		if n := len(provider.sentTexts()); n != 1 {
			t.Fatalf("uncertain steer should not also drain a duplicate turn; sentTexts=%d", n)
		}
	})

	t.Run("failed turn re-arms via dropped hook", func(t *testing.T) {
		h, provider := steerHarness(t)
		ctx := context.Background()
		provider.failWith(errors.New("connection reset"))

		droppedCh := make(chan string, 1)
		h.svc.SetQueuedDeliveryCheck(nil, func(_ context.Context, _ domain.SessionID, clientID string) error {
			droppedCh <- clientID
			return nil
		})

		ciClientID := domain.PRNudgeClientID("ci:https://github.com/o/r/pull/8", "sig.uncertain2")
		relayParked(t, h, "CI is failing", ciClientID)

		steered, err := h.svc.SteerQueuedCI(ctx, testSession, nil)
		if !steered || !errors.Is(err, chatsvc.ErrSteerDeliveryUncertain) {
			t.Fatalf("SteerQueuedCI = (%v, %v), want (true, ErrSteerDeliveryUncertain)", steered, err)
		}

		provider.emit(ports.ChatEvent{
			Kind:           ports.ChatEventTurnCompleted,
			ProviderTurnID: "provider-turn-1",
			TurnState:      domain.TurnStateFailed,
		})
		select {
		case got := <-droppedCh:
			if got != ciClientID {
				t.Fatalf("dropped hook clientID = %q, want %q", got, ciClientID)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for dropped hook after failed steered turn")
		}
	})

	for _, stopDuringSteer := range []bool{false, true} {
		t.Run(fmt.Sprintf("a controller stop re-arms via dropped hook, during the steer=%v", stopDuringSteer), func(t *testing.T) {
			h, provider := steerHarness(t)
			ctx := context.Background()
			provider.failWith(errors.New("connection reset"))

			droppedCh := make(chan string, 2)
			h.svc.SetQueuedDeliveryCheck(nil, func(ctx context.Context, _ domain.SessionID, clientID string) error {
				droppedCh <- clientID
				return ctx.Err()
			})
			ciClientID := domain.PRNudgeClientID("ci:https://github.com/o/r/pull/9", "sig.uncertain3")
			relayParked(t, h, "CI is failing", ciClientID)
			controller, err := h.svc.Controller(testSession)
			if err != nil {
				t.Fatal(err)
			}
			stop := func() {
				provider.closeOnce.Do(func() { close(provider.events) })
				controller.Wait()
			}
			if stopDuringSteer {
				provider.onSteer = stop
			}
			if steered, _ := h.svc.SteerQueuedCI(ctx, testSession, nil); !steered {
				t.Fatal("the uncertain steer was not reported as steered")
			}
			if !stopDuringSteer {
				stop()
			}
			if len(droppedCh) != 1 || <-droppedCh != ciClientID {
				t.Fatal("want the CI message re-armed exactly once")
			}
		})
	}
}
