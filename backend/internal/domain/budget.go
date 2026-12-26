package domain

import (
	"encoding/json"
	"time"
)

// CloudBilling is what the desktop app, or the CLI's own sign-in, last read
// from Orchestrator Cloud for `ao budget`.
type CloudBilling struct {
	ReadAt       time.Time       `json:"readAt" description:"When Orchestrator Cloud answered, not when it was reported."`
	Summary      json.RawMessage `json:"summary" description:"The organization's billing summary, as Orchestrator Cloud sent it."`
	MachinesRead bool            `json:"machinesRead,omitempty" description:"The person's own Cloud sessions were read too, so machines lists every idle one."`
	Machines     []CloudMachine  `json:"machines,omitempty" description:"The person's own Cloud workers whose machine runs while their agent is idle."`
}

// CloudMachine is an idle Cloud worker whose machine still runs.
type CloudMachine struct {
	SessionID string    `json:"sessionId"`
	Title     string    `json:"title,omitempty"`
	Harness   string    `json:"harness,omitempty"`
	IdleSince time.Time `json:"idleSince"`
}

// BudgetRequest asks what is left and what uses it.
type BudgetRequest struct {
	ProjectID           ProjectID     `json:"projectId,omitempty" description:"Only this project's sessions; every project when absent."`
	CloudBilling        *CloudBilling `json:"cloudBilling,omitempty" description:"What the caller read with its own sign-in. Used before the desktop app's last report."`
	CloudBillingProblem string        `json:"cloudBillingProblem,omitempty" enum:"sign_in_expired,unreachable" description:"Why the caller's own sign-in could not read it."`
	// Caller is the agent session that asks. Empty for the person.
	Caller SessionID `json:"-"`
	// ProjectOnly is a caller whose access is held to some projects, so it
	// does not see the person's Cloud workers.
	ProjectOnly bool `json:"-"`
}
