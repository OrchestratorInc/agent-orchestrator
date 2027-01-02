package codexappserver

import (
	"context"
	"encoding/json"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

func TestCanHibernateRequiresAnEmptyBackgroundTerminalInventory(t *testing.T) {
	const method = "thread/backgroundTerminals/list"
	for _, tc := range []struct {
		name, response string
		ready, wantErr bool
	}{
		{"empty", `{"data":[],"nextCursor":null}`, true, false},
		{"running", `{"data":[{"processId":"63962","osPid":20205}],"nextCursor":null}`, false, false},
		{"more_pages", `{"data":[],"nextCursor":"next"}`, false, false},
		{"missing_data", `{}`, false, true},
		{"null_data", `{"data":null}`, false, true},
		{"malformed", `{"data":{}}`, false, true},
		{"unsupported", "", false, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			d, srv := newTestDriver(t)
			if tc.response == "" {
				srv.replyError(method, -32601, "method not found")
			} else {
				srv.reply(method, tc.response)
			}
			conv, err := d.Start(context.Background(), ports.ChatStartConfig{WorkspacePath: t.TempDir()})
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = conv.Close() }()
			ready, err := conv.(ports.ChatProviderHibernator).CanHibernate(context.Background())
			if ready != tc.ready || (err != nil) != tc.wantErr {
				t.Fatalf("CanHibernate = %v, %v; want %v, error=%v", ready, err, tc.ready, tc.wantErr)
			}
			request := srv.awaitFrame(func(f frame) bool { return f.Method == method })
			var params struct {
				ThreadID string `json:"threadId"`
				Limit    int    `json:"limit"`
			}
			if err := json.Unmarshal(request.Params, &params); err != nil || params.ThreadID != conv.ProviderConversationID() || params.Limit != 1 {
				t.Fatalf("background inventory params = %s, error=%v", request.Params, err)
			}
		})
	}
}

// Codex keeps working on an active goal by itself, so the chat is not idle.
func TestAnActiveGoalBlocksHibernation(t *testing.T) {
	const inventory = "thread/backgroundTerminals/list"
	conv, srv := openConversation(t)
	srv.reply(inventory, `{"data":[]}`)
	srv.reply("thread/goal/get", activeGoal)
	if _, err := conv.Goal(context.Background()); err != nil {
		t.Fatalf("Goal: %v", err)
	}
	if ready, err := conv.CanHibernate(context.Background()); ready || err != nil || srv.sentMethod(inventory) {
		t.Fatalf("active goal: CanHibernate = %v, %v", ready, err)
	}
}

func TestLateTurnRepliesDoNotBlockHibernation(t *testing.T) {
	ctx := t.Context()
	d, srv := newTestDriver(t)
	srv.mu.Lock()
	delete(srv.responses, "turn/start")
	srv.mu.Unlock()
	const inventory = "thread/backgroundTerminals/list"
	srv.reply(inventory, `{"data":[]}`)
	opened, err := d.Start(ctx, ports.ChatStartConfig{WorkspacePath: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = opened.Close() }()
	conv := opened.(*conversation)
	started := make(chan error, 1)
	go func() {
		_, err := conv.SendTurn(ctx, ports.ChatUserMessage{Text: "start"})
		started <- err
	}()
	start := srv.awaitFrame(func(f frame) bool { return f.Method == "turn/start" })
	srv.push(`{"method":"turn/started","params":{"threadId":"thread-1","turn":{"id":"turn-1","status":"inProgress","items":[]}}}`)
	nextEvent(t, conv.Events(), ports.ChatEventTurnStarted)
	if ready, err := conv.CanHibernate(ctx); ready || err != nil || srv.sentMethod(inventory) {
		t.Fatalf("live turn: CanHibernate = %v, %v", ready, err)
	}
	steered := make(chan error, 1)
	go func() {
		_, err := conv.Steer(ctx, "turn-1", ports.ChatUserMessage{Text: "steer"})
		steered <- err
	}()
	steer := srv.awaitFrame(func(f frame) bool { return f.Method == "turn/steer" })
	srv.push(`{"method":"turn/completed","params":{"threadId":"thread-1","turn":{"id":"turn-1","status":"completed","items":[]}}}`)
	nextEvent(t, conv.Events(), ports.ChatEventTurnCompleted)
	srv.push(`{"id":` + string(*start.ID) + `,"result":{"turn":{"id":"turn-1"}}}`)
	if err := <-started; err != nil {
		t.Fatal(err)
	}
	srv.push(`{"id":` + string(*steer.ID) + `,"result":{"turnId":"turn-1"}}`)
	if err := <-steered; err != nil {
		t.Fatal(err)
	}
	if ready, err := conv.CanHibernate(ctx); !ready || err != nil || !srv.sentMethod(inventory) {
		t.Fatalf("completed turn: CanHibernate = %v, %v", ready, err)
	}
}
