package chat

import (
	"context"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/pkg/chatdriver/agyacp"
)

func TestColdQueueHoldChecksLiteralAndVariantModelNames(t *testing.T) {
	driver := agyacp.New(nil, nil)
	const literal = "gpt-oss-120b-medium"
	for _, tc := range []struct {
		held, selected string
		block          bool
	}{
		{literal, literal + "-low", true},
		{literal + "-low", literal, true},
		{literal, "gemini-3.8-flash-low", false},
	} {
		turn := domain.ConversationTurn{ProviderTurnID: "accepted", Model: tc.held, UsageLimit: &domain.ConversationUsageLimit{}}
		if got := blocksModel(turn, tc.selected, driver); got != tc.block {
			t.Errorf("held %q, selected %q: blocked = %v, want %v", tc.held, tc.selected, got, tc.block)
		}
	}
}

// blockingAutoResumeStore holds AutoResumeTurns until release closes, so a
// test can arm a turn while a scan reads. Only the usage-limit methods are
// implemented; the embedded Store is nil.
type blockingAutoResumeStore struct {
	Store
	started chan struct{}
	release chan struct{}
}

func (s *blockingAutoResumeStore) AutoResumeTurns(context.Context) ([]domain.ConversationTurn, error) {
	select {
	case s.started <- struct{}{}:
	default:
	}
	<-s.release
	return nil, nil
}

func (s *blockingAutoResumeStore) CancelTurnAutoResume(context.Context, string, string) (bool, error) {
	return false, nil
}

func (s *blockingAutoResumeStore) SetTurnAutoResume(context.Context, string, string, *time.Time, bool, string) error {
	return nil
}

func (s *blockingAutoResumeStore) BeginAutoResumeProbe(context.Context, string, int64) (func(), error) {
	return func() {}, nil
}

func (s *blockingAutoResumeStore) UpdateArmedTurn(context.Context, string, string, domain.ConversationUsageLimit) (bool, error) {
	return false, nil
}

func (s *blockingAutoResumeStore) LatestAutoResumeTurn(context.Context, string) (domain.ConversationTurn, error) {
	return domain.ConversationTurn{}, nil
}

func (s *blockingAutoResumeStore) AppendAutoResumeRetryUserMessage(context.Context, string, domain.SessionID, string, domain.ConversationMessage, string, string, int64, time.Time) (bool, error) {
	return false, nil
}

// A scan that read before a turn was armed may have missed it, so it must not
// mark the resume loop idle; only a scan that started after the arm may.
func TestAutoResumeScanOverlappingAnArmDoesNotGoIdle(t *testing.T) {
	store := &blockingAutoResumeStore{started: make(chan struct{}, 1), release: make(chan struct{})}
	svc := New(Options{Store: store, Now: time.Now})
	scanned := make(chan error, 1)
	go func() { scanned <- svc.ResumeUsageLimitedTurns(context.Background()) }()
	<-store.started

	svc.autoResumeMu.Lock()
	svc.noteAutoResumeArmedLocked() // what SetTurnAutoResume records after arming
	svc.autoResumeMu.Unlock()
	close(store.release)
	if err := <-scanned; err != nil {
		t.Fatal(err)
	}
	if svc.AutoResumeIdle() {
		t.Fatal("a scan that overlapped an arm marked the resume loop idle")
	}

	if err := svc.ResumeUsageLimitedTurns(context.Background()); err != nil {
		t.Fatal(err)
	}
	if !svc.AutoResumeIdle() {
		t.Fatal("a scan that started after the arm and found nothing should leave the loop idle")
	}
}
