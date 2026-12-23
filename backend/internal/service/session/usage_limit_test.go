package session

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
	sessionmanager "github.com/OrchestratorInc/agent-orchestrator/backend/internal/session_manager"
)

type fakeUsageLimitAdvisor struct {
	limits domain.AgentAccountLimits // the cached reading
	fresh  *domain.AgentAccountLimits
	// refreshErr fails a refreshing read; a nil fresh reading returns the cached one.
	refreshErr error
	target     string
}

func (f fakeUsageLimitAdvisor) SessionLimits(_ context.Context, _ domain.SessionID, _ domain.AgentHarness, refresh bool) (string, domain.AgentAccountLimits, error) {
	if refresh && f.refreshErr != nil {
		return "acct", domain.AgentAccountLimits{}, f.refreshErr
	}
	if refresh && f.fresh != nil {
		return "acct", *f.fresh, nil
	}
	return "acct", f.limits, nil
}

func (f fakeUsageLimitAdvisor) HandoffTarget(context.Context, domain.SessionID, domain.AgentHarness, string) (string, error) {
	return f.target, nil
}

func TestRestoreUsageLimitNamesTheModel(t *testing.T) {
	fableFull := domain.AgentAccountLimits{Windows: []domain.AgentAccountLimitWindow{
		{ID: "five_hour", UsedPercent: 20},
		{ID: "model:Fable", Scope: "Fable", UsedPercent: 100},
	}}
	fableRoom := domain.AgentAccountLimits{Windows: []domain.AgentAccountLimitWindow{
		{ID: "five_hour", UsedPercent: 20},
		{ID: "model:Fable", Scope: "Fable", UsedPercent: 80},
	}}
	accountFull := domain.AgentAccountLimits{Windows: []domain.AgentAccountLimitWindow{
		{ID: "five_hour", UsedPercent: 100},
		{ID: "model:Fable", Scope: "Fable", UsedPercent: 100},
	}}
	for _, tc := range []struct {
		name        string
		advisor     UsageLimitAdvisor
		terminated  bool
		wantIn      []string
		wantMissing []string
	}{
		{name: "model_limit_same_subscription", advisor: fakeUsageLimitAdvisor{limits: fableFull}, terminated: true,
			wantIn:      []string{"The fable model reached its usage limit", "Restore the session on another model"},
			wantMissing: []string{"another account"}},
		{name: "model_limit_other_account_has_room", advisor: fakeUsageLimitAdvisor{limits: fableFull, target: "acct-2"}, terminated: true,
			wantIn: []string{"The fable model reached its usage limit", "move it to another account"}},
		{name: "cache_predates_the_limit", advisor: fakeUsageLimitAdvisor{limits: fableRoom, fresh: &fableFull}, terminated: true,
			wantIn:      []string{"The fable model reached its usage limit"},
			wantMissing: []string{"another account"}},
		{name: "refresh_fails_uses_cache", advisor: fakeUsageLimitAdvisor{limits: fableFull, refreshErr: errors.New("provider timed out")}, terminated: true,
			wantIn: []string{"The fable model reached its usage limit"}},
		{name: "model_limit_on_resume", advisor: fakeUsageLimitAdvisor{limits: fableFull},
			wantIn: []string{"Terminate the session and restore it on another model"}},
		{name: "account_wide", advisor: fakeUsageLimitAdvisor{limits: accountFull}, terminated: true,
			wantIn: []string{"The agent's account reached its usage limit. Move the session to another account"}},
		{name: "no_advisor", terminated: true,
			wantIn: []string{"The agent's account reached its usage limit. Move the session to another account"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			store := newFakeStore()
			store.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", Harness: domain.HarnessClaudeCode, IsTerminated: tc.terminated,
				Metadata: domain.SessionMetadata{Model: "fable"}}
			fc := &fakeCommander{restoreErr: fmt.Errorf("restore mer-1: %w", ports.ErrChatUsageLimited)}
			svc := NewWithDeps(Deps{Manager: fc, Store: store})
			if tc.advisor != nil {
				svc.SetUsageLimitAdvisor(tc.advisor)
			}
			var err error
			if tc.terminated {
				_, err = svc.Restore(context.Background(), "mer-1")
			} else {
				_, err = svc.ResumeAgent(context.Background(), "mer-1")
			}
			var apiErr *apierr.Error
			if !errors.As(err, &apiErr) || apiErr.Code != "CHAT_USAGE_LIMITED" {
				t.Fatalf("err = %#v, want CHAT_USAGE_LIMITED", err)
			}
			for _, want := range tc.wantIn {
				if !strings.Contains(apiErr.Message, want) {
					t.Errorf("message %q lacks %q", apiErr.Message, want)
				}
			}
			for _, missing := range tc.wantMissing {
				if strings.Contains(apiErr.Message, missing) {
					t.Errorf("message %q should not mention %q", apiErr.Message, missing)
				}
			}
		})
	}
}

func TestRestoreWithSettingsPassesPicks(t *testing.T) {
	fc := &fakeCommander{}
	svc := NewWithDeps(Deps{Manager: fc, Store: newFakeStore()})
	picks := RestoreSettings{Model: "opus", Effort: "high"}
	if _, err := svc.RestoreWithSettings(context.Background(), "mer-1", picks); err != nil {
		t.Fatal(err)
	}
	if fc.restorePicks != (sessionmanager.RestoreSettings{Model: "opus", Effort: "high"}) {
		t.Fatalf("picks = %+v", fc.restorePicks)
	}
}
