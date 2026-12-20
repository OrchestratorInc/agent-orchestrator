package session

import (
	"context"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

// The first-run chat's own agent must not take the install's first-session
// milestone: the person's first session of their own keeps it.
func TestRoutineSpawnLeavesFirstSessionToThePersonsSession(t *testing.T) {
	st := newFakeStore()
	st.projects["mer"] = domain.ProjectRecord{ID: "mer"}
	sink := &fakeTelemetrySink{}
	milestones := memMilestones{}
	svc := NewWithDeps(Deps{Manager: &fakeCommander{}, Store: st, Telemetry: sink, Milestones: milestones})

	if _, _, _, err := svc.Spawn(context.Background(), ports.SpawnConfig{Kind: domain.KindWorker, Harness: "claude-code", RequestedOutput: domain.RequestedOutputRoutine}); err != nil {
		t.Fatalf("routine Spawn: %v", err)
	}
	if got, ok := spawnedFirstForInstall(t, sink); ok {
		t.Fatalf("routine first_for_install = %#v, want absent", got)
	}
	if milestones["session_spawned"] {
		t.Fatal("routine spawn claimed the install's first-session marker")
	}
	for _, ev := range sink.events {
		if ev.Name == "ao.sessions.first_spawned" {
			t.Fatal("routine spawn sent ao.sessions.first_spawned")
		}
	}

	// Its row is in the store when the person starts their first session.
	st.sessions["routine-1"] = domain.SessionRecord{ID: "routine-1", RequestedOutput: domain.RequestedOutputRoutine}
	if _, _, _, err := svc.Spawn(context.Background(), ports.SpawnConfig{ProjectID: "mer"}); err != nil {
		t.Fatalf("project Spawn: %v", err)
	}
	if got, _ := spawnedFirstForInstall(t, sink); got != true {
		t.Fatalf("person's first session first_for_install = %#v, want true", got)
	}
	if !svc.onlySession(context.Background(), "other") {
		t.Fatal("onlySession counts the routine session as another session")
	}
	// A session stored by the removed onboarding chat is exempt the same way.
	st.sessions["onboarding-1"] = domain.SessionRecord{ID: "onboarding-1", RequestedOutput: domain.RequestedOutputLegacyOnboarding}
	if !svc.onlySession(context.Background(), "other") {
		t.Fatal("onlySession counts a stored onboarding session as another session")
	}
}
