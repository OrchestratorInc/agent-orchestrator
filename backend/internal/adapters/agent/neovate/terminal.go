package neovate

import (
	"regexp"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/terminalui"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

const dialogLookback = 30

var busyLine = regexp.MustCompile(`^(Processing\.\.\. \(Esc to cancel[,)]|Unknown status: (planning|tool_executing|compacting)$)`)

var (
	_ ports.ContinuousTerminalActivityDetector = (*Plugin)(nil)
	_ ports.TerminalActivityOptionsProvider    = (*Plugin)(nil)
)

// ContinuouslyDetectTerminalActivity is needed because no hook fires when an approval prompt opens.
func (*Plugin) ContinuouslyDetectTerminalActivity() bool { return true }

// RequiresRenderedActivity asks for the current screen, so scrollback cannot match.
func (*Plugin) RequiresRenderedActivity() bool { return true }

// TerminalActivityOptions declares the approval prompt as a native decision.
func (*Plugin) TerminalActivityOptions() ports.TerminalActivityOptions {
	return ports.TerminalActivityOptions{SupportsBlocked: true}
}

// DetectTerminalActivity never reports idle: the stop hook owns the end of a turn.
func (*Plugin) DetectTerminalActivity(output string) (domain.ActivityState, bool) {
	rows := terminalui.PlainTerminalLines(strings.ReplaceAll(output, "\r\n", "\n"))
	for i := range rows {
		rows[i] = strings.TrimSpace(rows[i])
	}
	for len(rows) > 0 && rows[len(rows)-1] == "" {
		rows = rows[:len(rows)-1]
	}
	if approvalDialog(rows) {
		return domain.ActivityBlocked, true
	}
	if busyAboveComposer(rows) {
		return domain.ActivityActive, true
	}
	return "", false
}

func approvalDialog(rows []string) bool {
	last := len(rows) - 1
	if last < 0 || rows[last] != "Esc to exit" {
		return false
	}
	secondYes := false
	for i := last - 1; i >= 0 && i >= last-dialogLookback; i-- {
		option := strings.TrimSpace(strings.TrimPrefix(rows[i], ">"))
		if strings.HasPrefix(option, "2. Yes, ") {
			secondYes = true
		}
		if option != "1. Yes" {
			continue
		}
		for j := i - 1; j >= 0 && j >= i-4; j-- {
			if strings.HasPrefix(rows[j], "Do you want ") {
				return secondYes
			}
		}
		return false
	}
	return false
}

func busyAboveComposer(rows []string) bool {
	isRule := func(row string) bool { return row != "" && strings.Trim(row, "─") == "" }
	rules := 0
	for i := len(rows) - 1; i >= 0; i-- {
		switch {
		case isRule(rows[i]):
			rules++
			if rules == 2 && (i+1 >= len(rows) || !strings.HasPrefix(rows[i+1], ">")) {
				return false
			}
		case rules == 2 && rows[i] != "":
			return busyLine.MatchString(rows[i])
		}
	}
	return false
}
