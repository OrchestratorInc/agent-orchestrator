package cli

import (
	"encoding/json"
	"testing"
)

// An unreported window (-1) is not printed; every reported one is.
func TestFormatUsageLinePrintsOnlyReportedRateLimitWindows(t *testing.T) {
	cases := []struct {
		limits map[string]any
		want   string
	}{
		{map[string]any{"primaryUsedPercent": json.Number("-1"), "secondaryUsedPercent": json.Number("23")},
			"usage: rate limit: 23% used (secondary)"},
		{map[string]any{"primaryUsedPercent": json.Number("10"), "secondaryUsedPercent": json.Number("61")},
			"usage: rate limit: 10% used (primary)  rate limit: 61% used (secondary)"},
		{map[string]any{"primaryUsedPercent": json.Number("82")},
			"usage: rate limit: 82% used (primary)"},
	}
	for _, c := range cases {
		if got := formatUsageLine(nil, c.limits); got != c.want {
			t.Errorf("formatUsageLine(%v) = %q, want %q", c.limits, got, c.want)
		}
	}
}
