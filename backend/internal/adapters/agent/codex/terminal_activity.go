package codex

import (
	"regexp"
	"strings"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/agent/terminalui"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

// codexComposerChromeLabels names provider-owned text that Codex paints into
// the current composer row. After a Chat to Terminal UI switch the placeholder
// can arrive without dim styling, so its visible characters would otherwise
// read as an unsent draft. It is not human input and must not fail an
// interface switch.
var codexComposerChromeLabels = []string{"Ask Codex to do anything"}

// codexPromptMarkers start Codex's prompt-shaped rows. Through v0.161 the
// current composer, submitted prompts, and picker selections all use "›";
// from v0.162 the current composer is "»" and the others keep "›".
var codexPromptMarkers = []string{"»", "›"}

// codexPromptMarker returns the marker that starts a plain row, if any.
func codexPromptMarker(line string) (string, bool) {
	line = strings.TrimSpace(line)
	for _, marker := range codexPromptMarkers {
		if strings.HasPrefix(line, marker) {
			return marker, true
		}
	}
	return "", false
}

func codexPromptLine(line string) bool {
	_, ok := codexPromptMarker(line)
	return ok
}

// codexLastPromptMarker is the marker of the last prompt-shaped row, the only
// one that can be the current composer.
func codexLastPromptMarker(output string) string {
	lines := terminalui.PlainTerminalLines(output)
	for i := len(lines) - 1; i >= 0; i-- {
		if marker, ok := codexPromptMarker(lines[i]); ok {
			return marker
		}
	}
	return "›"
}

// DetectTerminalActivity reports the work state Codex's TUI is rendering. An
// approval picker is waiting_input even under a running turn (it is checked
// before the working status line), and an unrecognized frame reports nothing
// so a recorded state is never overwritten on weak evidence.
func (p *Plugin) DetectTerminalActivity(output string) (domain.ActivityState, bool) {
	switch p.InspectTerminalSurface(output).Work {
	case ports.TerminalSurfaceWorkIdle:
		return domain.ActivityIdle, true
	case ports.TerminalSurfaceWorkActive:
		return domain.ActivityActive, true
	case ports.TerminalSurfaceWorkWaitingInput:
		return domain.ActivityWaitingInput, true
	default:
		return "", false
	}
}

// ContinuouslyDetectTerminalActivityWhileWaiting opts Codex into terminal
// reconciliation after a waiting_input state is recorded. Codex's
// PermissionRequest hook sets waiting_input and Codex installs no
// post-tool-use hook, so once an approval resolves mid-turn nothing else can
// clear it before Stop; without this the session reads as needs_input for the
// rest of an actively running turn.
func (p *Plugin) ContinuouslyDetectTerminalActivityWhileWaiting() bool { return true }

// TerminalActivityOptions reads the rendered viewport for reconciliation. On
// ConPTY the raw output is the PTY ring, and Codex redraws can leave it
// without the current working line, so a resumed turn would stay
// waiting_input. Older pty-hosts without a styled snapshot keep the raw path.
func (p *Plugin) TerminalActivityOptions() ports.TerminalActivityOptions {
	return ports.TerminalActivityOptions{PreferStyledOutput: true, RawOutputFallback: true}
}

// codexCollapsedInput matches what Codex shows in place of a long paste or an image.
var codexCollapsedInput = regexp.MustCompile(`\[(?:Pasted Content|Image) `)

// InspectTerminalSurface reports Codex work and composer facts separately.
// A visible prompt can contain a draft, and Codex can render that prompt while
// an active turn remains interruptible.
func (p *Plugin) InspectTerminalSurface(output string) ports.TerminalSurfaceObservation {
	frame := codexComposerFrame(output)
	observation := ports.TerminalSurfaceObservation{
		Composer: codexComposerState(terminalui.LastPromptComposerState(frame, codexLastPromptMarker(frame), codexComposerChromeLabels...)),
	}
	if observation.Composer == ports.TerminalComposerDraft {
		if draft := terminalui.PromptDraft(frame, codexLastPromptMarker(frame), false); !codexCollapsedInput.MatchString(draft) {
			observation.Draft = draft
		}
	}
	lines := terminalLines(output)
	if len(lines) < 2 {
		return observation
	}
	start := len(lines) - 12
	if start < 0 {
		start = 0
	}
	if codexConfirmationFrame(lines, start) {
		observation.Work = ports.TerminalSurfaceWorkWaitingInput
		observation.Composer = ports.TerminalComposerUnknown
		return observation
	}
	prompt, _ := codexPromptFooter(lines, start)
	if prompt < 0 && terminalui.LastPromptHasBoldMarker(output, codexLastPromptMarker(output)) {
		// Codex hides its footer in constrained viewports but retains a bold,
		// non-dim current-prompt marker. Plain or dim transcript prompts do not
		// satisfy this fallback, so missing structural evidence still fails closed.
		for i := len(lines) - 1; i >= start; i-- {
			if codexPromptLine(lines[i]) {
				prompt = i
				break
			}
		}
	}
	if prompt >= 0 && codexPickerOptionRow(lines[prompt]) {
		// A numbered option in the prompt position is a picker whose hint row is
		// not on screen yet (mid-redraw, or a viewport too short for it). Codex
		// styles the selected option bold, so the fallback above can land on it;
		// report nothing rather than read the selection as the composer.
		observation.Composer = ports.TerminalComposerUnknown
		return observation
	}
	if prompt >= 0 {
		observation.NativeConversationNotStarted = codexInitialComposer(lines, prompt)
		if prompt > start && codexActiveStatusLine(lines[prompt-1]) {
			observation.Work = ports.TerminalSurfaceWorkActive
			observation.NativeConversationNotStarted = false
			return observation
		}
		observation.Work = ports.TerminalSurfaceWorkIdle
		return observation
	}
	return observation
}

func codexInitialComposer(lines []string, currentPrompt int) bool {
	header := false
	prompts := 0
	for i, line := range lines {
		line = strings.TrimSpace(line)
		if strings.Contains(line, "OpenAI Codex (v") {
			header = true
		}
		if codexPromptLine(line) {
			prompts++
			if i != currentPrompt {
				return false
			}
		}
	}
	return header && prompts == 1
}

func codexConfirmationFrame(lines []string, start int) bool {
	selection := -1
	for i := len(lines) - 1; i >= start; i-- {
		line := strings.TrimSpace(lines[i])
		marker, ok := codexPromptMarker(line)
		if !ok {
			continue
		}
		// An ordinary composer below a completed picker makes the picker
		// transcript. Only the current, last prompt-shaped row can be selected.
		if !codexNumberedOption(strings.TrimSpace(strings.TrimPrefix(line, marker))) {
			return false
		}
		selection = i
		break
	}
	if selection < 0 {
		return false
	}
	hint := -1
	for i := selection + 1; i < len(lines); i++ {
		if codexConfirmationHint(lines[i]) {
			hint = i
			break
		}
	}
	if hint < 0 {
		return false
	}
	for i := start; i < hint; i++ {
		if i != selection && codexNumberedOption(strings.TrimSpace(lines[i])) {
			return true
		}
	}
	return false
}

func codexNumberedOption(line string) bool {
	dot := strings.IndexByte(line, '.')
	if dot <= 0 {
		return false
	}
	for _, r := range line[:dot] {
		if r < '0' || r > '9' {
			return false
		}
	}
	return true
}

func codexPromptFooter(lines []string, start int) (int, int) {
	for footer := len(lines) - 1; footer > start; footer-- {
		if !strings.Contains(lines[footer], " · ") {
			continue
		}
		for prompt := footer - 1; prompt >= start; prompt-- {
			if codexPromptLine(lines[prompt]) {
				return prompt, footer
			}
		}
	}
	return -1, -1
}

func codexActiveStatusLine(line string) bool {
	line = strings.TrimSpace(line)
	return strings.HasPrefix(line, "• ") && strings.Contains(strings.ToLower(line), "esc to interrupt")
}

func codexConfirmationHint(line string) bool {
	lower := strings.ToLower(line)
	return strings.Contains(lower, "press enter to confirm") ||
		strings.Contains(lower, "enter to select") ||
		// MCP elicitation forms and agent questions with options.
		strings.Contains(lower, "enter to submit") ||
		strings.Contains(lower, "esc to go back")
}

// codexComposerFrame excludes Codex's normal non-dim footer while retaining
// ANSI styling and any wrapped composer rows. Without this provider-owned
// boundary, safe parsing would have to mistake footer chrome for a draft.
func codexComposerFrame(output string) string {
	raw := strings.Split(strings.ReplaceAll(output, "\r", "\n"), "\n")
	start := len(raw) - 16
	if start < 0 {
		start = 0
	}
	for footer := len(raw) - 1; footer >= start; footer-- {
		plainFooter := strings.TrimSpace(terminalui.PlainTerminalText(raw[footer]))
		if !strings.Contains(plainFooter, " · ") {
			continue
		}
		// Codex can stack several " · " footer rows; the frame ends above all of them.
		for footer > start && strings.Contains(terminalui.PlainTerminalText(raw[footer-1]), " · ") {
			footer--
		}
		for prompt := footer - 1; prompt >= start; prompt-- {
			plainPrompt := strings.TrimSpace(terminalui.PlainTerminalText(raw[prompt]))
			if codexPromptLine(plainPrompt) {
				// The composer ends at the first status row with a " · " (model
				// row, or a hint row's warnings badge), else it reads as draft text.
				end := footer
				for row := prompt + 1; row < footer; row++ {
					if strings.Contains(terminalui.PlainTerminalText(raw[row]), " · ") {
						end = row
						break
					}
				}
				return strings.Join(raw[prompt:end], "\n")
			}
		}
	}
	return output
}

func codexComposerState(state terminalui.ComposerState) ports.TerminalComposerState {
	switch state {
	case terminalui.ComposerEmpty:
		return ports.TerminalComposerEmpty
	case terminalui.ComposerDraft:
		return ports.TerminalComposerDraft
	default:
		return ports.TerminalComposerUnknown
	}
}

func terminalLines(output string) []string {
	raw := terminalui.PlainTerminalLines(output)
	lines := raw[:0]
	for _, line := range raw {
		line = strings.TrimSpace(line)
		if line != "" {
			lines = append(lines, line)
		}
	}
	return lines
}

// codexPickerOptionRow reports a prompt-shaped row whose text is a numbered
// picker option, under either prompt marker.
func codexPickerOptionRow(line string) bool {
	line = strings.TrimSpace(line)
	marker, ok := codexPromptMarker(line)
	return ok && codexNumberedOption(strings.TrimSpace(strings.TrimPrefix(line, marker)))
}
