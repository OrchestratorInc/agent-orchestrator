package computeruse

import (
	"context"
	"math"
	"slices"
	"sync"
	"time"
)

const maxStoredMetrics = 500

// RequestMetric records redacted timings and token counts for one computer-use
// decision/execution step. It never stores typed text or screenshots.
type RequestMetric struct {
	RequestID      string      `json:"requestId"`
	SessionID      string      `json:"sessionId,omitempty"`
	At             time.Time   `json:"at"`
	Variant        PlannerMode `json:"variant"`
	Provider       string      `json:"provider,omitempty"`
	Model          string      `json:"model,omitempty"`
	LocalShortcut  bool        `json:"localShortcut"`
	Action         string      `json:"action,omitempty"`
	CaptureMS      int64       `json:"captureMs"`
	UploadMS       int64       `json:"uploadMs"`
	FirstTokenMS   int64       `json:"firstTokenMs"`
	FirstCommandMS int64       `json:"firstCommandMs"`
	DispatchMS     int64       `json:"dispatchMs"`
	VerifyMS       int64       `json:"verifyMs"`
	TotalMS        int64       `json:"totalMs"`
	InputTokens    int         `json:"inputTokens"`
	OutputTokens   int         `json:"outputTokens"`
	Outcome        string      `json:"outcome"`
	ErrorCategory  string      `json:"errorCategory,omitempty"`
}

type VariantScorecard struct {
	Variant      PlannerMode `json:"variant"`
	Count        int         `json:"count"`
	SuccessCount int         `json:"successCount"`
	P50MS        int64       `json:"p50Ms"`
	P95MS        int64       `json:"p95Ms"`
	InputTokens  int         `json:"inputTokens"`
	OutputTokens int         `json:"outputTokens"`
}

type MetricsSummary struct {
	TotalRequests      int                `json:"totalRequests"`
	SuccessCount       int                `json:"successCount"`
	LocalShortcutCount int                `json:"localShortcutCount"`
	StaleRejected      int                `json:"staleRejected"`
	DuplicateRejected  int                `json:"duplicateRejected"`
	SafetyBlocked      int                `json:"safetyBlocked"`
	P50MS              int64              `json:"p50Ms"`
	P95MS              int64              `json:"p95Ms"`
	TotalInputTokens   int                `json:"totalInputTokens"`
	TotalOutputTokens  int                `json:"totalOutputTokens"`
	ByVariant          []VariantScorecard `json:"byVariant"`
	Recent             []RequestMetric    `json:"recent"`
}

type metricsStore struct {
	mu      sync.Mutex
	entries []RequestMetric
}

func (m *metricsStore) record(entry RequestMetric) {
	if entry.At.IsZero() {
		entry.At = time.Now().UTC()
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	m.entries = append(m.entries, entry)
	if len(m.entries) > maxStoredMetrics {
		m.entries = m.entries[len(m.entries)-maxStoredMetrics:]
	}
}

func (m *metricsStore) summary(recentLimit int) MetricsSummary {
	m.mu.Lock()
	snapshot := slices.Clone(m.entries)
	m.mu.Unlock()

	summary := MetricsSummary{
		TotalRequests: len(snapshot),
		ByVariant:     []VariantScorecard{},
		Recent:        []RequestMetric{},
	}
	if len(snapshot) == 0 {
		return summary
	}

	var allLatencies []int64
	byVariant := map[PlannerMode]*struct {
		card      VariantScorecard
		latencies []int64
	}{}

	for _, e := range snapshot {
		if e.LocalShortcut {
			summary.LocalShortcutCount++
		}
		switch e.Outcome {
		case "ok", "dry_run":
			summary.SuccessCount++
			if !e.LocalShortcut {
				allLatencies = append(allLatencies, e.TotalMS)
			}
		case "stale_rejected":
			summary.StaleRejected++
		case "duplicate_rejected":
			summary.DuplicateRejected++
		case "safety_blocked":
			summary.SafetyBlocked++
		}
		summary.TotalInputTokens += e.InputTokens
		summary.TotalOutputTokens += e.OutputTokens

		if e.Variant != "" && !e.LocalShortcut {
			bucket := byVariant[e.Variant]
			if bucket == nil {
				bucket = &struct {
					card      VariantScorecard
					latencies []int64
				}{card: VariantScorecard{Variant: e.Variant}}
				byVariant[e.Variant] = bucket
			}
			bucket.card.Count++
			bucket.card.InputTokens += e.InputTokens
			bucket.card.OutputTokens += e.OutputTokens
			if e.Outcome == "ok" || e.Outcome == "dry_run" {
				bucket.card.SuccessCount++
				bucket.latencies = append(bucket.latencies, e.TotalMS)
			}
		}
	}

	summary.P50MS = percentile(allLatencies, 0.50)
	summary.P95MS = percentile(allLatencies, 0.95)

	for _, mode := range []PlannerMode{PlannerBaseline, PlannerStreaming, PlannerFreefall} {
		bucket := byVariant[mode]
		if bucket == nil {
			continue
		}
		bucket.card.P50MS = percentile(bucket.latencies, 0.50)
		bucket.card.P95MS = percentile(bucket.latencies, 0.95)
		summary.ByVariant = append(summary.ByVariant, bucket.card)
	}

	if recentLimit <= 0 {
		recentLimit = 25
	}
	start := max(0, len(snapshot)-recentLimit)
	recent := slices.Clone(snapshot[start:])
	slices.Reverse(recent)
	summary.Recent = recent
	return summary
}

func percentile(values []int64, p float64) int64 {
	if len(values) == 0 {
		return 0
	}
	sorted := slices.Clone(values)
	slices.Sort(sorted)
	idx := int(math.Ceil(p*float64(len(sorted)))) - 1
	if idx < 0 {
		idx = 0
	}
	if idx >= len(sorted) {
		idx = len(sorted) - 1
	}
	return sorted[idx]
}

func (s *Service) Metrics(_ context.Context) (MetricsSummary, error) {
	return s.metrics.summary(30), nil
}
