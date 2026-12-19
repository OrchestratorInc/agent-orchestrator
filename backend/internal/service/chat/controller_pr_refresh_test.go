package chat

import (
	"context"
	"fmt"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

func TestCommandDetailMayChangePR(t *testing.T) {
	for _, tc := range []struct {
		detail string
		want   bool
	}{
		{`{"command":"gh pr merge --squash"}`, true},
		{`{"command":"git push"}`, true},
		{`{"command":"gh pr view"}`, false},
		{`{"path":"a.go"}`, false},
		{`not json`, false},
		{``, false},
	} {
		if got := commandDetailMayChangePR([]byte(tc.detail)); got != tc.want {
			t.Errorf("commandDetailMayChangePR(%q) = %v, want %v", tc.detail, got, tc.want)
		}
	}
}

// projectingStore applies a provider event without a database.
type projectingStore struct{ Store }

func (projectingStore) UpsertActivity(context.Context, string, string, domain.ConversationActivity, time.Time) error {
	return nil
}

func (projectingStore) ProjectProviderEvent(ctx context.Context, _ string, _ domain.SessionID, _, _, _, _ string, _ time.Time, project func(context.Context) error) (bool, error) {
	return true, project(ctx)
}

// A PR is attached only from a creation command the provider reports as
// finished successfully just now. Anything else that carries the same URL, a
// failed or still-running command, a read, a replay of earlier history, or a
// reviewer's conversation, attaches nothing.
func TestFinishedCommandReportsThePRsItCreated(t *testing.T) {
	const pr7, pr8 = "https://github.com/acme/repo/pull/7", "https://github.com/acme/repo/pull/8"
	detail := func(command, output, exit string) []byte {
		return fmt.Appendf(nil, `{"command":%q,"output":%q%s}`, command, output, exit)
	}
	command := func(kind ports.ChatEventKind, status domain.ActivityStatus, detail []byte) ports.ChatEvent {
		return ports.ChatEvent{Kind: kind, ProviderEventID: "e1", ProviderItemID: "item-1",
			ActivityKind: domain.ActivityKindCommand, ActivityStatus: status, Detail: detail}
	}
	created := detail("gh pr create --fill", pr7+"\n", `,"exitCode":0`)
	done, completed := ports.ChatEventActivityCompleted, domain.ActivityStatusCompleted
	for _, tc := range []struct {
		name    string
		event   ports.ChatEvent
		history bool
		review  string
		want    []string
	}{
		{name: "successful create", event: command(done, completed, created), want: []string{pr7}},
		{name: "no exit code reported", event: command(done, completed, detail("glab mr create --fill", pr7, "")), want: []string{pr7}},
		{name: "back-to-back creates in one command", event: command(done, completed, detail("gh pr create -H perf/a --fill && gh pr create -H perf/b --fill", pr7+"\n"+pr8+"\n", `,"exitCode":0`)), want: []string{pr7, pr8}},
		{name: "failed command", event: command(done, domain.ActivityStatusFailed, created)},
		{name: "non-zero exit code", event: command(done, completed, detail("gh pr create --fill", pr7, `,"exitCode":1`))},
		{name: "unreadable exit code", event: command(done, completed, detail("gh pr create --fill", pr7, `,"exitCode":"0"`))},
		{name: "still running", event: command(ports.ChatEventActivityStarted, domain.ActivityStatusRunning, created)},
		{name: "read-only command", event: command(done, completed, detail("gh pr view 7 --json url -q .url", pr7, `,"exitCode":0`))},
		{name: "replayed history", event: command(done, completed, created), history: true},
		{name: "reviewer conversation", event: command(done, completed, created), review: "review-1"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var got []string
			c := &Controller{
				sessionID: "ao-1", reviewID: tc.review, store: projectingStore{},
				newID: func() string { return "id" }, now: time.Now,
				prCreated: func(id domain.SessionID, urls []string) {
					if id != "ao-1" {
						t.Errorf("reported for session %q", id)
					}
					got = append(got, urls...)
				},
			}
			var err error
			if tc.history {
				err = c.projectNativeHistory(context.Background(), []ports.ChatEvent{tc.event})
			} else {
				err = c.apply(context.Background(), tc.event)
			}
			if err != nil {
				t.Fatal(err)
			}
			if fmt.Sprint(got) != fmt.Sprint(tc.want) {
				t.Fatalf("created PRs = %v, want %v", got, tc.want)
			}
		})
	}
}

func TestFinishedCommandRequestsPRRefresh(t *testing.T) {
	mergeDetail := []byte(`{"command":"gh pr merge 10655 --squash --admin --delete-branch"}`)
	command := func(kind ports.ChatEventKind, status domain.ActivityStatus, detail []byte) ports.ChatEvent {
		return ports.ChatEvent{Kind: kind, ProviderEventID: "e1", ProviderItemID: "item-1",
			ActivityKind: domain.ActivityKindCommand, ActivityStatus: status, Detail: detail}
	}
	done := ports.ChatEventActivityCompleted
	for _, tc := range []struct {
		name    string
		event   ports.ChatEvent
		history bool
		want    bool
	}{
		{name: "completed merge", event: command(done, domain.ActivityStatusCompleted, mergeDetail), want: true},
		{name: "failed worktree merge", event: command(done, domain.ActivityStatusFailed, mergeDetail), want: true},
		{name: "cancelled merge", event: command(done, domain.ActivityStatusCancelled, mergeDetail), want: false},
		{name: "still running", event: command(ports.ChatEventActivityStarted, domain.ActivityStatusRunning, mergeDetail), want: false},
		{name: "read-only command", event: command(done, domain.ActivityStatusCompleted, []byte(`{"command":"gh pr view 10655"}`)), want: false},
		{name: "replayed history", event: command(done, domain.ActivityStatusCompleted, mergeDetail), history: true, want: false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			called := false
			c := &Controller{
				sessionID: "ao-1", store: projectingStore{},
				newID: func() string { return "id" }, now: time.Now,
				prChanged: func(id domain.SessionID) {
					if id != "ao-1" {
						t.Errorf("reported for session %q", id)
					}
					called = true
				},
			}
			var err error
			if tc.history {
				err = c.projectNativeHistory(context.Background(), []ports.ChatEvent{tc.event})
			} else {
				err = c.apply(context.Background(), tc.event)
			}
			if err != nil {
				t.Fatal(err)
			}
			if called != tc.want {
				t.Fatalf("prChanged called = %v, want %v", called, tc.want)
			}
		})
	}
}
