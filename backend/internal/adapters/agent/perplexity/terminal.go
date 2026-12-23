package perplexity

import (
	"context"
	"regexp"
	"strings"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/agent/terminalui"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

const (
	freshPlaceholder    = "Ask anything · / for commands"
	followUpPlaceholder = "Follow up · / for commands"
	shellHint           = " · ! for shell"
	emptyComposerHint   = "← for sessions"
	suggestionHint      = " · Tab to use"
	cardHint            = "Esc back to the prompt"
	bottomScan          = 40
)

var (
	statusRow  = regexp.MustCompile(`^\s*[●◦∙] +(This device|· /)`)
	sessionRow = regexp.MustCompile(`^\s*Session: .*[0-9a-f]{8}\s*$`)
	workingRow = regexp.MustCompile(`^\s*[^\s\w│╭╰›] .+ · \d+[smhd](?: \d+[smhd])*(?: · Esc twice stops)?\s*$`)
	settledRow = regexp.MustCompile(`^\s*(?:✓ completed|■ stopped|✗ )`)
	cardBottom = regexp.MustCompile(`^\s*╰─+╯\s*$`)
	cardAnswer = regexp.MustCompile(`^\s*│.*(?:Enter|Esc) `)
)

var (
	_ ports.AgentPromptReadinessProvider       = (*Plugin)(nil)
	_ ports.ContinuousTerminalActivityDetector = (*Plugin)(nil)
	_ ports.TerminalActivityOptionsProvider    = (*Plugin)(nil)
	_ ports.EmptyComposerDetector              = (*Plugin)(nil)
)

// PromptReadinessHints waits for the composer, which appears only once the TUI reads keys.
func (*Plugin) PromptReadinessHints(ctx context.Context, _ ports.LaunchConfig) (ports.PromptReadinessHints, error) {
	return ports.PromptReadinessHints{
		Timeout: 60 * time.Second, PollInterval: 200 * time.Millisecond, Lines: 80,
		Patterns: []string{freshPlaceholder, followUpPlaceholder, suggestionHint},
	}, ctx.Err()
}

// ContinuouslyDetectTerminalActivity reports that the screen is the only source of every transition.
func (*Plugin) ContinuouslyDetectTerminalActivity() bool { return true }

// RequiresRenderedActivity asks for the rendered screen, which the TUI redraws in place.
func (*Plugin) RequiresRenderedActivity() bool { return true }

// TerminalActivityOptions declares question and approval cards as native decisions.
func (*Plugin) TerminalActivityOptions() ports.TerminalActivityOptions {
	return ports.TerminalActivityOptions{SupportsBlocked: true}
}

type screen struct {
	body   []string
	status string
}

// readScreen splits the bottom of the screen at the status row under the composer.
func readScreen(output string) (screen, bool) {
	lines := terminalui.PlainTerminalLines(strings.ReplaceAll(output, "\r\n", "\n"))
	var rows []string
	for i := len(lines) - 1; i >= 0 && len(rows) < bottomScan; i-- {
		if strings.TrimSpace(lines[i]) != "" {
			rows = append([]string{strings.TrimRight(lines[i], " ")}, rows...)
		}
	}
	last := len(rows) - 1
	if last >= 0 && sessionRow.MatchString(rows[last]) {
		last--
	}
	if last < 1 || !statusRow.MatchString(rows[last]) {
		return screen{}, false
	}
	return screen{body: rows[:last], status: rows[last]}, true
}

// composerEmpty needs the whole placeholder, because a draft can begin or end with the same words.
// A narrow terminal cuts the placeholder short with "…", while a draft wraps.
func (s screen) composerEmpty() bool {
	if strings.Contains(s.status, "Enter ") {
		return false
	}
	row := strings.TrimSpace(s.body[len(s.body)-1])
	if strings.HasSuffix(row, suggestionHint) {
		return strings.Contains(s.status, emptyComposerHint)
	}
	shown, cut := strings.CutSuffix(row, "…")
	for _, placeholder := range []string{freshPlaceholder, followUpPlaceholder} {
		full := placeholder + shellHint
		if row == full || cut && strings.HasPrefix(shown, placeholder) && strings.HasPrefix(full, shown) {
			return true
		}
	}
	return false
}

func (s screen) decisionCard() bool {
	last := len(s.body) - 1
	return strings.Contains(s.status, cardHint) ||
		last > 0 && cardBottom.MatchString(s.body[last]) && cardAnswer.MatchString(s.body[last-1])
}

// ComposerIsEmpty reports a composer that holds no human draft.
func (*Plugin) ComposerIsEmpty(output string) bool {
	s, ok := readScreen(output)
	return ok && !s.decisionCard() && s.composerEmpty()
}

// DetectTerminalActivity reads the rows around the composer.
func (*Plugin) DetectTerminalActivity(output string) (domain.ActivityState, bool) {
	s, ok := readScreen(output)
	if !ok {
		return "", false
	}
	if s.decisionCard() {
		return domain.ActivityBlocked, true
	}
	if strings.Contains(s.status, "Esc twice stops") {
		return domain.ActivityActive, true
	}
	for i := len(s.body) - 1; i >= 0; i-- {
		if settledRow.MatchString(s.body[i]) {
			return domain.ActivityIdle, true
		}
		if workingRow.MatchString(s.body[i]) {
			return domain.ActivityActive, true
		}
	}
	if s.composerEmpty() {
		return domain.ActivityIdle, true
	}
	return "", false
}
