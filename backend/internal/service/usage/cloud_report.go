package usage

import (
	"strings"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/pricing"
)

// CloudReport builds the usage page's report from Cloud usage the caller
// read from the control plane (GET /me/token-usage/hours), priced with the same prices and bucketed the
// same way as local usage, so the page shows both alike.
//
// An hour counts where it starts, as a local event counts at its time: it is
// in the report when its start is within [Since, Until), in the period its
// start falls in. The control plane keeps whole UTC hours, so in a zone whose
// offset is not whole hours (+05:30) an hour that crosses a local midnight
// counts in full on the day it started. An hour that carries no counted
// request and no tokens (every response in it went without usage) adds
// nothing and is left out. A control plane that does not count one-hour cache
// writes has every cache write priced at the five-minute rate, and one that
// does not count speed tiers or long requests has everything priced at the
// standard rates.
func (r *ReportReader) CloudReport(days, offset int, timeZone string, hours []domain.CloudUsageHour) (domain.UsageReport, error) {
	report, periodOf, err := r.window(days, offset, timeZone)
	if err != nil {
		return domain.UsageReport{}, err
	}
	snapshot := r.prices()
	events := make([]domain.UsageReportEvent, 0, len(hours))
	for _, hour := range hours {
		if hour.Hour.Before(report.Since) || !hour.Hour.Before(report.Until) {
			continue
		}
		if hour.Requests <= 0 && hour.InputTokens <= 0 && hour.CacheCreationInputTokens <= 0 &&
			hour.CacheReadInputTokens <= 0 && hour.OutputTokens <= 0 {
			continue
		}
		events = append(events, cloudEvent(snapshot, hour))
	}
	return r.build(report, periodOf, events, snapshot), nil
}

func cloudEvent(snapshot *pricing.Snapshot, hour domain.CloudUsageHour) domain.UsageReportEvent {
	provider, billing := cloudProvider(snapshot, hour.Upstream, hour.Model)
	write := max(hour.CacheCreationInputTokens, 0)
	write1h := min(max(hour.CacheCreation1hInputTokens, 0), write)
	uncached := max(hour.InputTokens, 0) + write
	cached := max(hour.CacheReadInputTokens, 0)
	output := max(hour.OutputTokens, 0)
	event := domain.UsageReportEvent{
		CreatedAt: hour.Hour, ProviderID: provider, BillingProviderID: billing, ModelID: hour.Model,
		Tokens:           domain.UsageTokenMetrics{CachedInputTokens: &cached, UncachedInputTokens: &uncached, OutputTokens: &output},
		CacheWriteTokens: &write, CacheWrite1hTokens: &write1h, ServiceTier: hour.ServiceTier,
		Harness: hour.Harness, SessionID: hour.SessionID, ProjectID: hour.ProjectID, SessionTitle: hour.SessionTitle,
		Requests: max(hour.Requests, 1), RequestInputAbove: max(hour.RequestInputAboveTokens, 0),
	}
	if snapshot == nil {
		return event
	}
	tokens := event.Tokens
	tokens.InputTokens = longContextInput(event.RequestInputAbove)
	estimate, err := snapshot.Estimate(domain.ModelUsageEvent{
		ProviderID: provider, BillingProviderID: billing, ModelID: hour.Model, ServiceTier: hour.ServiceTier, Tokens: tokens,
		ProviderUsageJSON: syntheticProviderUsage(write, write1h),
	})
	if err != nil || estimate.TotalNanos == nil {
		return event
	}
	event.Costs = domain.UsageEventCosts{
		InputCostNanos: estimate.InputNanos, CachedInputCostNanos: estimate.CachedInputNanos,
		OutputCostNanos: estimate.OutputNanos, EstimatedCostNanos: estimate.TotalNanos,
		PricingVersion: estimate.PricingVersion,
	}
	event.CacheWriteCostNanos = estimate.CacheWriteNanos
	return event
}

// longContextInput stands in for one request's input, which a sum of requests cannot show.
func longContextInput(above int64) *int64 {
	if above <= 0 {
		return nil
	}
	input := above + 1
	return &input
}

// cloudProvider names the provider a Cloud model API bills as. A gateway
// (OpenRouter, OpenCode) and agy's Google API are priced as the vendor of the
// model. A model that several hosts serve at their own prices stays unpriced.
func cloudProvider(snapshot *pricing.Snapshot, upstream, model string) (domain.UsageProviderID, string) {
	switch strings.ToLower(strings.TrimSpace(upstream)) {
	case "anthropic":
		return domain.UsageProviderAnthropic, "anthropic"
	case "openai", "chatgpt":
		return domain.UsageProviderOpenAI, "openai"
	}
	billing := snapshot.ProviderForModel(model)
	if billing == "" {
		billing = modelVendor(model)
	}
	switch billing {
	case "anthropic":
		return domain.UsageProviderAnthropic, billing
	case "openai":
		return domain.UsageProviderOpenAI, billing
	}
	return "", billing
}

// modelVendor names the vendor a model's own name shows, if only that vendor sells it.
func modelVendor(model string) string {
	name := strings.ToLower(strings.TrimSpace(model))
	prefix, rest, prefixed := strings.Cut(name, "/")
	if !prefixed {
		rest = name
	}
	vendor := ""
	switch {
	case strings.HasPrefix(rest, "claude-"):
		vendor = "anthropic"
	case strings.HasPrefix(rest, "gemini-"):
		vendor = "gemini"
	case strings.HasPrefix(rest, "grok-"):
		vendor = "xai"
	}
	if prefixed && pricing.CanonicalProviderID(prefix) != vendor {
		return ""
	}
	return vendor
}
