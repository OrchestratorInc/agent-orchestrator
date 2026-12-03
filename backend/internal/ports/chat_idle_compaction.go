package ports

// ChatRateLimit is the provider's latest account rate-limit report.
type ChatRateLimit struct {
	// Status is "allowed", "allowed_warning" or "rejected"; empty until a
	// report arrives.
	Status string
	// Utilization is the share of the limit used, 0 to 1, when reported.
	Utilization *float64
	// SurpassedThreshold is the warning threshold crossed, when reported.
	SurpassedThreshold *float64
}

// ChatRateLimitReader reports the provider's latest rate-limit report.
type ChatRateLimitReader interface {
	RateLimit() ChatRateLimit
}

// ChatNativeIdleCompactor reports a provider that compacts its own idle
// conversation before the prompt cache expires and holds hibernation until it
// has, so the controller does not run its own.
type ChatNativeIdleCompactor interface {
	NativeIdleCompaction() bool
}
