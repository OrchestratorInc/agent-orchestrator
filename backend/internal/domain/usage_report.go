package domain

import "time"

// UsageReportEvent is one timestamped usage event as the usage report reads it, with the session it belongs to.
type UsageReportEvent struct {
	CreatedAt          time.Time
	ProviderID         UsageProviderID
	BillingProviderID  string
	ModelID            string
	ServiceTier        string
	Tokens             UsageTokenMetrics
	CacheWriteTokens   *int64
	CacheWrite1hTokens *int64
	Costs              UsageEventCosts
	// Harness is the coding agent that made the requests.
	Harness AgentHarness
	// SessionHarness is the session's own coding agent, when it can differ
	// from Harness: a Cloud review's reviewer, or an agent switch, spends
	// tokens in a session under another agent. Empty means Harness.
	SessionHarness AgentHarness
	SessionID      SessionID
	ProjectID      ProjectID
	SessionTitle   string
	// Requests is how many model responses the event adds up, for an event
	// that sums several (an hour of Cloud usage); 0 means one.
	Requests int64
}

// UsageReport is token and estimated-cost usage over a window, bucketed by day or hour in the reader's time zone.
type UsageReport struct {
	Days       int
	TimeZone   string
	Resolution string
	Since      time.Time
	Until      time.Time
	Periods    []string
	Rows       []UsageReportRow
	Sessions   []UsageReportSession
}

// UsageReportRow is one period's usage for one harness, model and speed tier.
type UsageReportRow struct {
	Period              string
	Harness             AgentHarness
	ModelID             string
	Speed               string
	Events              int64
	PricedEvents        int64
	InputTokens         int64
	CacheReadTokens     int64
	CacheWriteTokens    int64
	OutputTokens        int64
	InputCostNanos      int64
	CacheReadCostNanos  int64
	CacheWriteCostNanos int64
	OutputCostNanos     int64
	CostNanos           int64
	PremiumNanos        int64
	CacheSavingsNanos   int64
}

// UsageReportSession is one session's usage over the report window.
type UsageReportSession struct {
	SessionID    SessionID
	ProjectID    ProjectID
	Harness      AgentHarness
	Title        string
	Events       int64
	PricedEvents int64
	Tokens       int64
	CostNanos    int64
	LastUsedAt   time.Time
}

// CloudUsageHour is one hour of one Cloud session's usage of one model, as
// the control plane counts it: InputTokens is uncached input, so it, the
// cache counts and OutputTokens do not overlap.
type CloudUsageHour struct {
	Hour         time.Time
	SessionID    SessionID
	SessionTitle string
	// Harness is the session's coding agent now; Agent is the one whose
	// account made the requests (a review's reviewer, the agent before a
	// switch). Either may be empty.
	Harness                  AgentHarness
	Agent                    AgentHarness
	ProjectID                ProjectID
	Upstream                 string
	Model                    string
	Requests                 int64
	InputTokens              int64
	CacheCreationInputTokens int64
	CacheReadInputTokens     int64
	OutputTokens             int64
}
