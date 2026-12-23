// Package orchestratorbudget says what is left of a person's agent logins and
// Orchestrator Cloud plan, which sessions use it, and what could be done about
// it, for `ao budget`. The desktop daemon and Orchestrator Cloud each fill
// Readings with the numbers they have; the rules, the text and the JSON are
// only here, so an orchestrator reads the same answer wherever it runs.
package orchestratorbudget

import "time"

// Readings is what one place knows. Leave out a value that could not be read:
// it is then shown as unknown, never as 0.
type Readings struct {
	At        time.Time        `json:"at"`
	ProjectID string           `json:"projectId,omitempty"`
	Logins    []LoginReading   `json:"logins,omitempty"`
	Cloud     CloudReading     `json:"cloud"`
	Since     time.Time        `json:"since"`
	Sessions  []SessionReading `json:"sessions,omitempty"`
	// Unknown names what could not be read at all: the Unknown constants.
	Unknown []string `json:"unknown,omitempty"`
}

// LoginReading is one agent login and its limits as the provider last gave them.
type LoginReading struct {
	AccountID string `json:"accountId"`
	// Provider is claude, codex, agy or any other name. One that reports no limits has no Windows.
	Provider string `json:"provider"`
	Label    string `json:"label,omitempty"`
	Plan     string `json:"plan,omitempty"`
	Default  bool   `json:"default,omitempty"`
	// PerToken is a login billed for each token, which has no limits.
	PerToken bool `json:"perToken,omitempty"`
	// SignedOut is known to be signed out. Leave it false when that could not be checked.
	SignedOut bool `json:"signedOut,omitempty"`
	// Problem is why the last check failed: slow, rate_limited, unavailable, cli_missing, other_login or other_org.
	Problem string `json:"problem,omitempty"`
	// PaidExtra says paid use past the plan is on.
	PaidExtra bool `json:"paidExtra,omitempty"`
	// Incomplete says the provider reported a limit Windows does not hold.
	Incomplete bool           `json:"incomplete,omitempty"`
	ReadAt     *time.Time     `json:"readAt,omitempty"`
	Windows    []LimitReading `json:"windows,omitempty"`
}

// LimitReading is one limit window.
type LimitReading struct {
	ID              string     `json:"id"`
	Label           string     `json:"label"`
	Scope           string     `json:"scope,omitempty"`
	DurationMinutes int        `json:"durationMinutes,omitempty"`
	UsedPercent     *float64   `json:"usedPercent,omitempty"`
	ResetsAt        *time.Time `json:"resetsAt,omitempty"`
	// Reached is the provider saying the limit is reached, whatever UsedPercent is.
	Reached bool `json:"reached,omitempty"`
}

// CloudReading is the plan, or why there is none.
type CloudReading struct {
	// Status is needed only without a Plan: CloudNotSignedIn, CloudOpenApp, CloudNotReported or CloudUnread, the default.
	Status string `json:"status,omitempty"`
	// Source is SourceApp, SourceLogin or SourceCloud, or empty when nothing was read.
	Source  string `json:"source,omitempty"`
	Problem string `json:"problem,omitempty"`
	// ReadAt is when a reading without a Plan was made.
	ReadAt *time.Time `json:"readAt,omitempty"`
	// FreeMinutesLeft is for a reading without a Plan.
	FreeMinutesLeft *int       `json:"freeMinutesLeft,omitempty"`
	Plan            *CloudPlan `json:"plan,omitempty"`
}

// SessionReading is one session: what it used since Readings.Since, and what it holds now.
type SessionReading struct {
	SessionID string `json:"sessionId"`
	ProjectID string `json:"projectId,omitempty"`
	Title     string `json:"title,omitempty"`
	// Kind is worker, subagent or orchestrator.
	Kind    string `json:"kind,omitempty"`
	Harness string `json:"harness,omitempty"`
	Tokens  *int64 `json:"tokens,omitempty"`
	Turns   []Turn `json:"turns,omitempty"`
	// Activity is active, idle, waiting_input, blocked or exited.
	Activity     string    `json:"activity,omitempty"`
	LastActiveAt time.Time `json:"lastActiveAt,omitzero"`
	Ended        bool      `json:"ended,omitempty"`
	// Holds is HoldsProcess or HoldsCloudMachine, or empty when it holds neither.
	Holds string `json:"holds,omitempty"`
	// DoneAt is when its latest report said it finished.
	DoneAt *time.Time `json:"doneAt,omitempty"`
}

// Turn is when one turn ran. EndedAt is absent while no end was recorded.
type Turn struct {
	StartedAt time.Time  `json:"startedAt"`
	EndedAt   *time.Time `json:"endedAt,omitempty"`
}
