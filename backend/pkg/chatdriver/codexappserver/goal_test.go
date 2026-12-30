package codexappserver

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

const activeGoal = `{"goal":{"threadId":"thread-1","objective":"Ship it","status":"active",` +
	`"tokenBudget":5000,"tokensUsed":0,"timeUsedSeconds":0,"createdAt":1,"updatedAt":1700000000}}`

// A new goal must start from nothing: Codex keeps an earlier goal's usage when
// only its objective changes, so the old one is cleared first.
func TestStartGoalClearsTheOldGoalAndSendsAnActiveUserGoal(t *testing.T) {
	conv, srv := openConversation(t)
	srv.reply("thread/goal/get", `{"goal":{"threadId":"thread-1","objective":"Old","status":"paused","tokensUsed":900,"timeUsedSeconds":60,"createdAt":1,"updatedAt":1}}`)
	srv.reply("thread/goal/clear", `{"cleared":true}`)
	srv.reply("thread/goal/set", activeGoal)

	budget := int64(5000)
	goal, err := conv.StartGoal(context.Background(), "  Ship it  ", &budget)
	if err != nil {
		t.Fatalf("StartGoal: %v", err)
	}
	if !srv.sentMethod("thread/goal/clear") {
		t.Fatal("the earlier goal was not cleared")
	}
	set := srv.awaitFrame(func(f frame) bool { return f.Method == "thread/goal/set" })
	var params struct {
		ThreadID    string `json:"threadId"`
		Objective   string `json:"objective"`
		Status      string `json:"status"`
		Origin      string `json:"origin"`
		TokenBudget int64  `json:"tokenBudget"`
	}
	if err := json.Unmarshal(set.Params, &params); err != nil {
		t.Fatalf("thread/goal/set params: %v", err)
	}
	if params.ThreadID != "thread-1" || params.Objective != "Ship it" || params.Status != "active" ||
		params.Origin != "user" || params.TokenBudget != 5000 {
		t.Errorf("thread/goal/set params = %+v", params)
	}
	if goal.Status != ports.ChatGoalActive || goal.Objective != "Ship it" ||
		goal.TokenBudget == nil || *goal.TokenBudget != 5000 {
		t.Errorf("goal = %+v", goal)
	}
	if !goal.UpdatedAt.Equal(time.Unix(1700000000, 0)) {
		t.Errorf("updatedAt = %v", goal.UpdatedAt)
	}
}

// Codex reports its own progress on the goal. The cached copy follows it, so
// reading the goal afterwards needs no provider call.
func TestGoalFollowsCodexNotifications(t *testing.T) {
	conv, srv := openConversation(t)
	srv.reply("thread/goal/get", `{"goal":null}`)
	if goal, err := conv.Goal(context.Background()); err != nil || goal != nil {
		t.Fatalf("Goal = %+v, %v; want none", goal, err)
	}

	srv.push(`{"method":"thread/goal/updated","params":{"threadId":"other","goal":` +
		`{"threadId":"other","objective":"Not ours","status":"active","tokensUsed":1,"timeUsedSeconds":1,"createdAt":1,"updatedAt":1}}}`)
	srv.push(`{"method":"thread/goal/updated","params":{"threadId":"thread-1","goal":` +
		`{"threadId":"thread-1","objective":"Ship it","status":"complete","tokensUsed":1234,"timeUsedSeconds":42,"createdAt":1,"updatedAt":2}}}`)

	deadline := time.Now().Add(5 * time.Second)
	for {
		goal, err := conv.Goal(context.Background())
		if err != nil {
			t.Fatalf("Goal: %v", err)
		}
		if goal != nil {
			if goal.Objective != "Ship it" || goal.Status != ports.ChatGoalComplete ||
				goal.TokensUsed != 1234 || goal.TimeUsed != 42*time.Second {
				t.Fatalf("goal = %+v", goal)
			}
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("the goal update never reached the cache")
		}
		time.Sleep(10 * time.Millisecond)
	}

	srv.push(`{"method":"thread/goal/cleared","params":{"threadId":"thread-1"}}`)
	deadline = time.Now().Add(5 * time.Second)
	for {
		goal, err := conv.Goal(context.Background())
		if err != nil {
			t.Fatalf("Goal: %v", err)
		}
		if goal == nil {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("the cleared goal stayed in the cache")
		}
		time.Sleep(10 * time.Millisecond)
	}
}

// A notification that lands while the first read is in flight is newer than
// that read's answer, so the answer must not replace it.
func TestFirstGoalReadDoesNotOverwriteANewerNotification(t *testing.T) {
	conv, srv := openConversation(t)
	type result struct {
		goal *ports.ChatGoal
		err  error
	}
	done := make(chan result, 1)
	go func() {
		goal, err := conv.Goal(context.Background())
		done <- result{goal, err}
	}()
	get := srv.awaitFrame(func(f frame) bool { return f.Method == "thread/goal/get" })

	srv.push(`{"method":"thread/goal/updated","params":{"threadId":"thread-1","goal":` +
		`{"threadId":"thread-1","objective":"Ship it","status":"active","tokensUsed":1,"timeUsedSeconds":1,"createdAt":1,"updatedAt":2}}}`)
	deadline := time.Now().Add(5 * time.Second)
	for {
		if _, known := conv.goals.read(); known {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("the goal update never reached the cache")
		}
		time.Sleep(10 * time.Millisecond)
	}
	srv.push(`{"id":` + string(*get.ID) + `,"result":{"goal":null}}`)

	got := <-done
	if got.err != nil || got.goal == nil || got.goal.Objective != "Ship it" {
		t.Fatalf("first read = %+v, %v; want the newer goal", got.goal, got.err)
	}
	if goal, err := conv.Goal(context.Background()); err != nil || goal == nil || goal.Objective != "Ship it" {
		t.Fatalf("later read = %+v, %v; want the newer goal", goal, err)
	}
}

// An older Codex without the goal methods is reported as unsupported, not as a
// failure, so the UI can hide goals instead of showing an error.
func TestGoalOnACodexWithoutGoalsIsUnsupported(t *testing.T) {
	conv, srv := openConversation(t)
	srv.replyError("thread/goal/get", -32601, "method not found")

	_, err := conv.Goal(context.Background())
	if !errors.Is(err, ports.ErrChatGoalsUnsupported) {
		t.Fatalf("err = %v, want ErrChatGoalsUnsupported", err)
	}
}

// Codex refuses goals on threads that cannot hold one. That is its decision
// about the request, reported as a refusal.
func TestStartGoalRefusedByCodexIsARefusal(t *testing.T) {
	conv, srv := openConversation(t)
	srv.reply("thread/goal/get", `{"goal":null}`)
	srv.replyError("thread/goal/set", -32600, "goals are not available on ephemeral threads")

	_, err := conv.StartGoal(context.Background(), "Ship it", nil)
	if !isRefusal(err) {
		t.Fatalf("err = %v, want a refusal", err)
	}
}

// A refused replacement must not cost the user the goal they already had.
func TestStartGoalRefusedReplacementRestoresTheOldGoalPaused(t *testing.T) {
	conv, srv := openConversation(t)
	srv.reply("thread/goal/get", `{"goal":{"threadId":"thread-1","objective":"Old","status":"active",`+
		`"tokenBudget":700,"tokensUsed":900,"timeUsedSeconds":60,"createdAt":1,"updatedAt":1}}`)
	srv.reply("thread/goal/clear", `{"cleared":true}`)
	srv.replyErrorOnce("thread/goal/set", -32600, "goals are not available on ephemeral threads")
	srv.reply("thread/goal/set", `{"goal":{"threadId":"thread-1","objective":"Old","status":"paused",`+
		`"tokenBudget":700,"tokensUsed":0,"timeUsedSeconds":0,"createdAt":2,"updatedAt":2}}`)

	_, err := conv.StartGoal(context.Background(), "New", nil)
	if !isRefusal(err) {
		t.Fatalf("err = %v, want a refusal", err)
	}
	var restore struct {
		Objective   string `json:"objective"`
		Status      string `json:"status"`
		Origin      string `json:"origin"`
		TokenBudget int64  `json:"tokenBudget"`
	}
	srv.awaitFrame(func(f frame) bool {
		return f.Method == "thread/goal/set" && json.Unmarshal(f.Params, &restore) == nil && restore.Objective == "Old"
	})
	if restore.Status != "paused" || restore.Origin != "user" || restore.TokenBudget != 700 {
		t.Errorf("restore params = %+v", restore)
	}
	goal, err := conv.Goal(context.Background())
	if err != nil || goal == nil || goal.Objective != "Old" || goal.Status != ports.ChatGoalPaused {
		t.Fatalf("goal after refusal = %+v, %v", goal, err)
	}
}

// A replacement whose reply never came may have been accepted, so the old goal
// is put back only when Codex holds none.
func TestStartGoalWithALostReplyKeepsAnAcceptedReplacement(t *testing.T) {
	conv, srv := openConversation(t)
	srv.respondSequence("thread/goal/get",
		`{"goal":{"threadId":"thread-1","objective":"Old","status":"active","tokensUsed":9,"timeUsedSeconds":6,"createdAt":1,"updatedAt":1}}`,
		`{"goal":{"threadId":"thread-1","objective":"New","status":"active","tokensUsed":0,"timeUsedSeconds":0,"createdAt":2,"updatedAt":2}}`)
	srv.reply("thread/goal/clear", `{"cleared":true}`)

	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() {
		_, err := conv.StartGoal(ctx, "New", nil)
		done <- err
	}()
	srv.awaitFrame(func(f frame) bool { return f.Method == "thread/goal/set" })
	cancel()
	if err := <-done; err == nil {
		t.Fatal("StartGoal succeeded without a reply")
	}

	srv.mu.Lock()
	sets, gets := 0, 0
	for _, f := range srv.seen {
		switch f.Method {
		case "thread/goal/set":
			sets++
		case "thread/goal/get":
			gets++
		}
	}
	srv.mu.Unlock()
	if sets != 1 || gets != 2 {
		t.Fatalf("sent %d sets and %d gets; want the replacement only, then a fresh read", sets, gets)
	}
	if goal, err := conv.Goal(context.Background()); err != nil || goal == nil || goal.Objective != "New" {
		t.Fatalf("goal = %+v, %v; want the accepted replacement", goal, err)
	}
}

func TestStartGoalRefusesBadInputWithoutCallingCodex(t *testing.T) {
	conv, srv := openConversation(t)
	zero := int64(0)

	if _, err := conv.StartGoal(context.Background(), "   ", nil); !isRefusal(err) {
		t.Errorf("blank objective: err = %v, want a refusal", err)
	}
	if _, err := conv.StartGoal(context.Background(), "Ship it", &zero); !isRefusal(err) {
		t.Errorf("zero budget: err = %v, want a refusal", err)
	}
	if _, err := conv.StartGoal(context.Background(), strings.Repeat("é", 4001), nil); !isRefusal(err) {
		t.Errorf("over-long objective: err = %v, want a refusal", err)
	}
	if srv.sentMethod("thread/goal/get") || srv.sentMethod("thread/goal/clear") || srv.sentMethod("thread/goal/set") {
		t.Fatal("Codex was called for bad input")
	}
}

func TestSetGoalStatusOnlyPausesOrResumes(t *testing.T) {
	conv, srv := openConversation(t)
	srv.reply("thread/goal/set", `{"goal":{"threadId":"thread-1","objective":"Ship it","status":"paused",`+
		`"tokensUsed":10,"timeUsedSeconds":3,"createdAt":1,"updatedAt":2}}`)

	if _, err := conv.SetGoalStatus(context.Background(), ports.ChatGoalComplete); !isRefusal(err) {
		t.Fatalf("complete: err = %v, want a refusal", err)
	}
	if srv.sentMethod("thread/goal/set") {
		t.Fatal("thread/goal/set was sent for a status AO cannot set")
	}

	goal, err := conv.SetGoalStatus(context.Background(), ports.ChatGoalPaused)
	if err != nil {
		t.Fatalf("pause: %v", err)
	}
	if goal.Status != ports.ChatGoalPaused {
		t.Errorf("status = %q, want paused", goal.Status)
	}
	set := srv.awaitFrame(func(f frame) bool { return f.Method == "thread/goal/set" })
	var params map[string]any
	if err := json.Unmarshal(set.Params, &params); err != nil {
		t.Fatalf("params: %v", err)
	}
	if params["status"] != "paused" || params["origin"] != "user" {
		t.Errorf("params = %v", params)
	}
	if _, ok := params["objective"]; ok {
		t.Error("pausing resent the objective")
	}
}
