package store_test

import (
	"context"
	"database/sql"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/sqlitetest"
)

func TestAutomationChatCompletionRequiresSuccessfulSettledWork(t *testing.T) {
	for _, tc := range []struct {
		name                         string
		state                        domain.TurnState
		activity                     domain.ActivityState
		queued, openPR, orchestrator bool
		turnOnly                     bool
		reportState                  domain.ReportState
		want                         bool
	}{
		{name: "reported needs input", state: domain.TurnStateCompleted, activity: domain.ActivityIdle, reportState: domain.ReportNeedsInput},
		{name: "reported stuck", state: domain.TurnStateCompleted, activity: domain.ActivityIdle, reportState: domain.ReportStuck},
		{name: "reported blocked", state: domain.TurnStateCompleted, activity: domain.ActivityIdle, reportState: domain.ReportBlocked},
		{name: "success", state: domain.TurnStateCompleted, activity: domain.ActivityIdle, want: true},
		{name: "running", state: domain.TurnStateRunning, activity: domain.ActivityIdle},
		{name: "failed", state: domain.TurnStateFailed, activity: domain.ActivityIdle},
		{name: "interrupted", state: domain.TurnStateInterrupted, activity: domain.ActivityIdle},
		{name: "recovered", state: domain.TurnStateRecovered, activity: domain.ActivityIdle},
		{name: "queued followup", state: domain.TurnStateCompleted, activity: domain.ActivityIdle, queued: true},
		{name: "open PR", state: domain.TurnStateCompleted, activity: domain.ActivityIdle, openPR: true},
		{name: "approval", state: domain.TurnStateCompleted, activity: domain.ActivityBlocked},
		{name: "waiting input", state: domain.TurnStateCompleted, activity: domain.ActivityWaitingInput},
		{name: "active", state: domain.TurnStateCompleted, activity: domain.ActivityActive},
		{name: "orchestrator", state: domain.TurnStateCompleted, activity: domain.ActivityIdle, orchestrator: true, want: true},
		{name: "kept session with open PR", state: domain.TurnStateCompleted, activity: domain.ActivityIdle, openPR: true, turnOnly: true, want: true},
		{name: "kept session reported needs input", state: domain.TurnStateCompleted, activity: domain.ActivityIdle, reportState: domain.ReportNeedsInput, turnOnly: true, want: true},
		{name: "kept session queued followup", state: domain.TurnStateCompleted, activity: domain.ActivityIdle, queued: true, turnOnly: true},
		{name: "kept session failed turn", state: domain.TurnStateFailed, activity: domain.ActivityIdle, turnOnly: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx := context.Background()
			s, session, conversation := seededChatConversation(t)
			session.Kind = domain.KindWorker
			if tc.orchestrator {
				// An orchestrator's turns live in its project's conversation.
				session.Kind = domain.KindOrchestrator
				var err error
				conversation, err = s.CreateConversation(ctx, "conversation-project", domain.ConversationScopeProject, session.ProjectID, session.ID, testNow)
				if err != nil {
					t.Fatal(err)
				}
			}
			session.Activity.State = tc.activity
			if err := s.UpdateSession(ctx, session); err != nil {
				t.Fatal(err)
			}
			ready, err := s.AutomationSessionReadyToComplete(ctx, session.ID, "client-a", tc.turnOnly, testNow)
			if err != nil || ready {
				t.Fatalf("empty conversation ready=%v err=%v", ready, err)
			}
			if tc.state != domain.TurnStateCompleted {
				appendBranchPrompt(t, s, session, conversation, "generation-root", "previous", "Earlier work")
				if err := s.SettleTurnByID(ctx, "turn-previous", domain.TurnStateCompleted, "", testNow); err != nil {
					t.Fatal(err)
				}
			}
			appendBranchPrompt(t, s, session, conversation, "generation-root", "a", "Do the scheduled work")
			if tc.state == domain.TurnStateRunning {
				if err := s.BindTurnToProvider(ctx, "turn-a", "provider-a", testNow); err != nil {
					t.Fatal(err)
				}
			} else if err := s.SettleTurnByID(ctx, "turn-a", tc.state, "", testNow); err != nil {
				t.Fatal(err)
			}
			if tc.reportState != "" {
				if _, err := s.CreateReport(ctx, domain.ReportRecord{ID: "blocked-report", SessionID: session.ID, ProjectID: session.ProjectID, State: tc.reportState, Note: "Need help", CreatedAt: testNow, AvailableAt: testNow, DeliveryState: domain.ReportPending, RepeatCount: 1}); err != nil {
					t.Fatal(err)
				}
			}
			if tc.queued {
				appendBranchPrompt(t, s, session, conversation, "generation-root", "b", "Followup")
			}
			if tc.openPR {
				if err := s.WriteSCMObservation(ctx, domain.PullRequest{URL: "https://github.com/o/r/pull/1", SessionID: session.ID, Number: 1, UpdatedAt: testNow}, nil, nil, nil, nil, ports.ReviewWritePreserve); err != nil {
					t.Fatal(err)
				}
			}
			ready, err = s.AutomationSessionReadyToComplete(ctx, session.ID, "client-a", tc.turnOnly, testNow.Add(time.Minute))
			if err != nil || ready != tc.want {
				t.Fatalf("ready=%v want=%v err=%v", ready, tc.want, err)
			}
		})
	}
}

func TestAutomationKeptSessionRunIsJudgedByItsOwnTurn(t *testing.T) {
	ctx := context.Background()
	s, session, conversation := seededChatConversation(t)
	session.Kind, session.Activity.State = domain.KindWorker, domain.ActivityIdle
	if err := s.UpdateSession(ctx, session); err != nil {
		t.Fatal(err)
	}
	appendBranchPrompt(t, s, session, conversation, "generation-root", "a", "First call")
	if err := s.SettleTurnByID(ctx, "turn-a", domain.TurnStateFailed, "provider error", testNow); err != nil {
		t.Fatal(err)
	}
	appendBranchPrompt(t, s, session, conversation, "generation-root", "b", "Second call")
	if err := s.SettleTurnByID(ctx, "turn-b", domain.TurnStateCompleted, "", testNow); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		run      domain.AutomationRunID
		turnOnly bool
		want     bool
	}{
		{run: "client-a", turnOnly: true},
		{run: "client-b", turnOnly: true, want: true},
		{run: "run-that-started-the-session", turnOnly: true},
		{run: "fresh-run", want: true},
	} {
		ready, err := s.AutomationSessionReadyToComplete(ctx, session.ID, tc.run, tc.turnOnly, testNow.Add(time.Minute))
		if err != nil || ready != tc.want {
			t.Fatalf("%s: ready=%v want=%v err=%v", tc.run, ready, tc.want, err)
		}
	}
}

func TestAutomationTerminalCompletionRequiresCurrentSettledDoneReport(t *testing.T) {
	ctx := context.Background()
	s := newTestStore(t)
	seedProject(t, s, "scheduled")
	rec := sampleRecord("scheduled")
	rec.Kind, rec.Mode, rec.Activity.State = domain.KindWorker, domain.SessionModeTUI, domain.ActivityIdle
	session, err := s.CreateSession(ctx, rec)
	if err != nil {
		t.Fatal(err)
	}
	now := session.CreatedAt.Add(time.Hour)
	check := func(at time.Time, want bool) {
		t.Helper()
		ready, err := s.AutomationSessionReadyToComplete(ctx, session.ID, "run-1", false, at)
		if err != nil || ready != want {
			t.Fatalf("ready=%v want=%v err=%v", ready, want, err)
		}
	}
	check(now, false)
	report := domain.ReportRecord{ID: "done", DeliveryState: domain.ReportPending, SessionID: session.ID, ProjectID: session.ProjectID, State: domain.ReportDone, Note: "finished", CreatedAt: now, AvailableAt: now.Add(domain.ReportSettlementWindow), SettlementDeadline: now.Add(domain.ReportSettlementWindow), RepeatCount: 1}
	if _, err := s.CreateReport(ctx, report); err != nil {
		t.Fatal(err)
	}
	check(now, false)
	check(now.Add(domain.ReportSettlementWindow), true)
	session.Metadata.LatestUserPromptAt = now.Add(time.Minute)
	if err := s.UpdateSession(ctx, session); err != nil {
		t.Fatal(err)
	}
	check(now.Add(time.Hour), false)
}

func TestAutomationPendingCoalescingPreservesOtherDefinitionsAndActiveRuns(t *testing.T) {
	ctx := context.Background()
	s := newTestStore(t)
	seedProject(t, s, "scheduled")
	now := time.Date(2026, 10, 27, 3, 30, 0, 0, time.UTC)
	for _, id := range []domain.AutomationID{"a", "b"} {
		if _, err := s.CreateAutomation(ctx, domain.Automation{ID: id, ProjectID: "scheduled", DisplayName: "Daily", Prompt: "Review", Kind: domain.KindWorker, RRuleText: "FREQ=DAILY", Timezone: "UTC", Enabled: true, NextRunAt: now.Add(24 * time.Hour), CreatedAt: now, UpdatedAt: now}); err != nil {
			t.Fatal(err)
		}
	}
	for _, run := range []domain.AutomationRun{
		{ID: "active", AutomationID: "a", Status: domain.AutomationRunRunning, ScheduledFor: now.Add(-48 * time.Hour)},
		{ID: "old", AutomationID: "a", Status: domain.AutomationRunPending, ScheduledFor: now.Add(-24 * time.Hour)},
		{ID: "latest", AutomationID: "a", Status: domain.AutomationRunPending, ScheduledFor: now},
		{ID: "other", AutomationID: "b", Status: domain.AutomationRunPending, ScheduledFor: now.Add(-24 * time.Hour)},
	} {
		run.CreatedAt, run.UpdatedAt = now, now
		if _, _, err := s.CreateAutomationRun(ctx, run); err != nil {
			t.Fatal(err)
		}
	}
	claimed, ok, err := s.ClaimNextAutomationRun(ctx, now, now.Add(time.Minute))
	if err != nil || !ok || claimed.ID != "other" {
		t.Fatalf("claim=%+v ok=%v err=%v", claimed, ok, err)
	}
	for id, want := range map[domain.AutomationRunID]domain.AutomationRunStatus{"active": domain.AutomationRunRunning, "old": domain.AutomationRunFailed, "latest": domain.AutomationRunPending} {
		run, ok, err := s.GetAutomationRun(ctx, id)
		if err != nil || !ok || run.Status != want {
			t.Fatalf("%s=%+v err=%v", id, run, err)
		}
	}
}

func TestAutomationChatCompletionFollowsRetries(t *testing.T) {
	for _, tc := range []struct {
		name      string
		runID     domain.AutomationRunID
		turnOnly  bool
		retryTo   domain.TurnState
		wantReady bool
	}{
		{name: "fresh completed retry", runID: "fresh-run", retryTo: domain.TurnStateCompleted, wantReady: true},
		{name: "continued completed retry", runID: "client-a", turnOnly: true, retryTo: domain.TurnStateCompleted, wantReady: true},
		{name: "continued queued retry stays fenced", runID: "client-a", turnOnly: true, retryTo: domain.TurnStateQueued},
		{name: "continued failed retry stays unready", runID: "client-a", turnOnly: true, retryTo: domain.TurnStateFailed},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx := context.Background()
			s, session, conversation := seededChatConversation(t)
			session.Kind, session.Activity.State = domain.KindWorker, domain.ActivityIdle
			if err := s.UpdateSession(ctx, session); err != nil {
				t.Fatal(err)
			}
			appendBranchPrompt(t, s, session, conversation, "generation-root", "a", "Do the scheduled work")
			if err := s.SettleTurnByID(ctx, "turn-a", domain.TurnStateFailed, "rate limited", testNow); err != nil {
				t.Fatal(err)
			}
			created, err := s.AppendRetryUserMessage(ctx, conversation.ID, session.ID, "generation-root",
				domain.ConversationMessage{ID: "message-b", Origin: domain.MessageOriginHuman, Text: "Do the scheduled work"},
				"turn-b", "turn-a", testNow.Add(time.Second))
			if err != nil || !created {
				t.Fatalf("AppendRetryUserMessage: created=%v err=%v", created, err)
			}
			if tc.retryTo != domain.TurnStateQueued {
				if err := s.SettleTurnByID(ctx, "turn-b", tc.retryTo, "retry error", testNow.Add(2*time.Second)); err != nil {
					t.Fatal(err)
				}
			}
			ready, err := s.AutomationSessionReadyToComplete(ctx, session.ID, tc.runID, tc.turnOnly, testNow.Add(time.Minute))
			if err != nil || ready != tc.wantReady {
				t.Fatalf("ready=%v want=%v err=%v", ready, tc.wantReady, err)
			}
		})
	}
}

func TestFailAutomationRunIfTurnFailed(t *testing.T) {
	const raw429 = `ACP session/prompt: {"code":-32603,"message":"Internal error","data":{"details":"API error: 429 Too Many Requests"}}`
	const usageLimitErr = "You've hit your usage limit."
	format := func(raw string) string {
		if raw == raw429 {
			return "API error: 429 Too Many Requests"
		}
		if raw == "" {
			return "The agent turn failed"
		}
		return raw
	}
	seedRunning := func(t *testing.T, mode domain.SessionMode, activity domain.ActivityState) (context.Context, *sqlite.Store, domain.SessionRecord, domain.ConversationRecord, domain.AutomationRunID) {
		t.Helper()
		ctx := context.Background()
		s, session, conversation := seededChatConversation(t)
		session.Kind, session.Activity.State = domain.KindWorker, activity
		if mode != domain.SessionModeChat {
			rec := sampleRecord(string(session.ProjectID))
			rec.ID, rec.Kind, rec.Mode, rec.Activity.State = "tui-session", domain.KindWorker, mode, activity
			rec.Metadata.ControllerGeneration = "generation-root"
			var err error
			session, err = s.CreateSession(ctx, rec)
			if err != nil {
				t.Fatal(err)
			}
			conversation, err = s.CreateConversation(ctx, "conversation-tui", domain.ConversationScopeSession, session.ProjectID, session.ID, testNow)
			if err != nil {
				t.Fatal(err)
			}
		} else if err := s.UpdateSession(ctx, session); err != nil {
			t.Fatal(err)
		}
		if _, err := s.CreateAutomation(ctx, domain.Automation{
			ID: "automation-1", ProjectID: session.ProjectID, DisplayName: "Daily", Prompt: "Review",
			Kind: domain.KindWorker, RRuleText: "FREQ=DAILY", Timezone: "UTC", Enabled: true,
			NextRunAt: testNow.Add(24 * time.Hour), CreatedAt: testNow, UpdatedAt: testNow,
		}); err != nil {
			t.Fatal(err)
		}
		runID := domain.AutomationRunID("client-a")
		if _, _, err := s.CreateAutomationRun(ctx, domain.AutomationRun{
			ID: runID, AutomationID: "automation-1", ScheduledFor: testNow,
			Status: domain.AutomationRunPending, CreatedAt: testNow, UpdatedAt: testNow,
		}); err != nil {
			t.Fatal(err)
		}
		if _, ok, err := s.ClaimNextAutomationRun(ctx, testNow, testNow.Add(time.Minute)); err != nil || !ok {
			t.Fatalf("claim ok=%v err=%v", ok, err)
		}
		if ok, err := s.MarkAutomationRunRunning(ctx, runID, session.ID, testNow); err != nil || !ok {
			t.Fatalf("mark running ok=%v err=%v", ok, err)
		}
		return ctx, s, session, conversation, runID
	}

	for _, tc := range []struct {
		name        string
		mode        domain.SessionMode
		activity    domain.ActivityState
		state       domain.TurnState
		errMsg      string
		turnOnly    bool
		beforeSettle func(t *testing.T, ctx context.Context, s *sqlite.Store, session domain.SessionRecord, conv domain.ConversationRecord)
		setup       func(t *testing.T, ctx context.Context, s *sqlite.Store, session domain.SessionRecord, conv domain.ConversationRecord)
		wantFailed  bool
		wantMsg     string
	}{
		{name: "idle failed turn", mode: domain.SessionModeChat, activity: domain.ActivityIdle, state: domain.TurnStateFailed, errMsg: raw429, wantFailed: true, wantMsg: "API error: 429 Too Many Requests"},
		{name: "exited failed turn", mode: domain.SessionModeChat, activity: domain.ActivityExited, state: domain.TurnStateFailed, errMsg: raw429, wantFailed: true, wantMsg: "API error: 429 Too Many Requests"},
		{name: "blank error falls back", mode: domain.SessionModeChat, activity: domain.ActivityIdle, state: domain.TurnStateFailed, wantFailed: true, wantMsg: "The agent turn failed"},
		{
			name: "open PR does not fence failure", mode: domain.SessionModeChat, activity: domain.ActivityIdle,
			state: domain.TurnStateFailed, errMsg: raw429, wantFailed: true, wantMsg: "API error: 429 Too Many Requests",
			setup: func(t *testing.T, ctx context.Context, s *sqlite.Store, session domain.SessionRecord, _ domain.ConversationRecord) {
				if err := s.WriteSCMObservation(ctx, domain.PullRequest{URL: "https://github.com/o/r/pull/1", SessionID: session.ID, Number: 1, UpdatedAt: testNow}, nil, nil, nil, nil, ports.ReviewWritePreserve); err != nil {
					t.Fatal(err)
				}
			},
		},
		{
			name: "queued message held before usage-limit failure does not fence", mode: domain.SessionModeChat, activity: domain.ActivityIdle,
			state: domain.TurnStateFailed, errMsg: usageLimitErr, wantFailed: true, wantMsg: usageLimitErr,
			beforeSettle: func(t *testing.T, ctx context.Context, s *sqlite.Store, session domain.SessionRecord, conv domain.ConversationRecord) {
				if created, err := s.AppendUserMessage(ctx, conv.ID, session.ID, "generation-root",
					domain.ConversationMessage{ID: "msg-queued", Origin: domain.MessageOriginHuman, Text: "Queued while running"},
					"turn-queued", testNow.Add(-time.Second)); err != nil || !created {
					t.Fatalf("AppendUserMessage: created=%v err=%v", created, err)
				}
			},
			setup: func(t *testing.T, ctx context.Context, s *sqlite.Store, _ domain.SessionRecord, conv domain.ConversationRecord) {
				if held, err := s.ConversationQueueHeld(ctx, conv.ID, testNow.Add(time.Minute)); err != nil || !held {
					t.Fatalf("expected stored queue hold: held=%v err=%v", held, err)
				}
			},
		},
		{
			name: "queued message held before non-limit failure does not fence", mode: domain.SessionModeChat, activity: domain.ActivityIdle,
			state: domain.TurnStateFailed, errMsg: "500 Internal Server Error", wantFailed: true, wantMsg: "500 Internal Server Error",
			beforeSettle: func(t *testing.T, ctx context.Context, s *sqlite.Store, session domain.SessionRecord, conv domain.ConversationRecord) {
				if created, err := s.AppendUserMessage(ctx, conv.ID, session.ID, "generation-root",
					domain.ConversationMessage{ID: "msg-queued", Origin: domain.MessageOriginHuman, Text: "Queued while running"},
					"turn-queued", testNow.Add(-time.Second)); err != nil || !created {
					t.Fatalf("AppendUserMessage: created=%v err=%v", created, err)
				}
			},
		},
		{
			name: "automated message held behind usage-limit failure does not fence", mode: domain.SessionModeChat, activity: domain.ActivityIdle,
			state: domain.TurnStateFailed, errMsg: usageLimitErr, wantFailed: true, wantMsg: usageLimitErr,
			setup: func(t *testing.T, ctx context.Context, s *sqlite.Store, session domain.SessionRecord, conv domain.ConversationRecord) {
				if held, err := s.ConversationQueueHeld(ctx, conv.ID, testNow.Add(time.Minute)); err != nil || !held {
					t.Fatalf("expected stored queue hold: held=%v err=%v", held, err)
				}
				if created, err := s.AppendUserMessage(ctx, conv.ID, session.ID, "generation-root",
					domain.ConversationMessage{ID: "msg-auto", Origin: domain.MessageOriginAutomation, Text: "Queued automation"},
					"turn-auto", testNow.Add(time.Second)); err != nil || !created {
					t.Fatalf("AppendUserMessage: created=%v err=%v", created, err)
				}
			},
		},
		{
			name: "newly accepted human followup releasing usage-limit hold fences", mode: domain.SessionModeChat, activity: domain.ActivityIdle,
			state: domain.TurnStateFailed, errMsg: usageLimitErr,
			setup: func(t *testing.T, ctx context.Context, s *sqlite.Store, session domain.SessionRecord, conv domain.ConversationRecord) {
				if held, err := s.ConversationQueueHeld(ctx, conv.ID, testNow.Add(time.Minute)); err != nil || !held {
					t.Fatalf("expected stored queue hold before human followup: held=%v err=%v", held, err)
				}
				if created, err := s.AppendUserMessage(ctx, conv.ID, session.ID, "generation-root",
					domain.ConversationMessage{ID: "msg-human", Origin: domain.MessageOriginHuman, Text: "Try again"},
					"turn-human", testNow.Add(time.Second)); err != nil || !created {
					t.Fatalf("AppendUserMessage: created=%v err=%v", created, err)
				}
				if held, err := s.ConversationQueueHeld(ctx, conv.ID, testNow.Add(time.Minute)); err != nil || held {
					t.Fatalf("expected human followup to release queue hold: held=%v err=%v", held, err)
				}
			},
		},
		{
			name: "newly accepted human followup after non-limit failure fences", mode: domain.SessionModeChat, activity: domain.ActivityIdle,
			state: domain.TurnStateFailed, errMsg: "500 Internal Server Error",
			setup: func(t *testing.T, ctx context.Context, s *sqlite.Store, session domain.SessionRecord, conv domain.ConversationRecord) {
				if created, err := s.AppendUserMessage(ctx, conv.ID, session.ID, "generation-root",
					domain.ConversationMessage{ID: "msg-human", Origin: domain.MessageOriginHuman, Text: "Try again"},
					"turn-human", testNow.Add(time.Second)); err != nil || !created {
					t.Fatalf("AppendUserMessage: created=%v err=%v", created, err)
				}
			},
		},
		{
			name: "queued message behind expired usage-limit hold fences", mode: domain.SessionModeChat, activity: domain.ActivityIdle,
			state: domain.TurnStateFailed, errMsg: usageLimitErr,
			beforeSettle: func(t *testing.T, ctx context.Context, s *sqlite.Store, session domain.SessionRecord, conv domain.ConversationRecord) {
				if created, err := s.AppendUserMessage(ctx, conv.ID, session.ID, "generation-root",
					domain.ConversationMessage{ID: "msg-queued", Origin: domain.MessageOriginHuman, Text: "Queued while running"},
					"turn-queued", testNow.Add(-time.Second)); err != nil || !created {
					t.Fatalf("AppendUserMessage: created=%v err=%v", created, err)
				}
			},
			setup: func(t *testing.T, ctx context.Context, s *sqlite.Store, _ domain.SessionRecord, conv domain.ConversationRecord) {
				expired := testNow.Add(30 * time.Second)
				if _, err := s.SetTurnUsageLimitReset(ctx, conv.ID, "turn-a", expired); err != nil {
					t.Fatal(err)
				}
				if held, err := s.ConversationQueueHeld(ctx, conv.ID, testNow.Add(time.Minute)); err != nil || held {
					t.Fatalf("expected expired queue hold to be unheld: held=%v err=%v", held, err)
				}
			},
		},
		{
			name: "promoted queued message fences", mode: domain.SessionModeChat, activity: domain.ActivityIdle,
			state: domain.TurnStateFailed, errMsg: raw429,
			setup: func(t *testing.T, ctx context.Context, s *sqlite.Store, session domain.SessionRecord, conv domain.ConversationRecord) {
				appendBranchPrompt(t, s, session, conv, "generation-root", "queued", "Promoted followup")
				if _, err := s.ReserveQueuedTurnForPromotion(ctx, conv.ID, "turn-queued", testNow.Add(time.Second)); err != nil {
					t.Fatal(err)
				}
			},
		},
		{
			name: "queued message behind newer completed turn fences", mode: domain.SessionModeChat, activity: domain.ActivityIdle,
			state: domain.TurnStateFailed, errMsg: raw429, turnOnly: true,
			setup: func(t *testing.T, ctx context.Context, s *sqlite.Store, session domain.SessionRecord, conv domain.ConversationRecord) {
				appendBranchPrompt(t, s, session, conv, "generation-root", "later", "Later completed run")
				if err := s.SettleTurnByID(ctx, "turn-later", domain.TurnStateCompleted, "", testNow.Add(time.Second)); err != nil {
					t.Fatal(err)
				}
				appendBranchPrompt(t, s, session, conv, "generation-root", "queued", "Queued behind completed turn")
			},
		},
		{
			name: "running follow-up turn fences", mode: domain.SessionModeChat, activity: domain.ActivityIdle,
			state: domain.TurnStateFailed, errMsg: raw429,
			setup: func(t *testing.T, ctx context.Context, s *sqlite.Store, session domain.SessionRecord, conv domain.ConversationRecord) {
				appendBranchPrompt(t, s, session, conv, "generation-root", "running", "Followup")
				if err := s.BindTurnToProvider(ctx, "turn-running", "provider-running", testNow.Add(time.Second)); err != nil {
					t.Fatal(err)
				}
			},
		},
		{
			name: "queued retry fences", mode: domain.SessionModeChat, activity: domain.ActivityIdle,
			state: domain.TurnStateFailed, errMsg: raw429,
			setup: func(t *testing.T, ctx context.Context, s *sqlite.Store, session domain.SessionRecord, conv domain.ConversationRecord) {
				if _, err := s.AppendRetryUserMessage(ctx, conv.ID, session.ID, "generation-root",
					domain.ConversationMessage{ID: "msg-retry", Origin: domain.MessageOriginHuman, Text: "Retry"},
					"turn-retry", "turn-a", testNow.Add(time.Second)); err != nil {
					t.Fatal(err)
				}
			},
		},
		{
			name: "failed retry uses latest attempt error", mode: domain.SessionModeChat, activity: domain.ActivityIdle,
			state: domain.TurnStateFailed, errMsg: raw429, wantFailed: true, wantMsg: "second failure",
			setup: func(t *testing.T, ctx context.Context, s *sqlite.Store, session domain.SessionRecord, conv domain.ConversationRecord) {
				if _, err := s.AppendRetryUserMessage(ctx, conv.ID, session.ID, "generation-root",
					domain.ConversationMessage{ID: "msg-retry", Origin: domain.MessageOriginHuman, Text: "Retry"},
					"turn-retry", "turn-a", testNow.Add(time.Second)); err != nil {
					t.Fatal(err)
				}
				if err := s.SettleTurnByID(ctx, "turn-retry", domain.TurnStateFailed, "second failure", testNow.Add(2*time.Second)); err != nil {
					t.Fatal(err)
				}
			},
		},
		{
			name: "completed retry does not fail", mode: domain.SessionModeChat, activity: domain.ActivityIdle,
			state: domain.TurnStateFailed, errMsg: raw429, turnOnly: true,
			setup: func(t *testing.T, ctx context.Context, s *sqlite.Store, session domain.SessionRecord, conv domain.ConversationRecord) {
				if _, err := s.AppendRetryUserMessage(ctx, conv.ID, session.ID, "generation-root",
					domain.ConversationMessage{ID: "msg-retry", Origin: domain.MessageOriginHuman, Text: "Retry"},
					"turn-retry", "turn-a", testNow.Add(time.Second)); err != nil {
					t.Fatal(err)
				}
				if err := s.SettleTurnByID(ctx, "turn-retry", domain.TurnStateCompleted, "", testNow.Add(2*time.Second)); err != nil {
					t.Fatal(err)
				}
			},
		},
		{
			name: "armed usage-limit auto-resume fences", mode: domain.SessionModeChat, activity: domain.ActivityIdle,
			state: domain.TurnStateFailed, errMsg: "You've hit your usage limit",
			setup: func(t *testing.T, ctx context.Context, s *sqlite.Store, _ domain.SessionRecord, conv domain.ConversationRecord) {
				reset := testNow.Add(time.Hour)
				if err := s.SetTurnAutoResume(ctx, conv.ID, "turn-a", &reset, true, ""); err != nil {
					t.Fatal(err)
				}
			},
		},
		{
			name: "pending approval activity fences", mode: domain.SessionModeChat, activity: domain.ActivityIdle,
			state: domain.TurnStateFailed, errMsg: raw429,
			beforeSettle: func(t *testing.T, ctx context.Context, s *sqlite.Store, _ domain.SessionRecord, conv domain.ConversationRecord) {
				if err := s.BindTurnToProvider(ctx, "turn-a", "provider-a", testNow); err != nil {
					t.Fatal(err)
				}
				if err := s.UpsertActivity(ctx, conv.ID, "provider-a", domain.ConversationActivity{
					ID: "act-1", ProviderItemID: "item-1", Kind: domain.ActivityKindApproval,
					Status: domain.ActivityStatusPending, Summary: "Approve command",
				}, testNow); err != nil {
					t.Fatal(err)
				}
			},
		},
		{
			name: "pending user input activity fences", mode: domain.SessionModeChat, activity: domain.ActivityIdle,
			state: domain.TurnStateFailed, errMsg: raw429,
			beforeSettle: func(t *testing.T, ctx context.Context, s *sqlite.Store, _ domain.SessionRecord, conv domain.ConversationRecord) {
				if err := s.BindTurnToProvider(ctx, "turn-a", "provider-a", testNow); err != nil {
					t.Fatal(err)
				}
				if err := s.UpsertActivity(ctx, conv.ID, "provider-a", domain.ConversationActivity{
					ID: "act-1", ProviderItemID: "item-1", Kind: domain.ActivityKindUserInput,
					Status: domain.ActivityStatusPending, Summary: "Question",
				}, testNow); err != nil {
					t.Fatal(err)
				}
			},
		},
		{
			name: "active interface transition fences", mode: domain.SessionModeChat, activity: domain.ActivityIdle,
			state: domain.TurnStateFailed, errMsg: raw429,
			setup: func(t *testing.T, ctx context.Context, s *sqlite.Store, session domain.SessionRecord, _ domain.ConversationRecord) {
				if _, created, err := s.CreateSessionInterfaceTransition(ctx, domain.SessionInterfaceTransition{
					ID: "tr-1", SessionID: session.ID, SourceMode: domain.SessionModeChat,
					TargetMode: domain.SessionModeTUI, Policy: domain.SessionInterfaceTransitionDrain,
					HistoryPolicy: domain.SessionInterfaceTransitionHistoryStrict,
					Phase: domain.SessionInterfaceTransitionDraining, CreatedAt: testNow, UpdatedAt: testNow,
				}); err != nil || !created {
					t.Fatalf("CreateSessionInterfaceTransition: created=%v err=%v", created, err)
				}
			},
		},
		{
			name: "needs input report fences fresh worker", mode: domain.SessionModeChat, activity: domain.ActivityIdle,
			state: domain.TurnStateFailed, errMsg: raw429,
			setup: func(t *testing.T, ctx context.Context, s *sqlite.Store, session domain.SessionRecord, _ domain.ConversationRecord) {
				if _, err := s.CreateReport(ctx, domain.ReportRecord{
					ID: "r-1", SessionID: session.ID, ProjectID: session.ProjectID,
					State: domain.ReportNeedsInput, Note: "Need answer",
					CreatedAt: testNow, AvailableAt: testNow, DeliveryState: domain.ReportPending, RepeatCount: 1,
				}); err != nil {
					t.Fatal(err)
				}
			},
		},
		{name: "active session fences", mode: domain.SessionModeChat, activity: domain.ActivityActive, state: domain.TurnStateFailed, errMsg: raw429},
		{name: "blocked session fences", mode: domain.SessionModeChat, activity: domain.ActivityBlocked, state: domain.TurnStateFailed, errMsg: raw429},
		{name: "waiting input session fences", mode: domain.SessionModeChat, activity: domain.ActivityWaitingInput, state: domain.TurnStateFailed, errMsg: raw429},
		{name: "interrupted turn does not fail", mode: domain.SessionModeChat, activity: domain.ActivityIdle, state: domain.TurnStateInterrupted},
		{name: "recovered turn does not fail", mode: domain.SessionModeChat, activity: domain.ActivityIdle, state: domain.TurnStateRecovered},
		{name: "completed turn does not fail", mode: domain.SessionModeChat, activity: domain.ActivityIdle, state: domain.TurnStateCompleted},
		{name: "tui session does not fail", mode: domain.SessionModeTUI, activity: domain.ActivityIdle, state: domain.TurnStateFailed, errMsg: raw429},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx, s, session, conv, runID := seedRunning(t, tc.mode, tc.activity)
			appendBranchPrompt(t, s, session, conv, "generation-root", "a", "Do work")
			if tc.beforeSettle != nil {
				tc.beforeSettle(t, ctx, s, session, conv)
			}
			if err := s.SettleTurnByID(ctx, "turn-a", tc.state, tc.errMsg, testNow); err != nil {
				t.Fatal(err)
			}
			if tc.setup != nil {
				tc.setup(t, ctx, s, session, conv)
			}
			gotMsg, failed, err := s.FailAutomationRunIfTurnFailed(ctx, runID, session.ID, tc.turnOnly, testNow.Add(time.Minute), format)
			if err != nil {
				t.Fatalf("FailAutomationRunIfTurnFailed: %v", err)
			}
			if failed != tc.wantFailed || gotMsg != tc.wantMsg {
				t.Fatalf("got failed=%v msg=%q, want failed=%v msg=%q", failed, gotMsg, tc.wantFailed, tc.wantMsg)
			}
			run, ok, err := s.GetAutomationRun(ctx, runID)
			if err != nil || !ok {
				t.Fatalf("GetAutomationRun: ok=%v err=%v", ok, err)
			}
			if tc.wantFailed && (run.Status != domain.AutomationRunFailed || run.ErrorMessage != tc.wantMsg) {
				t.Fatalf("run = %+v, want failed %q", run, tc.wantMsg)
			}
			if !tc.wantFailed && run.Status != domain.AutomationRunRunning {
				t.Fatalf("run = %+v, want still running", run)
			}
			stored, ok, err := s.GetSession(ctx, session.ID)
			if err != nil || !ok || stored.IsTerminated {
				t.Fatalf("session closed or missing: %+v ok=%v err=%v", stored, ok, err)
			}
		})
	}
}

func TestFailAutomationRunIfTurnFailedFollowsBranchLineage(t *testing.T) {
	const usageLimitErr = "You've hit your usage limit."
	seed := func(t *testing.T) (context.Context, *sqlite.Store, domain.SessionRecord, domain.ConversationRecord, domain.AutomationRunID) {
		t.Helper()
		ctx := context.Background()
		s, session, conv := seededChatConversation(t)
		session.Kind, session.Activity.State = domain.KindWorker, domain.ActivityIdle
		if err := s.UpdateSession(ctx, session); err != nil {
			t.Fatal(err)
		}
		if _, err := s.CreateAutomation(ctx, domain.Automation{
			ID: "automation-lineage", ProjectID: session.ProjectID, DisplayName: "Daily", Prompt: "Review",
			Kind: domain.KindWorker, RRuleText: "FREQ=DAILY", Timezone: "UTC", Enabled: true,
			NextRunAt: testNow.Add(24 * time.Hour), CreatedAt: testNow, UpdatedAt: testNow,
		}); err != nil {
			t.Fatal(err)
		}
		runID := domain.AutomationRunID("run-lineage")
		if _, _, err := s.CreateAutomationRun(ctx, domain.AutomationRun{
			ID: runID, AutomationID: "automation-lineage", ScheduledFor: testNow,
			Status: domain.AutomationRunPending, CreatedAt: testNow, UpdatedAt: testNow,
		}); err != nil {
			t.Fatal(err)
		}
		if _, ok, err := s.ClaimNextAutomationRun(ctx, testNow, testNow.Add(time.Minute)); err != nil || !ok {
			t.Fatalf("claim ok=%v err=%v", ok, err)
		}
		if ok, err := s.MarkAutomationRunRunning(ctx, runID, session.ID, testNow); err != nil || !ok {
			t.Fatalf("mark running ok=%v err=%v", ok, err)
		}
		return ctx, s, session, conv, runID
	}

	t.Run("ancestor hold exempts queued message", func(t *testing.T) {
		ctx, s, session, conv, runID := seed(t)
		rootBranch := conv.ActiveBranchID
		if created, err := s.AppendUserMessage(ctx, conv.ID, session.ID, "generation-root",
			domain.ConversationMessage{ID: "msg-a", Origin: domain.MessageOriginHuman, Text: "Do work", ClientMessageID: string(runID)},
			"turn-a", testNow); err != nil || !created {
			t.Fatalf("AppendUserMessage: created=%v err=%v", created, err)
		}
		if err := s.SettleTurnByID(ctx, "turn-a", domain.TurnStateFailed, usageLimitErr, testNow); err != nil {
			t.Fatal(err)
		}
		if created, err := s.AppendUserMessage(ctx, conv.ID, session.ID, "generation-root",
			domain.ConversationMessage{ID: "msg-auto", Origin: domain.MessageOriginAutomation, Text: "Held followup"},
			"turn-auto", testNow.Add(time.Second)); err != nil || !created {
			t.Fatalf("AppendUserMessage: created=%v err=%v", created, err)
		}
		child := domain.ConversationBranch{
			ID: "branch-child", ConversationID: conv.ID, SessionID: session.ID,
			ProviderConversationID: "thread-child", ParentBranchID: rootBranch,
			ForkAfterTurnID: "turn-a", ForkAfterSequence: 2,
		}
		if err := s.CreateConversationBranch(ctx, child, testNow); err != nil {
			t.Fatal(err)
		}
		activateTestBranch(t, s, session, conv, child.ID, child.ProviderConversationID, "generation-child")
		if held, err := s.ConversationQueueHeld(ctx, conv.ID, testNow.Add(time.Minute)); err != nil || !held {
			t.Fatalf("expected ancestor hold to remain active: held=%v err=%v", held, err)
		}
		gotMsg, failed, err := s.FailAutomationRunIfTurnFailed(ctx, runID, session.ID, false, testNow.Add(time.Minute), nil)
		if err != nil {
			t.Fatalf("FailAutomationRunIfTurnFailed: %v", err)
		}
		if !failed || gotMsg != usageLimitErr {
			t.Fatalf("got failed=%v msg=%q, want failed=true msg=%q", failed, gotMsg, usageLimitErr)
		}
	})

	t.Run("off-lineage sibling hold keeps queued message fenced", func(t *testing.T) {
		ctx, s, session, conv, runID := seed(t)
		rootBranch := conv.ActiveBranchID
		appendBranchPrompt(t, s, session, conv, "generation-root", "seed", "Seed")
		if err := s.SettleTurnByID(ctx, "turn-seed", domain.TurnStateCompleted, "", testNow); err != nil {
			t.Fatal(err)
		}
		branchA := domain.ConversationBranch{
			ID: "branch-a", ConversationID: conv.ID, SessionID: session.ID,
			ProviderConversationID: "thread-a", ParentBranchID: rootBranch,
			ForkAfterTurnID: "turn-seed", ForkAfterSequence: 1,
		}
		branchB := domain.ConversationBranch{
			ID: "branch-b", ConversationID: conv.ID, SessionID: session.ID,
			ProviderConversationID: "thread-b", ParentBranchID: rootBranch,
			ForkAfterTurnID: "turn-seed", ForkAfterSequence: 1,
		}
		if err := s.CreateConversationBranch(ctx, branchA, testNow); err != nil {
			t.Fatal(err)
		}
		if err := s.CreateConversationBranch(ctx, branchB, testNow); err != nil {
			t.Fatal(err)
		}
		activateTestBranch(t, s, session, conv, branchA.ID, branchA.ProviderConversationID, "generation-a")
		appendBranchPrompt(t, s, session, conv, "generation-a", "hold", "Rate limited on A")
		if err := s.SettleTurnByID(ctx, "turn-hold", domain.TurnStateFailed, usageLimitErr, testNow.Add(time.Second)); err != nil {
			t.Fatal(err)
		}
		activateTestBranch(t, s, session, conv, branchB.ID, branchB.ProviderConversationID, "generation-b")
		appendBranchPrompt(t, s, session, conv, "generation-b", "local", "Failed on B")
		if err := s.SettleTurnByID(ctx, "turn-local", domain.TurnStateFailed, "500 on B", testNow.Add(2*time.Second)); err != nil {
			t.Fatal(err)
		}
		if created, err := s.AppendUserMessage(ctx, conv.ID, session.ID, "generation-b",
			domain.ConversationMessage{ID: "msg-queued", Origin: domain.MessageOriginAutomation, Text: "Queued on B"},
			"turn-queued", testNow.Add(3*time.Second)); err != nil || !created {
			t.Fatalf("AppendUserMessage: created=%v err=%v", created, err)
		}
		if held, err := s.ConversationQueueHeld(ctx, conv.ID, testNow.Add(time.Minute)); err != nil || held {
			t.Fatalf("expected off-lineage hold to be ignored: held=%v err=%v", held, err)
		}
		_, failed, err := s.FailAutomationRunIfTurnFailed(ctx, runID, session.ID, false, testNow.Add(time.Minute), nil)
		if err != nil {
			t.Fatalf("FailAutomationRunIfTurnFailed: %v", err)
		}
		if failed {
			t.Fatal("off-lineage hold must not exempt queued message")
		}
	})
}

func TestReleaseQueueAndClaimQueuedBatchRollsBackAtomically(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	s := sqlitetest.MustOpenAt(t, dir)
	seedProject(t, s, "scheduled")
	rec := sampleRecord("scheduled")
	rec.Kind, rec.Mode, rec.Activity.State = domain.KindWorker, domain.SessionModeChat, domain.ActivityIdle
	rec.Metadata.ControllerGeneration = "generation-root"
	session, err := s.CreateSession(ctx, rec)
	if err != nil {
		t.Fatal(err)
	}
	conv, err := s.CreateConversation(ctx, "conversation-atomic", domain.ConversationScopeSession, session.ProjectID, session.ID, testNow)
	if err != nil {
		t.Fatal(err)
	}
	appendBranchPrompt(t, s, session, conv, "generation-root", "a", "First work")
	appendBranchPrompt(t, s, session, conv, "generation-root", "queued", "Queued work 1")
	appendBranchPrompt(t, s, session, conv, "generation-root", "queued-2", "Queued work 2")
	if err := s.SettleTurnByID(ctx, "turn-a", domain.TurnStateFailed, "You've hit your usage limit.", testNow); err != nil {
		t.Fatal(err)
	}
	if _, err := s.CreateAutomation(ctx, domain.Automation{
		ID: "automation-atomic", ProjectID: session.ProjectID, DisplayName: "Daily", Prompt: "Review",
		Kind: domain.KindWorker, RRuleText: "FREQ=DAILY", Timezone: "UTC", Enabled: true,
		NextRunAt: testNow.Add(24 * time.Hour), CreatedAt: testNow, UpdatedAt: testNow,
	}); err != nil {
		t.Fatal(err)
	}
	runID := domain.AutomationRunID("run-atomic")
	if _, _, err := s.CreateAutomationRun(ctx, domain.AutomationRun{
		ID: runID, AutomationID: "automation-atomic", ScheduledFor: testNow,
		Status: domain.AutomationRunPending, CreatedAt: testNow, UpdatedAt: testNow,
	}); err != nil {
		t.Fatal(err)
	}
	if _, ok, err := s.ClaimNextAutomationRun(ctx, testNow, testNow.Add(time.Minute)); err != nil || !ok {
		t.Fatalf("claim ok=%v err=%v", ok, err)
	}
	if ok, err := s.MarkAutomationRunRunning(ctx, runID, session.ID, testNow); err != nil || !ok {
		t.Fatalf("mark running ok=%v err=%v", ok, err)
	}

	raw := openRawDB(t, dir)
	if _, err := raw.ExecContext(ctx, `
		CREATE TRIGGER abort_turn_running BEFORE UPDATE OF state ON conversation_turns
		WHEN NEW.state = 'running'
		BEGIN
			SELECT RAISE(ABORT, 'injected start failure');
		END;
	`); err != nil {
		t.Fatal(err)
	}
	if _, err := s.ReleaseQueueAndClaimQueuedBatch(ctx, conv.ID, "turn-queued", 2, testNow.Add(time.Second)); err == nil {
		t.Fatal("expected injected trigger failure")
	}
	if held, err := s.ConversationQueueHeld(ctx, conv.ID, testNow.Add(time.Minute)); err != nil || !held {
		t.Fatalf("expected queue hold preserved after rollback: held=%v err=%v", held, err)
	}
	for _, id := range []string{"turn-queued", "turn-queued-2"} {
		var promo sql.NullTime
		var state string
		if err := raw.QueryRowContext(ctx, `SELECT state, promotion_started_at FROM conversation_turns WHERE id = ?`, id).Scan(&state, &promo); err != nil {
			t.Fatal(err)
		}
		if state != string(domain.TurnStateQueued) || promo.Valid {
			t.Fatalf("turn %s after rollback = state:%s promotion_started_at:%+v, want queued with NULL promotion_started_at", id, state, promo)
		}
	}

	if _, err := raw.ExecContext(ctx, `DROP TRIGGER abort_turn_running`); err != nil {
		t.Fatal(err)
	}
	batch, err := s.ReleaseQueueAndClaimQueuedBatch(ctx, conv.ID, "turn-queued", 2, testNow.Add(2*time.Second))
	if err != nil {
		t.Fatalf("ReleaseQueueAndClaimQueuedBatch: %v", err)
	}
	if len(batch) != 2 || batch[0].TurnID != "turn-queued" || batch[1].TurnID != "turn-queued-2" {
		t.Fatalf("batch = %+v, want [turn-queued, turn-queued-2]", batch)
	}
	if held, err := s.ConversationQueueHeld(ctx, conv.ID, testNow.Add(time.Minute)); err != nil || held {
		t.Fatalf("expected queue hold released after commit: held=%v err=%v", held, err)
	}
	if _, failed, err := s.FailAutomationRunIfTurnFailed(ctx, runID, session.ID, false, testNow.Add(time.Minute), nil); err != nil || failed {
		t.Fatalf("FailAutomationRunIfTurnFailed after start = failed:%v err:%v, want false nil", failed, err)
	}
}

func TestCancelQueuedTurnIfQueueHeld(t *testing.T) {
	t.Run("skips cancel when hold cleared and no failure remains", func(t *testing.T) {
		ctx := context.Background()
		s, session, conv := seededChatConversation(t)
		appendBranchPrompt(t, s, session, conv, "generation-root", "a", "First")
		if err := s.SettleTurnByID(ctx, "turn-a", domain.TurnStateCompleted, "", testNow); err != nil {
			t.Fatal(err)
		}
		appendBranchPrompt(t, s, session, conv, "generation-root", "queued", "Replacement")
		cancelled, err := s.CancelQueuedTurnIfQueueHeld(ctx, conv.ID, "turn-queued", testNow.Add(time.Second))
		if err != nil || cancelled {
			t.Fatalf("cancelled=%v err=%v, want false nil", cancelled, err)
		}
		turn, err := s.TurnByID(ctx, "turn-queued")
		if err != nil || turn.State != domain.TurnStateQueued {
			t.Fatalf("turn = %+v err=%v, want still queued", turn, err)
		}
	})

	t.Run("skips cancel when a turn is already running", func(t *testing.T) {
		ctx := context.Background()
		s, session, conv := seededChatConversation(t)
		appendBranchPrompt(t, s, session, conv, "generation-root", "a", "Failed")
		if err := s.SettleTurnByID(ctx, "turn-a", domain.TurnStateFailed, "500 error", testNow); err != nil {
			t.Fatal(err)
		}
		appendBranchPrompt(t, s, session, conv, "generation-root", "running", "Human retry")
		if err := s.BindTurnToProvider(ctx, "turn-running", "provider-running", testNow.Add(time.Second)); err != nil {
			t.Fatal(err)
		}
		appendBranchPrompt(t, s, session, conv, "generation-root", "queued", "Replacement")
		cancelled, err := s.CancelQueuedTurnIfQueueHeld(ctx, conv.ID, "turn-queued", testNow.Add(2*time.Second))
		if err != nil || cancelled {
			t.Fatalf("cancelled=%v err=%v, want false nil", cancelled, err)
		}
		turn, err := s.TurnByID(ctx, "turn-queued")
		if err != nil || turn.State != domain.TurnStateQueued {
			t.Fatalf("turn = %+v err=%v, want still queued", turn, err)
		}
	})

	t.Run("skips cancel when a retry is running despite stored ancestor hold", func(t *testing.T) {
		ctx := context.Background()
		s, session, conv := seededChatConversation(t)
		appendBranchPrompt(t, s, session, conv, "generation-root", "a", "Rate limited")
		if err := s.SettleTurnByID(ctx, "turn-a", domain.TurnStateFailed, "You've hit your usage limit.", testNow); err != nil {
			t.Fatal(err)
		}
		if created, err := s.AppendRetryUserMessage(ctx, conv.ID, session.ID, "generation-root",
			domain.ConversationMessage{ID: "msg-retry", Origin: domain.MessageOriginHuman, Text: "Retry"},
			"turn-retry", "turn-a", testNow.Add(time.Second)); err != nil || !created {
			t.Fatalf("AppendRetryUserMessage: created=%v err=%v", created, err)
		}
		if err := s.BindTurnToProvider(ctx, "turn-retry", "provider-retry", testNow.Add(time.Second)); err != nil {
			t.Fatal(err)
		}
		if held, err := s.ConversationQueueHeld(ctx, conv.ID, testNow.Add(time.Minute)); err != nil || !held {
			t.Fatalf("expected ancestor stored hold to remain active: held=%v err=%v", held, err)
		}
		if created, err := s.AppendUserMessage(ctx, conv.ID, session.ID, "generation-root",
			domain.ConversationMessage{ID: "msg-queued", Origin: domain.MessageOriginAutomation, Text: "Replacement"},
			"turn-queued", testNow.Add(2*time.Second)); err != nil || !created {
			t.Fatalf("AppendUserMessage: created=%v err=%v", created, err)
		}
		cancelled, err := s.CancelQueuedTurnIfQueueHeld(ctx, conv.ID, "turn-queued", testNow.Add(2*time.Second))
		if err != nil || cancelled {
			t.Fatalf("cancelled=%v err=%v, want false nil", cancelled, err)
		}
		turn, err := s.TurnByID(ctx, "turn-queued")
		if err != nil || turn.State != domain.TurnStateQueued {
			t.Fatalf("turn = %+v err=%v, want still queued", turn, err)
		}
	})

	t.Run("cancels when queue hold is active", func(t *testing.T) {
		ctx := context.Background()
		s, session, conv := seededChatConversation(t)
		appendBranchPrompt(t, s, session, conv, "generation-root", "a", "Rate limited")
		if err := s.SettleTurnByID(ctx, "turn-a", domain.TurnStateFailed, "You've hit your usage limit.", testNow); err != nil {
			t.Fatal(err)
		}
		if created, err := s.AppendUserMessage(ctx, conv.ID, session.ID, "generation-root",
			domain.ConversationMessage{ID: "msg-queued", Origin: domain.MessageOriginAutomation, Text: "Replacement"},
			"turn-queued", testNow.Add(time.Second)); err != nil || !created {
			t.Fatalf("AppendUserMessage: created=%v err=%v", created, err)
		}
		if held, err := s.ConversationQueueHeld(ctx, conv.ID, testNow.Add(time.Minute)); err != nil || !held {
			t.Fatalf("expected stored queue hold: held=%v err=%v", held, err)
		}
		cancelled, err := s.CancelQueuedTurnIfQueueHeld(ctx, conv.ID, "turn-queued", testNow.Add(time.Second))
		if err != nil || !cancelled {
			t.Fatalf("cancelled=%v err=%v, want true nil", cancelled, err)
		}
		turn, err := s.TurnByID(ctx, "turn-queued")
		if err != nil || turn.State != domain.TurnStateCancelled {
			t.Fatalf("turn = %+v err=%v, want cancelled", turn, err)
		}
	})
}
