package codexreader

import (
	"encoding/json"
	"errors"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

const (
	spawnStartedParams   = `{"threadId":"thread-1","turnId":"root-turn","item":{"type":"collabAgentToolCall","id":"call-spawn","tool":"spawnAgent","status":"inProgress","senderThreadId":"thread-1","receiverThreadIds":[],"prompt":"Check the build\nThen report back.","model":"gpt-test","agentsStates":{}}}`
	spawnCompletedParams = `{"threadId":"thread-1","turnId":"root-turn","item":{"type":"collabAgentToolCall","id":"call-spawn","tool":"spawnAgent","status":"completed","senderThreadId":"thread-1","receiverThreadIds":["child-1"],"prompt":"Check the build\nThen report back.","agentsStates":{"child-1":{"status":"running"}}}}`
)

type detailFields struct {
	ParentProviderItemID string         `json:"parentProviderItemId"`
	ChildTurn            bool           `json:"childTurn"`
	NestedAgent          bool           `json:"nestedAgent"`
	ProviderToolName     string         `json:"providerToolName"`
	Background           bool           `json:"background"`
	Text                 string         `json:"text"`
	Output               string         `json:"output"`
	Input                map[string]any `json:"input"`
}

func decodeDetail(t *testing.T, ev ports.ChatEvent) detailFields {
	t.Helper()
	var fields detailFields
	if len(ev.Detail) > 0 {
		if err := json.Unmarshal(ev.Detail, &fields); err != nil {
			t.Fatalf("decode detail %s: %v", ev.Detail, err)
		}
	}
	return fields
}

func TestNormalizeSpawnAgentIsALaunch(t *testing.T) {
	started := normalizeOne(t, "item/started", spawnStartedParams)
	if started.ActivityKind != domain.ActivityKindMCPTool || started.Summary != "Check the build" || started.ProviderItemID != "call-spawn" {
		t.Fatalf("spawn started -> %+v", started)
	}
	detail := decodeDetail(t, started)
	if detail.ProviderToolName != "spawnAgent" || !detail.Background || detail.Input["prompt"] != "Check the build\nThen report back." {
		t.Fatalf("spawn detail = %s", started.Detail)
	}

	failed := normalizeOne(t, "item/completed", `{"threadId":"thread-1","turnId":"root-turn","item":{"type":"collabAgentToolCall","id":"call-spawn","tool":"spawnAgent","status":"failed","senderThreadId":"thread-1","receiverThreadIds":[],"agentsStates":{"x":{"status":"errored","message":"agent limit reached"}}}}`)
	if failed.ActivityStatus != domain.ActivityStatusFailed || decodeDetail(t, failed).Output != "agent limit reached" {
		t.Fatalf("failed spawn -> %+v detail %s", failed, failed.Detail)
	}

	// The other multi-agent tools are the parent managing its children, not work.
	normalizeNone(t, "item/completed", `{"threadId":"thread-1","turnId":"root-turn","item":{"type":"collabAgentToolCall","id":"call-wait","tool":"wait","status":"completed","senderThreadId":"thread-1","receiverThreadIds":["child-1"],"agentsStates":{}}}`)
	// The other v2 kinds report on a child that already has its launch.
	normalizeNone(t, "item/completed", `{"threadId":"thread-1","turnId":"root-turn","item":{"type":"subAgentActivity","id":"act-2","kind":"interacted","agentThreadId":"child-v2","agentPath":"/root/alpha_task"}}`)
}

func TestSubagentRouterLeavesUnclaimedThreadsAlone(t *testing.T) {
	r := NewRouter(func(id string) string { return id })
	ev := ports.ChatEvent{Kind: ports.ChatEventActivityStarted, ProviderTurnID: "other-turn", ProviderItemID: "x"}
	out := r.Route("root", "guardian", ev)
	if len(out) != 1 || out[0].ProviderTurnID != "other-turn" || out[0].Detail != nil {
		t.Fatalf("unclaimed thread rewritten: %+v", out)
	}

	// A spawn in flight holds an unknown thread; one that names another child
	// releases it unfiled.
	r.Observe(Notification{Method: "item/started", Params: json.RawMessage(spawnStartedParams)}, "thread-1")
	if out := r.Route("thread-1", "guardian", ev); out != nil {
		t.Fatalf("held event emitted early: %+v", out)
	}
	r.Observe(Notification{Method: "item/completed", Params: json.RawMessage(spawnCompletedParams)}, "thread-1")
	released := r.Release()
	if len(released) != 1 || released[0].Detail != nil || released[0].ProviderTurnID != "other-turn" {
		t.Fatalf("released = %+v", released)
	}
}

func TestSubagentHandbackCarriesAFailure(t *testing.T) {
	r := NewRouter(func(id string) string { return "scoped:" + id })
	r.launchOf["child-1"] = "call-spawn"
	r.origin["call-spawn"] = "thread-1"
	out := r.Route("thread-1", "child-1", ports.ChatEvent{
		Kind: ports.ChatEventTurnCompleted, ProviderTurnID: "child-turn", ProviderConversationID: "child-1",
		TurnState: domain.TurnStateFailed, Err: errors.New("context window exceeded"),
	})
	if len(out) != 2 || out[1].Kind != ports.ChatEventTurnCompleted {
		t.Fatalf("out = %+v", out)
	}
	handback := out[0]
	detail := decodeDetail(t, handback)
	if handback.ActivityStatus != domain.ActivityStatusFailed || handback.ProviderTurnID != "child-turn" ||
		detail.ParentProviderItemID != "scoped:call-spawn" || detail.Input["message"] != "context window exceeded" {
		t.Fatalf("hand-back = %+v detail %s", handback, handback.Detail)
	}
}

// A nested spawn can start and finish on a child thread before the outer spawn
// names that thread. The grandchild's steps wait until the inner launch they hang
// from can go out, then keep their own turn.
func TestNestedLaunchStepsWaitForTheirChainToReachTheRoot(t *testing.T) {
	r := NewRouter(func(id string) string { return id })
	observe := func(method, params string) {
		r.Observe(Notification{Method: method, Params: json.RawMessage(params)}, "thread-1")
	}
	observe("item/started", spawnStartedParams)
	observe("item/started", `{"threadId":"child-1","turnId":"child-turn","item":{"type":"collabAgentToolCall","id":"call-inner","tool":"spawnAgent","status":"inProgress","receiverThreadIds":[]}}`)
	observe("item/completed", `{"threadId":"child-1","turnId":"child-turn","item":{"type":"collabAgentToolCall","id":"call-inner","tool":"spawnAgent","status":"completed","receiverThreadIds":["grandchild-1"]}}`)

	// The grandchild is named, but its chain does not reach the root yet: the step
	// waits rather than go out ahead of the launch it hangs from.
	step := ports.ChatEvent{Kind: ports.ChatEventActivityStarted, ProviderTurnID: "grandchild-turn", ProviderItemID: "gc-cmd"}
	if out := r.Route("thread-1", "grandchild-1", step); out != nil {
		t.Fatalf("grandchild step went out before its chain reached the root: %+v", out)
	}
	observe("item/completed", spawnCompletedParams)
	out := r.Release()
	if len(out) != 1 || out[0].ProviderTurnID != "grandchild-turn" || decodeDetail(t, out[0]).ParentProviderItemID != "call-inner" {
		t.Fatalf("released grandchild step = %+v", out)
	}

	// Once the chain is complete, a later step goes straight out.
	out = r.Route("thread-1", "grandchild-1", ports.ChatEvent{
		Kind: ports.ChatEventActivityStarted, ProviderTurnID: "grandchild-turn", ProviderItemID: "gc-cmd-2",
	})
	if len(out) != 1 || out[0].ProviderTurnID != "grandchild-turn" {
		t.Fatalf("grandchild step after placement = %+v", out)
	}
	for _, linked := range []bool{false, true} {
		r.LinkAllEvents = linked
		for _, kind := range []ports.ChatEventKind{ports.ChatEventMessageDelta, ports.ChatEventCommandOutputDelta, ports.ChatEventTurnCompleted} {
			for _, event := range r.Route("thread-1", "grandchild-1", ports.ChatEvent{Kind: kind, ProviderTurnID: "grandchild-turn", ProviderItemID: "stream", Delta: "chunk"}) {
				if event.Kind == ports.ChatEventActivityStarted || event.Kind == ports.ChatEventActivityCompleted {
					continue
				}
				if linked && decodeDetail(t, event).ParentProviderItemID != "call-inner" || !linked && len(event.Detail) != 0 {
					t.Fatalf("child stream link mode=%v event=%+v", linked, event)
				}
			}
		}
	}
}

// The v2 protocol names a child's thread as soon as it exists, so a grandchild's
// launch can arrive before the launch of the child that made it. No spawn is in
// flight, but the child was announced: the grandchild's steps wait for the
// child's launch and go out after the inner launch they hang from.
func TestNestedV2StepsWaitForAnAnnouncedAncestor(t *testing.T) {
	r := NewRouter(func(id string) string { return id })
	observe := func(method, params string) {
		r.Observe(Notification{Method: method, Params: json.RawMessage(params)}, "thread-1")
	}
	const innerLaunch = `{"threadId":"child-v2","turnId":"child-turn","item":{"type":"subAgentActivity","id":"act-inner","kind":"started","agentThreadId":"grandchild-v2","agentPath":"/root/alpha/beta"}}`
	observe("thread/started", `{"thread":{"id":"child-v2","parentThreadId":"thread-1"}}`)
	observe("thread/started", `{"thread":{"id":"grandchild-v2","parentThreadId":"child-v2"}}`)
	observe("item/completed", innerLaunch)

	launch := ports.ChatEvent{Kind: ports.ChatEventActivityCompleted, ProviderTurnID: "child-turn", ProviderItemID: "act-inner"}
	if out := r.Route("thread-1", "child-v2", launch); out != nil {
		t.Fatalf("inner launch went out before its child was placed: %+v", out)
	}
	step := ports.ChatEvent{Kind: ports.ChatEventActivityStarted, ProviderTurnID: "grandchild-turn", ProviderItemID: "gc-cmd"}
	if out := r.Route("thread-1", "grandchild-v2", step); out != nil {
		t.Fatalf("grandchild step went out while its parent's launch could still arrive: %+v", out)
	}

	observe("item/completed", `{"threadId":"thread-1","turnId":"root-turn","item":{"type":"subAgentActivity","id":"act-alpha","kind":"started","agentThreadId":"child-v2","agentPath":"/root/alpha"}}`)
	out := r.Release()
	if len(out) != 2 || out[0].ProviderItemID != "act-inner" || out[1].ProviderItemID != "gc-cmd" {
		t.Fatalf("released = %+v", out)
	}
	if decodeDetail(t, out[0]).ParentProviderItemID != "act-alpha" || decodeDetail(t, out[1]).ParentProviderItemID != "act-inner" {
		t.Fatalf("released chain = %s, %s", out[0].Detail, out[1].Detail)
	}
	if out[1].ProviderTurnID != "grandchild-turn" {
		t.Fatalf("grandchild step turn = %q", out[1].ProviderTurnID)
	}
}

// An announced child that no launch names by the end of the root turn goes out
// as it was, so nothing waits forever.
func TestAnnouncedChildWithoutALaunchIsReleasedAtTurnEnd(t *testing.T) {
	r := NewRouter(func(id string) string { return id })
	r.Observe(Notification{Method: "thread/started", Params: json.RawMessage(`{"thread":{"id":"guardian-1","parentThreadId":"thread-1"}}`)}, "thread-1")
	step := ports.ChatEvent{Kind: ports.ChatEventActivityStarted, ProviderTurnID: "g-turn", ProviderItemID: "g-step"}
	if out := r.Route("thread-1", "guardian-1", step); out != nil {
		t.Fatalf("announced child's step went out before its launch could name it: %+v", out)
	}
	r.Route("thread-1", "thread-1", ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: "root-turn"})
	out := r.Release()
	if len(out) != 1 || out[0].ProviderTurnID != "g-turn" || out[0].Detail != nil {
		t.Fatalf("released = %+v", out)
	}
}
