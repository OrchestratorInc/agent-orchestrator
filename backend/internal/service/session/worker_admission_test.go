package session

import (
	"context"
	"errors"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

func isWorkerHostFull(err error) bool {
	var apiError *apierr.Error
	return errors.As(err, &apiError) && apiError.Kind == apierr.KindConflict && apiError.Code == "WORKER_HOST_FULL"
}

func TestAdmitWorkerCountsLiveAndInFlightWorkersAgainstTheCap(t *testing.T) {
	st := newFakeStore()
	st.sessions["ao-1"] = domain.SessionRecord{ID: "ao-1", ProjectID: "ao", Kind: domain.KindWorker}
	st.sessions["ao-orch"] = domain.SessionRecord{ID: "ao-orch", ProjectID: "ao", Kind: domain.KindOrchestrator}
	st.sessions["ao-2"] = domain.SessionRecord{ID: "ao-2", ProjectID: "ao", Kind: domain.KindWorker, IsTerminated: true}
	svc := &Service{store: st, manager: &fakeCommander{}}
	ctx := context.Background()

	release, err := svc.admitWorker(ctx, domain.KindWorker, 2)
	if err != nil {
		t.Fatalf("first spawn under a cap of 2 with 1 live worker was refused: %v", err)
	}
	if _, err := svc.admitWorker(ctx, domain.KindWorker, 2); !isWorkerHostFull(err) {
		t.Fatalf("a spawn while one is being admitted took the last slot: %v", err)
	}
	if _, err := svc.admitWorker(ctx, domain.KindOrchestrator, 2); err != nil {
		t.Fatalf("an orchestrator spawn was held to the worker cap: %v", err)
	}
	if _, err := svc.admitWorker(ctx, domain.KindWorker, 0); err != nil {
		t.Fatalf("a spawn with no cap was refused: %v", err)
	}
	release()
	if _, err := svc.admitWorker(ctx, domain.KindWorker, 2); err != nil {
		t.Fatalf("the slot did not come back after release: %v", err)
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
