package copilot

import (
	"strings"
	"unicode/utf8"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/terminalui"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// Copilot's cursor-positioned redraws never form a composer in the raw output
// stream, so its terminal detectors declare RequiresRenderedActivity: the
// activity observer, message delivery and interface switches all read the
// rendered screen InspectTerminalSurface understands.
var (
	_ ports.TerminalSurfaceInspector           = (*Plugin)(nil)
	_ ports.TerminalActivityDetector           = (*Plugin)(nil)
	_ ports.ContinuousTerminalActivityDetector = (*Plugin)(nil)
	_ ports.EmptyComposerDetector              = (*Plugin)(nil)
)

// RequiresRenderedActivity asks every terminal reader for the rendered screen.
func (*Plugin) RequiresRenderedActivity() bool { return true }

// ContinuouslyDetectTerminalActivity reads the screen on every pass: it is the
// only evidence of a dialog on Copilot versions without permissionRequest, and
// of a block whose postToolUse never came.
func (*Plugin) ContinuouslyDetectTerminalActivity() bool { return true }

// DetectTerminalActivity maps a recognized frame onto activity: an approval or
// folder-trust dialog is a pending decision, the busy footer is a running turn,
// and an empty composer under the idle footer is idle. Any other frame is
// unknown. A dialog reads blocked, as the permissionRequest hook does, so a
// frame read during the dialog keeps the hook's block, and the next busy or
// idle frame resolves it.
func (p *Plugin) DetectTerminalActivity(output string) (domain.ActivityState, bool) {
	switch p.InspectTerminalSurface(output).Work {
	case ports.TerminalSurfaceWorkWaitingInput:
		return domain.ActivityBlocked, true
	case ports.TerminalSurfaceWorkActive:
		return domain.ActivityActive, true
	case ports.TerminalSurfaceWorkIdle:
		return domain.ActivityIdle, true
	default:
		return "", false
	}
}

// ComposerIsEmpty reports a recognized composer that holds no human draft.
func (p *Plugin) ComposerIsEmpty(output string) bool {
	return p.InspectTerminalSurface(output).Composer == ports.TerminalComposerEmpty
}

// copilotFooterScan bounds how far up from the bottom dialogs are looked for.
// Copilot paints its composer and dialogs at the bottom of the viewport.
const copilotFooterScan = 14

// InspectTerminalSurface reads Copilot's rendered screen (ANSI styling
// allowed). A restored Copilot session (`copilot --resume`, as after a Chat to
// Terminal switch) fires sessionStart but no stop hook until its next turn, so
// an interface switch has no fresh idle hook to drain on; the screen is the
// only evidence. Every frame that is not positively recognized is unknown.
//
// Copilot CLI 1.0.93 to 1.0.96 draw the composer in one of two styles, then a
// footer line. In both, the footer is truncated as the pane narrows.
//
//	rules    ───────           blocks   ╻▄▄▄▄▄▄▄
//	         ❯ [draft]                  ┃ [draft]
//	         ───────                    ╹▀▀▀▀▀▀▀
//	idle     "… · / commands · ? help · …"
//	working  "◉ Working esc edit prompt …"
//	dialogs  approvals and folder trust are boxes with "↑/↓ to navigate"
func (p *Plugin) InspectTerminalSurface(output string) ports.TerminalSurfaceObservation {
	lines := terminalui.PlainTerminalLines(strings.ReplaceAll(output, "\r\n", "\n"))
	for len(lines) > 0 && strings.TrimSpace(lines[len(lines)-1]) == "" {
		lines = lines[:len(lines)-1]
	}
	var observation ports.TerminalSurfaceObservation
	start := len(lines) - copilotFooterScan
	if start < 0 {
		start = 0
	}
	for _, line := range lines[start:] {
		if strings.Contains(line, "↑/↓ to navigate") || strings.Contains(line, "enter to select") {
			observation.Work = ports.TerminalSurfaceWorkWaitingInput
			return observation
		}
	}
	if len(lines) < 4 {
		return observation
	}
	n := len(lines)
	footer := strings.TrimSpace(lines[n-1])
	observation.Composer = copilotComposer(lines[n-4], lines[n-3], lines[n-2])
	if observation.Composer == ports.TerminalComposerUnknown || footer == "" {
		return ports.TerminalSurfaceObservation{}
	}
	switch {
	case copilotBusyFooter(footer):
		observation.Work = ports.TerminalSurfaceWorkActive
	case observation.Composer == ports.TerminalComposerEmpty:
		observation.Work = ports.TerminalSurfaceWorkIdle
	}
	return observation
}

// copilotComposer reads the three composer rows in either drawing style.
func copilotComposer(top, middle, bottom string) ports.TerminalComposerState {
	top, middle, bottom = strings.TrimSpace(top), strings.TrimSpace(middle), strings.TrimSpace(bottom)
	var marker string
	switch {
	case copilotEdge(top, "", '─') && copilotEdge(bottom, "", '─'):
		marker = "❯"
	case copilotEdge(top, "╻", '▄') && copilotEdge(bottom, "╹", '▀'):
		marker = "┃"
	default:
		return ports.TerminalComposerUnknown
	}
	rest, ok := strings.CutPrefix(middle, marker)
	if !ok {
		return ports.TerminalComposerUnknown
	}
	if strings.TrimSpace(rest) == "" {
		return ports.TerminalComposerEmpty
	}
	return ports.TerminalComposerDraft
}

// copilotEdge reports a composer edge: an optional corner, then fill runes.
func copilotEdge(line, corner string, fill rune) bool {
	rest, ok := strings.CutPrefix(line, corner)
	if !ok || utf8.RuneCountInString(rest) < 8 {
		return false
	}
	for _, r := range rest {
		if r != fill {
			return false
		}
	}
	return true
}

// copilotBusyFooter matches the footer Copilot shows during a turn. Its
// spinner and "Working" sit at the left edge, so they survive truncation.
func copilotBusyFooter(footer string) bool {
	if strings.Contains(footer, "Working") || strings.Contains(footer, "esc edit prompt") {
		return true
	}
	first, _ := utf8.DecodeRuneInString(footer)
	return strings.ContainsRune("◉◎○●◌◍◐◑◒◓", first)
}
