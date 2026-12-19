package mastracode

import (
	"strings"
	"unicode"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/agent/terminalui"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

// ValidateTerminalMessage refuses pending native decisions and user drafts.
func (p *Plugin) ValidateTerminalMessage(output, message string) error {
	if err := validateTask(message); err != nil {
		return err
	}
	if !p.ComposerIsEmpty(output) {
		return errors.Join(ports.ErrTerminalMessageNotReady, errors.New("mastra-code requires an initialized empty composer; resolve native decisions or submit/clear your draft in the terminal"))
	}
	return nil
}

// TerminalMessageObserved confirms that AO's submission left the idle composer:
// the native TUI turned busy, or it committed one more echo box ("│ » …")
// holding the whole message than the pre-send screen did. Echoes render
// markdown (backticks are dropped), so only letters and digits are compared.
func (p *Plugin) TerminalMessageObserved(message, baseline, screen string) bool {
	if screen == baseline || !p.ComposerIsEmpty(baseline) {
		return false
	}
	if state, known := p.DetectTerminalActivity(screen); known && state == domain.ActivityActive {
		return true
	}
	return committedEchoes(message, screen) > committedEchoes(message, baseline)
}

// echoKey normalizes text for echo comparison. A message with no letters or
// digits (such as an emoji) keeps every non-space rune instead, so it can
// still be confirmed by its committed echo.
func echoKey(text string) string {
	var b strings.Builder
	for _, r := range text {
		if unicode.IsLetter(r) || unicode.IsDigit(r) {
			b.WriteRune(unicode.ToLower(r))
		}
	}
	if b.Len() > 0 {
		return b.String()
	}
	for _, r := range text {
		if !unicode.IsSpace(r) {
			b.WriteRune(r)
		}
	}
	return b.String()
}

// committedEchoes counts native user-message boxes whose full text is message.
func committedEchoes(message, screen string) int {
	want := echoKey(message)
	if want == "" {
		return 0
	}
	count := 0
	var block *strings.Builder
	for _, line := range terminalui.PlainTerminalLines(screen) {
		text := strings.TrimSpace(line)
		inner := strings.TrimSpace(strings.TrimSuffix(strings.TrimPrefix(text, "│"), "│"))
		switch {
		case strings.HasPrefix(text, "│") && strings.HasPrefix(inner, "»"):
			block = &strings.Builder{}
			block.WriteString(strings.TrimPrefix(inner, "»"))
		case block != nil && strings.HasPrefix(text, "│"):
			block.WriteString(" " + inner)
		case block != nil:
			if echoKey(block.String()) == want {
				count++
			}
			block = nil
		}
	}
	return count
}

// DeriveActivityState maps native callbacks without inferring process exit from
// conversation-end or an interrupt acknowledgement.
func DeriveActivityState(event string, _ []byte) (domain.ActivityState, bool) {
	switch event {
	case "session-start", "stop":
		return domain.ActivityIdle, true
	case "user-prompt-submit", "agent-start", "permission-result":
		return domain.ActivityActive, true
	case "permission-request":
		return domain.ActivityWaitingInput, true
	default:
		return "", false
	}
}

// ExitDetectionMode delegates CLI exit ownership to AO's existing supervisor.
func (*Plugin) ExitDetectionMode() ports.AgentExitDetectionMode {
	return ports.AgentExitDetectionSupervisor
}

// ContinuouslyDetectTerminalActivity samples current rendered native chrome.
func (*Plugin) ContinuouslyDetectTerminalActivity() bool { return true }

func pendingDecision(output string) bool {
	lines := strings.Split(output, "\n")
	// The active input/dialog frame is directly above the native footer.
	footer := len(lines)
	for i := len(lines) - 1; i >= 0; i-- {
		if strings.HasPrefix(strings.TrimSpace(lines[i]), "▐") && strings.Contains(lines[i], "▌") {
			footer = i
			break
		}
	}
	// Native tool approval replaces the input region with an unframed panel,
	// which can be drawn beside transcript boxes on the same rows. Match its
	// complete chrome, in order, as each row's trailing text rather than
	// decision words anywhere in transcript text.
	title, tool, arguments := false, false, false
	for _, line := range lines[max(0, footer-24):footer] {
		text := strings.TrimSpace(line)
		switch {
		case strings.HasSuffix(text, "⚠ Tool Approval Required"):
			title = true
		case title && panelCell(text, "Tool: "):
			tool = true
		case tool && strings.HasSuffix(text, "Arguments:"):
			arguments = true
		case arguments && panelCell(text, "Allow? ") && strings.HasSuffix(text, "Yolo"):
			return true
		}
	}
	start := -1
	for i := footer - 1; i >= 0; i-- {
		if strings.HasPrefix(strings.TrimSpace(lines[i]), "╭─") {
			start = i
			break
		}
	}
	if start < 0 {
		return false
	}
	for _, line := range lines[start:footer] {
		for _, marker := range []string{"Tool Approval Required", "Allow?", "Grant sandbox access", "Enter to select", "Enter select", "Enter to confirm", "Enter to submit", "Enter to add", "Esc to skip", "Esc reject"} {
			if strings.Contains(line, marker) {
				return true
			}
		}
	}
	return false
}

// panelCell reports whether row ends with a panel cell starting with prefix:
// the row's own text, or text after the column gap of an overlaid panel.
func panelCell(row, prefix string) bool {
	if strings.HasPrefix(row, prefix) {
		return true
	}
	at := strings.LastIndex(row, "  "+prefix)
	return at >= 0
}

// ComposerIsEmpty requires the native framed composer and model footer. It
// refuses native decisions and ordinary draft content, including wrapped rows.
func (*Plugin) ComposerIsEmpty(output string) bool {
	plain := terminalui.PlainTerminalText(output)
	if pendingDecision(plain) {
		return false
	}
	lines := strings.Split(plain, "\n")
	footer := -1
	for i := len(lines) - 1; i >= 0; i-- {
		if strings.HasPrefix(strings.TrimSpace(lines[i]), "▐") && strings.Contains(lines[i], "▌") {
			footer = i
			break
		}
	}
	if footer < 3 {
		return false
	}
	bottom := strings.TrimSpace(lines[footer-1])
	if !strings.HasPrefix(bottom, "╰─") || !strings.HasSuffix(bottom, "╯") {
		return false
	}
	for i := footer - 2; i >= 0 && i >= footer-12; i-- {
		line := strings.TrimSpace(lines[i])
		if strings.HasPrefix(line, "╭─") {
			return false
		}
		if !strings.HasPrefix(line, "│") || !strings.HasSuffix(line, "│") {
			return false
		}
		content := strings.TrimSpace(strings.TrimSuffix(strings.TrimPrefix(line, "│"), "│"))
		if strings.HasPrefix(content, "›") {
			return strings.TrimSpace(strings.TrimPrefix(content, "›")) == "" && i > 0 && strings.HasPrefix(strings.TrimSpace(lines[i-1]), "╭─")
		}
		if content != "" {
			return false
		}
	}
	return false
}

// DetectTerminalActivity never treats an old ring tail as current UI evidence.
func (p *Plugin) DetectTerminalActivity(output string) (domain.ActivityState, bool) {
	plain := terminalui.PlainTerminalText(output)
	if pendingDecision(plain) {
		return domain.ActivityWaitingInput, true
	}
	if p.ComposerIsEmpty(output) {
		return domain.ActivityIdle, true
	}
	lines := strings.Split(plain, "\n")
	start := max(0, len(lines)-8)
	for _, line := range lines[start:] {
		if strings.HasPrefix(strings.TrimSpace(line), "│ •") {
			return domain.ActivityActive, true
		}
	}
	return "", false
}
