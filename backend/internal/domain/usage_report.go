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
	// CacheWriteCostNanos is the cache-write part of the input cost, when known.
	CacheWriteCostNanos *int64
	Harness             AgentHarness
	SessionID           SessionID
	ProjectID           ProjectID
	SessionTitle        string
	// Requests is how many model responses the event adds up, for an event
	// that sums several (an hour of Cloud usage); 0 means one.
	Requests int64
	// RequestInputAbove is a size every response's input was over; 0 means none.
	RequestInputAbove int64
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
	Hour                     time.Time
	SessionID                SessionID
	SessionTitle             string
	Harness                  AgentHarness
	ProjectID                ProjectID
	Upstream                 string
	Model                    string
	Requests                 int64
	InputTokens              int64
	CacheCreationInputTokens int64
	// CacheCreation1hInputTokens is the part of CacheCreationInputTokens
	// written with a one-hour lifetime.
	CacheCreation1hInputTokens int64
	CacheReadInputTokens       int64
	OutputTokens               int64
	// ServiceTier is the speed tier every request of the hour ran at; empty
	// is the standard one.
	ServiceTier string
	// RequestInputAboveTokens is a size every single request's whole input
	// was larger than; 0 when the control plane names none.
	RequestInputAboveTokens int64
}
