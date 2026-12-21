package claudecode

import (
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/terminalui"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/pkg/usagelimit"
)

// DetectTerminalActivity reports idle only when Claude's rendered surface
// positively shows an idle composer: no active spinner/interrupt chrome and no
// pending provider decision frame. Anything else is not authoritative.
//
// Claude Code's durable activity is hook-driven, and a turn that dies without
// emitting its Stop hook (auth expiry, CLI crash, network loss) leaves the
// session stuck active forever. This capability is what opts the adapter into
// the activity observer's stale-active reconciliation, which screen-proves
// idle after the hook state has been quiet past its staleness limit. Claude
// intentionally does not implement ContinuousTerminalActivityDetector: hooks
// stay authoritative while they flow, and the composer draft state must never
// promote or demote sticky states on its own.
func (p *Plugin) DetectTerminalActivity(output string) (domain.ActivityState, bool) {
	plain := strings.ToLower(terminalui.PlainTerminalText(output))
	if strings.Contains(plain, "login expired") && strings.Contains(plain, "run /login") {
		return domain.ActivityWaitingInput, true
	}
	if _, ok := p.DetectTerminalUsageLimit(output, time.Now()); ok {
		return domain.ActivityIdle, true
	}
	if p.InspectTerminalSurface(output).Work == ports.TerminalSurfaceWorkIdle {
		return domain.ActivityIdle, true
	}
	return "", false
}

// DetectTerminalUsageLimit detects a rate or usage limit banner above an idle
// Claude composer, as a screen-scrape backstop when StopFailure did not fire.
func (p *Plugin) DetectTerminalUsageLimit(output string, observedAt time.Time) (usagelimit.StopLimit, bool) {
	if p.InspectTerminalSurface(output).Work != ports.TerminalSurfaceWorkIdle {
		return usagelimit.StopLimit{}, false
	}
	plain := terminalui.PlainTerminalText(output)
	lines := strings.Split(plain, "\n")
	composerRule := -1
	for i := len(lines) - 1; i >= 0; i-- {
		trimmed := strings.TrimSpace(lines[i])
		if strings.HasPrefix(trimmed, "❯") {
			for j := i - 1; j >= 0; j-- {
				if isComposerRule(strings.TrimSpace(lines[j])) {
					composerRule = j
					break
				}
			}
			break
		}
	}
	end := composerRule
	if end < 0 {
		return usagelimit.StopLimit{}, false
	}
	checked := 0
	var block []string
	for i := end - 1; i >= 0 && checked < 6; i-- {
		trimmed := strings.TrimSpace(lines[i])
		if trimmed == "" {
			if len(block) > 0 {
				break
			}
			continue
		}
		if strings.HasPrefix(trimmed, "❯") {
			break
		}
		if strings.HasPrefix(trimmed, "✻") {
			continue
		}
		checked++
		hasBullet := strings.HasPrefix(trimmed, "⏺")
		candidate := trimmed
		if hasBullet {
			candidate = strings.TrimSpace(strings.TrimPrefix(candidate, "⏺"))
		}
		block = append([]string{candidate}, block...)
		if hasBullet || strings.HasPrefix(strings.ToLower(candidate), "api error:") {
			joined := strings.Join(block, " ")
			if isRefusalBanner(joined, observedAt) {
				if limit, ok := usagelimit.ParseStopLimit(joined, &observedAt); ok {
					return limit, true
				}
			}
			block = nil
		}
	}
	return usagelimit.StopLimit{}, false
}

func isRefusalBanner(text string, observedAt time.Time) bool {
	if strings.HasPrefix(strings.ToLower(text), "api error:") {
		return true
	}
	_, ok := usagelimit.Parse(text, &observedAt)
	return ok
}

func isComposerRule(line string) bool {
	if line == "" {
		return false
	}
	count := 0
	for _, r := range line {
		if r != '─' && r != '━' {
			return false
		}
		count++
	}
	return count >= 8
}
