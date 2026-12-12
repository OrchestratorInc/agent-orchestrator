package activity

import (
	"context"
	"crypto/sha256"
	"regexp"
	"strings"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

// terminalEscape matches CSI and OSC sequences, which styled capture keeps.
var terminalEscape = regexp.MustCompile(`\x1b(?:\[[\x30-\x3f]*[\x20-\x2f]*[\x40-\x7e]|\][^\x07]*(?:\x07|\x1b\\))`)

// quietScreen is the screen a stale terminal showed, and since when it has
// shown it with no command running. For an inspected terminal, idle records
// that the last poll read an idle frame.
type quietScreen struct {
	launchID string
	digest   [sha256.Size]byte
	since    time.Time
	idle     bool
}

// reconcileUndetected watches a terminal whose adapter has no
// TerminalActivityDetector. Its hooks are the only activity source, so a turn
// whose end hook never reaches AO (an Esc interrupt, a provider error, a lost
// callback) reads active forever. LastActivityAt records only when the session
// became active, so time alone cannot tell that from a long turn.
//
// An adapter's TerminalSurfaceInspector settles the state from the rendered
// screen: a dialog from one frame, idle from two polls in a row with no command
// running. Its idle frame also clears a stale waiting_input, since no hook
// reports a dialog closing. Otherwise the evidence is the
// terminal itself, and only for an adapter that is a TurnAnimatingTerminal:
// its TUI animates a spinner or timer for the whole turn, and a tool runs as a
// command under the agent. A screen unchanged for quietAfter with no command
// running then reads as waiting on the user. That surfaces the stall as Needs
// input without claiming the turn ended, so nothing gated on idle acts on a
// guess. Any other TUI may sit still through a slow model reply, so a quiet
// screen proves nothing there and the session stays active.
func (o *Observer) reconcileUndetected(ctx context.Context, session domain.SessionRecord, agent ports.Agent, now time.Time, previous quietScreen) {
	inspector, inspects := agent.(ports.TerminalSurfaceInspector)
	animator, ok := agent.(ports.TurnAnimatingTerminal)
	animates := ok && animator.AnimatesTerminalDuringTurns()
	waiting := inspects && session.Activity.State == domain.ActivityWaitingInput
	if (!inspects && !animates) || domain.NormalizeSessionMode(session.Mode) != domain.SessionModeTUI ||
		(session.Activity.State != domain.ActivityActive && !waiting) || session.Activity.LastActivityAt.IsZero() ||
		now.Sub(session.Activity.LastActivityAt) < o.staleAfter {
		return
	}
	handle := ports.RuntimeHandle{ID: session.Metadata.RuntimeHandleID}
	output, rendered, err := o.renderedScreen(ctx, handle)
	if err != nil {
		o.logger.Debug("activity observer: terminal output unavailable", "session", session.ID, "err", err)
		return
	}
	// Raw output is no evidence either way: an inspected TUI's redraws never
	// form its screen, and a detached host's raw tail leaves out the
	// unterminated line where a spinner redraws, so it can sit still through a
	// live turn. Without a rendered viewport the session stays active.
	if !rendered {
		return
	}
	if inspects {
		switch inspector.InspectTerminalSurface(output).Work {
		case ports.TerminalSurfaceWorkIdle:
			o.confirmIdle(ctx, session, agent, handle, now, previous)
			return
		case ports.TerminalSurfaceWorkWaitingInput:
			if !waiting {
				o.apply(ctx, session, agent, domain.ActivityWaitingInput, "terminal-waiting-input", now)
			}
			return
		case ports.TerminalSurfaceWorkActive:
			return
		}
	}
	// The quiet check is for stale active sessions of animating TUIs only.
	if waiting || !animates {
		return
	}
	if strings.TrimSpace(terminalEscape.ReplaceAllString(output, "")) == "" {
		return
	}
	screen := quietScreen{launchID: session.Metadata.RuntimeLaunchID, digest: sha256.Sum256([]byte(output)), since: now}
	if previous.launchID != screen.launchID || previous.digest != screen.digest {
		o.quiet[session.ID] = screen
		return
	}
	running, ok := o.runningCommands(ctx, session, handle)
	if !ok {
		return
	}
	// A running command is work in progress. It restarts the window, so the
	// agent gets a full window to respond after the command finishes.
	if running == 0 {
		screen.since = previous.since
	}
	o.quiet[session.ID] = screen
	if now.Sub(screen.since) >= quietAfter {
		o.apply(ctx, session, agent, domain.ActivityWaitingInput, "terminal-quiet", now)
	}
}

// confirmIdle applies an inspector's idle frame only when the previous poll
// read an idle frame too and no command runs under the agent. idle lets
// auto-review and update-when-idle act, and one frame is weak proof: a TUI
// release whose busy footer the inspector does not know reads idle mid-turn.
func (o *Observer) confirmIdle(ctx context.Context, session domain.SessionRecord, agent ports.Agent, handle ports.RuntimeHandle, now time.Time, previous quietScreen) {
	launchID := session.Metadata.RuntimeLaunchID
	if !previous.idle || previous.launchID != launchID {
		o.quiet[session.ID] = quietScreen{launchID: launchID, since: now, idle: true}
		return
	}
	if running, ok := o.runningCommands(ctx, session, handle); !ok || running > 0 {
		return
	}
	o.apply(ctx, session, agent, domain.ActivityIdle, "terminal-idle", now)
}

// runningCommands counts the commands running under the agent. ok is false
// when the runtime cannot tell.
func (o *Observer) runningCommands(ctx context.Context, session domain.SessionRecord, handle ports.RuntimeHandle) (int, bool) {
	commands, ok := o.runtime.(ports.WorkloadCommandInspector)
	if !ok {
		return 0, false
	}
	running, err := commands.RunningWorkloadCommands(ctx, handle, ports.SupervisedProcessRef{SessionID: session.ID, LaunchID: session.Metadata.RuntimeLaunchID})
	if err != nil {
		o.logger.Debug("activity observer: running commands unavailable", "session", session.ID, "err", err)
		return 0, false
	}
	return running, true
}

// renderedScreen reads the rendered viewport, and reports whether the runtime
// has one. A detached host from before rendered capture has none.
func (o *Observer) renderedScreen(ctx context.Context, handle ports.RuntimeHandle) (string, bool, error) {
	styled, ok := o.runtime.(ports.StyledTerminalOutputReader)
	if !ok {
		return "", false, nil
	}
	output, err := styled.GetStyledOutput(ctx, handle, o.outputLines)
	if errors.Is(err, ports.ErrStyledTerminalOutputUnavailable) {
		return "", false, nil
	}
	return output, err == nil, err
}
