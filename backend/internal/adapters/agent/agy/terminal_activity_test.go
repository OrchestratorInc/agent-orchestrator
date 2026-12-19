package agy

import (
	"strings"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// Frames captured from Antigravity CLI 1.3.4 (rule width shortened).
var (
	agyTestRule   = strings.Repeat("─", 60)
	agyIdleFrame  = strings.Join([]string{" ┃ Verbosity now defaults to medium", " ┃ esc to dismiss", agyTestRule, ">", agyTestRule, "? for shortcuts                       Gemini 3.8 Flash · medium"}, "\n")
	agyDraftFrame = strings.Join([]string{agyTestRule, "> Use your shell tool to run exactly: rm victim.txt", agyTestRule, "                                      Gemini 3.8 Flash · medium"}, "\n")
	agyWorking    = strings.Join([]string{"⡿  Generating...", agyTestRule, ">", agyTestRule, "esc to cancel                         Gemini 3.8 Flash · medium"}, "\n")
	agyApproval   = strings.Join([]string{agyTestRule, "Requesting permission for:", "   rm victim.txt", "Run this command?", "> 1. Yes, run command", "  4. No, cancel",
		"  ↑/↓ Navigate · tab Amend · ctrl+g edit/expand command", "esc to cancel                         Gemini 3.8 Flash · medium"}, "\n")
	agyTrust = strings.Join([]string{"Do you trust the contents of this project?", "> Yes, I trust this folder", "  No, exit", "  ↑/↓ Navigate · enter Confirm"}, "\n")
)

func TestInspectTerminalSurface(t *testing.T) {
	p := New()
	styledIdle := "\x1b[90m" + agyTestRule + "\n\x1b[94m>\x1b[39m\n\x1b[90m" + agyTestRule + "\n? for shortcuts\x1b[39m      \x1b[2mGemini 3.8 Flash · medium"
	statusRows := "\n\x1b[32mWorkspace: Demo\x1b[0m\nChecks: Ready\nStatus: Local"
	for name, tc := range map[string]struct {
		frame    string
		work     ports.TerminalSurfaceWorkState
		composer ports.TerminalComposerState
	}{
		"idle":     {agyIdleFrame, ports.TerminalSurfaceWorkIdle, ports.TerminalComposerEmpty},
		"styled":   {styledIdle, ports.TerminalSurfaceWorkIdle, ports.TerminalComposerEmpty},
		"draft":    {agyDraftFrame, ports.TerminalSurfaceWorkUnknown, ports.TerminalComposerDraft},
		"working":  {agyWorking, ports.TerminalSurfaceWorkActive, ports.TerminalComposerEmpty},
		"approval": {agyApproval, ports.TerminalSurfaceWorkWaitingInput, ports.TerminalComposerUnknown},
		"trust":    {agyTrust, ports.TerminalSurfaceWorkWaitingInput, ports.TerminalComposerUnknown},
		"raw":      {"\n\n\n\n", ports.TerminalSurfaceWorkUnknown, ports.TerminalComposerUnknown},

		"stacked idle":   {styledIdle + statusRows + "\n\n", ports.TerminalSurfaceWorkIdle, ports.TerminalComposerEmpty},
		"stacked draft":  {agyDraftFrame + "\nWorkspace: Demo\n? for shortcuts\nStatus: Local", ports.TerminalSurfaceWorkUnknown, ports.TerminalComposerDraft},
		"stacked busy":   {agyWorking + statusRows, ports.TerminalSurfaceWorkActive, ports.TerminalComposerEmpty},
		"stacked dialog": {agyIdleFrame + "\n↑/↓ Navigate\nStatus: Local", ports.TerminalSurfaceWorkWaitingInput, ports.TerminalComposerUnknown},
		"too many rows":  {agyIdleFrame + statusRows + "\nExtra", ports.TerminalSurfaceWorkUnknown, ports.TerminalComposerUnknown},
		"newer draft":    {agyIdleFrame + "\n" + agyDraftFrame + "\nStatus: Local", ports.TerminalSurfaceWorkUnknown, ports.TerminalComposerDraft},
		"missing footer": {agyIdleFrame + "\n" + agyTestRule + "\n> New input\n" + agyTestRule, ports.TerminalSurfaceWorkUnknown, ports.TerminalComposerUnknown},
		"partial redraw": {agyIdleFrame + "\n" + agyTestRule + "\n> New input", ports.TerminalSurfaceWorkUnknown, ports.TerminalComposerUnknown},
	} {
		got := p.InspectTerminalSurface(tc.frame)
		if got.Work != tc.work || got.Composer != tc.composer {
			t.Errorf("%s: work=%v composer=%v, want work=%v composer=%v", name, got.Work, got.Composer, tc.work, tc.composer)
		}
	}
}

// agyFrame is an Antigravity CLI 1.5 screen: a notice, the composer between
// its rules, then the footer.
func agyFrame(composer, footer string) string {
	return strings.Join([]string{" ┃ Auto is now the default agent mode", " ┃ esc to dismiss", agyTestRule, composer, agyTestRule, footer}, "\n")
}

// TestInspectTerminalSurfaceReadsAModeHintAsEmpty: Antigravity CLI 1.5 shows a
// gray mode hint in an empty composer and "? for shortcuts" only while the
// composer is empty (captured from 1.5.20). Typed text hides that footer, so it
// stays a draft even when it repeats a hint word for word.
func TestInspectTerminalSurfaceReadsAModeHintAsEmpty(t *testing.T) {
	p := New()
	idleFooter := "? for shortcuts                auto · Gemini 3.8 Flash · medium"
	for _, hint := range []string{
		"Auto mode: edits & safe commands auto-approved (shift+tab to cycle)",
		"Plan mode: research & plan only (shift+tab to cycle)",
		"Accept-edits mode: file edits auto-approved (shift+tab to cycle)",
		"Best-of-N mode: parallel arms, /model to pick models (shift+tab to cycle)",
	} {
		got := p.InspectTerminalSurface(agyFrame("> "+hint, idleFooter))
		if got.Work != ports.TerminalSurfaceWorkIdle || got.Composer != ports.TerminalComposerEmpty {
			t.Errorf("%q: work=%v composer=%v, want idle with an empty composer", hint, got.Work, got.Composer)
		}
	}
	for _, text := range []string{"Plan mode: write the migration first", "Plan mode: research & plan only (shift+tab to cycle)"} {
		draft := p.InspectTerminalSurface(agyFrame("> "+text, "                Gemini 3.8 Flash · medium"))
		if draft.Composer != ports.TerminalComposerDraft {
			t.Errorf("draft %q read as %v, want a draft", text, draft.Composer)
		}
	}
}

// Message delivery feeds TerminalActivityDetector the raw output stream, which
// never shows Antigravity's composer. Declaring it would stall delivery.
func TestPluginDoesNotDeclareTheRawOutputDetector(t *testing.T) {
	var plugin any = New()
	if _, ok := plugin.(ports.TerminalActivityDetector); ok {
		t.Error("Antigravity must not implement TerminalActivityDetector")
	}
}
