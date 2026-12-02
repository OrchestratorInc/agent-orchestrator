package deliverytelemetry

import (
	"context"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// clockRecorder returns a recorder whose clock the test moves.
func clockRecorder() (*Recorder, *captureSink, *time.Time) {
	sink := &captureSink{}
	r := New(sink, &fakeStore{})
	now := t0
	r.now = func() time.Time { return now }
	return r, sink, &now
}

var workerFacts = FirstOutputFacts{Kind: "worker", Harness: "claude-code", Mode: "terminal", CreatedBy: "user"}

func TestFirstOutputTimesFromTheAcceptedSpawn(t *testing.T) {
	r, sink, now := clockRecorder()
	rec := domain.SessionRecord{ID: "ao-1", ProjectID: "my-app"}
	// Usable 4s after the spawn was accepted.
	r.SpawnAccepted(rec, workerFacts, 4*time.Second)
	*now = now.Add(9 * time.Second)
	r.AgentOutput("ao-1")
	r.AgentOutput("ao-1") // a later output is not a first output

	ev := sink.only(t, "ao.sessions.first_output")
	if ev.Payload["first_output_ms"] != int64(13000) {
		t.Fatalf("first_output_ms = %#v, want 13000", ev.Payload["first_output_ms"])
	}
	for key, want := range map[string]string{"kind": "worker", "harness": "claude-code", "mode": "terminal", "created_by": "user"} {
		if ev.Payload[key] != want {
			t.Fatalf("%s = %#v, want %q", key, ev.Payload[key], want)
		}
	}
	if ev.SessionID == nil || *ev.SessionID != "ao-1" || ev.ProjectID == nil || *ev.ProjectID != "my-app" {
		t.Fatalf("ids = %v %v, want the session and its project", ev.SessionID, ev.ProjectID)
	}
}

func TestFirstOutputBeforeTheSpawnIsReportedUsable(t *testing.T) {
	r, sink, now := clockRecorder()
	r.AgentOutput("ao-2")
	*now = now.Add(2 * time.Second)
	// Accepted 5s ago: the output came 3s after acceptance.
	r.SpawnAccepted(domain.SessionRecord{ID: "ao-2"}, FirstOutputFacts{Kind: "standalone", Harness: "codex", Mode: "chat"}, 5*time.Second)
	ev := sink.only(t, "ao.sessions.first_output")
	if ev.Payload["first_output_ms"] != int64(3000) {
		t.Fatalf("first_output_ms = %#v, want 3000", ev.Payload["first_output_ms"])
	}
	if ev.ProjectID != nil {
		t.Fatalf("a standalone session carried a project: %v", *ev.ProjectID)
	}
	if _, ok := ev.Payload["created_by"]; ok {
		t.Fatal("an unknown creator was reported")
	}
}

func TestFirstOutputIgnoresOutputFromBeforeTheSpawn(t *testing.T) {
	r, sink, now := clockRecorder()
	// Output of an earlier, failed attempt under the same session.
	r.AgentOutput("ao-3")
	*now = now.Add(time.Minute)
	r.SpawnAccepted(domain.SessionRecord{ID: "ao-3"}, workerFacts, 10*time.Second)
	if len(sink.events) != 0 {
		t.Fatalf("an output older than the spawn was reported: %+v", sink.events)
	}
	*now = now.Add(5 * time.Second)
	r.AgentOutput("ao-3")
	if got := sink.only(t, "ao.sessions.first_output").Payload["first_output_ms"]; got != int64(15000) {
		t.Fatalf("first_output_ms = %#v, want 15000", got)
	}
}

func TestFirstOutputReportsNothingWithoutBothHalves(t *testing.T) {
	r, sink, now := clockRecorder()
	// A session that was never timed (a restore, or an unprompted start).
	r.AgentOutput("old")
	// A start that ended before its agent said anything.
	r.SpawnAccepted(domain.SessionRecord{ID: "killed"}, workerFacts, 0)
	r.SessionEnded(context.Background(), domain.SessionRecord{ID: "killed", Kind: domain.KindWorker}, EndKilled)
	r.AgentOutput("killed")
	// A start whose first output came after the window.
	r.SpawnAccepted(domain.SessionRecord{ID: "slow"}, workerFacts, 0)
	*now = now.Add(firstOutputWindow + time.Second)
	r.AgentOutput("slow")
	for _, ev := range sink.events {
		if ev.Name == "ao.sessions.first_output" {
			t.Fatalf("first output reported for %v", *ev.SessionID)
		}
	}
}

// The 30-minute window also holds for an output that arrived before the slow
// start was reported usable, and such a start is not kept waiting.
func TestFirstOutputBeforeUsableKeepsTheWindow(t *testing.T) {
	r, sink, now := clockRecorder()
	r.AgentOutput("slow-start")
	*now = now.Add(5 * time.Minute)
	// Accepted 40 minutes ago, so the output came 35 minutes after acceptance.
	r.SpawnAccepted(domain.SessionRecord{ID: "slow-start"}, workerFacts, 40*time.Minute)
	// Accepted past the window, with no output yet: nothing left to time.
	r.SpawnAccepted(domain.SessionRecord{ID: "slower-start"}, workerFacts, firstOutputWindow+time.Minute)
	if len(r.firstOutput.pending) != 0 {
		t.Fatalf("starts past the window kept waiting: %d", len(r.firstOutput.pending))
	}
	*now = now.Add(time.Second)
	r.AgentOutput("slow-start")
	r.AgentOutput("slower-start")
	for _, ev := range sink.events {
		if ev.Name == "ao.sessions.first_output" {
			t.Fatalf("first output reported past the window for %v: %v", *ev.SessionID, ev.Payload["first_output_ms"])
		}
	}
}

func TestFirstOutputIsSafeWithoutASink(t *testing.T) {
	var nilRecorder *Recorder
	nilRecorder.SpawnAccepted(domain.SessionRecord{ID: "x"}, workerFacts, 0)
	nilRecorder.AgentOutput("x")
	New(nil, nil).AgentOutput("x")
}

func TestFirstOutputMapsStayBounded(t *testing.T) {
	r, _, now := clockRecorder()
	for i := 0; i < maxFirstOutputEntries+50; i++ {
		id := domain.SessionID("s-" + time.Duration(i).String())
		r.AgentOutput(id)
		r.SpawnAccepted(domain.SessionRecord{ID: id + "-p"}, workerFacts, 0)
		*now = now.Add(time.Millisecond)
	}
	if len(r.firstOutput.outputs) > maxFirstOutputEntries || len(r.firstOutput.pending) > maxFirstOutputEntries {
		t.Fatalf("maps grew past the cap: outputs %d pending %d", len(r.firstOutput.outputs), len(r.firstOutput.pending))
	}
	// Once the windows pass, pruning makes room again.
	*now = now.Add(firstOutputWindow + time.Minute)
	r.AgentOutput("fresh")
	if _, ok := r.firstOutput.outputs["fresh"]; !ok || len(r.firstOutput.pending) != 0 {
		t.Fatalf("expired entries were not pruned: outputs %d pending %d", len(r.firstOutput.outputs), len(r.firstOutput.pending))
	}
}
