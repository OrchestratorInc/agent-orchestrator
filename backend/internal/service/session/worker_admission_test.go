package session

import (
	"context"
	"errors"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	sessionmanager "github.com/aoagents/agent-orchestrator/backend/internal/session_manager"
)

func isWorkerHostFull(err error) bool {
	var apiError *apierr.Error
	return errors.As(err, &apiError) && apiError.Kind == apierr.KindConflict && apiError.Code == "WORKER_HOST_FULL"
}

func TestAdmitWorkerCountsLiveAndInFlightWorkersAgainstTheCap(t *testing.T) {
	st := newFakeStore()
	st.sessions["ao-1"] = domain.SessionRecord{ID: "ao-1", ProjectID: "ao", Kind: domain.KindWorker}
	st.sessions["ao-orch"] = domain.SessionRecord{ID: "ao-orch", ProjectID: "ao", Kind: domain.KindOrchestrator}
	st.sessions["ao-bot"] = domain.SessionRecord{ID: "ao-bot", Kind: domain.KindBot}
	st.sessions["ao-2"] = domain.SessionRecord{ID: "ao-2", ProjectID: "ao", Kind: domain.KindWorker, IsTerminated: true}
	svc := &Service{store: st, manager: &fakeCommander{}}
	ctx := context.Background()

	_, release, err := svc.admitWorker(ctx, domain.KindWorker, 2)
	if err != nil {
		t.Fatalf("first spawn under a cap of 2 with 1 live worker was refused: %v", err)
	}
	if _, _, err := svc.admitWorker(ctx, domain.KindWorker, 2); !isWorkerHostFull(err) {
		t.Fatalf("a spawn while one is being admitted took the last slot: %v", err)
	}
	if _, _, err := svc.admitWorker(ctx, domain.KindOrchestrator, 2); err != nil {
		t.Fatalf("an orchestrator spawn was held to the worker cap: %v", err)
	}
	if _, _, err := svc.admitWorker(ctx, domain.KindWorker, 0); err != nil {
		t.Fatalf("a spawn with no cap was refused: %v", err)
	}
	release()
	if _, _, err := svc.admitWorker(ctx, domain.KindWorker, 2); err != nil {
		t.Fatalf("the slot did not come back after release: %v", err)
	}
}

func TestAdmitWorkerCountsASpawnOnceItsRowIsWritten(t *testing.T) {
	st := newFakeStore()
	svc := &Service{store: st, manager: &fakeCommander{}}
	ctx := context.Background()

	spawnCtx, release, err := svc.admitWorker(ctx, domain.KindWorker, 2)
	if err != nil {
		t.Fatal(err)
	}
	defer release()
	st.sessions["ao-1"] = domain.SessionRecord{ID: "ao-1", ProjectID: "ao", Kind: domain.KindWorker}
	sessionmanager.NotifySeedCreated(spawnCtx, "ao-1")
	if _, _, err := svc.admitWorker(ctx, domain.KindWorker, 2); err != nil {
		t.Fatalf("one worker still setting up took both slots of a cap of 2: %v", err)
	}
	if _, _, err := svc.admitWorker(ctx, domain.KindWorker, 2); !isWorkerHostFull(err) {
		t.Fatalf("a third spawn fit under a cap of 2: %v", err)
	}
}

func TestSpawnReplaysACommittedRequestOnAFullMachine(t *testing.T) {
	st := newFakeStore()
	st.sessions["ao-1"] = domain.SessionRecord{ID: "ao-1", ProjectID: "ao", Kind: domain.KindWorker, ClientRequestID: "draft-1", ClientRequestHash: "v1:original", ClientRequestCommitted: true}
	cmd := &fakeCommander{}
	svc := &Service{store: st, manager: cmd}
	ctx := context.Background()

	sess, _, _, err := svc.Spawn(ctx, ports.SpawnConfig{ProjectID: "ao", Kind: domain.KindWorker, ClientRequestID: "draft-1", ClientRequestHash: "v1:original", MaxLiveWorkers: 1})
	if err != nil || sess.ID != "ao-1" || cmd.spawnCalls != 0 {
		t.Fatalf("retry of the spawn that filled the machine = %q, spawnCalls=%d, err=%v", sess.ID, cmd.spawnCalls, err)
	}
	_, _, _, err = svc.Spawn(ctx, ports.SpawnConfig{ProjectID: "ao", Kind: domain.KindWorker, ClientRequestID: "draft-2", ClientRequestHash: "v1:other", MaxLiveWorkers: 1})
	if !isWorkerHostFull(err) || cmd.spawnCalls != 0 {
		t.Fatalf("a new spawn on the full machine: spawnCalls=%d, err=%v", cmd.spawnCalls, err)
	}
}

// commitsDuringAdmission is a store where the original of a retried request
// commits between the retry's replay check and its admission.
type commitsDuringAdmission struct {
	*fakeStore
	pending domain.SessionRecord
}

func (s *commitsDuringAdmission) ListAllSessions(ctx context.Context) ([]domain.SessionRecord, error) {
	if s.pending.ID != "" {
		s.sessions[s.pending.ID] = s.pending
		s.pending = domain.SessionRecord{}
	}
	return s.fakeStore.ListAllSessions(ctx)
}

func TestSpawnReplaysARequestThatCommittedWhileItWasAdmitted(t *testing.T) {
	st := &commitsDuringAdmission{fakeStore: newFakeStore(), pending: domain.SessionRecord{ID: "ao-1", ProjectID: "ao", Kind: domain.KindWorker, ClientRequestID: "draft-1", ClientRequestHash: "v1:original", ClientRequestCommitted: true}}
	cmd := &fakeCommander{}
	svc := &Service{store: st, manager: cmd}

	sess, _, _, err := svc.Spawn(context.Background(), ports.SpawnConfig{ProjectID: "ao", Kind: domain.KindWorker, ClientRequestID: "draft-1", ClientRequestHash: "v1:original", MaxLiveWorkers: 1})
	if err != nil || sess.ID != "ao-1" || cmd.spawnCalls != 0 {
		t.Fatalf("retry whose original committed meanwhile = %q, spawnCalls=%d, err=%v", sess.ID, cmd.spawnCalls, err)
	}
}
