package chat_test

import (
	"context"
	"errors"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/pkg/usagelimit"
)

type usageLimitAccountReaderFunc func(context.Context, domain.SessionID, domain.AgentHarness, bool) (string, domain.AgentAccountLimits, error)

func (f usageLimitAccountReaderFunc) SessionLimits(ctx context.Context, id domain.SessionID, harness domain.AgentHarness, refresh bool) (string, domain.AgentAccountLimits, error) {
	return f(ctx, id, harness, refresh)
}

func TestUsageLimitAccountDeadlineRefreshAcrossProviders(t *testing.T) {
	for _, provider := range []domain.AgentHarness{domain.HarnessClaudeCode, domain.HarnessCodex, domain.HarnessAgy} {
		t.Run(string(provider), func(t *testing.T) {
			h := newHarnessForHarness(t, provider)
			ctx := context.Background()
			source := failUsageLimitedTurn(t, h, timedUsageLimit)
			later := h.now().Add(5 * time.Minute)
			calls := 0
			h.svc.SetUsageLimitAccounts(usageLimitAccountReaderFunc(func(readCtx context.Context, id domain.SessionID, got domain.AgentHarness, refresh bool) (string, domain.AgentAccountLimits, error) {
				calls++
				deadline, ok := readCtx.Deadline()
				if id != testSession || got != provider || !refresh || !ok || time.Until(deadline) > 10*time.Second {
					t.Fatalf("account refresh is not scoped and bounded: %s, %s, %v, %v", id, got, refresh, deadline)
				}
				limits := domain.AgentAccountLimits{FetchedAt: h.now(),
					Windows: []domain.AgentAccountLimitWindow{{ID: "five_hour", UsedPercent: 100}}}
				if calls <= 2 {
					limits.AutoResumeResetsAt = &later
				}
				return "bound-account", limits, nil
			}))
			if err := h.svc.SetTurnAutoResume(ctx, testSession, source.ID, true); err != nil {
				t.Fatal(err)
			}
			if err := h.svc.ResumeUsageLimitedTurns(ctx); err != nil || calls != 1 || len(h.conv.sentMessages()) != 1 {
				t.Fatalf("pre-deadline early reset check: %d, %v", calls, err)
			}
			h.advance(time.Minute)
			if err := h.svc.ResumeUsageLimitedTurns(ctx); err != nil {
				t.Fatal(err)
			}
			stored, err := h.st.TurnByID(ctx, source.ID)
			if err != nil || stored.UsageLimit == nil || !stored.UsageLimit.AutoResume ||
				!stored.UsageLimit.ResetsAt.Equal(later) || len(h.conv.sentMessages()) != 1 {
				t.Fatalf("updated account deadline was not persisted: %+v, %v", stored.UsageLimit, err)
			}
			if err := h.svc.ResumeUsageLimitedTurns(ctx); err != nil || calls != 2 {
				t.Fatalf("postponed deadline was polled: %d, %v", calls, err)
			}
			h.advance(4 * time.Minute)
			if err := h.svc.ResumeUsageLimitedTurns(ctx); err != nil || len(h.conv.sentMessages()) != 2 {
				t.Fatalf("extended deadline did not resume once: %v", err)
			}
		})
	}
}

func TestUsageLimitAccountRefreshKeepsKnownResetFallback(t *testing.T) {
	for _, tc := range []struct {
		name string
		err  error
	}{
		{"ambiguous account windows", nil},
		{"probe unavailable", errors.New("provider temporarily unavailable")},
		{"probe deadline", context.DeadlineExceeded},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h := newHarness(t)
			ctx := context.Background()
			source := failUsageLimitedTurn(t, h, timedUsageLimit)
			h.svc.SetUsageLimitAccounts(usageLimitAccountReaderFunc(func(context.Context, domain.SessionID, domain.AgentHarness, bool) (string, domain.AgentAccountLimits, error) {
				return "bound-account", domain.AgentAccountLimits{}, tc.err
			}))
			if err := h.svc.SetTurnAutoResume(ctx, testSession, source.ID, true); err != nil {
				t.Fatal(err)
			}
			h.advance(time.Minute)
			if err := h.svc.ResumeUsageLimitedTurns(ctx); err != nil || len(h.conv.sentMessages()) != 2 {
				t.Fatalf("trusted turn reset was lost after optional probe: %v", err)
			}
		})
	}
}

func TestUsageLimitAccountRefreshCannotRearmManualRetry(t *testing.T) {
	h := newHarness(t)
	ctx := context.Background()
	source := failUsageLimitedTurn(t, h, timedUsageLimit)
	later := h.now().Add(time.Hour)
	h.svc.SetUsageLimitAccounts(usageLimitAccountReaderFunc(func(context.Context, domain.SessionID, domain.AgentHarness, bool) (string, domain.AgentAccountLimits, error) {
		if _, err := h.svc.RetryTurn(ctx, testSession, source.ID); err != nil {
			t.Fatal(err)
		}
		return "bound-account", domain.AgentAccountLimits{AutoResumeResetsAt: &later}, nil
	}))
	if err := h.svc.SetTurnAutoResume(ctx, testSession, source.ID, true); err != nil {
		t.Fatal(err)
	}
	h.advance(time.Minute)
	if err := h.svc.ResumeUsageLimitedTurns(ctx); err != nil {
		t.Fatal(err)
	}
	stored, err := h.st.TurnByID(ctx, source.ID)
	if err != nil || stored.UsageLimit == nil || stored.UsageLimit.AutoResume || stored.UsageLimit.ResumeError != "" || len(h.conv.sentMessages()) != 2 {
		t.Fatalf("manual retry intent was overwritten: %+v, %v", stored.UsageLimit, err)
	}
}

func TestUsageLimitAccountChangeStopsScheduledRetry(t *testing.T) {
	h := newHarness(t)
	ctx := context.Background()
	source := failUsageLimitedTurn(t, h, timedUsageLimit)
	h.svc.SetUsageLimitAccounts(usageLimitAccountReaderFunc(func(context.Context, domain.SessionID, domain.AgentHarness, bool) (string, domain.AgentAccountLimits, error) {
		return "", domain.AgentAccountLimits{}, ports.ErrAgentAccountChanged
	}))
	if err := h.svc.SetTurnAutoResume(ctx, testSession, source.ID, true); err != nil {
		t.Fatal(err)
	}
	h.advance(time.Minute)
	if err := h.svc.ResumeUsageLimitedTurns(ctx); err != nil {
		t.Fatal(err)
	}
	stored, err := h.st.TurnByID(ctx, source.ID)
	if err != nil || stored.UsageLimit == nil || stored.UsageLimit.AutoResume || stored.UsageLimit.ResumeError == "" || len(h.conv.sentMessages()) != 1 {
		t.Fatalf("account change did not stop recovery: %+v, %v", stored.UsageLimit, err)
	}
}

func TestUsageLimitAccountRefreshCannotRearmConsumedConsent(t *testing.T) {
	h := newHarness(t)
	ctx := context.Background()
	source := failUsageLimitedTurn(t, h, timedUsageLimit)
	later := h.now().Add(time.Hour)
	h.svc.SetUsageLimitAccounts(usageLimitAccountReaderFunc(func(context.Context, domain.SessionID, domain.AgentHarness, bool) (string, domain.AgentAccountLimits, error) {
		// Account binding consumes consent independently of the scheduler lock.
		if err := h.st.SetTurnAutoResume(ctx, source.ConversationID, source.ID, nil, false, ""); err != nil {
			t.Fatal(err)
		}
		return "bound-account", domain.AgentAccountLimits{AutoResumeResetsAt: &later}, nil
	}))
	if err := h.svc.SetTurnAutoResume(ctx, testSession, source.ID, true); err != nil {
		t.Fatal(err)
	}
	h.advance(time.Minute)
	if err := h.svc.ResumeUsageLimitedTurns(ctx); err != nil {
		t.Fatal(err)
	}
	stored, err := h.st.TurnByID(ctx, source.ID)
	if err != nil || stored.UsageLimit == nil || stored.UsageLimit.AutoResume ||
		!stored.UsageLimit.ResetsAt.Equal(*source.UsageLimit.ResetsAt) || len(h.conv.sentMessages()) != 1 {
		t.Fatalf("account refresh recreated consumed intent: %+v, %v", stored.UsageLimit, err)
	}
}

func TestUsageLimitAccountResetResumesBeforeDeadline(t *testing.T) {
	h := newHarness(t)
	ctx := context.Background()
	reset := h.now().Add(2 * time.Hour)
	source := failUsageLimitedTurnAt(t, h, "Usage limit reached", reset)
	used, readErr, reads, incomplete := 100.0, error(nil), 0, false
	h.svc.SetUsageLimitAccounts(usageLimitAccountReaderFunc(func(_ context.Context, _ domain.SessionID, _ domain.AgentHarness, refresh bool) (string, domain.AgentAccountLimits, error) {
		reads++
		if !refresh {
			t.Fatal("early reset check used a cached reading")
		}
		return "bound-account", domain.AgentAccountLimits{FetchedAt: h.now(),
			Windows: []domain.AgentAccountLimitWindow{{ID: "five_hour", UsedPercent: used}}, Incomplete: incomplete}, readErr
	}))
	if err := h.svc.SetTurnAutoResume(ctx, testSession, source.ID, true); err != nil {
		t.Fatal(err)
	}
	resume := func(wantSent, wantReads int, msg string) {
		t.Helper()
		if err := h.svc.ResumeUsageLimitedTurns(ctx); err != nil || len(h.conv.sentMessages()) != wantSent || reads != wantReads {
			t.Fatalf("%s: sent=%d reads=%d err=%v", msg, len(h.conv.sentMessages()), reads, err)
		}
	}
	resume(1, 1, "resumed while the account was still limited")
	used, readErr = 2, errors.New("claude ended without answering get_usage")
	resume(1, 1, "read again inside the early-check interval")
	h.advance(5 * time.Minute)
	resume(1, 2, "resumed on a failed reading")
	stored, err := h.st.TurnByID(ctx, source.ID)
	if err != nil || stored.UsageLimit == nil || !stored.UsageLimit.ResetsAt.Equal(reset) {
		t.Fatalf("failed reading moved the deadline: %+v, %v", stored.UsageLimit, err)
	}
	readErr, incomplete = nil, true
	h.advance(5 * time.Minute)
	resume(1, 3, "resumed on an incomplete reading")
	incomplete = false
	h.advance(5 * time.Minute)
	resume(2, 4, "did not resume after the account reset")
	stored, err = h.st.TurnByID(ctx, source.ID)
	if err != nil || stored.UsageLimit == nil || stored.UsageLimit.AutoResume {
		t.Fatalf("consent was not consumed: %+v, %v", stored.UsageLimit, err)
	}
}

func TestUsageLimitEarlyResetStaysConservativeForClaudeDefaultAlias(t *testing.T) {
	h := newHarnessForHarness(t, domain.HarnessClaudeCode)
	ctx := context.Background()
	if _, err := h.svc.SetTurnSettings(ctx, testSession, domain.ConversationSettings{Model: "default"}); err != nil {
		t.Fatal(err)
	}
	reset := h.now().Add(2 * time.Hour)
	source := failUsageLimitedTurnAt(t, h, "Usage limit reached", reset)
	h.svc.SetUsageLimitAccounts(usageLimitAccountReaderFunc(func(context.Context, domain.SessionID, domain.AgentHarness, bool) (string, domain.AgentAccountLimits, error) {
		return "bound-account", domain.AgentAccountLimits{
			FetchedAt: h.now(),
			Windows: []domain.AgentAccountLimitWindow{
				{ID: "five_hour", UsedPercent: 20},
				{ID: "seven_day_opus", Scope: "opus", UsedPercent: 100},
			},
		}, nil
	}))
	if err := h.svc.SetTurnAutoResume(ctx, testSession, source.ID, true); err != nil {
		t.Fatal(err)
	}
	if err := h.svc.ResumeUsageLimitedTurns(ctx); err != nil {
		t.Fatal(err)
	}
	if len(h.conv.sentMessages()) != 1 {
		t.Fatalf("sent = %d, want 1 (must not resume early while opus meter is full)", len(h.conv.sentMessages()))
	}
	stored, err := h.st.TurnByID(ctx, source.ID)
	if err != nil || stored.UsageLimit == nil || !stored.UsageLimit.AutoResume || !stored.UsageLimit.ResetsAt.Equal(reset) {
		t.Fatalf("stored usageLimit = %+v, want unchanged deadline %s", stored.UsageLimit, reset)
	}
}

func TestUsageLimitUnverifiedBackfillWithoutHandoff(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ctx := t.Context()
		h := newHandoffHarness(t, domain.HarnessAgy)
		h.enabled.Store(false)
		reset := h.now().Add(time.Hour)
		wrong := reset.Add(time.Hour)
		var reads atomic.Int32
		h.svc.SetUsageLimitAccounts(usageLimitAccountReaderFunc(func(context.Context, domain.SessionID, domain.AgentHarness, bool) (string, domain.AgentAccountLimits, error) {
			switch reads.Add(1) {
			case 1:
				return handoffSource, domain.AgentAccountLimits{AutoResumeResetsAt: &wrong}, ports.ErrAgentAccountLimitsUnverified
			case 2:
				return handoffSource, domain.AgentAccountLimits{}, context.DeadlineExceeded
			}
			return handoffSource, domain.AgentAccountLimits{AutoResumeResetsAt: &reset}, nil
		}))
		source := failUsageLimitedTurn(t, h.harness, "You have exhausted your quota on this model.")
		synctest.Wait()
		check := func(wantReads int32, wantReset bool) {
			t.Helper()
			got, err := h.st.TurnByID(ctx, source.ID)
			if err != nil || reads.Load() != wantReads || got.UsageLimit == nil || got.UsageLimit.AutoResume ||
				(got.UsageLimit.ResetsAt != nil) != wantReset || wantReset && !got.UsageLimit.ResetsAt.Equal(reset) || len(h.conv.sentMessages()) != 1 {
				t.Fatalf("reads=%d limit=%+v err=%v", reads.Load(), got.UsageLimit, err)
			}
		}
		check(1, false)
		time.Sleep(29 * time.Second)
		synctest.Wait()
		check(1, false)
		time.Sleep(time.Second)
		synctest.Wait()
		check(2, false)
		time.Sleep(30 * time.Second)
		synctest.Wait()
		check(3, true)
		if err := h.svc.SetTurnAutoResume(ctx, testSession, source.ID, true); err != nil {
			t.Fatal(err)
		}
	})
}

func TestUsageLimitUnverifiedPreservesConsent(t *testing.T) {
	for _, tc := range []struct {
		name    string
		elapsed time.Duration
		rebind  bool
	}{
		{"early", 0, false},
		{"due", 2 * time.Minute, false},
		{"rebound while waiting", 2 * time.Minute, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx := t.Context()
			h := newHandoffHarness(t, domain.HarnessAgy)
			h.enabled.Store(false)
			reset := h.now().Add(2 * time.Minute)
			source := failUsageLimitedTurnAt(t, h.harness, "You have exhausted your quota on this model.", reset)
			if err := h.svc.SetTurnAutoResume(ctx, testSession, source.ID, true); err != nil {
				t.Fatal(err)
			}
			h.advance(tc.elapsed)
			reads := 0
			h.svc.SetUsageLimitAccounts(usageLimitAccountReaderFunc(func(context.Context, domain.SessionID, domain.AgentHarness, bool) (string, domain.AgentAccountLimits, error) {
				reads++
				limits := domain.AgentAccountLimits{Windows: []domain.AgentAccountLimitWindow{{Scope: "Gemini", UsedPercent: 0}}}
				if reads == 1 {
					return handoffSource, limits, ports.ErrAgentAccountLimitsUnverified
				}
				if reads == 2 {
					return handoffSource, limits, context.DeadlineExceeded
				}
				return handoffSource, limits, nil
			}))
			probeErr := h.svc.ResumeUsageLimitedTurns(ctx)
			got, err := h.st.TurnByID(ctx, source.ID)
			if !errors.Is(probeErr, ports.ErrAgentAccountLimitsUnverified) || err != nil || got.UsageLimit == nil || !got.UsageLimit.AutoResume ||
				got.UsageLimit.ResetsAt == nil || !got.UsageLimit.ResetsAt.Equal(reset) || len(h.conv.sentMessages()) != 1 {
				t.Fatalf("unverified probe=%v limit=%+v err=%v", probeErr, got.UsageLimit, err)
			}
			h.advance(29 * time.Second)
			if err := h.svc.ResumeUsageLimitedTurns(ctx); err != nil || reads != 1 || len(h.conv.sentMessages()) != 1 {
				t.Fatalf("inside backoff: reads=%d err=%v", reads, err)
			}
			h.advance(time.Second)
			if err := h.svc.ResumeUsageLimitedTurns(ctx); !errors.Is(err, context.DeadlineExceeded) || reads != 2 || len(h.conv.sentMessages()) != 1 {
				t.Fatalf("timeout after conflict: reads=%d err=%v", reads, err)
			}
			if tc.rebind {
				if err := h.st.BindSessionAgentAccount(ctx, testSession, h.provider, handoffTarget, h.now()); err != nil {
					t.Fatal(err)
				}
			}
			h.advance(30 * time.Second)
			for range 2 {
				if err := h.svc.ResumeUsageLimitedTurns(ctx); err != nil {
					t.Fatal(err)
				}
			}
			got, err = h.st.TurnByID(ctx, source.ID)
			if err != nil || got.UsageLimit == nil || got.UsageLimit.AutoResume {
				t.Fatalf("consent still armed: %+v err=%v", got.UsageLimit, err)
			}
			if tc.rebind {
				if reads != 2 || len(h.conv.sentMessages()) != 1 {
					t.Fatalf("resumed after rebind: reads=%d sent=%d", reads, len(h.conv.sentMessages()))
				}
			} else if reads != 3 || len(h.conv.sentMessages()) != 2 {
				t.Fatalf("after recovery: reads=%d sent=%d", reads, len(h.conv.sentMessages()))
			}
		})
	}
}

func TestUsageLimitLateProbeAfterConsentChange(t *testing.T) {
	for _, result := range []string{"cancel", "unverified", "changed", "available", "postpone"} {
		t.Run(result, func(t *testing.T) {
			ctx := t.Context()
			h := newHandoffHarness(t, domain.HarnessAgy)
			h.enabled.Store(false)
			reset := h.now().Add(time.Minute)
			source := failUsageLimitedTurnAt(t, h.harness, "You have exhausted your quota on this model.", reset)
			arm := func(enabled bool) {
				t.Helper()
				if err := h.svc.SetTurnAutoResume(ctx, testSession, source.ID, enabled); err != nil {
					t.Error(err)
				}
			}
			arm(true)
			if result != "available" {
				h.advance(time.Minute)
			}
			calls := 0
			h.svc.SetUsageLimitAccounts(usageLimitAccountReaderFunc(func(context.Context, domain.SessionID, domain.AgentHarness, bool) (string, domain.AgentAccountLimits, error) {
				calls++
				if calls > 2 {
					return handoffSource, domain.AgentAccountLimits{}, nil
				}
				if calls == 2 {
					return handoffSource, domain.AgentAccountLimits{}, context.DeadlineExceeded
				}
				arm(false)
				if result != "cancel" {
					arm(true)
				}
				switch result {
				case "changed":
					return handoffSource, domain.AgentAccountLimits{}, ports.ErrAgentAccountChanged
				case "available":
					return handoffSource, domain.AgentAccountLimits{Windows: []domain.AgentAccountLimitWindow{{Scope: "Gemini", UsedPercent: 0}}}, nil
				case "postpone":
					future := reset.Add(time.Hour)
					return handoffSource, domain.AgentAccountLimits{AutoResumeResetsAt: &future}, nil
				default:
					return handoffSource, domain.AgentAccountLimits{}, ports.ErrAgentAccountLimitsUnverified
				}
			}))
			_ = h.svc.ResumeUsageLimitedTurns(ctx)
			got, err := h.st.TurnByID(ctx, source.ID)
			if err != nil || got.UsageLimit == nil || got.UsageLimit.AutoResume != (result != "cancel") || !got.UsageLimit.RequiresVerification || !got.UsageLimit.ResetsAt.Equal(reset) || got.UsageLimit.ResumeError != "" || len(h.conv.sentMessages()) != 1 {
				t.Fatalf("late probe changed consent: %+v, %v", got.UsageLimit, err)
			}
			h.advance(time.Minute)
			err = h.svc.ResumeUsageLimitedTurns(ctx)
			if result == "cancel" {
				if err != nil || calls != 1 || len(h.conv.sentMessages()) != 1 {
					t.Fatalf("cancelled retry: calls=%d err=%v", calls, err)
				}
				return
			}
			if !errors.Is(err, context.DeadlineExceeded) || len(h.conv.sentMessages()) != 1 {
				t.Fatalf("rearm used an old reading: sends=%d err=%v", len(h.conv.sentMessages()), err)
			}
			h.advance(30 * time.Second)
			if err := h.svc.ResumeUsageLimitedTurns(ctx); err != nil || calls != 3 || len(h.conv.sentMessages()) != 2 {
				t.Fatalf("verified rearm: calls=%d sends=%d err=%v", calls, len(h.conv.sentMessages()), err)
			}
		})
	}
}

func TestOpenCodeLimitOutsideItsPlanIgnoresPlanUsage(t *testing.T) {
	for _, tc := range []struct {
		title  string
		inPlan bool
	}{
		{usagelimit.OpenCodeGo, true},
		{usagelimit.OpenCodeFreeTier, false},
		{usagelimit.OpenCodeWorkspace, false},
		{usagelimit.OpenCodeModel, false},
	} {
		t.Run(tc.title, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				hh := newHandoffHarness(t, domain.HarnessOpenCodeV2)
				hh.accounts.target = handoffTarget
				reset := hh.now().Add(48 * time.Hour)
				hh.svc.SetUsageLimitAccounts(usageLimitAccountReaderFunc(func(context.Context, domain.SessionID, domain.AgentHarness, bool) (string, domain.AgentAccountLimits, error) {
					return handoffSource, domain.AgentAccountLimits{FetchedAt: hh.now(), AutoResumeResetsAt: &reset}, nil
				}))
				source := failUsageLimitedTurn(t, hh.harness, tc.title+"\n\nOpenCode's own text.")
				synctest.Wait()
				hh.tick(t)
				stored, err := hh.st.TurnByID(t.Context(), source.ID)
				if err != nil || stored.UsageLimit == nil || (stored.UsageLimit.ResetsAt != nil) != tc.inPlan {
					t.Errorf("usage limit = %+v, %v; want the plan's reset: %v", stored.UsageLimit, err, tc.inPlan)
				}
				if moved := len(hh.mover.moves()) == 1; moved != tc.inPlan {
					t.Errorf("moved to another account = %v, want %v", moved, tc.inPlan)
				}
			})
		})
	}
}
