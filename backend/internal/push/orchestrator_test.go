package push

import (
	"context"
	"encoding/json"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/mobilebridge"
)

type fakeOrchestrators struct {
	mode       domain.OrchestratorMode
	sessions   map[domain.SessionID]domain.SessionRecord
	identities map[domain.ProjectID]Orchestrator
}

func (f fakeOrchestrators) OrchestratorMode(context.Context) domain.OrchestratorMode { return f.mode }

func (f fakeOrchestrators) GetSession(_ context.Context, id domain.SessionID) (domain.SessionRecord, bool, error) {
	rec, ok := f.sessions[id]
	return rec, ok, nil
}

func (f fakeOrchestrators) OrchestratorIdentity(_ context.Context, id domain.ProjectID) (Orchestrator, bool) {
	o, ok := f.identities[id]
	return o, ok
}

func orchestratorFixture(mode domain.OrchestratorMode) fakeOrchestrators {
	return fakeOrchestrators{
		mode: mode,
		sessions: map[domain.SessionID]domain.SessionRecord{
			"rel-orch": {ID: "rel-orch", ProjectID: "release-app", Kind: domain.KindOrchestrator},
			"rel-1":    {ID: "rel-1", ProjectID: "release-app", Kind: domain.KindWorker, ParentSessionID: "rel-orch"},
			"rel-2":    {ID: "rel-2", ProjectID: "release-app", Kind: domain.KindWorker},
			"old-orch": {ID: "old-orch", ProjectID: "release-app", Kind: domain.KindOrchestrator, IsTerminated: true},
			"rel-3":    {ID: "rel-3", ProjectID: "release-app", Kind: domain.KindWorker, ParentSessionID: "old-orch"},
			"rel-4":    {ID: "rel-4", ProjectID: "release-app", Kind: domain.KindWorker, ParentSessionID: "rel-2"},
			"web-orch": {ID: "web-orch", ProjectID: "web", Kind: domain.KindOrchestrator},
		},
		identities: map[domain.ProjectID]Orchestrator{
			"release-app": {ID: "6f1c", Name: "Juno", Look: "violet.listener"},
		},
	}
}

// pushFor runs one notification through a dispatcher and returns its message.
func pushFor(t *testing.T, src Orchestrators, rec domain.NotificationRecord) Message {
	t.Helper()
	sub := &fakeSubscriber{ch: make(chan domain.NotificationEvent, 1)}
	store := &fakeDeviceStore{devices: []mobilebridge.PushDevice{{Token: "ExponentPushToken[a]", HostName: "Mac"}}}
	sender := newFakeSender([]Ticket{{Status: "ok"}})
	d := NewDispatcher(sub, store, sender, "h_a", nil).WithOrchestrators(src)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go d.Run(ctx)
	sub.ch <- created(rec)
	sender.waitSent(t)
	sender.mu.Lock()
	defer sender.mu.Unlock()
	if len(sender.gotMsgs) != 1 {
		t.Fatalf("messages = %d, want 1", len(sender.gotMsgs))
	}
	return sender.gotMsgs[0]
}

var orchestratorKeys = []string{"orchestratorName", "orchestratorLook", "orchestratorId", "ownerSessionId"}

func TestPushNamesTheV2OrchestratorItBelongsTo(t *testing.T) {
	for name, tc := range map[string]struct {
		session domain.SessionID
		body    string
	}{
		"its own session":     {"rel-orch", "Needs your input\nWhich provider?\nMac"},
		"a worker it started": {"rel-1", "Fix login needs your input\nWhich provider?\nMac"},
	} {
		session := tc.session
		msg := pushFor(t, orchestratorFixture(domain.OrchestratorModeV2), domain.NotificationRecord{
			ID: "ntf_1", SessionID: session, ProjectID: "release-app", Type: domain.NotificationNeedsInput, Title: "Fix login needs your input", Body: "Which provider?",
		})
		want := map[string]string{"orchestratorName": "Juno", "orchestratorLook": "violet.listener", "orchestratorId": "6f1c", "ownerSessionId": "rel-orch"}
		for key, value := range want {
			if msg.Data[key] != value {
				t.Errorf("%s: data[%s] = %v, want %q", name, key, msg.Data[key], value)
			}
		}
		if !msg.MutableContent {
			t.Errorf("%s: mutableContent not set", name)
		}
		if msg.Data["sessionId"] != string(session) || msg.Title != "Juno" || msg.Body != tc.body {
			t.Errorf("%s: push = %+v", name, msg)
		}
	}
}

func TestPushLeavesOutAnOrchestratorItDoesNotBelongTo(t *testing.T) {
	v2 := orchestratorFixture(domain.OrchestratorModeV2)
	for name, tc := range map[string]struct {
		src     Orchestrators
		session domain.SessionID
	}{
		"V1 orchestrator":                 {orchestratorFixture(domain.OrchestratorModeV1), "rel-orch"},
		"worker the user started":         {v2, "rel-2"},
		"worker another worker started":   {v2, "rel-4"},
		"worker of an ended orchestrator": {v2, "rel-3"},
		"orchestrator shown as a project": {v2, "web-orch"},
		"unknown session":                 {v2, "gone"},
		"no session":                      {v2, ""},
		"no orchestrator source":          {nil, "rel-orch"},
	} {
		msg := pushFor(t, tc.src, domain.NotificationRecord{ID: "ntf_1", SessionID: tc.session, ProjectID: "release-app", Type: domain.NotificationNeedsInput})
		for _, key := range orchestratorKeys {
			if _, ok := msg.Data[key]; ok {
				t.Errorf("%s: data has %s = %v", name, key, msg.Data[key])
			}
		}
		if msg.MutableContent {
			t.Errorf("%s: mutableContent set", name)
		}
		body, err := json.Marshal(msg)
		if err != nil {
			t.Fatal(err)
		}
		var fields map[string]any
		if err := json.Unmarshal(body, &fields); err != nil {
			t.Fatal(err)
		}
		if _, ok := fields["mutableContent"]; ok {
			t.Errorf("%s: wire payload has mutableContent: %s", name, body)
		}
	}
}

func TestPushOmitsAnUnsetLookAndID(t *testing.T) {
	src := orchestratorFixture(domain.OrchestratorModeV2)
	src.identities["release-app"] = Orchestrator{Name: "release-app"}
	msg := pushFor(t, src, domain.NotificationRecord{ID: "ntf_1", SessionID: "rel-orch", ProjectID: "release-app"})
	if msg.Data["orchestratorName"] != "release-app" || msg.Data["ownerSessionId"] != "rel-orch" {
		t.Fatalf("data = %+v", msg.Data)
	}
	for _, key := range []string{"orchestratorLook", "orchestratorId"} {
		if _, ok := msg.Data[key]; ok {
			t.Errorf("data has empty %s", key)
		}
	}
}
