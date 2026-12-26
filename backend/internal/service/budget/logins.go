package budget

import (
	"cmp"
	"context"
	"slices"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/agentaccounts"
	"github.com/aoagents/agent-orchestrator/backend/pkg/orchestratorbudget"
)

func (s *Service) logins(ctx context.Context) ([]orchestratorbudget.LoginReading, bool) {
	ctx, cancel := context.WithTimeout(ctx, loginsWithin)
	defer cancel()
	views, err := s.deps.Logins.List(ctx, false)
	if err != nil {
		return nil, false
	}
	views = oneRowPerLogin(views)
	var stored map[string][]domain.UsageLimitSpan
	if slices.ContainsFunc(views, func(v agentaccounts.AccountView) bool { return v.Limits == nil && !v.Account.PerToken() }) {
		stored = s.storedLimits(context.WithoutCancel(ctx))
	}
	out := []orchestratorbudget.LoginReading{}
	for _, view := range views {
		// An agent this computer lacks, or never signed in to, is not one of the
		// person's logins.
		if view.Account.Device() && !view.SignedIn && !view.LoggedIn && (view.IdentityErr == "" || view.IdentityProblem == domain.AgentAccountProblemCLIMissing) {
			continue
		}
		out = append(out, login(view, stored[view.Account.ID]))
	}
	return out, true
}

// oneRowPerLogin drops the second row of a login that is both this computer's
// own and a saved account, keeping the one new sessions start on.
func oneRowPerLogin(views []agentaccounts.AccountView) []agentaccounts.AccountView {
	drop := map[string]bool{}
	for _, view := range views {
		switch {
		case view.SameLoginAs == "":
		case view.Default:
			drop[view.SameLoginAs] = true
		default:
			drop[view.Account.ID] = true
		}
	}
	return slices.DeleteFunc(slices.Clone(views), func(v agentaccounts.AccountView) bool { return drop[v.Account.ID] })
}

// storedLimits is each account's open windows from the readings Orchestrator
// keeps, for an account that could not be read since the daemon started.
func (s *Service) storedLimits(ctx context.Context) map[string][]domain.UsageLimitSpan {
	history, err := s.deps.LimitHistory.History(ctx, historyDays)
	if err != nil {
		return nil
	}
	out := map[string][]domain.UsageLimitSpan{}
	for _, held := range history.Logins {
		for _, span := range held.Windows {
			if span.State == domain.UsageLimitSpanOpen {
				out[held.AccountID] = append(out[held.AccountID], span)
			}
		}
	}
	return out
}

func login(view agentaccounts.AccountView, stored []domain.UsageLimitSpan) orchestratorbudget.LoginReading {
	account := view.Account
	out := orchestratorbudget.LoginReading{
		AccountID: account.ID, Provider: string(account.Provider), Label: cmp.Or(account.Email, account.Name), Plan: account.Plan, Default: view.Default,
		PerToken: account.PerToken(), SignedOut: !view.SignedIn && view.IdentityErr == "",
		Problem: cmp.Or(string(view.LimitsProblem), string(view.IdentityProblem)),
	}
	if limits := view.Limits; limits != nil && len(limits.Windows) > 0 {
		out.ReadAt, out.Incomplete = &limits.FetchedAt, limits.Incomplete
		out.PaidExtra = limits.ExtraUsage != nil && limits.ExtraUsage.Enabled
		for _, w := range limits.Windows {
			out.Windows = append(out.Windows, orchestratorbudget.LimitReading{
				ID: w.ID, Label: w.Label, Scope: w.Scope, DurationMinutes: w.DurationMinutes, UsedPercent: &w.UsedPercent, ResetsAt: w.ResetsAt,
			})
		}
		for _, scope := range limits.ReachedScopes {
			if i := fullest(limits.Windows, scope); i >= 0 {
				out.Windows[i].Reached = true
			} else {
				out.Incomplete = true
			}
		}
		return out
	}
	var readAt time.Time
	for _, span := range stored {
		out.Windows = append(out.Windows, orchestratorbudget.LimitReading{
			ID: span.WindowID, Label: span.Label, DurationMinutes: span.DurationMinutes, UsedPercent: &span.PeakUsedPercent, ResetsAt: &span.ResetsAt,
		})
		if span.LastReadAt.After(readAt) {
			readAt = span.LastReadAt
		}
	}
	if len(stored) > 0 {
		out.ReadAt = &readAt
	}
	return out
}

func fullest(windows []domain.AgentAccountLimitWindow, scope string) int {
	best := -1
	for i, w := range windows {
		if w.Scope == scope && (best < 0 || w.UsedPercent > windows[best].UsedPercent) {
			best = i
		}
	}
	return best
}
