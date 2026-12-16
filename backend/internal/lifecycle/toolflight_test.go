package lifecycle

import (
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// sig builds an event-tagged activity signal the way the ingress does.
func sig(state domain.ActivityState, event, toolName, toolUseID string) ports.ActivitySignal {
	return ports.ActivitySignal{Valid: true, State: state, Event: event, ToolName: toolName, ToolUseID: toolUseID}
}

// seedSignaled seeds a session that already produced signals (FirstSignalAt
// stamped), so receipt stamping does not interfere with precedence assertions.
func seedSignaled(st *fakeStore, id domain.SessionID, state domain.ActivityState) {
	st.sessions[id] = domain.SessionRecord{
		ID: id, ProjectID: "mer",
		Activity:      domain.Activity{State: state, LastActivityAt: time.Now()},
		FirstSignalAt: time.Now(),
	}
}

// sigAt builds a signal stamped with its hook-emission time, the way hook
// clients post; sig() keeps the zero-timestamp old-CLI semantics.
func sigAt(state domain.ActivityState, event string, firedAt time.Time) ports.ActivitySignal {
	s := sig(state, event, "", "")
	s.Timestamp = firedAt
	return s
}

// sigAtL is sigAt with the runtime launch tag production hooks carry.
func sigAtL(state domain.ActivityState, event string, firedAt time.Time, launchID string) ports.ActivitySignal {
	s := sigAt(state, event, firedAt)
	s.LaunchID = launchID
	return s
}

// mustApply applies a signal and fails the test on error.
func mustApply(t *testing.T, m *Manager, id domain.SessionID, s ports.ActivitySignal) {
	t.Helper()
	if err := m.ApplyActivitySignal(ctx, id, s); err != nil {
		t.Fatal(err)
	}
}

func stateOf(st *fakeStore, id domain.SessionID) domain.ActivityState {
	return st.sessions[id].Activity.State
}

// blockOnDialog drives a session into blocked through the real signal path:
// the blocking tool's pre-tool-use, then permission-request naming that tool.
func blockOnDialog(t *testing.T, m *Manager, st *fakeStore, id domain.SessionID, toolName, toolUseID string) {
	t.Helper()
	mustApply(t, m, id, sig(domain.ActivityActive, "pre-tool-use", toolName, toolUseID))
	mustApply(t, m, id, sig(domain.ActivityBlocked, "permission-request", toolName, ""))
	if got := stateOf(st, id); got != domain.ActivityBlocked {
		t.Fatalf("setup: state = %q, want blocked", got)
	}
}

// blockOnNotificationCorrelation drives a session into blocked through the
// notification correlation path: the blocking tool's pre-tool-use, then a
// notification(permission_prompt) whose tool_use_id matches the inflight entry.
// The notification's tool_name is lowercased to mirror adapters (e.g. Kimchi)
// whose notification payloads carry the internal tool name while hooks carry
// the external capitalized name.
func blockOnNotificationCorrelation(t *testing.T, m *Manager, st *fakeStore, id domain.SessionID, toolName, toolUseID string) {
	t.Helper()
	mustApply(t, m, id, sig(domain.ActivityActive, "pre-tool-use", toolName, toolUseID))
	mustApply(t, m, id, ports.ActivitySignal{
		Valid: true, State: domain.ActivityBlocked, Event: "notification",
		ToolName: strings.ToLower(toolName), ToolUseID: toolUseID,
	})
	if got := stateOf(st, id); got != domain.ActivityBlocked {
		t.Fatalf("setup: state = %q, want blocked", got)
	}
}

func TestToolPrecedence_ApprovedToolPostClearsBlocked(t *testing.T) {
	// Approving the dialog fires no hook; the approved tool's own post is the
	// earliest observable resolution signal and must clear blocked -> active.
	m, st, _ := newManager()
	seedSignaled(st, "mer-1", domain.ActivityActive)
	blockOnDialog(t, m, st, "mer-1", "Bash", "toolu_1")

	mustApply(t, m, "mer-1", sig(domain.ActivityActive, "post-tool-use", "Bash", "toolu_1"))
	if got := stateOf(st, "mer-1"); got != domain.ActivityActive {
		t.Fatalf("state after approved tool's post = %q, want active", got)
	}
}

func TestToolPrecedence_ApprovedToolFailurePostAlsoClears(t *testing.T) {
	// An approved tool that runs and FAILS still resolved the dialog.
	m, st, _ := newManager()
	seedSignaled(st, "mer-1", domain.ActivityActive)
	blockOnDialog(t, m, st, "mer-1", "Bash", "toolu_1")

	mustApply(t, m, "mer-1", sig(domain.ActivityActive, "post-tool-use-failure", "Bash", "toolu_1"))
	if got := stateOf(st, "mer-1"); got != domain.ActivityActive {
		t.Fatalf("state after approved tool's failure post = %q, want active", got)
	}
}

func TestToolPrecedence_TwoOpenDialogsStayBlockedUntilBothToolsFinish(t *testing.T) {
	// OpenCode forwards each ask's blocked tool id, so both dialogs are tracked
	// as candidates. The newest ask must not retire the first: that tool
	// finishing while the older dialog is still on screen would set the session
	// active and let `ao send` type into the live dialog.
	m, st, _ := newManager()
	seedSignaled(st, "mer-1", domain.ActivityActive)
	rec := st.sessions["mer-1"]
	rec.Harness = domain.HarnessOpenCode
	st.sessions["mer-1"] = rec

	mustApply(t, m, "mer-1", sig(domain.ActivityActive, "pre-tool-use", "Bash", "call_1"))
	mustApply(t, m, "mer-1", sig(domain.ActivityBlocked, "permission-blocked", "", "call_1"))
	mustApply(t, m, "mer-1", sig(domain.ActivityActive, "pre-tool-use", "Read", "call_2"))
	mustApply(t, m, "mer-1", sig(domain.ActivityBlocked, "permission-blocked", "", "call_2"))
	if got := stateOf(st, "mer-1"); got != domain.ActivityBlocked {
		t.Fatalf("setup: state = %q, want blocked", got)
	}

	mustApply(t, m, "mer-1", sig(domain.ActivityActive, "post-tool-use", "Read", "call_2"))
	if got := stateOf(st, "mer-1"); got != domain.ActivityBlocked {
		t.Fatalf("state after the newest dialog's tool finished = %q, want blocked while the first dialog remains", got)
	}

	mustApply(t, m, "mer-1", sig(domain.ActivityActive, "post-tool-use", "Bash", "call_1"))
	if got := stateOf(st, "mer-1"); got != domain.ActivityActive {
		t.Fatalf("state after every tracked dialog's tool finished = %q, want active", got)
	}
}

func TestToolPrecedence_IdCorrelatedAskStillClearsOnItsOwnPost(t *testing.T) {
	// The single-dialog case must keep the precise correlation the id enables:
	// that exact tool's post lifts the block without waiting for the turn.
	m, st, _ := newManager()
	seedSignaled(st, "mer-1", domain.ActivityActive)

	mustApply(t, m, "mer-1", sig(domain.ActivityActive, "pre-tool-use", "Bash", "call_1"))
	mustApply(t, m, "mer-1", sig(domain.ActivityBlocked, "permission-blocked", "", "call_1"))

	mustApply(t, m, "mer-1", sig(domain.ActivityActive, "post-tool-use", "Bash", "call_1"))
	if got := stateOf(st, "mer-1"); got != domain.ActivityActive {
		t.Fatalf("state after the blocked tool's post = %q, want active", got)
	}
}

func TestToolPrecedence_NonOpenCodeAsksKeepReplaceSemantics(t *testing.T) {
	// Accumulation is OpenCode-specific: its asks really are open at once and its
	// plugin reports permission-resolved on the last reply. Every other harness
	// keeps the snapshot semantics, so a dialog whose tool never posts (a denial
	// that emits no post) cannot strand the session blocked past the next dialog.
	m, st, _ := newManager()
	seedSignaled(st, "mer-1", domain.ActivityActive)

	// Dialog 1 is approved-but-denied: its tool never posts.
	mustApply(t, m, "mer-1", sig(domain.ActivityActive, "pre-tool-use", "Bash", "toolu_1"))
	mustApply(t, m, "mer-1", sig(domain.ActivityBlocked, "permission-request", "Bash", ""))
	if got := stateOf(st, "mer-1"); got != domain.ActivityBlocked {
		t.Fatalf("setup: state = %q, want blocked", got)
	}

	// Dialog 2 replaces the stale candidate, so its own post clears the block.
	mustApply(t, m, "mer-1", sig(domain.ActivityActive, "pre-tool-use", "Read", "toolu_2"))
	mustApply(t, m, "mer-1", sig(domain.ActivityBlocked, "permission-request", "Read", ""))
	mustApply(t, m, "mer-1", sig(domain.ActivityActive, "post-tool-use", "Read", "toolu_2"))
	if got := stateOf(st, "mer-1"); got != domain.ActivityActive {
		t.Fatalf("state after the second dialog's tool posted = %q, want active (replace, not accumulate)", got)
	}
}

func TestToolPrecedence_OpenCodeAsksStayBlockedAfterADeniedDialog(t *testing.T) {
	// The OpenCode counterpart of the replace test: its asks accumulate, so a
	// denied dialog (no post) keeps the block until the plugin's permission
	// resolution or a turn boundary — never silently accepting sends while a
	// dialog may still be on screen.
	m, st, _ := newManager()
	seedSignaled(st, "mer-1", domain.ActivityActive)
	rec := st.sessions["mer-1"]
	rec.Harness = domain.HarnessOpenCode
	st.sessions["mer-1"] = rec

	mustApply(t, m, "mer-1", sig(domain.ActivityActive, "pre-tool-use", "Bash", "call_1"))
	mustApply(t, m, "mer-1", sig(domain.ActivityBlocked, "permission-blocked", "", "call_1"))
	mustApply(t, m, "mer-1", sig(domain.ActivityActive, "pre-tool-use", "Read", "call_2"))
	mustApply(t, m, "mer-1", sig(domain.ActivityBlocked, "permission-blocked", "", "call_2"))
	mustApply(t, m, "mer-1", sig(domain.ActivityActive, "post-tool-use", "Read", "call_2"))
	if got := stateOf(st, "mer-1"); got != domain.ActivityBlocked {
		t.Fatalf("state after the second dialog's tool posted = %q, want blocked (the first dialog never posted)", got)
	}

	// The plugin reports permission-resolved when the LAST dialog closes.
	mustApply(t, m, "mer-1", sig(domain.ActivityActive, "permission-resolved", "", ""))
	if got := stateOf(st, "mer-1"); got != domain.ActivityActive {
		t.Fatalf("state after the last dialog resolved = %q, want active", got)
	}
}

func TestToolPrecedence_UncorrelatedAskFailsClosedUntilResolution(t *testing.T) {
	// An ask carrying an id that matches nothing in flight (a child session's
	// dialog, whose tool start is folded away) cannot be resolved by any post.
	// It must fail closed: a tracked sibling's post may not release the block
	// while that dialog is still on screen.
	m, st, _ := newManager()
	seedSignaled(st, "mer-1", domain.ActivityActive)
	rec := st.sessions["mer-1"]
	rec.Harness = domain.HarnessOpenCode
	st.sessions["mer-1"] = rec

	mustApply(t, m, "mer-1", sig(domain.ActivityActive, "pre-tool-use", "Bash", "call_root"))
	mustApply(t, m, "mer-1", sig(domain.ActivityBlocked, "permission-blocked", "", "call_root"))
	mustApply(t, m, "mer-1", sig(domain.ActivityBlocked, "permission-blocked", "", "call_child"))

	mustApply(t, m, "mer-1", sig(domain.ActivityActive, "post-tool-use", "Bash", "call_root"))
	if got := stateOf(st, "mer-1"); got != domain.ActivityBlocked {
		t.Fatalf("state after the tracked tool posted = %q, want blocked (the child dialog is uncorrelated)", got)
	}

	mustApply(t, m, "mer-1", sig(domain.ActivityActive, "permission-resolved", "", ""))
	if got := stateOf(st, "mer-1"); got != domain.ActivityActive {
		t.Fatalf("state after resolution = %q, want active", got)
	}
}

func TestToolPrecedence_CursorMatchingAfterClearsBlocked(t *testing.T) {
	m, st, _ := newManager()
	seedSignaled(st, "mer-1", domain.ActivityActive)

	mustApply(t, m, "mer-1", sig(domain.ActivityBlocked, "before-shell-execution", "git status", ""))
	mustApply(t, m, "mer-1", sig(domain.ActivityActive, "after-shell-execution", "git status", ""))

	if got := stateOf(st, "mer-1"); got != domain.ActivityActive {
		t.Fatalf("state after matching Cursor shell completion = %q, want active", got)
	}
}

func TestToolPrecedence_CursorUnrelatedAfterDoesNotClearBlocked(t *testing.T) {
	m, st, _ := newManager()
	seedSignaled(st, "mer-1", domain.ActivityActive)

	mustApply(t, m, "mer-1", sig(domain.ActivityBlocked, "before-shell-execution", "git push", ""))
	mustApply(t, m, "mer-1", sig(domain.ActivityActive, "after-mcp-execution", "search", ""))

	if got := stateOf(st, "mer-1"); got != domain.ActivityBlocked {
		t.Fatalf("state after unrelated Cursor completion = %q, want blocked", got)
	}
}

func TestToolPrecedence_CursorConcurrentDialogsRemainBlockedUntilAllComplete(t *testing.T) {
	m, st, _ := newManager()
	seedSignaled(st, "mer-1", domain.ActivityActive)

	mustApply(t, m, "mer-1", sig(domain.ActivityBlocked, "before-shell-execution", "git push", ""))
	mustApply(t, m, "mer-1", sig(domain.ActivityBlocked, "before-mcp-execution", "deploy", ""))
	mustApply(t, m, "mer-1", sig(domain.ActivityActive, "after-shell-execution", "git push", ""))
	if got := stateOf(st, "mer-1"); got != domain.ActivityBlocked {
		t.Fatalf("state after only one Cursor dialog completed = %q, want blocked", got)
	}

	mustApply(t, m, "mer-1", sig(domain.ActivityActive, "after-mcp-execution", "deploy", ""))
	if got := stateOf(st, "mer-1"); got != domain.ActivityActive {
		t.Fatalf("state after all Cursor dialogs completed = %q, want active", got)
	}
}

func TestToolPrecedence_CursorTerminalFailureClearsOnlyMatchingPendingRequest(t *testing.T) {
	m, st, _ := newManager()
	seedSignaled(st, "mer-1", domain.ActivityActive)

	mustApply(t, m, "mer-1", sig(domain.ActivityBlocked, "before-shell-execution", "git push", ""))
	mustApply(t, m, "mer-1", sig(domain.ActivityBlocked, "before-mcp-execution", "deploy", ""))
	mustApply(t, m, "mer-1", sig(domain.ActivityActive, "cursor-shell-terminal-failure", "git push", ""))
	if got := stateOf(st, "mer-1"); got != domain.ActivityBlocked {
		t.Fatalf("state after one Cursor denial = %q, want blocked while MCP dialog remains", got)
	}

	mustApply(t, m, "mer-1", sig(domain.ActivityActive, "after-mcp-execution", "deploy", ""))
	if got := stateOf(st, "mer-1"); got != domain.ActivityActive {
		t.Fatalf("state after final Cursor dialog completed = %q, want active", got)
	}
}

func TestToolPrecedence_CursorSameKeyDialogsDecrementOneAtATime(t *testing.T) {
	m, st, _ := newManager()
	seedSignaled(st, "mer-1", domain.ActivityActive)

	mustApply(t, m, "mer-1", sig(domain.ActivityBlocked, "before-shell-execution", "git push", ""))
	mustApply(t, m, "mer-1", sig(domain.ActivityBlocked, "before-shell-execution", "git push", ""))
	mustApply(t, m, "mer-1", sig(domain.ActivityActive, "cursor-shell-terminal-failure", "git push", ""))
	if got := stateOf(st, "mer-1"); got != domain.ActivityBlocked {
		t.Fatalf("state after one same-key Cursor dialog completed = %q, want blocked", got)
	}

	mustApply(t, m, "mer-1", sig(domain.ActivityActive, "after-shell-execution", "git push", ""))
	if got := stateOf(st, "mer-1"); got != domain.ActivityActive {
		t.Fatalf("state after both same-key Cursor dialogs completed = %q, want active", got)
	}
}

func TestToolPrecedence_LegacyKimchiFailurePostAlsoClears(t *testing.T) {
	// Old Kimchi hook files used this non-canonical subcommand. Keep accepting
	// it so existing worktrees do not remain blocked after a failed tool call.
	m, st, _ := newManager()
	seedSignaled(st, "mer-1", domain.ActivityActive)
	blockOnDialog(t, m, st, "mer-1", "Bash", "toolu_1")

	mustApply(t, m, "mer-1", sig(domain.ActivityActive, "post-tool-use-fail", "Bash", "toolu_1"))
	if got := stateOf(st, "mer-1"); got != domain.ActivityActive {
		t.Fatalf("state after legacy failure post = %q, want active", got)
	}
}

func TestToolPrecedence_SubagentTrafficDoesNotClearBlocked(t *testing.T) {
	// The failure that reverted the naive mapping in PR #5's review: parallel
	// subagent tool signals (same session id) land while the dialog is still
	// on screen. They must be tracked but never change the state.
	m, st, _ := newManager()
	seedSignaled(st, "mer-1", domain.ActivityActive)
	blockOnDialog(t, m, st, "mer-1", "Bash", "toolu_1")

	// A different tool starts and finishes while the dialog is pending.
	mustApply(t, m, "mer-1", sig(domain.ActivityActive, "pre-tool-use", "Read", "toolu_sub"))
	if got := stateOf(st, "mer-1"); got != domain.ActivityBlocked {
		t.Fatalf("state after subagent pre = %q, want blocked", got)
	}
	mustApply(t, m, "mer-1", sig(domain.ActivityActive, "post-tool-use", "Read", "toolu_sub"))
	if got := stateOf(st, "mer-1"); got != domain.ActivityBlocked {
		t.Fatalf("state after subagent post = %q, want blocked", got)
	}
	// The approved tool's post still clears afterwards.
	mustApply(t, m, "mer-1", sig(domain.ActivityActive, "post-tool-use", "Bash", "toolu_1"))
	if got := stateOf(st, "mer-1"); got != domain.ActivityActive {
		t.Fatalf("state after approved post = %q, want active", got)
	}
}

func TestToolPrecedence_TurnBoundariesClearBlocked(t *testing.T) {
	// A prompt cannot be submitted and a turn cannot end while a dialog holds
	// the composer, so these events reliably mean the dialog is gone.
	cases := []struct {
		name string
		s    ports.ActivitySignal
		want domain.ActivityState
	}{
		{"user-prompt-submit", sig(domain.ActivityActive, "user-prompt-submit", "", ""), domain.ActivityActive},
		{"stop", sig(domain.ActivityIdle, "stop", "", ""), domain.ActivityIdle},
		// A turn that ended on an API error (Claude StopFailure, or a Codex
		// failure read from its rollout) ends the turn the same way.
		{"stop-failure", sig(domain.ActivityIdle, "stop-failure", "", ""), domain.ActivityIdle},
		// Esc at the dialog ends the turn: an interrupt read from the
		// transcript (Claude, Codex) or Codex's Interrupt hook.
		{"interrupt", sig(domain.ActivityIdle, "interrupt", "", ""), domain.ActivityIdle},
		{"session-end", sig(domain.ActivityExited, "session-end", "", ""), domain.ActivityExited},
		{"chat-controller-stopped", sig(domain.ActivityExited, "chat.controller.stopped", "", ""), domain.ActivityExited},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			m, st, _ := newManager()
			seedSignaled(st, "mer-1", domain.ActivityActive)
			blockOnDialog(t, m, st, "mer-1", "Bash", "toolu_1")
			mustApply(t, m, "mer-1", tc.s)
			if got := stateOf(st, "mer-1"); got != tc.want {
				t.Fatalf("state = %q, want %q", got, tc.want)
			}
		})
	}
}

func TestToolPrecedence_NotificationSubtypesDoNotClearBlocked(t *testing.T) {
	// agent_completed (idle) and idle_prompt (waiting_input) arrive with
	// event "notification" and are no evidence the dialog closed — a
	// background `claude agents` run finishing must not unmask a live dialog
	// (the cycle-2 minor finding on PR #5).
	m, st, _ := newManager()
	seedSignaled(st, "mer-1", domain.ActivityActive)
	blockOnDialog(t, m, st, "mer-1", "Bash", "toolu_1")

	mustApply(t, m, "mer-1", sig(domain.ActivityIdle, "notification", "", ""))
	if got := stateOf(st, "mer-1"); got != domain.ActivityBlocked {
		t.Fatalf("state after notification idle = %q, want blocked", got)
	}
	mustApply(t, m, "mer-1", sig(domain.ActivityWaitingInput, "notification", "", ""))
	if got := stateOf(st, "mer-1"); got != domain.ActivityBlocked {
		t.Fatalf("state after notification waiting_input = %q, want blocked", got)
	}
}

func TestToolPrecedence_IdentitylessBlockedDuplicatePreservesCandidate(t *testing.T) {
	// Claude can report the same permission dialog twice: first with its tool
	// identity, then as a bare Notification. The duplicate must not erase the
	// candidate needed to correlate the approved tool's post.
	m, st, _ := newManager()
	seedSignaled(st, "mer-1", domain.ActivityActive)
	blockOnDialog(t, m, st, "mer-1", "Bash", "toolu_1")

	mustApply(t, m, "mer-1", sig(domain.ActivityBlocked, "notification", "", ""))
	mustApply(t, m, "mer-1", sig(domain.ActivityActive, "post-tool-use", "Bash", "toolu_1"))
	if got := stateOf(st, "mer-1"); got != domain.ActivityActive {
		t.Fatalf("state after duplicate notification and approved post = %q, want active", got)
	}
}

func TestToolPrecedence_NoCandidatesFailsSafe(t *testing.T) {
	// A blocking signal that carries no tool identity (codex, a bare
	// Notification, or a daemon restarted mid-dialog) yields no candidates:
	// nothing tool-shaped may clear the block; the turn boundary still does.
	m, st, _ := newManager()
	seedSignaled(st, "mer-1", domain.ActivityActive)
	// Blocked lands with NO prior pre and NO tool name (restart-equivalent).
	mustApply(t, m, "mer-1", sig(domain.ActivityBlocked, "permission-request", "", ""))

	mustApply(t, m, "mer-1", sig(domain.ActivityActive, "post-tool-use", "Bash", "toolu_1"))
	if got := stateOf(st, "mer-1"); got != domain.ActivityBlocked {
		t.Fatalf("state after uncorrelated post = %q, want blocked (fail safe)", got)
	}
	mustApply(t, m, "mer-1", sig(domain.ActivityIdle, "stop", "", ""))
	if got := stateOf(st, "mer-1"); got != domain.ActivityIdle {
		t.Fatalf("state after stop = %q, want idle", got)
	}
}

func TestToolPrecedence_DefinitivePermissionResolutionClearsBlocked(t *testing.T) {
	for _, want := range []domain.ActivityState{domain.ActivityActive, domain.ActivityIdle, domain.ActivityWaitingInput} {
		t.Run(string(want), func(t *testing.T) {
			m, st, _ := newManager()
			seedSignaled(st, "mer-1", domain.ActivityActive)
			mustApply(t, m, "mer-1", sig(domain.ActivityBlocked, "permission-blocked", "", ""))
			if _, tracked := m.flights["mer-1"]; !tracked {
				t.Fatal("blocked modal did not create a tool flight")
			}
			mustApply(t, m, "mer-1", sig(want, "permission-resolved", "", ""))
			if got := stateOf(st, "mer-1"); got != want {
				t.Fatalf("state after definitive permission resolution = %q, want %q", got, want)
			}
			if _, tracked := m.flights["mer-1"]; tracked {
				t.Fatalf("permission-resolved with state %q left blocked tool flight behind", want)
			}
		})
	}
}

func TestToolPrecedence_LegacySignalsKeepLastWriterWins(t *testing.T) {
	// The compatibility pin: a signal WITHOUT an event (old CLIs, the 12
	// adapters that don't tag their signals) keeps today's last-writer-wins
	// semantics even out of blocked — the precedence rule must not change
	// behavior for anyone who doesn't opt in.
	m, st, _ := newManager()
	seedSignaled(st, "mer-1", domain.ActivityActive)
	blockOnDialog(t, m, st, "mer-1", "Bash", "toolu_1")

	mustApply(t, m, "mer-1", ports.ActivitySignal{Valid: true, State: domain.ActivityActive})
	if got := stateOf(st, "mer-1"); got != domain.ActivityActive {
		t.Fatalf("legacy active over blocked = %q, want active (last-writer-wins preserved)", got)
	}
}

func TestNeedsInput_PhantomPostStopNotificationSuppressed(t *testing.T) {
	// #3738: claude-family CLIs fire Notification(agent_needs_input) on a ~60s
	// client-side idle timer even when the finished turn asked no question.
	// Suppression requires affirmative current-launch evidence that a turn end
	// was observed (this launch's receipt is stamped) and a notification that
	// fired at or after the Stop that entered idle. Grok routes its
	// Notification hook through the claudecode deriver, continue wraps the
	// claude CLI, and kimchi mirrors its semantics, so all four share the
	// phantom-timer exposure.
	base := time.Unix(1700000000, 0)
	for _, harness := range []domain.AgentHarness{
		domain.HarnessClaudeCode, domain.HarnessGrok, domain.HarnessContinue, domain.HarnessKimchi,
	} {
		t.Run(string(harness), func(t *testing.T) {
			m, st, _ := newManager()
			seedSignaled(st, "mer-1", domain.ActivityActive)
			seeded := st.sessions["mer-1"]
			seeded.Harness = harness
			seeded.Activity.LastActivityAt = base
			st.sessions["mer-1"] = seeded
			mustApply(t, m, "mer-1", sigAt(domain.ActivityIdle, "stop", base.Add(time.Second)))

			mustApply(t, m, "mer-1", sigAt(domain.ActivityWaitingInput, "notification", base.Add(time.Second+time.Minute)))
			if got := stateOf(st, "mer-1"); got != domain.ActivityIdle {
				t.Fatalf("state after phantom agent_needs_input = %q, want idle", got)
			}

			// A genuine agent_needs_input arrives mid-turn (a question tool
			// holds the turn open), so it still lands once a new prompt is in
			// flight: the state itself contradicts the idle-timer story.
			mustApply(t, m, "mer-1", sigAt(domain.ActivityActive, "user-prompt-submit", base.Add(2*time.Minute)))
			mustApply(t, m, "mer-1", sigAt(domain.ActivityWaitingInput, "notification", base.Add(2*time.Minute+10*time.Second)))
			if got := stateOf(st, "mer-1"); got != domain.ActivityWaitingInput {
				t.Fatalf("state after genuine agent_needs_input = %q, want waiting_input", got)
			}
		})
	}
}

func TestNeedsInput_SeededIdleWithoutTurnEndReceiptPreserved(t *testing.T) {
	// Seeded idle is not proof Stop was observed: spawn/restore seed idle with
	// no receipt and no turn-end evidence, and hook delivery is best-effort, so
	// a restored session may genuinely be waiting on input. Suppression keys on
	// an accepted stop of THIS launch, and markSpawned forgets it per launch, so
	// one launch's observed turn end can never suppress the next launch's input
	// request.
	base := time.Unix(1700000000, 0)
	for _, harness := range []domain.AgentHarness{
		domain.HarnessClaudeCode, domain.HarnessGrok, domain.HarnessContinue, domain.HarnessKimchi,
	} {
		t.Run(string(harness), func(t *testing.T) {
			m, st, _ := newManager()
			// The previous launch observed a turn end; spawn/restore then seeds
			// idle and forgets that evidence, so the relaunch's request lands
			// even though it is post-Stop relative to the old launch.
			seedSignaled(st, "mer-1", domain.ActivityActive)
			seeded := st.sessions["mer-1"]
			seeded.Harness = harness
			seeded.Activity.LastActivityAt = base
			st.sessions["mer-1"] = seeded
			mustApply(t, m, "mer-1", sigAt(domain.ActivityIdle, "stop", base.Add(time.Second)))
			if err := m.MarkSpawned(ctx, "mer-1", domain.SessionMetadata{}); err != nil {
				t.Fatal(err)
			}

			mustApply(t, m, "mer-1", sigAt(domain.ActivityWaitingInput, "notification", time.Now().Add(time.Minute)))
			if got := stateOf(st, "mer-1"); got != domain.ActivityWaitingInput {
				t.Fatalf("state after needs_input on a relaunched seeded idle = %q, want waiting_input", got)
			}

			// Same shape with no prior turn at all: a fresh seeded idle.
			m, st, _ = newManager()
			seedSignaled(st, "mer-1", domain.ActivityIdle)
			seeded = st.sessions["mer-1"]
			seeded.Harness = harness
			st.sessions["mer-1"] = seeded
			if err := m.MarkSpawned(ctx, "mer-1", domain.SessionMetadata{}); err != nil {
				t.Fatal(err)
			}
			mustApply(t, m, "mer-1", sigAt(domain.ActivityWaitingInput, "notification", time.Now().Add(time.Minute)))
			if got := stateOf(st, "mer-1"); got != domain.ActivityWaitingInput {
				t.Fatalf("state after needs_input on a fresh seeded idle = %q, want waiting_input", got)
			}
		})
	}
}

func TestNeedsInput_ReceiptWithoutTurnEndDoesNotSuppress(t *testing.T) {
	// A stamped receipt is not turn-end evidence: any accepted signal —
	// including an idle-preserving notification such as idle_prompt — stamps
	// FirstSignalAt without proving a turn ever ended in this launch. Until an
	// accepted stop lands, a needs-input notification must keep the existing
	// behavior and land, or a restored session genuinely waiting on input
	// would be silenced by its own housekeeping signals.
	base := time.Unix(1700000000, 0)
	for _, harness := range []domain.AgentHarness{
		domain.HarnessClaudeCode, domain.HarnessGrok, domain.HarnessContinue, domain.HarnessKimchi,
	} {
		t.Run(string(harness), func(t *testing.T) {
			m, st, _ := newManager()
			seedSignaled(st, "mer-1", domain.ActivityIdle)
			seeded := st.sessions["mer-1"]
			seeded.Harness = harness
			seeded.Activity.LastActivityAt = base
			st.sessions["mer-1"] = seeded
			mustApply(t, m, "mer-1", sigAt(domain.ActivityWaitingInput, "notification", base.Add(time.Minute)))
			if got := stateOf(st, "mer-1"); got != domain.ActivityWaitingInput {
				t.Fatalf("state after needs_input with no observed turn end = %q, want waiting_input", got)
			}

			// An idle-preserving notification stamps the receipt on a seeded
			// idle row; the next needs_input still lands.
			m, st, _ = newManager()
			st.sessions["mer-1"] = domain.SessionRecord{
				ID: "mer-1", ProjectID: "mer", Harness: harness,
				Activity: domain.Activity{State: domain.ActivityIdle, LastActivityAt: base},
			}
			mustApply(t, m, "mer-1", sigAt(domain.ActivityIdle, "notification", base.Add(5*time.Second)))
			mustApply(t, m, "mer-1", sigAt(domain.ActivityWaitingInput, "notification", base.Add(10*time.Second)))
			if got := stateOf(st, "mer-1"); got != domain.ActivityWaitingInput {
				t.Fatalf("state after needs_input following an idle_prompt receipt = %q, want waiting_input", got)
			}
		})
	}
}

func TestNeedsInput_StalePhantomFromEarlierIdlePeriodStillDropped(t *testing.T) {
	// A phantom that fired during an EARLIER idle period stays dropped even
	// when it arrives after a later turn has come and gone: stop at t=1, the
	// timer fires at t=61, another prompt lands at t=62 and its stop at t=63.
	// The notification stamped t=61 predates the current turn's prompt
	// boundary (t=62), so it is stale, not a late question. A genuine question
	// of the later turn (stamped between its prompt and its stop) still lands.
	base := time.Unix(1700000000, 0)
	for _, harness := range []domain.AgentHarness{
		domain.HarnessClaudeCode, domain.HarnessGrok, domain.HarnessContinue, domain.HarnessKimchi,
	} {
		t.Run(string(harness), func(t *testing.T) {
			m, st, _ := newManager()
			seedSignaled(st, "mer-1", domain.ActivityActive)
			seeded := st.sessions["mer-1"]
			seeded.Harness = harness
			seeded.Activity.LastActivityAt = base
			st.sessions["mer-1"] = seeded
			mustApply(t, m, "mer-1", sigAt(domain.ActivityIdle, "stop", base.Add(time.Second)))
			mustApply(t, m, "mer-1", sigAt(domain.ActivityActive, "user-prompt-submit", base.Add(62*time.Second)))
			mustApply(t, m, "mer-1", sigAt(domain.ActivityIdle, "stop", base.Add(63*time.Second)))

			mustApply(t, m, "mer-1", sigAt(domain.ActivityWaitingInput, "notification", base.Add(61*time.Second)))
			if got := stateOf(st, "mer-1"); got != domain.ActivityIdle {
				t.Fatalf("state after stale phantom from the earlier idle period = %q, want idle", got)
			}

			mustApply(t, m, "mer-1", sigAt(domain.ActivityWaitingInput, "notification", base.Add(62*time.Second+500*time.Millisecond)))
			if got := stateOf(st, "mer-1"); got != domain.ActivityWaitingInput {
				t.Fatalf("state after a genuine turn question delivered late = %q, want waiting_input", got)
			}
		})
	}
}

func TestNeedsInput_StalePhantomWhileNextTurnActiveDropped(t *testing.T) {
	// A phantom that fired during the earlier idle period stays dropped even
	// when it arrives after the next prompt already made the session active:
	// the client's idle timer only runs while its CLI is idle, so a
	// notification stamped before the current turn's prompt boundary cannot be
	// that turn's question. It must not drag the active session into
	// waiting_input, move LastActivityAt backward, or ping the user. A
	// notification stamped after the boundary is a genuine mid-turn ask and
	// lands.
	base := time.Unix(1700000000, 0)
	for _, harness := range []domain.AgentHarness{
		domain.HarnessClaudeCode, domain.HarnessGrok, domain.HarnessContinue, domain.HarnessKimchi,
	} {
		t.Run(string(harness), func(t *testing.T) {
			m, st, _ := newManager()
			seedSignaled(st, "mer-1", domain.ActivityActive)
			seeded := st.sessions["mer-1"]
			seeded.Harness = harness
			seeded.Activity.LastActivityAt = base
			st.sessions["mer-1"] = seeded
			mustApply(t, m, "mer-1", sigAt(domain.ActivityIdle, "stop", base.Add(time.Second)))
			mustApply(t, m, "mer-1", sigAt(domain.ActivityActive, "user-prompt-submit", base.Add(62*time.Second)))

			// The t=61 phantom arrives while turn 2 is in flight.
			mustApply(t, m, "mer-1", sigAt(domain.ActivityWaitingInput, "notification", base.Add(61*time.Second)))
			if got := stateOf(st, "mer-1"); got != domain.ActivityActive {
				t.Fatalf("state after stale phantom arriving mid-turn = %q, want active", got)
			}
			if laa := st.sessions["mer-1"].Activity.LastActivityAt; !laa.Equal(base.Add(62 * time.Second)) {
				t.Fatalf("LastActivityAt after stale phantom = %v, want %v (unchanged)", laa, base.Add(62*time.Second))
			}

			// A notification stamped after the prompt boundary is the turn's
			// own question and lands.
			mustApply(t, m, "mer-1", sigAt(domain.ActivityWaitingInput, "notification", base.Add(65*time.Second)))
			if got := stateOf(st, "mer-1"); got != domain.ActivityWaitingInput {
				t.Fatalf("state after genuine mid-turn question = %q, want waiting_input", got)
			}
		})
	}
}

func TestNeedsInput_PhantomSuppressionDoesNotContaminateSubagentFacts(t *testing.T) {
	// The phantom is rejected before subagent reduction: reduceSubagentActivity
	// would otherwise fold the notification into the parent facts
	// (ParentState=waiting_input), the invalid-signal metadata path would
	// persist them, and a later child signal would inherit the false
	// needs-input parent state instead of recovering active. A suppressed
	// phantom must leave the stored facts byte-for-byte untouched.
	base := time.Unix(1700000000, 0)
	m, st, _ := newManager()
	seedSignaled(st, "mer-1", domain.ActivityActive)
	seeded := st.sessions["mer-1"]
	seeded.Harness = domain.HarnessClaudeCode
	seeded.Activity.LastActivityAt = base
	seeded.Metadata.RuntimeLaunchID = "L1"
	seeded.Metadata.ClaudeActivityFacts = `{"launchId":"L1","parentState":"active","parentAt":` +
		strconv.FormatInt(base.UnixNano(), 10) + `}`
	st.sessions["mer-1"] = seeded

	mustApply(t, m, "mer-1", sigAtL(domain.ActivityIdle, "stop", base.Add(time.Second), "L1"))
	afterStop := st.sessions["mer-1"].Metadata.ClaudeActivityFacts

	mustApply(t, m, "mer-1", sigAtL(domain.ActivityWaitingInput, "notification", base.Add(61*time.Second), "L1"))
	if got := stateOf(st, "mer-1"); got != domain.ActivityIdle {
		t.Fatalf("state after suppressed phantom = %q, want idle", got)
	}
	if facts := st.sessions["mer-1"].Metadata.ClaudeActivityFacts; facts != afterStop {
		t.Fatalf("suppressed phantom changed subagent facts: %s -> %s", afterStop, facts)
	}
}

func TestNeedsInput_StalePhantomAfterCoordinationPromptDropped(t *testing.T) {
	// Coordination prompts deliberately leave LatestUserPromptAt at the last
	// human prompt; the gate's activity boundary is the per-launch
	// accepted-prompt stamp instead. A phantom fired between the stop and a
	// coordination prompt cannot drag the active session into waiting_input,
	// move LastActivityAt backward, or ping the user; a question stamped after
	// the coordination prompt is genuine and lands.
	base := time.Unix(1700000000, 0)
	for _, harness := range []domain.AgentHarness{
		domain.HarnessClaudeCode, domain.HarnessGrok, domain.HarnessContinue, domain.HarnessKimchi,
	} {
		t.Run(string(harness), func(t *testing.T) {
			m, st, _ := newManager()
			seedSignaled(st, "mer-1", domain.ActivityActive)
			seeded := st.sessions["mer-1"]
			seeded.Harness = harness
			seeded.Activity.LastActivityAt = base
			st.sessions["mer-1"] = seeded
			mustApply(t, m, "mer-1", sigAt(domain.ActivityIdle, "stop", base.Add(time.Second)))
			mustApply(t, m, "mer-1", ports.ActivitySignal{
				Valid:                        true,
				State:                        domain.ActivityActive,
				Event:                        "user-prompt-submit",
				Timestamp:                    base.Add(62 * time.Second),
				ConversationCheckpointOrigin: domain.ConversationCheckpointOriginCoordination,
			})

			mustApply(t, m, "mer-1", sigAt(domain.ActivityWaitingInput, "notification", base.Add(61*time.Second)))
			if got := stateOf(st, "mer-1"); got != domain.ActivityActive {
				t.Fatalf("state after stale phantom arriving mid-turn = %q, want active", got)
			}
			if laa := st.sessions["mer-1"].Activity.LastActivityAt; !laa.Equal(base.Add(62 * time.Second)) {
				t.Fatalf("LastActivityAt after stale phantom = %v, want %v (unchanged)", laa, base.Add(62*time.Second))
			}

			mustApply(t, m, "mer-1", sigAt(domain.ActivityWaitingInput, "notification", base.Add(65*time.Second)))
			if got := stateOf(st, "mer-1"); got != domain.ActivityWaitingInput {
				t.Fatalf("state after genuine mid-turn question = %q, want waiting_input", got)
			}
		})
	}
}

func TestNeedsInput_FailedStopEndStampsTurnEnd(t *testing.T) {
	// A failed stop (stop-failure) is still a turn end — upstream's own
	// completedIdleTurn counts it — so it must stamp the same turn-end
	// evidence: the idle timer's notification arriving after the failed turn
	// stays dropped, while a question the turn asked before the failed stop
	// still lands when delivered late. Without the stamp the notification
	// restores sticky waiting_input.
	base := time.Unix(1700000000, 0)
	for _, harness := range []domain.AgentHarness{
		domain.HarnessClaudeCode, domain.HarnessGrok, domain.HarnessContinue, domain.HarnessKimchi,
	} {
		t.Run(string(harness), func(t *testing.T) {
			m, st, _ := newManager()
			seedSignaled(st, "mer-1", domain.ActivityActive)
			seeded := st.sessions["mer-1"]
			seeded.Harness = harness
			seeded.Activity.LastActivityAt = base
			st.sessions["mer-1"] = seeded
			mustApply(t, m, "mer-1", sigAt(domain.ActivityIdle, "stop-failure", base.Add(time.Second)))

			mustApply(t, m, "mer-1", sigAt(domain.ActivityWaitingInput, "notification", base.Add(61*time.Second)))
			if got := stateOf(st, "mer-1"); got != domain.ActivityIdle {
				t.Fatalf("state after phantom following failed stop = %q, want idle", got)
			}

			mustApply(t, m, "mer-1", sigAt(domain.ActivityWaitingInput, "notification", base.Add(500*time.Millisecond)))
			if got := stateOf(st, "mer-1"); got != domain.ActivityWaitingInput {
				t.Fatalf("state after genuine question before failed stop = %q, want waiting_input", got)
			}
		})
	}
}

func TestNeedsInput_TurnStartStampIgnoresStaleAndChildPrompts(t *testing.T) {
	// The activity boundary only moves forward, and only MAIN-TURN prompts
	// move it: a delayed older prompt callback and a child's prompt must not
	// open a window where an earlier idle period's phantom reads as genuine or
	// a real mid-turn question gets suppressed.
	base := time.Unix(1700000000, 0)
	for _, harness := range []domain.AgentHarness{
		domain.HarnessClaudeCode, domain.HarnessGrok, domain.HarnessContinue, domain.HarnessKimchi,
	} {
		t.Run(string(harness), func(t *testing.T) {
			m, st, _ := newManager()
			seedSignaled(st, "mer-1", domain.ActivityActive)
			seeded := st.sessions["mer-1"]
			seeded.Harness = harness
			seeded.Activity.LastActivityAt = base
			st.sessions["mer-1"] = seeded
			mustApply(t, m, "mer-1", sigAt(domain.ActivityIdle, "stop", base.Add(time.Second)))
			mustApply(t, m, "mer-1", sigAt(domain.ActivityActive, "user-prompt-submit", base.Add(62*time.Second)))

			// A delayed older prompt callback (t=5s) must not move the
			// boundary: the t=61 phantom stays stale against t=62.
			mustApply(t, m, "mer-1", sigAt(domain.ActivityActive, "user-prompt-submit", base.Add(5*time.Second)))
			mustApply(t, m, "mer-1", sigAt(domain.ActivityWaitingInput, "notification", base.Add(61*time.Second)))
			if got := stateOf(st, "mer-1"); got != domain.ActivityActive {
				t.Fatalf("state after stale phantom following a delayed old prompt = %q, want active", got)
			}

			// A child's prompt (SubagentID set) must not move the boundary
			// either: a genuine parent question stamped between the parent's
			// prompt and the child event still lands.
			mustApply(t, m, "mer-1", ports.ActivitySignal{
				Valid:      true,
				State:      domain.ActivityActive,
				Event:      "user-prompt-submit",
				Timestamp:  base.Add(70 * time.Second),
				SubagentID: "child-1",
			})
			mustApply(t, m, "mer-1", sigAt(domain.ActivityWaitingInput, "notification", base.Add(65*time.Second)))
			if got := stateOf(st, "mer-1"); got != domain.ActivityWaitingInput {
				t.Fatalf("state after genuine mid-turn question beside child prompt = %q, want waiting_input", got)
			}
		})
	}
}

func TestNeedsInput_MidTurnAskSurvivesLateDelivery(t *testing.T) {
	// Hook delivery is best-effort, so a question asked mid-turn can arrive
	// after the Stop that ended its turn. Emission order, not arrival order,
	// separates it from the phantom: a notification stamped before the idle
	// entry is a real ask and must land even though the session went idle
	// first — the generic late-signal rule must not silence a question the
	// user still has to answer.
	base := time.Unix(1700000000, 0)
	for _, harness := range []domain.AgentHarness{
		domain.HarnessClaudeCode, domain.HarnessGrok, domain.HarnessContinue, domain.HarnessKimchi,
	} {
		t.Run(string(harness), func(t *testing.T) {
			m, st, _ := newManager()
			seedSignaled(st, "mer-1", domain.ActivityActive)
			seeded := st.sessions["mer-1"]
			seeded.Harness = harness
			seeded.Activity.LastActivityAt = base
			st.sessions["mer-1"] = seeded
			// The ask fired half a second before the Stop; both hooks arrive
			// late, the Stop first.
			mustApply(t, m, "mer-1", sigAt(domain.ActivityIdle, "stop", base.Add(time.Second)))
			mustApply(t, m, "mer-1", sigAt(domain.ActivityWaitingInput, "notification", base.Add(500*time.Millisecond)))
			if got := stateOf(st, "mer-1"); got != domain.ActivityWaitingInput {
				t.Fatalf("state after late-delivered mid-turn ask = %q, want waiting_input", got)
			}
		})
	}
}

func TestNeedsInput_LostSubmitTurnStillDeliversQuestion(t *testing.T) {
	// The new turn's user-prompt-submit hook is lost (delivery is
	// best-effort), but its tool traffic drives the session back to active and
	// the turn ends in a question: with the state no longer idle, the
	// notification must land despite the launch having an observed turn end.
	base := time.Unix(1700000000, 0)
	for _, harness := range []domain.AgentHarness{
		domain.HarnessClaudeCode, domain.HarnessGrok, domain.HarnessContinue, domain.HarnessKimchi,
	} {
		t.Run(string(harness), func(t *testing.T) {
			m, st, _ := newManager()
			seedSignaled(st, "mer-1", domain.ActivityActive)
			seeded := st.sessions["mer-1"]
			seeded.Harness = harness
			seeded.Activity.LastActivityAt = base
			st.sessions["mer-1"] = seeded
			mustApply(t, m, "mer-1", sigAt(domain.ActivityIdle, "stop", base.Add(time.Second)))

			// Turn 2: submit lost; tool signals still flow.
			mustApply(t, m, "mer-1", sigAt(domain.ActivityActive, "pre-tool-use", base.Add(30*time.Second)))
			mustApply(t, m, "mer-1", sigAt(domain.ActivityActive, "post-tool-use", base.Add(45*time.Second)))
			mustApply(t, m, "mer-1", sigAt(domain.ActivityWaitingInput, "notification", base.Add(time.Minute)))
			if got := stateOf(st, "mer-1"); got != domain.ActivityWaitingInput {
				t.Fatalf("state after turn-2 question with lost submit = %q, want waiting_input", got)
			}
		})
	}
}

func TestNeedsInput_SuppressionScopedToClaudeFamily(t *testing.T) {
	// The phantom 60s timer is claude-family-specific. Harnesses whose
	// notification → waiting_input is genuine must keep it even in the exact
	// shape the family suppresses — idle with a stamped receipt and a
	// post-Stop emission: aider's completion notification is its ONLY activity
	// signal (markSpawned seeds idle, so suppression would freeze it at
	// idle/no_signal forever), and droid deliberately upgrades its post-Stop
	// idle Notification to sticky waiting_input to suppress nudges
	// (droid/activity.go).
	base := time.Unix(1700000000, 0)
	for _, harness := range []domain.AgentHarness{
		domain.HarnessAider, domain.HarnessDroid, domain.AgentHarness(""),
	} {
		t.Run(string(harness), func(t *testing.T) {
			m, st, _ := newManager()
			seedSignaled(st, "mer-1", domain.ActivityIdle)
			seeded := st.sessions["mer-1"]
			seeded.Harness = harness
			seeded.Activity.LastActivityAt = base
			st.sessions["mer-1"] = seeded

			mustApply(t, m, "mer-1", sigAt(domain.ActivityWaitingInput, "notification", base.Add(time.Minute)))
			if got := stateOf(st, "mer-1"); got != domain.ActivityWaitingInput {
				t.Fatalf("state after genuine post-idle notification = %q, want waiting_input", got)
			}
		})
	}
}

func TestToolPrecedence_ToolEventsDoNotDemoteWaitingInput(t *testing.T) {
	// waiting_input marks "the user's turn". Background subagent tool traffic
	// must not clear it; an explicit user signal does.
	m, st, _ := newManager()
	seedSignaled(st, "mer-1", domain.ActivityWaitingInput)

	mustApply(t, m, "mer-1", sig(domain.ActivityActive, "pre-tool-use", "Read", "toolu_bg"))
	if got := stateOf(st, "mer-1"); got != domain.ActivityWaitingInput {
		t.Fatalf("state after background pre = %q, want waiting_input", got)
	}
	mustApply(t, m, "mer-1", sig(domain.ActivityActive, "post-tool-use", "Read", "toolu_bg"))
	if got := stateOf(st, "mer-1"); got != domain.ActivityWaitingInput {
		t.Fatalf("state after background post = %q, want waiting_input", got)
	}
	mustApply(t, m, "mer-1", sig(domain.ActivityActive, "user-prompt-submit", "", ""))
	if got := stateOf(st, "mer-1"); got != domain.ActivityActive {
		t.Fatalf("state after user prompt = %q, want active", got)
	}
}

func TestToolPrecedence_AmbiguousSameNameBlockFailsClosed(t *testing.T) {
	// Two same-name tools in flight when the dialog appears: the permission
	// payload has no tool_use_id to say WHICH one is at the dialog, so neither
	// sibling's post may clear the block — that would let a paste answer a
	// still-open dialog. Fail closed: the block lifts only at a turn boundary.
	m, st, _ := newManager()
	seedSignaled(st, "mer-1", domain.ActivityActive)
	mustApply(t, m, "mer-1", sig(domain.ActivityActive, "pre-tool-use", "Bash", "toolu_1"))
	mustApply(t, m, "mer-1", sig(domain.ActivityActive, "pre-tool-use", "Bash", "toolu_2"))
	mustApply(t, m, "mer-1", sig(domain.ActivityBlocked, "permission-request", "Bash", ""))

	// Either sibling's post must NOT clear the live dialog.
	mustApply(t, m, "mer-1", sig(domain.ActivityActive, "post-tool-use", "Bash", "toolu_2"))
	if got := stateOf(st, "mer-1"); got != domain.ActivityBlocked {
		t.Fatalf("state after ambiguous sibling post = %q, want blocked (fail closed)", got)
	}
	mustApply(t, m, "mer-1", sig(domain.ActivityActive, "post-tool-use", "Bash", "toolu_1"))
	if got := stateOf(st, "mer-1"); got != domain.ActivityBlocked {
		t.Fatalf("state after second ambiguous post = %q, want blocked (fail closed)", got)
	}
	// A turn boundary still lifts it.
	mustApply(t, m, "mer-1", sig(domain.ActivityIdle, "stop", "", ""))
	if got := stateOf(st, "mer-1"); got != domain.ActivityIdle {
		t.Fatalf("state after stop = %q, want idle", got)
	}
}

func TestToolPrecedence_SequentialDialogsResetAmbiguity(t *testing.T) {
	// Two dialogs in one turn without a turn boundary between them (the block
	// re-asserts via a fresh permission-request). A prior ambiguous block must
	// not leak into a later unique one: the re-snapshot recomputes from
	// scratch, so the unique dialog's tool can still clear it.
	m, st, _ := newManager()
	seedSignaled(st, "mer-1", domain.ActivityActive)
	// Dialog 1: two same-name Bash tools -> ambiguous, cannot clear on a post.
	mustApply(t, m, "mer-1", sig(domain.ActivityActive, "pre-tool-use", "Bash", "toolu_1"))
	mustApply(t, m, "mer-1", sig(domain.ActivityActive, "pre-tool-use", "Bash", "toolu_2"))
	mustApply(t, m, "mer-1", sig(domain.ActivityBlocked, "permission-request", "Bash", ""))
	mustApply(t, m, "mer-1", sig(domain.ActivityActive, "post-tool-use", "Bash", "toolu_1"))
	mustApply(t, m, "mer-1", sig(domain.ActivityActive, "post-tool-use", "Bash", "toolu_2"))
	if got := stateOf(st, "mer-1"); got != domain.ActivityBlocked {
		t.Fatalf("dialog 1 ambiguous: state = %q, want blocked", got)
	}
	// Both dialog-1 tools have posted, so their ids are drained from inflight.
	// Dialog 2: a single new Bash -> unique, must be clearable despite the
	// stale ambiguousBlock from dialog 1.
	mustApply(t, m, "mer-1", sig(domain.ActivityActive, "pre-tool-use", "Bash", "toolu_3"))
	mustApply(t, m, "mer-1", sig(domain.ActivityBlocked, "permission-request", "Bash", ""))
	mustApply(t, m, "mer-1", sig(domain.ActivityActive, "post-tool-use", "Bash", "toolu_3"))
	if got := stateOf(st, "mer-1"); got != domain.ActivityActive {
		t.Fatalf("dialog 2 unique: state = %q, want active (ambiguity must reset)", got)
	}
}

func TestToolPrecedence_UniqueSameNameToolClears(t *testing.T) {
	// The unambiguous case still works: exactly one in-flight Bash when the
	// dialog appears, so its post is a valid approval signal.
	m, st, _ := newManager()
	seedSignaled(st, "mer-1", domain.ActivityActive)
	mustApply(t, m, "mer-1", sig(domain.ActivityActive, "pre-tool-use", "Bash", "toolu_1"))
	mustApply(t, m, "mer-1", sig(domain.ActivityBlocked, "permission-request", "Bash", ""))

	mustApply(t, m, "mer-1", sig(domain.ActivityActive, "post-tool-use", "Bash", "toolu_1"))
	if got := stateOf(st, "mer-1"); got != domain.ActivityActive {
		t.Fatalf("state after unique tool's post = %q, want active", got)
	}
}

func TestToolPrecedence_ReaperTerminationReleasesFlight(t *testing.T) {
	// A crash/SIGKILL is reaped via ApplyRuntimeObservation, which fires no
	// session-end hook — so it is the last chance to release the session's
	// tool-flight state. A leaked entry would otherwise persist for the
	// daemon's life (later observations return early on cur.IsTerminated).
	m, st, _ := newManager()
	// A live session with an in-flight tool tracked in the flights map.
	st.sessions["mer-1"] = domain.SessionRecord{
		ID: "mer-1", ProjectID: "mer",
		Activity:      domain.Activity{State: domain.ActivityActive, LastActivityAt: time.Now().Add(-2 * time.Minute)},
		FirstSignalAt: time.Now(),
	}
	mustApply(t, m, "mer-1", sig(domain.ActivityActive, "pre-tool-use", "Bash", "toolu_1"))
	if _, ok := m.flights["mer-1"]; !ok {
		t.Fatal("setup: expected a flights entry after pre-tool-use")
	}
	if err := m.ApplyRuntimeObservation(ctx, "mer-1", ports.RuntimeFacts{Runtime: ports.ProbeDead, Workload: ports.ProbeFailed}); err != nil {
		t.Fatal(err)
	}
	if !st.sessions["mer-1"].IsTerminated {
		t.Fatal("reaper did not terminate the session")
	}
	if _, ok := m.flights["mer-1"]; ok {
		t.Fatal("flights entry leaked after reaper termination")
	}
}

func TestToolPrecedence_SuppressedSignalEmitsNoNotification(t *testing.T) {
	// A suppressed clear must not fan out: the session never left blocked, so
	// no needs-input exit/entry telemetry or notification may fire.
	st := newFakeStore()
	sink := &fakeNotificationSink{}
	m := New(st, nil, WithNotificationSink(sink))
	seedSignaled(st, "mer-1", domain.ActivityActive)
	blockOnDialog(t, m, st, "mer-1", "Bash", "toolu_1")
	entered := len(sink.intents) // the blocked entry notification

	mustApply(t, m, "mer-1", sig(domain.ActivityActive, "post-tool-use", "Read", "toolu_sub"))
	if len(sink.intents) != entered {
		t.Fatalf("suppressed signal emitted a notification: %d -> %d", entered, len(sink.intents))
	}
}

func TestToolPrecedence_ToolUseIDMatchBridgesCasingMismatch(t *testing.T) {
	// Kimchi's PreToolUse/PostToolUse payloads capitalize tool_name ("Bash")
	// via externalToolName, but the permission_prompt notification carries the
	// raw internal name ("bash"). The name-based candidate lookup fails, but
	// the notification also carries tool_use_id — matching it directly against
	// the inflight map bridges the casing gap and lets the block clear on the
	// correlated post-tool-use.
	m, st, _ := newManager()
	seedSignaled(st, "mer-1", domain.ActivityActive)
	blockOnNotificationCorrelation(t, m, st, "mer-1", "Bash", "toolu_1")

	// User accepts. post-tool-use: tool_name="Bash", tool_use_id="toolu_1".
	mustApply(t, m, "mer-1", sig(domain.ActivityActive, "post-tool-use", "Bash", "toolu_1"))
	if got := stateOf(st, "mer-1"); got != domain.ActivityActive {
		t.Fatalf("after post-tool-use: state = %q, want active", got)
	}
}

// TestToolPrecedence_NotificationCorrelationFailurePostClearsBlocked is the
// moved Kimchi lifecycle integration test. Kimchi enters blocked via a
// notification(permission_prompt) whose tool_use_id matches an inflight
// pre-tool-use entry, bridging a tool_name casing mismatch. The approved
// tool may run and fail — a post-tool-use-failure signal must still clear
// the correlated blocked state, because the permission dialog was resolved
// regardless of the tool's exit status.
func TestToolPrecedence_NotificationCorrelationFailurePostClearsBlocked(t *testing.T) {
	m, st, _ := newManager()
	seedSignaled(st, "mer-1", domain.ActivityActive)
	blockOnNotificationCorrelation(t, m, st, "mer-1", "Bash", "toolu_1")

	// post-tool-use-failure: the approved tool ran and failed — blocked must clear.
	mustApply(t, m, "mer-1", sig(domain.ActivityActive, "post-tool-use-failure", "Bash", "toolu_1"))
	if got := stateOf(st, "mer-1"); got != domain.ActivityActive {
		t.Fatalf("after post-tool-use-failure: state = %q, want active (blocked cleared)", got)
	}
}

// TestToolPrecedence_NotificationCorrelationSiblingDoesNotClear verifies that a
// different tool's post does not clear a blocked state entered via the
// notification correlation path — only the approved tool's post (or failure
// post) clears it.
func TestToolPrecedence_NotificationCorrelationSiblingDoesNotClear(t *testing.T) {
	m, st, _ := newManager()
	seedSignaled(st, "mer-1", domain.ActivityActive)
	blockOnNotificationCorrelation(t, m, st, "mer-1", "Bash", "toolu_1")

	// A sibling tool's post must NOT clear blocked.
	mustApply(t, m, "mer-1", sig(domain.ActivityActive, "post-tool-use", "Read", "toolu_sibling"))
	if got := stateOf(st, "mer-1"); got != domain.ActivityBlocked {
		t.Fatalf("after sibling post: state = %q, want blocked (sibling must not clear)", got)
	}

	// The approved tool's failure post still clears afterwards.
	mustApply(t, m, "mer-1", sig(domain.ActivityActive, "post-tool-use-failure", "Bash", "toolu_1"))
	if got := stateOf(st, "mer-1"); got != domain.ActivityActive {
		t.Fatalf("after approved failure post: state = %q, want active", got)
	}
}

func TestToolPrecedence_MiniMaxPermissionBlockedStillReplaces(t *testing.T) {
	m, st, _ := newManager()
	const id = "mer-1"
	seedSignaled(st, id, domain.ActivityActive)
	rec := st.sessions[id]
	rec.Harness = domain.HarnessMiniMaxCode
	st.sessions[id] = rec

	mustApply(t, m, id, sig(domain.ActivityActive, "pre-tool-use", "Read", "old"))
	mustApply(t, m, id, sig(domain.ActivityBlocked, "permission-blocked", "Read", "old"))
	mustApply(t, m, id, sig(domain.ActivityActive, "pre-tool-use", "Read", "new"))
	mustApply(t, m, id, sig(domain.ActivityBlocked, "permission-blocked", "Read", "new"))
	mustApply(t, m, id, sig(domain.ActivityActive, "post-tool-use", "Read", "new"))
	if got := stateOf(st, id); got != domain.ActivityActive {
		t.Fatalf("state = %q, want active after the latest dialog's tool finished", got)
	}
}

func TestToolFlightClonePreservesUncorrelatedDialog(t *testing.T) {
	original := &toolFlight{blockedUnknown: true, blockedCandidates: map[string]struct{}{"known": {}}}
	cloned := cloneToolFlight(original)
	if !cloned.blockedUnknown {
		t.Fatal("rollback snapshot did not preserve unresolved dialog evidence")
	}
	delete(cloned.blockedCandidates, "known")
	if _, ok := original.blockedCandidates["known"]; !ok {
		t.Fatal("rollback snapshot aliased the original candidates")
	}
}
