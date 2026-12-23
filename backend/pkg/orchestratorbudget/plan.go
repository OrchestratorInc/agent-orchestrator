package orchestratorbudget

import (
	"encoding/json"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

// CloudPlan is what Orchestrator Cloud said about the person's plan at ReadAt.
type CloudPlan struct {
	ReadAt             time.Time  `json:"readAt" description:"When Orchestrator Cloud answered, not when it was reported."`
	Plan               string     `json:"plan,omitempty"`
	Entitled           bool       `json:"entitled" description:"The plan runs Cloud sessions now."`
	Limited            bool       `json:"limited" description:"The plan has hour limits. False for an organization that is not billed by plan."`
	WindowHours        int        `json:"windowHours,omitempty" minimum:"0"`
	WindowUsedMinutes  int        `json:"windowUsedMinutes,omitempty" minimum:"0"`
	WindowLimitMinutes int        `json:"windowLimitMinutes,omitempty" minimum:"0"`
	WindowResetsAt     *time.Time `json:"windowResetsAt,omitempty"`
	WeekUsedMinutes    int        `json:"weekUsedMinutes,omitempty" minimum:"0"`
	WeekLimitMinutes   int        `json:"weekLimitMinutes,omitempty" minimum:"0"`
	WeekResetsAt       *time.Time `json:"weekResetsAt,omitempty"`
	CreditMinutesLeft  *int       `json:"creditMinutesLeft,omitempty" description:"Usage credits left, in minutes of one running session. Absent when the plan has no credits."`
	CreditsPastLimit   bool       `json:"creditsPastLimit,omitempty" description:"Work past the plan's limits runs on credits."`
	FreeMinutesLeft    *int       `json:"freeMinutesLeft,omitempty" minimum:"0" description:"Free Cloud minutes left. Absent when the account cannot use any, as on a paid plan."`
}

// PlanFromBilling reads a BillingSummary, the answer to GET /orgs/{org}/billing.
func PlanFromBilling(summary []byte, readAt time.Time) (CloudPlan, error) {
	var in struct {
		Enabled     bool   `json:"enabled"`
		Exempt      bool   `json:"exempt"`
		BillingMode string `json:"billingMode"`
		Plan        string `json:"plan"`
		Entitled    bool   `json:"entitled"`
		Usage       *struct {
			WindowUsedMinutes  int        `json:"windowUsedMinutes"`
			WindowLimitMinutes int        `json:"windowLimitMinutes"`
			WindowHours        int        `json:"windowHours"`
			WindowResetsAt     *time.Time `json:"windowResetsAt"`
			WeeklyUsedMinutes  int        `json:"weeklyUsedMinutes"`
			WeeklyLimitMinutes int        `json:"weeklyLimitMinutes"`
			WeeklyResetsAt     *time.Time `json:"weeklyResetsAt"`
		} `json:"usage"`
		Credits *struct {
			Enabled         bool `json:"enabled"`
			BalanceMinutes  int  `json:"balanceMinutes"`
			OverflowEnabled bool `json:"overflowEnabled"`
		} `json:"credits"`
		FreeCloud *struct {
			Enabled     bool `json:"enabled"`
			Eligible    bool `json:"eligible"`
			Exhausted   bool `json:"exhausted"`
			MinutesLeft int  `json:"minutesLeft"`
		} `json:"freeCloud"`
	}
	if err := json.Unmarshal(summary, &in); err != nil {
		return CloudPlan{}, errors.Errorf("read the billing summary: %w", err)
	}
	if !in.Enabled || in.Exempt || in.BillingMode != "" && in.BillingMode != "self_serve" {
		// Not billed by plan, so its summary names none and nothing holds its sessions back.
		return CloudPlan{ReadAt: readAt.UTC(), Entitled: true}, nil
	}
	out := CloudPlan{ReadAt: readAt.UTC(), Plan: in.Plan, Entitled: in.Entitled, Limited: true}
	if use := in.Usage; use != nil {
		out.WindowHours, out.WindowUsedMinutes, out.WindowLimitMinutes, out.WindowResetsAt = use.WindowHours, use.WindowUsedMinutes, use.WindowLimitMinutes, use.WindowResetsAt
		out.WeekUsedMinutes, out.WeekLimitMinutes, out.WeekResetsAt = use.WeeklyUsedMinutes, use.WeeklyLimitMinutes, use.WeeklyResetsAt
	}
	if in.Credits != nil && in.Credits.Enabled {
		out.CreditMinutesLeft, out.CreditsPastLimit = &in.Credits.BalanceMinutes, in.Credits.OverflowEnabled
	}
	// The summary counts an unused allowance on a paid plan too, where it cannot be used.
	if free := in.FreeCloud; free != nil && free.Enabled && !in.Entitled {
		if free.Exhausted {
			out.FreeMinutesLeft = new(int)
		} else if free.Eligible {
			out.FreeMinutesLeft = &free.MinutesLeft
		}
	}
	return out, nil
}
