package perplexity

import (
	"context"
	"encoding/json"
	"os"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/process"
)

// accountUsage is the account's balance in the CLI's own words and as amounts.
type accountUsage struct {
	text    string
	details *domain.AgentAccountBalance
}

// startAccountUsage starts both forms of `perplexity computer usage` and returns
// a function that waits for them. Only the JSON gives exact amounts and reset
// times, and only the text covers every kind of plan and the Engineering bonus
// (2026.12.26), so the text stands alone but the JSON does not.
func startAccountUsage(ctx context.Context, binary string) func() accountUsage {
	text, report := make(chan []byte, 1), make(chan []byte, 1)
	go func() { text <- usageOutput(ctx, binary, "--non-interactive") }()
	go func() { report <- usageOutput(ctx, binary, "--json") }()
	return func() accountUsage {
		lines := usageLines(receiveUsage(ctx, text))
		if len(lines) == 0 {
			return accountUsage{}
		}
		return accountUsage{text: strings.Join(lines, " · "), details: parseUsage(receiveUsage(ctx, report), lines)}
	}
}

func receiveUsage(ctx context.Context, output <-chan []byte) []byte {
	select {
	case value := <-output:
		return value
	case <-ctx.Done():
		select {
		case value := <-output:
			return value
		default:
			return nil
		}
	}
}
func usageOutput(ctx context.Context, binary, format string) []byte {
	cmd := process.CommandContext(ctx, binary, "computer", "usage", format)
	// The CLI translates its text, and parseUsage reads the English.
	cmd.Env = append(os.Environ(), "LC_ALL=en_US.UTF-8")
	process.ConfigureTreeCancellation(cmd)
	cmd.WaitDelay = 100 * time.Millisecond
	output, err := cmd.Output()
	if err != nil {
		return nil
	}
	return output
}

func usageLines(output []byte) []string {
	var lines []string
	for line := range strings.Lines(string(output)) {
		line = strings.TrimPrefix(strings.TrimSpace(line), "- ")
		if line != "" && !strings.Contains(line, "https://") {
			lines = append(lines, line)
		}
	}
	return lines
}

type includedReport struct {
	PercentUsed *float64   `json:"percent_used"`
	ResetsAt    *time.Time `json:"resets_at"`
}

func (r *includedReport) usage(kind domain.AgentIncludedUsageKind) (domain.AgentIncludedUsage, bool) {
	if r == nil || r.PercentUsed == nil {
		return domain.AgentIncludedUsage{}, false
	}
	return domain.AgentIncludedUsage{Kind: kind, UsedPercent: min(max(*r.PercentUsed, 0), 100), ResetsAt: r.ResetsAt}, true
}

var engineeringLine = regexp.MustCompile(`^Perplexity for Engineering: ([\d,]+(?:\.\d+)?) credits? used, ([\d,]+(?:\.\d+)?) credits? total$`)

var balanceLine = regexp.MustCompile(`^Balance: -?[\d,]+(?:\.\d+)? credits?$`)

// coversLine reports whether usage already has what a line of the CLI's text says.
func coversLine(usage domain.AgentAccountBalance, line string) bool {
	has := func(kind domain.AgentIncludedUsageKind) bool {
		return slices.ContainsFunc(usage.Included, func(item domain.AgentIncludedUsage) bool { return item.Kind == kind })
	}
	label, _, _ := strings.Cut(line, ":")
	switch label {
	case "This seat", "Organization pool", "Limit reached", "Nearing your limit":
		return usage.Seat != nil
	case "Included weekly usage":
		return has(domain.AgentIncludedUsageWeekly) || usage.IncludedUnavailable && !strings.Contains(line, "%")
	case "Included weekly usage (Instant mode)":
		return has(domain.AgentIncludedUsageInstant)
	case "Included weekly usage (higher modes)":
		return has(domain.AgentIncludedUsageHigherModes)
	case "Balance":
		return usage.Credits != nil && balanceLine.MatchString(line)
	}
	return false
}

// parseUsage is nil when any part of the balance is not recognized, so that the
// CLI's own words are shown instead of an incomplete breakdown.
func parseUsage(output []byte, lines []string) *domain.AgentAccountBalance {
	var report struct {
		Balance *struct {
			Kind         string   `json:"kind"`
			Credits      *float64 `json:"credits"`
			SeatUsed     *float64 `json:"seat_used"`
			SeatTotal    *float64 `json:"seat_total"`
			PoolUsed     *float64 `json:"pool_used"`
			PoolCap      *float64 `json:"pool_cap"`
			PoolDepleted bool     `json:"pool_depleted"`
		} `json:"balance"`
		Included *struct {
			Kind string `json:"kind"`
			includedReport
			Instant     *includedReport `json:"instant"`
			HigherModes *includedReport `json:"higher_modes"`
		} `json:"included"`
		IncludedError json.RawMessage `json:"included_error"`
	}
	if json.Unmarshal(output, &report) != nil {
		return nil
	}
	var usage domain.AgentAccountBalance
	if balance := report.Balance; balance != nil {
		switch {
		case balance.Kind == "credits" && balance.Credits != nil:
			usage.Credits = balance.Credits
		case balance.Kind == "seat" && balance.SeatUsed != nil && balance.SeatTotal != nil && balance.PoolUsed != nil:
			usage.Seat = &domain.AgentCreditAllowance{Used: *balance.SeatUsed, Total: *balance.SeatTotal}
			usage.Pool = &domain.AgentCreditPool{Used: *balance.PoolUsed, Cap: balance.PoolCap, Depleted: balance.PoolDepleted}
		default:
			return nil
		}
	}
	if included := report.Included; included != nil {
		if included.Kind != string(domain.AgentIncludedUsageWeekly) {
			return nil
		}
		for _, part := range []struct {
			kind   domain.AgentIncludedUsageKind
			report *includedReport
		}{
			{domain.AgentIncludedUsageWeekly, &included.includedReport},
			{domain.AgentIncludedUsageInstant, included.Instant},
			{domain.AgentIncludedUsageHigherModes, included.HigherModes},
		} {
			if item, ok := part.report.usage(part.kind); ok {
				usage.Included = append(usage.Included, item)
			}
		}
		if len(usage.Included) == 0 {
			return nil
		}
	}
	usage.IncludedUnavailable = len(report.IncludedError) > 0 && string(report.IncludedError) != "null"
	for _, line := range lines {
		if coversLine(usage, line) {
			continue
		}
		match := engineeringLine.FindStringSubmatch(line)
		if match == nil {
			return nil
		}
		used, usedErr := parseCredits(match[1])
		total, totalErr := parseCredits(match[2])
		if usedErr != nil || totalErr != nil {
			return nil
		}
		usage.Bonus = &domain.AgentCreditAllowance{Used: used, Total: total}
	}
	if report.Balance == nil && usage.Bonus == nil && len(usage.Included) == 0 && !usage.IncludedUnavailable {
		return nil
	}
	return &usage
}

func parseCredits(value string) (float64, error) {
	return strconv.ParseFloat(strings.ReplaceAll(value, ",", ""), 64)
}
