package activity

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/aider"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/claudecode"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/cline"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/codex"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/continueagent"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/copilot"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/crush"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/droid"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/hermes"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/kimi"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/kiro"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/memcode"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/minimaxcode"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/muse"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

type fakeSessions struct {
	rows []domain.SessionRecord
	err  error
}

func (f fakeSessions) ListAllSessions(context.Context) ([]domain.SessionRecord, error) {
	return f.rows, f.err
}

type fakeSink struct {
	id      domain.SessionID
	signals []ports.ActivitySignal
	applied func()
	err     error
}

func (f *fakeSink) ApplyActivitySignal(_ context.Context, id domain.SessionID, signal ports.ActivitySignal) error {
	f.id = id
	f.signals = append(f.signals, signal)
	if f.err != nil {
		return f.err
	}
	if f.applied != nil {
		f.applied()
	}
	return nil
}

type pollingResolverAgent struct {
	ports.Agent
	state        domain.ActivityState
	resolvedID   string
	resolveErr   error
	resolveCalls int
	lastResolve  ports.NativeSessionResolveConfig
}

func (a *pollingResolverAgent) DetectTerminalActivity(string) (domain.ActivityState, bool) {
	return a.state, true
}
func (*pollingResolverAgent) ContinuouslyDetectTerminalActivity() bool { return true }
func (a *pollingResolverAgent) ResolveNativeSessionID(_ context.Context, cfg ports.NativeSessionResolveConfig) (string, bool, error) {
	a.resolveCalls++
	a.lastResolve = cfg
	return a.resolvedID, true, a.resolveErr
}

// An adapter whose native-identity lookup runs its CLI (Stakpak on a remote
// profile) may need a credential set only in the project environment. The
// observer passes the session's runtime environment from the session manager.
func TestPollResolvesNativeIdentityInTheSessionEnvironment(t *testing.T) {
	now := time.Unix(500, 0).UTC()
	session := activeSession(now, domain.HarnessCodewhale)
	agent := &pollingResolverAgent{state: domain.ActivityIdle, resolvedID: "native-id"}
	sink := &fakeSink{}
	observer := New(fakeSessions{rows: []domain.SessionRecord{session}}, sink, &fakeRuntime{}, fakeAgents{session.Harness: agent}, Config{DataDir: t.TempDir(), Clock: func() time.Time { return now }, Logger: testLogger()})
	var asked domain.SessionID
	observer.SetSessionEnv(func(_ context.Context, rec domain.SessionRecord) (map[string]string, error) {
		asked = rec.ID
		return map[string]string{"STAKPAK_API_KEY": "project-only"}, nil
	})
	if err := observer.Poll(t.Context()); err != nil {
		t.Fatal(err)
	}
	if agent.resolveCalls != 1 || asked != session.ID || agent.lastResolve.Env["STAKPAK_API_KEY"] != "project-only" {
		t.Fatalf("resolve calls=%d asked=%q env=%v; want the session environment passed", agent.resolveCalls, asked, agent.lastResolve.Env)
	}
	// A session whose environment cannot be built still resolves, without one.
	observer.SetSessionEnv(func(context.Context, domain.SessionRecord) (map[string]string, error) {
		return nil, errors.New("project unavailable")
	})
	agent.state = domain.ActivityWaitingInput
	if err := observer.Poll(t.Context()); err != nil {
		t.Fatal(err)
	}
	if agent.resolveCalls != 2 || agent.lastResolve.Env != nil {
		t.Fatalf("resolve calls=%d env=%v; want a resolve without an environment", agent.resolveCalls, agent.lastResolve.Env)
	}
}

func TestPollOnlyResolvesOrdinaryNativeIdentityOnStateChange(t *testing.T) {
	now := time.Unix(500, 0).UTC()
	session := activeSession(now, domain.HarnessCodewhale)
	agent := &pollingResolverAgent{state: domain.ActivityActive, resolvedID: "native-id"}
	sink := &fakeSink{}
	observer := New(fakeSessions{rows: []domain.SessionRecord{session}}, sink, &fakeRuntime{}, fakeAgents{session.Harness: agent}, Config{DataDir: t.TempDir(), Clock: func() time.Time { return now }, Logger: testLogger()})
	if err := observer.Poll(t.Context()); err != nil {
		t.Fatal(err)
	}
	if agent.resolveCalls != 0 || len(sink.signals) != 0 {
		t.Fatalf("unchanged state scanned native identity: calls=%d signals=%+v", agent.resolveCalls, sink.signals)
	}
	agent.state = domain.ActivityIdle
	if err := observer.Poll(t.Context()); err != nil {
		t.Fatal(err)
	}
	if agent.resolveCalls != 1 || len(sink.signals) != 1 || sink.signals[0].AgentSessionID != "native-id" {
		t.Fatalf("state change missed native identity: calls=%d signals=%+v", agent.resolveCalls, sink.signals)
	}
}

type renderedResolverAgent struct{ *pollingResolverAgent }

func (renderedResolverAgent) RequiresRenderedActivity() bool { return true }

func TestPollReconcilesActivityWhenNativeIdentityResolutionFails(t *testing.T) {
	for _, tt := range []struct {
		name          string
		current, next domain.ActivityState
		event         string
	}{
		{"active to idle", domain.ActivityActive, domain.ActivityIdle, "terminal-idle"},
		{"blocked to idle", domain.ActivityBlocked, domain.ActivityIdle, "permission-resolved"},
		{"blocked to active", domain.ActivityBlocked, domain.ActivityActive, "permission-resolved"},
		{"blocked to waiting", domain.ActivityBlocked, domain.ActivityWaitingInput, "permission-resolved"},
	} {
		t.Run(tt.name, func(t *testing.T) {
			now := time.Unix(500, 0).UTC()
			session := activeSession(now, domain.HarnessHermes)
			session.Activity.State = tt.current
			session.Metadata.AgentSessionID = "previous-native-id"
			agent := &pollingResolverAgent{
				state:      tt.next,
				resolvedID: "unconfirmed-native-id",
				resolveErr: errors.New("native state unavailable"),
			}
			sink := &fakeSink{}
			observer := New(fakeSessions{rows: []domain.SessionRecord{session}}, sink, &renderedRuntime{}, fakeAgents{session.Harness: renderedResolverAgent{agent}}, Config{DataDir: t.TempDir(), Clock: func() time.Time { return now }, Logger: testLogger()})
			for range 2 {
				if err := observer.Poll(t.Context()); err != nil {
					t.Fatal(err)
				}
			}
			if len(sink.signals) != 2 || agent.resolveCalls != 2 {
				t.Fatalf("identity failures dropped activity: resolves=%d signals=%+v", agent.resolveCalls, sink.signals)
			}
			for _, signal := range sink.signals {
				if !signal.Valid || signal.State != tt.next || signal.Event != tt.event || signal.AgentSessionID != "" {
					t.Fatalf("activity or unconfirmed identity was projected incorrectly: %+v", signal)
				}
				if signal.ExpectedRevision == nil || *signal.ExpectedRevision != session.Revision || signal.LaunchID != session.Metadata.RuntimeLaunchID {
					t.Fatalf("activity reconciliation lost its fences: %+v", signal)
				}
			}
		})
	}
}

type fakeRuntime struct {
	output string
	err    error
	calls  int
}

func (f *fakeRuntime) GetOutput(context.Context, ports.RuntimeHandle, int) (string, error) {
	f.calls++
	return f.output, f.err
}

type fakeAgents map[domain.AgentHarness]ports.Agent

func (f fakeAgents) Agent(harness domain.AgentHarness) (ports.Agent, bool) {
	agent, ok := f[harness]
	return agent, ok
}

func activeSession(now time.Time, harness domain.AgentHarness) domain.SessionRecord {
	return domain.SessionRecord{
		ID:        "ao-1",
		Harness:   harness,
		Activity:  domain.Activity{State: domain.ActivityActive, LastActivityAt: now.Add(-3 * time.Minute)},
		UpdatedAt: now.Add(-3 * time.Minute),
		Metadata: domain.SessionMetadata{
			RuntimeHandleID: "ao-1",
			RuntimeLaunchID: "launch-1",
		},
	}
}

func testLogger() *slog.Logger {
	return slog.New(slog.NewTextHandler(io.Discard, nil))
}

func TestPollReconcilesStaleCodexAtComposer(t *testing.T) {
	now := time.Unix(500, 0).UTC()
	session := activeSession(now, domain.HarnessCodex)
	sink := &fakeSink{}
	runtime := &fakeRuntime{output: "› Write tests for @filename\n\ngpt-5.6-sol low · ~/project\n"}
	observer := New(
		fakeSessions{rows: []domain.SessionRecord{session}},
		sink,
		runtime,
		fakeAgents{domain.HarnessCodex: codex.New()},
		Config{Clock: func() time.Time { return now }, Logger: testLogger()},
	)

	if err := observer.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(sink.signals) != 1 {
		t.Fatalf("signals = %d, want 1", len(sink.signals))
	}
	signal := sink.signals[0]
	if sink.id != session.ID || signal.State != domain.ActivityIdle || signal.Event != "terminal-idle" {
		t.Fatalf("unexpected reconciliation: id=%q signal=%+v", sink.id, signal)
	}
	if signal.ExpectedRevision == nil || *signal.ExpectedRevision != session.Revision || signal.LaunchID != "launch-1" {
		t.Fatalf("reconciliation fence = %+v, want revision=%d launch=launch-1", signal, session.Revision)
	}
}

func TestPollKeepsGenuineLongCodexTurnActive(t *testing.T) {
	now := time.Unix(500, 0).UTC()
	sink := &fakeSink{}
	runtime := &fakeRuntime{output: "• Working (3m 10s • esc to interrupt)\n› Add tests\n\ngpt-5.6-sol low · ~/project\n"}
	observer := New(
		fakeSessions{rows: []domain.SessionRecord{activeSession(now, domain.HarnessCodex)}},
		sink,
		runtime,
		fakeAgents{domain.HarnessCodex: codex.New()},
		Config{Clock: func() time.Time { return now }, Logger: testLogger()},
	)

	if err := observer.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(sink.signals) != 0 {
		t.Fatalf("long active turn emitted reconciliation: %+v", sink.signals)
	}
}

func TestPollContinuouslyReconcilesMuse(t *testing.T) {
	now := time.Unix(500, 0).UTC()
	tests := []struct {
		name    string
		current domain.ActivityState
		output  string
		want    domain.ActivityState
		event   string
	}{
		{"fresh active to waiting", domain.ActivityActive, "◆ Request user input AO Muse Fix  1m 02s)\n", domain.ActivityWaitingInput, "terminal-waiting-input"},
		{"waiting to active", domain.ActivityWaitingInput, "◇ Finishing up (25s · esc to interrupt)\n", domain.ActivityActive, "terminal-active"},
		{"idle to waiting", domain.ActivityIdle, "Enter to select · ↑/↓ to move · Tab for an optional note · Esc to interrupt\n", domain.ActivityWaitingInput, "terminal-waiting-input"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			session := activeSession(now, domain.HarnessMuse)
			session.Activity = domain.Activity{State: tt.current, LastActivityAt: now.Add(-time.Second)}
			session.UpdatedAt = now.Add(-time.Second)
			sink := &fakeSink{}
			observer := New(
				fakeSessions{rows: []domain.SessionRecord{session}},
				sink,
				&fakeRuntime{output: tt.output},
				fakeAgents{domain.HarnessMuse: muse.New()},
				Config{Clock: func() time.Time { return now }, Logger: testLogger()},
			)

			if err := observer.Poll(context.Background()); err != nil {
				t.Fatal(err)
			}
			if len(sink.signals) != 1 || sink.signals[0].State != tt.want || sink.signals[0].Event != tt.event {
				t.Fatalf("unexpected reconciliation: %+v", sink.signals)
			}
		})
	}
}

func TestPollPreservesHookBlockedContinuousDetectors(t *testing.T) {
	for _, tt := range []struct {
		harness domain.AgentHarness
		agent   ports.Agent
	}{
		{domain.HarnessAider, aider.New()},
		{domain.HarnessCline, cline.New()},
		{domain.HarnessContinue, continueagent.New()},
		{domain.HarnessKiro, kiro.New()},
		{domain.HarnessMuse, muse.New()},
		{domain.HarnessFake, unrenderedWaitingAgent{}},
	} {
		t.Run(string(tt.harness), func(t *testing.T) {
			now := time.Unix(500, 0).UTC()
			session := activeSession(now, tt.harness)
			session.Activity.State = domain.ActivityBlocked
			sink := &fakeSink{}
			runtime := &fakeRuntime{output: "◇ Finishing up (25s · esc to interrupt)\n"}
			observer := New(fakeSessions{rows: []domain.SessionRecord{session}}, sink, runtime, fakeAgents{tt.harness: tt.agent}, Config{Clock: func() time.Time { return now }, Logger: testLogger()})
			if err := observer.Poll(t.Context()); err != nil {
				t.Fatal(err)
			}
			if runtime.calls != 0 || len(sink.signals) != 0 {
				t.Fatalf("hook-owned block was sampled or reconciled: output calls=%d signals=%+v", runtime.calls, sink.signals)
			}
		})
	}
}

func TestPollReconcilesWaitingCrushAfterUserResponds(t *testing.T) {
	for _, tt := range []struct {
		name   string
		output string
		want   domain.ActivityState
	}{
		{name: "resumed active", output: "> Working!\n", want: domain.ActivityActive},
		{name: "resumed idle", output: "> Ready?\n", want: domain.ActivityIdle},
	} {
		t.Run(tt.name, func(t *testing.T) {
			now := time.Unix(500, 0).UTC()
			session := activeSession(now, domain.HarnessCrush)
			session.Activity = domain.Activity{State: domain.ActivityWaitingInput, LastActivityAt: now.Add(-time.Second)}
			session.UpdatedAt = now.Add(-time.Second)
			sink := &fakeSink{}
			observer := New(
				fakeSessions{rows: []domain.SessionRecord{session}},
				sink,
				&fakeRuntime{output: tt.output},
				fakeAgents{domain.HarnessCrush: crush.New()},
				Config{Clock: func() time.Time { return now }, Logger: testLogger()},
			)

			if err := observer.Poll(context.Background()); err != nil {
				t.Fatal(err)
			}
			if len(sink.signals) != 1 || sink.signals[0].State != tt.want {
				t.Fatalf("unexpected reconciliation: %+v", sink.signals)
			}
		})
	}
}

// Real codex-cli 0.146.0 frames (openai/codex tag rust-v0.146.0 TUI snapshots
// image_generation_begin_restores_working_status and
// status_widget_and_approval_modal), trailing padding trimmed.
const (
	codexRunningFrame = "\n• Working (0s • esc to interrupt)\n\n\n" +
		"› Ask Codex to do anything\n\n  gpt-5.6-sol default · /tmp/project\n"
	codexExecApprovalFrame = "\n\n  Would you like to run the following command?\n\n" +
		"  Reason: this is a test reason such as one that would be produced by the model\n\n" +
		"  $ echo 'hello world'\n\n" +
		"› 1. Yes, proceed (y)\n" +
		"  2. Yes, and don't ask again for commands that start with `echo 'hello world'` (p)\n" +
		"  3. No, and tell Codex what to do differently (esc)\n\n" +
		"  Press enter to confirm or esc to cancel\n"
	codexComposerFrame = "\n› Ask Codex to do anything\n\n  gpt-5.6-sol default · /tmp/project\n"
)

// Issue #5876: Codex's PermissionRequest hook records waiting_input and no hook
// clears it mid-turn. Once the approval is resolved the pane shows the turn
// running again, and the observer must recover — while a live picker must keep
// the session waiting.
func TestPollReconcilesWaitingCodexOnceTurnResumes(t *testing.T) {
	for _, tt := range []struct {
		name   string
		output string
		want   domain.ActivityState
		signal bool
	}{
		{name: "approved turn running", output: codexRunningFrame, want: domain.ActivityActive, signal: true},
		{name: "turn finished at composer", output: codexComposerFrame, want: domain.ActivityIdle, signal: true},
		{name: "approval still pending", output: codexExecApprovalFrame},
		{name: "stale working line above live picker", output: "• Working (6m 13s • esc to interrupt)\n" + codexExecApprovalFrame},
		{name: "unrecognized frame", output: "Reading the diff before the next step…\n"},
		{name: "styled picker without its hint row", output: strings.Replace(strings.Replace(codexExecApprovalFrame, "› 1.", "\x1b[1m›\x1b[0m 1.", 1), "Press enter to confirm or esc to cancel", "", 1)},
	} {
		t.Run(tt.name, func(t *testing.T) {
			now := time.Unix(500, 0).UTC()
			session := activeSession(now, domain.HarnessCodex)
			session.Activity = domain.Activity{State: domain.ActivityWaitingInput, LastActivityAt: now.Add(-time.Second)}
			session.UpdatedAt = now.Add(-time.Second)
			sink := &fakeSink{}
			runtime := &fakeRuntime{output: tt.output}
			observer := New(
				fakeSessions{rows: []domain.SessionRecord{session}},
				sink,
				runtime,
				fakeAgents{domain.HarnessCodex: codex.New()},
				Config{Clock: func() time.Time { return now }, Logger: testLogger()},
			)

			if err := observer.Poll(context.Background()); err != nil {
				t.Fatal(err)
			}
			if runtime.calls != 1 {
				t.Fatalf("waiting codex session was not sampled: output calls=%d", runtime.calls)
			}
			if !tt.signal {
				if len(sink.signals) != 0 {
					t.Fatalf("live approval picker left waiting_input: %+v", sink.signals)
				}
				return
			}
			if len(sink.signals) != 1 || sink.signals[0].State != tt.want {
				t.Fatalf("signals = %+v, want one %q", sink.signals, tt.want)
			}
			if got := sink.signals[0].ExpectedRevision; got == nil || *got != session.Revision {
				t.Fatalf("reconciliation not fenced on revision: %+v", sink.signals[0])
			}
		})
	}
}

// On ConPTY the raw output is the PTY ring and the styled output is the
// rendered viewport. A redraw can leave the ring still showing the approval
// picker while the screen shows the resumed working line; reconciliation must
// read the rendered screen so the turn becomes active.
func TestPollReconcilesWaitingCodexFromRenderedScreen(t *testing.T) {
	now := time.Unix(500, 0).UTC()
	session := activeSession(now, domain.HarnessCodex)
	session.Activity = domain.Activity{State: domain.ActivityWaitingInput, LastActivityAt: now.Add(-time.Second)}
	session.UpdatedAt = now.Add(-time.Second)
	sink := &fakeSink{}
	runtime := &styledRuntime{fakeRuntime: fakeRuntime{output: codexExecApprovalFrame}, surface: codexRunningFrame}
	observer := New(
		fakeSessions{rows: []domain.SessionRecord{session}},
		sink, runtime, fakeAgents{domain.HarnessCodex: codex.New()},
		Config{Clock: func() time.Time { return now }, Logger: testLogger()},
	)
	if err := observer.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if runtime.calls != 0 || runtime.surfaceCalls != 1 {
		t.Fatalf("raw calls=%d surface calls=%d", runtime.calls, runtime.surfaceCalls)
	}
	if len(sink.signals) != 1 || sink.signals[0].State != domain.ActivityActive {
		t.Fatalf("signals = %+v, want one active", sink.signals)
	}
}

// panickingCodex parses panes like codex but panics while doing it.
type panickingCodex struct{ *codex.Plugin }

func (panickingCodex) DetectTerminalActivity(string) (domain.ActivityState, bool) {
	panic("malformed pane")
}

func TestPollSurvivesAPanicWhileReconcilingOneSession(t *testing.T) {
	now := time.Unix(500, 0).UTC()
	waiting := domain.Activity{State: domain.ActivityWaitingInput, LastActivityAt: now.Add(-time.Second)}
	broken := activeSession(now, domain.HarnessClaudeCode)
	broken.Activity = waiting
	healthy := activeSession(now, domain.HarnessCodex)
	healthy.ID = "ao-2"
	healthy.Activity = waiting
	sink := &fakeSink{}
	observer := New(
		fakeSessions{rows: []domain.SessionRecord{broken, healthy}},
		sink,
		&fakeRuntime{output: codexRunningFrame},
		fakeAgents{domain.HarnessClaudeCode: panickingCodex{codex.New()}, domain.HarnessCodex: codex.New()},
		Config{Clock: func() time.Time { return now }, Logger: testLogger()},
	)

	if err := observer.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(sink.signals) != 1 || sink.signals[0].State != domain.ActivityActive {
		t.Fatalf("healthy session not reconciled after a panic in another: %+v", sink.signals)
	}
}

func TestPollPreservesClaudeWaitingInputWithoutContinuousCapability(t *testing.T) {
	now := time.Unix(500, 0).UTC()
	session := activeSession(now, domain.HarnessClaudeCode)
	session.Activity = domain.Activity{State: domain.ActivityWaitingInput, LastActivityAt: now.Add(-time.Second)}
	session.UpdatedAt = now.Add(-time.Second)
	sink := &fakeSink{}
	runtime := &fakeRuntime{output: claudeStuckActiveScreen}
	observer := New(
		fakeSessions{rows: []domain.SessionRecord{session}},
		sink,
		runtime,
		fakeAgents{domain.HarnessClaudeCode: claudecode.New()},
		Config{Clock: func() time.Time { return now }, Logger: testLogger()},
	)

	if err := observer.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if runtime.calls != 0 || len(sink.signals) != 0 {
		t.Fatalf("sticky Claude waiting state was sampled: output calls=%d signals=%+v", runtime.calls, sink.signals)
	}
}

func TestPollLeavesOtherHarnessesUntouched(t *testing.T) {
	now := time.Unix(500, 0).UTC()
	sink := &fakeSink{}
	runtime := &fakeRuntime{output: "› prompt\nmodel · ~/project\n"}
	observer := New(
		fakeSessions{rows: []domain.SessionRecord{activeSession(now, domain.HarnessDroid)}},
		sink,
		runtime,
		fakeAgents{domain.HarnessDroid: droid.New()},
		Config{Clock: func() time.Time { return now }, Logger: testLogger()},
	)

	if err := observer.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if runtime.calls != 0 || len(sink.signals) != 0 {
		t.Fatalf("unaffected harness: output calls=%d signals=%+v", runtime.calls, sink.signals)
	}
}

// claudeStuckActiveScreen is the rendered Claude Code surface after a turn
// aborted without its Stop hook (expired login): idle composer holding an
// unsent draft, provider footer below, no active chrome. This is the screen a
// session stranded in durable "active" actually shows.
const claudeStuckActiveScreen = "⏺ Login expired · Please run /login\n" +
	"\n" +
	"✻ Worked for 0s\n" +
	"\n" +
	"────────────────────────────────────────────────\n" +
	"❯ so btw, the status isn't permanently stuck\n" +
	"────────────────────────────────────────────────\n" +
	"\n" +
	"  ⏵⏵ bypass permissions on (shift+tab to cycle) · PR #4090\n"

func TestPollReconcilesStaleClaudeCodeAfterAbortedTurn(t *testing.T) {
	now := time.Unix(500, 0).UTC()
	session := activeSession(now, domain.HarnessClaudeCode)
	sink := &fakeSink{}
	runtime := &fakeRuntime{output: claudeStuckActiveScreen}
	observer := New(
		fakeSessions{rows: []domain.SessionRecord{session}},
		sink,
		runtime,
		fakeAgents{domain.HarnessClaudeCode: claudecode.New()},
		Config{Clock: func() time.Time { return now }, Logger: testLogger()},
	)

	if err := observer.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(sink.signals) != 1 {
		t.Fatalf("signals = %d, want 1", len(sink.signals))
	}
	signal := sink.signals[0]
	if sink.id != session.ID || signal.State != domain.ActivityWaitingInput || signal.Event != "terminal-waiting-input" {
		t.Fatalf("unexpected reconciliation: id=%q signal=%+v", sink.id, signal)
	}
	if signal.ExpectedRevision == nil || *signal.ExpectedRevision != session.Revision || signal.LaunchID != "launch-1" {
		t.Fatalf("reconciliation fence = %+v, want revision=%d launch=launch-1", signal, session.Revision)
	}
}

func TestPollKeepsGenuineLongClaudeTurnActive(t *testing.T) {
	now := time.Unix(500, 0).UTC()
	sink := &fakeSink{}
	runtime := &fakeRuntime{output: "✻ Computing… (3m 10s · ↓ 114 tokens)\n" +
		"────────────────────────────────────────────────\n" +
		"❯\n" +
		"────────────────────────────────────────────────\n" +
		"⏵⏵ auto mode on (shift+tab to cycle) · esc to interrupt · ← for agents\n"}
	observer := New(
		fakeSessions{rows: []domain.SessionRecord{activeSession(now, domain.HarnessClaudeCode)}},
		sink,
		runtime,
		fakeAgents{domain.HarnessClaudeCode: claudecode.New()},
		Config{Clock: func() time.Time { return now }, Logger: testLogger()},
	)

	if err := observer.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(sink.signals) != 0 {
		t.Fatalf("long active turn emitted reconciliation: %+v", sink.signals)
	}
}

func TestPollSkipsFreshActiveAndOutputFailures(t *testing.T) {
	now := time.Unix(500, 0).UTC()
	fresh := activeSession(now, domain.HarnessCodex)
	fresh.Activity.LastActivityAt = now.Add(-time.Minute)
	runtime := &fakeRuntime{err: errors.New("capture failed")}
	observer := New(
		fakeSessions{rows: []domain.SessionRecord{fresh}},
		&fakeSink{},
		runtime,
		fakeAgents{domain.HarnessCodex: codex.New()},
		Config{Clock: func() time.Time { return now }, Logger: testLogger()},
	)
	if err := observer.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if runtime.calls != 0 {
		t.Fatalf("fresh session output calls = %d, want 0", runtime.calls)
	}

	stale := activeSession(now, domain.HarnessCodex)
	observer.sessions = fakeSessions{rows: []domain.SessionRecord{stale}}
	if err := observer.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
}

func TestPollReturnsSessionListFailure(t *testing.T) {
	want := errors.New("list failed")
	observer := New(fakeSessions{err: want}, &fakeSink{}, &fakeRuntime{}, nil, Config{Logger: testLogger()})
	if err := observer.Poll(context.Background()); !errors.Is(err, want) {
		t.Fatalf("error = %v, want %v", err, want)
	}
}

type renderedRuntime struct {
	fakeRuntime
	rendered    string
	renderedErr error
}

type renderedWaitingAgent struct{ ports.Agent }

type unrenderedWaitingAgent struct{ renderedWaitingAgent }

func (unrenderedWaitingAgent) RequiresRenderedActivity() bool { return false }

func (renderedWaitingAgent) DetectTerminalActivity(string) (domain.ActivityState, bool) {
	return domain.ActivityWaitingInput, true
}
func (renderedWaitingAgent) ContinuouslyDetectTerminalActivity() bool { return true }
func (renderedWaitingAgent) RequiresRenderedActivity() bool           { return true }

func TestRenderedModalResolutionKeepsBoundaryEvent(t *testing.T) {
	now := time.Unix(500, 0).UTC()
	rec := activeSession(now, domain.HarnessHermes)
	rec.Activity.State = domain.ActivityBlocked
	sink := &fakeSink{}
	observer := New(fakeSessions{rows: []domain.SessionRecord{rec}}, sink, &renderedRuntime{}, fakeAgents{domain.HarnessHermes: renderedWaitingAgent{}}, Config{Clock: func() time.Time { return now }, Logger: testLogger()})
	if err := observer.Poll(t.Context()); err != nil {
		t.Fatal(err)
	}
	if len(sink.signals) != 1 || sink.signals[0].Event != "permission-resolved" || sink.signals[0].State != domain.ActivityWaitingInput {
		t.Fatalf("blocked to waiting lost modal boundary: %+v", sink.signals)
	}
}

func (r *renderedRuntime) GetStyledOutput(context.Context, ports.RuntimeHandle, int) (string, error) {
	return r.rendered, r.renderedErr
}
func TestRenderedAdapterNeverUsesOldRingComposer(t *testing.T) {
	now := time.Unix(500, 0).UTC()
	rec := activeSession(now, domain.HarnessHermes)
	sink := &fakeSink{}
	runtime := &renderedRuntime{fakeRuntime: fakeRuntime{output: "❯ \n"}, renderedErr: errors.New("surface unavailable")}
	observer := New(fakeSessions{rows: []domain.SessionRecord{rec}}, sink, runtime, fakeAgents{domain.HarnessHermes: hermes.New()}, Config{Clock: func() time.Time { return now }, Logger: testLogger()})
	if err := observer.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(sink.signals) != 0 || runtime.calls != 0 {
		t.Fatal("fell back to stale output ring")
	}
	runtime.renderedErr = nil
	runtime.rendered = "Confirm: Allow this command?\n[1] Allow once"
	if err := observer.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(sink.signals) != 0 {
		t.Fatalf("quoted modal text emitted activity: %+v", sink.signals)
	}
	runtime.rendered += "\n⚠ ❯"
	if err := observer.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(sink.signals) != 1 || sink.signals[0].State != domain.ActivityBlocked {
		t.Fatalf("signals=%+v", sink.signals)
	}
	rec.Activity.State = domain.ActivityBlocked
	observer.sessions = fakeSessions{rows: []domain.SessionRecord{rec}}
	runtime.rendered = "────────────────────────────────────────\n❯ \n────────────────────────────────────────"
	sink.signals = nil
	if err := observer.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(sink.signals) != 1 || sink.signals[0].State != domain.ActivityIdle || sink.signals[0].Event != "permission-resolved" {
		t.Fatalf("blocked recovery=%+v", sink.signals)
	}
}

type renderedMemcodeRuntime struct {
	*fakeRuntime
	rendered    string
	styledCalls int
}

func (r *renderedMemcodeRuntime) GetStyledOutput(context.Context, ports.RuntimeHandle, int) (string, error) {
	r.styledCalls++
	return r.rendered, r.err
}

func TestMemcodeDecisionObservationBlocksAndResolvesOnlyOnCurrentChrome(t *testing.T) {
	now := time.Unix(500, 0).UTC()
	card := "Do you want to proceed?\n❯ 1. Yes\n→  Ask memcode…   ·   $ = shell\nmemcode · model · ask"
	idle := "○ idle\n→  Ask memcode…   ·   $ = shell\nmemcode · model · ask"
	for _, tc := range []struct {
		name    string
		current domain.ActivityState
		output  string
		want    domain.ActivityState
		event   string
	}{{"approval", domain.ActivityActive, card, domain.ActivityBlocked, "terminal-blocked"}, {"resolved", domain.ActivityBlocked, idle, domain.ActivityIdle, "permission-resolved"}, {"still blocked", domain.ActivityBlocked, card, "", ""}, {"unknown cannot resolve", domain.ActivityBlocked, "loading", "", ""}} {
		t.Run(tc.name, func(t *testing.T) {
			session := activeSession(now, domain.HarnessMemcode)
			session.Activity.State = tc.current
			sink := &fakeSink{}
			observer := New(fakeSessions{rows: []domain.SessionRecord{session}}, sink, &renderedMemcodeRuntime{fakeRuntime: &fakeRuntime{output: "stale raw history"}, rendered: tc.output}, fakeAgents{domain.HarnessMemcode: memcode.New()}, Config{Clock: func() time.Time { return now }, Logger: testLogger()})
			if err := observer.Poll(context.Background()); err != nil {
				t.Fatal(err)
			}
			if tc.want == "" {
				if len(sink.signals) != 0 {
					t.Fatal(sink.signals)
				}
				return
			}
			if len(sink.signals) != 1 || sink.signals[0].State != tc.want || sink.signals[0].Event != tc.event || sink.signals[0].LaunchID != "launch-1" {
				t.Fatal(sink.signals)
			}
		})
	}
}

func TestMemcodeObservationUsesCurrentRenderedScreen(t *testing.T) {
	now := time.Unix(500, 0).UTC()
	session := activeSession(now, domain.HarnessMemcode)
	sink := &fakeSink{}
	rt := &renderedMemcodeRuntime{fakeRuntime: &fakeRuntime{output: "⠋ Thinking… (1s · esc to interrupt)"}, rendered: "○ idle\n→  Ask memcode…   ·   $ = shell\nmemcode · model · ask"}
	observer := New(fakeSessions{rows: []domain.SessionRecord{session}}, sink, rt, fakeAgents{domain.HarnessMemcode: memcode.New()}, Config{Clock: func() time.Time { return now }, Logger: testLogger()})
	if err := observer.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if rt.calls != 0 || rt.styledCalls != 1 || len(sink.signals) != 1 || sink.signals[0].State != domain.ActivityIdle {
		t.Fatal(rt.calls, rt.styledCalls, sink.signals)
	}
	rawSink := &fakeSink{}
	observer = New(fakeSessions{rows: []domain.SessionRecord{session}}, rawSink, &fakeRuntime{output: rt.rendered}, fakeAgents{domain.HarnessMemcode: memcode.New()}, Config{Clock: func() time.Time { return now }, Logger: testLogger()})
	if err := observer.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(rawSink.signals) != 1 || rawSink.signals[0].State != domain.ActivityIdle {
		t.Fatal("raw output fallback did not detect current chrome", rawSink.signals)
	}
}

// copilotApprovalDialog is the bottom of a Copilot CLI approval prompt.
var copilotApprovalDialog = strings.Join([]string{
	"╭──────────────────────────────────────────────────────╮",
	"│ Allow Copilot to run: go test ./...                  │",
	"│ ❯ 1. Yes                                             │",
	"│   2. No, and tell Copilot what to do differently     │",
	"│ ↑/↓ to navigate · enter to select · esc to cancel    │",
	"╰──────────────────────────────────────────────────────╯",
}, "\n")

// copilotBusyFrame is Copilot's composer under its busy footer.
var copilotBusyFrame = strings.Join([]string{
	"────────────────────────────────",
	"❯",
	"────────────────────────────────",
	"◉ Working esc edit prompt",
}, "\n")

func TestPollReadsACopilotApprovalDialogAsBlocked(t *testing.T) {
	now := time.Unix(500, 0).UTC()
	session := activeSession(now, domain.HarnessCopilot)
	sink := &fakeSink{}
	rt := &renderedMemcodeRuntime{fakeRuntime: &fakeRuntime{output: "◉ Working esc edit prompt"}, rendered: copilotApprovalDialog}
	observer := New(fakeSessions{rows: []domain.SessionRecord{session}}, sink, rt, fakeAgents{domain.HarnessCopilot: copilot.New()}, Config{Clock: func() time.Time { return now }, Logger: testLogger()})
	if err := observer.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if rt.calls != 0 || rt.styledCalls != 1 || len(sink.signals) != 1 || sink.signals[0].State != domain.ActivityBlocked {
		t.Fatalf("raw reads=%d styled reads=%d signals=%+v, want one blocked from the rendered screen", rt.calls, rt.styledCalls, sink.signals)
	}
}

// A permissionRequest hook already blocked the session. A frame read while the
// dialog is up must leave that block alone: reported as waiting_input, it would
// become a sticky state the blocked tool's postToolUse cannot clear. The next
// busy frame resolves it.
func TestPollKeepsACopilotHookBlockUntilTheDialogCloses(t *testing.T) {
	now := time.Unix(500, 0).UTC()
	session := activeSession(now, domain.HarnessCopilot)
	session.Activity.State = domain.ActivityBlocked
	sink := &fakeSink{}
	rt := &renderedMemcodeRuntime{fakeRuntime: &fakeRuntime{}, rendered: copilotApprovalDialog}
	observer := New(fakeSessions{rows: []domain.SessionRecord{session}}, sink, rt, fakeAgents{domain.HarnessCopilot: copilot.New()}, Config{Clock: func() time.Time { return now }, Logger: testLogger()})
	if err := observer.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(sink.signals) != 0 {
		t.Fatalf("signals while the dialog is up = %+v, want none", sink.signals)
	}
	rt.rendered = copilotBusyFrame
	if err := observer.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(sink.signals) != 1 || sink.signals[0].State != domain.ActivityActive || sink.signals[0].Event != "permission-resolved" {
		t.Fatalf("signals after the dialog closed = %+v, want one active permission-resolved", sink.signals)
	}
}

// kimiComposer is the bottom of a Kimi Code 2.4 screen: the composer box,
// which stays on screen while a turn runs, and the footer.
const kimiComposer = " ╭──────────────────────────╮\n" +
	" │ >                        │\n" +
	" ╰──────────────────────────╯\n" +
	" kimi-for-coding  ~/project\n" +
	"                 context: 1% (266/128k)\n"

// A Kimi turn whose end hook never reached AO stays active until the
// rendered screen proves Kimi is back at its composer. The raw ring still
// holds the last spinner redraw, so it must not be read.
func TestPollReconcilesStaleKimiFromRenderedScreen(t *testing.T) {
	now := time.Unix(500, 0).UTC()
	session := activeSession(now, domain.HarnessKimi)
	sink := &fakeSink{}
	rt := &renderedMemcodeRuntime{
		fakeRuntime: &fakeRuntime{output: "\x1b[2K\x1b[1G  ⠧ Working… · Tip: @: mention files"},
		rendered: " ❯ fix the importer\n" +
			"   Error: [provider.auth_error] 401 The API Key appears to be invalid or may have expired.\n" + kimiComposer,
	}
	observer := New(fakeSessions{rows: []domain.SessionRecord{session}}, sink, rt,
		fakeAgents{domain.HarnessKimi: kimi.New()}, Config{Clock: func() time.Time { return now }, Logger: testLogger()})
	if err := observer.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if rt.calls != 0 || rt.styledCalls != 1 {
		t.Fatalf("output reads raw=%d styled=%d, want only the rendered screen", rt.calls, rt.styledCalls)
	}
	if len(sink.signals) != 1 || sink.signals[0].State != domain.ActivityIdle || sink.signals[0].Event != "terminal-idle" {
		t.Fatalf("signals = %+v, want one terminal-idle", sink.signals)
	}
}

type fakeRechecks map[domain.SessionID]bool

func (f fakeRechecks) TerminalActivityRecheckDue(id domain.SessionID, _ time.Time) bool { return f[id] }

// A Kimi StopFailure taken for a child's may have been the parent's own. The
// screen settles it before the session goes stale, but only when asked.
func TestPollRechecksFreshKimiActivityOnlyWhenAsked(t *testing.T) {
	now := time.Unix(500, 0).UTC()
	for name, tc := range map[string]struct {
		due         bool
		wantSignals int
	}{
		"asked":     {due: true, wantSignals: 1},
		"not asked": {due: false, wantSignals: 0},
	} {
		t.Run(name, func(t *testing.T) {
			session := activeSession(now, domain.HarnessKimi)
			session.Activity.LastActivityAt = now.Add(-10 * time.Second)
			sink := &fakeSink{}
			rt := &renderedMemcodeRuntime{fakeRuntime: &fakeRuntime{}, rendered: " ● Done.\n" + kimiComposer}
			observer := New(fakeSessions{rows: []domain.SessionRecord{session}}, sink, rt,
				fakeAgents{domain.HarnessKimi: kimi.New()}, Config{
					Clock: func() time.Time { return now }, Logger: testLogger(),
					Rechecks: fakeRechecks{session.ID: tc.due},
				})
			if err := observer.Poll(context.Background()); err != nil {
				t.Fatal(err)
			}
			if len(sink.signals) != tc.wantSignals {
				t.Fatalf("signals = %+v, want %d", sink.signals, tc.wantSignals)
			}
			if tc.wantSignals == 1 && (sink.signals[0].State != domain.ActivityIdle || sink.signals[0].Event != "terminal-idle") {
				t.Fatalf("signal = %+v, want terminal-idle", sink.signals[0])
			}
			if !tc.due && rt.styledCalls != 0 {
				t.Fatalf("read the screen %d times without a recheck", rt.styledCalls)
			}
		})
	}
}

func TestPollKeepsGenuineLongKimiTurnActive(t *testing.T) {
	now := time.Unix(500, 0).UTC()
	for name, activity := range map[string]string{
		"streaming":    "  ⠧ Working… · Tip: ctrl-s to add guidance without waiting for the turn to finish\n",
		"running tool": " ● Running a command · $ go test ./...\n  🌒 · Tip: @: mention files\n",
	} {
		t.Run(name, func(t *testing.T) {
			sink := &fakeSink{}
			rt := &renderedMemcodeRuntime{fakeRuntime: &fakeRuntime{}, rendered: activity + kimiComposer}
			observer := New(fakeSessions{rows: []domain.SessionRecord{activeSession(now, domain.HarnessKimi)}}, sink, rt,
				fakeAgents{domain.HarnessKimi: kimi.New()}, Config{Clock: func() time.Time { return now }, Logger: testLogger()})
			if err := observer.Poll(context.Background()); err != nil {
				t.Fatal(err)
			}
			if len(sink.signals) != 0 {
				t.Fatalf("long active turn emitted reconciliation: %+v", sink.signals)
			}
		})
	}
}

// raw Tail excludes MiniMax's non-newline-terminated footer; the rendered
// snapshot includes it and contains only the current composer.
type styledRuntime struct {
	fakeRuntime
	surface      string
	surfaceErr   error
	surfaceCalls int
}

func (f *styledRuntime) GetStyledOutput(context.Context, ports.RuntimeHandle, int) (string, error) {
	f.surfaceCalls++
	return f.surface, f.surfaceErr
}

func TestPollRetainsClaudeAndCodexReconciliationOnOlderHosts(t *testing.T) {
	for _, tc := range []struct {
		harness domain.AgentHarness
		agent   ports.Agent
		output  string
		want    domain.ActivityState
		// Codex asks for the rendered screen first and falls back to raw
		// output when the host reports it unavailable.
		surfaceCalls int
	}{
		{domain.HarnessClaudeCode, claudecode.New(), claudeStuckActiveScreen, domain.ActivityWaitingInput, 0},
		{domain.HarnessCodex, codex.New(), "› Write tests for @filename\n\ngpt-5.6-sol low · ~/project\n", domain.ActivityIdle, 1},
	} {
		t.Run(string(tc.harness), func(t *testing.T) {
			now := time.Unix(500, 0).UTC()
			sink := &fakeSink{}
			runtime := &styledRuntime{
				fakeRuntime: fakeRuntime{output: tc.output},
				surfaceErr:  ports.ErrStyledTerminalOutputUnavailable,
			}
			observer := New(
				fakeSessions{rows: []domain.SessionRecord{activeSession(now, tc.harness)}},
				sink, runtime, fakeAgents{tc.harness: tc.agent},
				Config{Clock: func() time.Time { return now }, Logger: testLogger()},
			)
			if err := observer.Poll(context.Background()); err != nil {
				t.Fatal(err)
			}
			if len(sink.signals) != 1 || sink.signals[0].State != tc.want {
				t.Fatalf("reconciliation = %+v, want %s", sink.signals, tc.want)
			}
			if runtime.calls != 1 || runtime.surfaceCalls != tc.surfaceCalls {
				t.Fatalf("raw calls=%d surface calls=%d", runtime.calls, runtime.surfaceCalls)
			}
		})
	}
}

func TestPollUsesCurrentMiniMaxSurface(t *testing.T) {
	const draft = "Stopped · message restored to the Composer.\n───\n› cancelled request\n───\n"
	const footer = "workspace │ Auto │ ✦ glm-5.3-flash"
	for _, tt := range []struct {
		name, raw, surface string
		err                error
		want               domain.ActivityState
	}{
		{name: "non-newline footer", raw: draft, surface: draft + footer, want: domain.ActivityIdle},
		{name: "current active beats raw stopped", raw: draft + footer, surface: "Loading · Esc stop\n───\n› draft\n───\n" + footer},
		{name: "unknown surface does not use old raw", raw: draft + footer, surface: "unknown screen"},
		{name: "capture error does not use old raw", raw: draft + footer, err: errors.New("capture failed")},
		{name: "old host does not use old raw", raw: draft + footer, err: ports.ErrStyledTerminalOutputUnavailable},
	} {
		t.Run(tt.name, func(t *testing.T) {
			now := time.Unix(500, 0).UTC()
			session := activeSession(now, domain.HarnessMiniMaxCode)
			session.Activity.LastActivityAt = now.Add(-time.Second)
			sink := &fakeSink{}
			runtime := &styledRuntime{fakeRuntime: fakeRuntime{output: tt.raw}, surface: tt.surface, surfaceErr: tt.err}
			observer := New(fakeSessions{rows: []domain.SessionRecord{session}}, sink, runtime, fakeAgents{domain.HarnessMiniMaxCode: minimaxcode.New()}, Config{Clock: func() time.Time { return now }, Logger: testLogger()})
			if err := observer.Poll(context.Background()); err != nil {
				t.Fatal(err)
			}
			if tt.want == "" {
				if len(sink.signals) != 0 {
					t.Fatalf("unproven surface changed activity: %+v", sink.signals)
				}
			} else if len(sink.signals) != 1 || sink.signals[0].State != tt.want {
				t.Fatalf("signals=%+v want %s", sink.signals, tt.want)
			}
			if runtime.calls != 0 || runtime.surfaceCalls != 1 {
				t.Fatalf("raw calls=%d surface calls=%d", runtime.calls, runtime.surfaceCalls)
			}
		})
	}
}

// The daemon starts the observer before the session manager exists. Polling
// waits for StartAfter, which the daemon closes only after installing the
// session environment: a state change read earlier would resolve its native
// identity without it, and a steady session is not looked up again.
func TestStartWaitsForTheSessionEnvironment(t *testing.T) {
	now := time.Unix(500, 0).UTC()
	session := activeSession(now, domain.HarnessCodewhale)
	agent := &pollingResolverAgent{state: domain.ActivityIdle, resolvedID: "native-id"}
	applied := make(chan struct{}, 1)
	sink := &fakeSink{applied: func() {
		select {
		case applied <- struct{}{}:
		default:
		}
	}}
	start := make(chan struct{})
	observer := New(fakeSessions{rows: []domain.SessionRecord{session}}, sink, &fakeRuntime{}, fakeAgents{session.Harness: agent},
		Config{DataDir: t.TempDir(), Tick: time.Hour, Clock: func() time.Time { return now }, Logger: testLogger(), StartAfter: start})
	ctx, cancel := context.WithCancel(t.Context())
	done := observer.Start(ctx)
	defer func() { cancel(); <-done }()

	select {
	case <-applied:
		t.Fatal("the observer polled before it was started")
	case <-time.After(50 * time.Millisecond):
	}
	observer.SetSessionEnv(func(context.Context, domain.SessionRecord) (map[string]string, error) {
		return map[string]string{"STAKPAK_API_KEY": "project-only"}, nil
	})
	close(start)
	select {
	case <-applied:
	case <-time.After(5 * time.Second):
		t.Fatal("the observer never polled after it was started")
	}
	if got := agent.lastResolve.Env["STAKPAK_API_KEY"]; got != "project-only" {
		t.Fatalf("first lookup environment STAKPAK_API_KEY = %q, want the session's", got)
	}
}

func TestStartWithoutStartAfterPollsAtOnce(t *testing.T) {
	now := time.Unix(500, 0).UTC()
	session := activeSession(now, domain.HarnessCodewhale)
	agent := &pollingResolverAgent{state: domain.ActivityIdle, resolvedID: "native-id"}
	applied := make(chan struct{}, 1)
	sink := &fakeSink{applied: func() {
		select {
		case applied <- struct{}{}:
		default:
		}
	}}
	observer := New(fakeSessions{rows: []domain.SessionRecord{session}}, sink, &fakeRuntime{}, fakeAgents{session.Harness: agent},
		Config{DataDir: t.TempDir(), Tick: time.Hour, Clock: func() time.Time { return now }, Logger: testLogger()})
	ctx, cancel := context.WithCancel(t.Context())
	done := observer.Start(ctx)
	defer func() { cancel(); <-done }()
	select {
	case <-applied:
	case <-time.After(5 * time.Second):
		t.Fatal("an observer without StartAfter never polled")
	}
}
