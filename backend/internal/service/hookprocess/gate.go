// Package hookprocess keeps activity hooks from Claude Code processes other
// than a terminal session's own from changing that session.
package hookprocess

import (
	"cmp"
	"context"
	"log/slog"
	"os"
	"sync"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/procmem"
)

// ContinuationFollower resolves a transcript's active continued-in chain to
// the target native session ID.
type ContinuationFollower func(transcriptPath string) (targetSessionID string, ok bool, err error)

// Option configures optional Gate behavior.
type Option func(*Gate)

// WithContinuationFollower wires transcript-based continued-in handoff lookup.
func WithContinuationFollower(fn ContinuationFollower) Option {
	return func(g *Gate) { g.followContinuation = fn }
}

// Applier applies an activity signal: the lifecycle manager.
type Applier interface {
	ApplyActivitySignal(ctx context.Context, id domain.SessionID, s ports.ActivitySignal) error
}

// SessionReader reads the session a hook names.
type SessionReader interface {
	GetSession(ctx context.Context, id domain.SessionID) (domain.SessionRecord, bool, error)
}

// maxRejected bounds the remembered foreign processes, and rejectedFor how
// long one is remembered before its next hook is placed again (the terminal's
// process may have exited since).
const (
	maxRejected = 1024
	rejectedFor = 30 * time.Second
)

// Gate passes a terminal Claude Code session's activity hooks to the
// lifecycle only when they come from the session's own Claude process (or a
// successor process explicitly named by a transcript "continued-in" handoff).
//
// Every Claude process started in the session's worktree or under its
// terminal inherits AO_SESSION_ID and the runtime launch id, and runs AO's
// workspace hooks: an interactive claude the agent starts from a tool, a warm
// --bg-spare, or one started from another pane of the session. Their hooks
// would replace the session's activity, conversation and transcript path with
// their own. (A headless `claude -p` is already told apart by its entrypoint;
// see lifecycle's nonInteractiveNativeEntrypoint.) Claude puts the pid of the
// process running a hook in CLAUDE_PID, and the hook client forwards it.
//
// The terminal's process is the first Claude process under the session's
// runtime whose hook arrives, re-pinned to an ancestor Claude process when
// one reports (a daemon restart can first hear from a nested one), to a
// transcript-verified continued-in successor, or to a new process once the
// pinned one (and any live root terminal process) has exited. While it runs,
// hooks from any other process are dropped. A hook the gate cannot place (no
// process table, no runtime roots, a process outside them with nothing pinned)
// passes, as before the gate.
type Gate struct {
	next     Applier
	sessions SessionReader
	runtime  ports.RuntimeProcessRootInspector
	snapshot func(context.Context) (*procmem.Table, error)
	log      *slog.Logger

	mu                 sync.Mutex
	terminals          map[domain.SessionID]terminalProcess
	rejected           map[processKey]time.Time
	continuationCache  map[string]cachedContinuation
	now                func() time.Time
	followContinuation ContinuationFollower
}

type terminalProcess struct {
	launchID            string
	pid                 int
	rootTerminalPID     int
	nativeSessionID     string
	supersededNativeIDs map[string]string
}

func (p terminalProcess) isSuperseded(nativeID string) bool {
	if nativeID == "" {
		return false
	}
	_, ok := p.supersededNativeIDs[nativeID]
	return ok
}

func cloneSuperseded(src map[string]string) map[string]string {
	if len(src) == 0 {
		return nil
	}
	dst := make(map[string]string, len(src))
	for id, path := range src {
		dst[id] = path
	}
	return dst
}

type cachedContinuation struct {
	size    int64
	modTime time.Time
	target  string
	found   bool
}

type processKey struct {
	session  domain.SessionID
	launchID string
	pid      int
}

// New wraps next. A nil snapshot reads the process table with ps.
func New(next Applier, sessions SessionReader, runtime ports.RuntimeProcessRootInspector,
	snapshot func(context.Context) (*procmem.Table, error), log *slog.Logger, opts ...Option,
) *Gate {
	if snapshot == nil {
		snapshot = func(ctx context.Context) (*procmem.Table, error) { return procmem.Snapshot(ctx, nil) }
	}
	if log == nil {
		log = slog.Default()
	}
	g := &Gate{
		next: next, sessions: sessions, runtime: runtime, snapshot: snapshot, log: log,
		terminals:         make(map[domain.SessionID]terminalProcess),
		rejected:          make(map[processKey]time.Time),
		continuationCache: make(map[string]cachedContinuation),
		now:               time.Now,
	}
	for _, opt := range opts {
		if opt != nil {
			opt(g)
		}
	}
	return g
}

// ApplyActivitySignal drops a Claude hook from a process other than the
// session's terminal process and applies everything else.
func (g *Gate) ApplyActivitySignal(ctx context.Context, id domain.SessionID, s ports.ActivitySignal) error {
	if s.ProcessID <= 1 || s.ControllerGeneration != "" || g.sessions == nil || g.runtime == nil {
		return g.next.ApplyActivitySignal(ctx, id, s)
	}
	rec, ok, err := g.sessions.GetSession(ctx, id)
	if err != nil || !ok || rec.Harness != domain.HarnessClaudeCode ||
		domain.NormalizeSessionMode(rec.Mode) != domain.SessionModeTUI ||
		rec.Metadata.RuntimeHandleID == "" || s.LaunchID != rec.Metadata.RuntimeLaunchID {
		// The lifecycle reports a missing session and fences other launches.
		return g.next.ApplyActivitySignal(ctx, id, s)
	}
	if !g.fromTerminal(ctx, rec, s) {
		g.log.Debug("hook process gate: dropped a hook from another Claude process in the session",
			"session", id, "pid", s.ProcessID, "event", s.Event)
		return nil
	}
	return g.next.ApplyActivitySignal(ctx, id, s)
}

func (g *Gate) fromTerminal(ctx context.Context, rec domain.SessionRecord, s ports.ActivitySignal) bool {
	pid := s.ProcessID
	launchID := rec.Metadata.RuntimeLaunchID
	key := processKey{session: rec.ID, launchID: launchID, pid: pid}
	g.mu.Lock()
	terminal, pinned := g.terminals[rec.ID]
	pinned = pinned && terminal.launchID == launchID
	rejectedAt, rejected := g.rejected[key]
	rejected = rejected && g.now().Sub(rejectedAt) < rejectedFor
	g.mu.Unlock()
	if pinned && terminal.pid == pid {
		if s.AgentSessionID != "" && terminal.nativeSessionID != s.AgentSessionID {
			g.mu.Lock()
			if cur, ok := g.terminals[rec.ID]; ok && cur.launchID == launchID && cur.pid == pid {
				cur.nativeSessionID = s.AgentSessionID
				g.terminals[rec.ID] = cur
			}
			g.mu.Unlock()
		}
		return true
	}
	// If the tracked transcript wrote a "continued-in" record naming this
	// hook's exact native session id, re-pin to the successor process. Checking
	// before the rejection cache also recovers immediately if the child's first
	// hook arrived just before continued-in flushed to disk, while unrelated
	// processes (nested claude, warm --bg-spare) stay rejected.
	if fromNativeID, ok := g.continuedInHandoff(rec, terminal, pinned, s); ok {
		g.mu.Lock()
		cur, curOK := g.terminals[rec.ID]
		curPinned := curOK && cur.launchID == launchID
		if curPinned && cur.pid == pid {
			if cur.nativeSessionID != s.AgentSessionID {
				cur.nativeSessionID = s.AgentSessionID
				g.terminals[rec.ID] = cur
			}
			g.mu.Unlock()
			return true
		}
		if curPinned && (cur.isSuperseded(s.AgentSessionID) ||
			((cur.pid != terminal.pid || cur.nativeSessionID != terminal.nativeSessionID) &&
				cur.nativeSessionID != fromNativeID)) {
			g.mu.Unlock()
			return false
		}
		rootPID := cmp.Or(terminal.rootTerminalPID, terminal.pid)
		var prevSuperseded map[string]string
		if curPinned {
			rootPID = cmp.Or(cur.rootTerminalPID, rootPID)
			prevSuperseded = cur.supersededNativeIDs
		}
		superseded := cloneSuperseded(prevSuperseded)
		if superseded == nil {
			superseded = make(map[string]string)
		}
		if fromNativeID != "" {
			superseded[fromNativeID] = cmp.Or(rec.Metadata.NativeTranscriptPath, superseded[fromNativeID])
		}
		if terminal.nativeSessionID != "" && terminal.nativeSessionID != fromNativeID {
			if _, exists := superseded[terminal.nativeSessionID]; !exists {
				superseded[terminal.nativeSessionID] = ""
			}
		}
		delete(superseded, s.AgentSessionID)
		if len(superseded) == 0 {
			superseded = nil
		}
		g.pin(rec.ID, terminalProcess{
			launchID:            launchID,
			pid:                 pid,
			rootTerminalPID:     rootPID,
			nativeSessionID:     s.AgentSessionID,
			supersededNativeIDs: superseded,
		})
		g.mu.Unlock()
		g.log.Info("hook process gate: followed Claude continued-in handoff",
			"session", rec.ID, "from_pid", terminal.pid, "to_pid", pid,
			"from_native", fromNativeID, "to_native", s.AgentSessionID)
		return true
	}
	if rejected {
		if !pinned || pid != terminal.rootTerminalPID || !terminal.isSuperseded(s.AgentSessionID) ||
			!g.supersededParentResumed(terminal.supersededNativeIDs[s.AgentSessionID]) {
			return false
		}
	}
	table, err := g.snapshot(ctx)
	if err != nil {
		return true
	}
	roots, err := g.runtime.ProcessRootPIDs(ctx, ports.RuntimeHandle{ID: rec.Metadata.RuntimeHandleID})
	if err != nil || len(roots) == 0 {
		return true
	}
	parents := make(map[int]int)
	for _, process := range table.All() {
		parents[process.PID] = process.PPID
	}
	if _, running := parents[pid]; !running {
		// Gone before the hook arrived: nothing to compare.
		return !pinned
	}
	terminalRunning := pinned
	if pinned {
		_, terminalRunning = parents[terminal.pid]
	}
	rootRunning := false
	if pinned && terminal.rootTerminalPID > 0 && terminal.rootTerminalPID != terminal.pid {
		_, rootRunning = parents[terminal.rootTerminalPID]
	}
	rootResumed := false
	if !terminalRunning && rootRunning && pid == terminal.rootTerminalPID && terminal.isSuperseded(s.AgentSessionID) {
		rootResumed = g.supersededParentResumed(terminal.supersededNativeIDs[s.AgentSessionID])
	}
	underRoots := descends(parents, pid, roots...)

	g.mu.Lock()
	defer g.mu.Unlock()
	switch {
	case terminalRunning && descends(parents, pid, terminal.pid):
		// A Claude process the terminal's agent started.
	case terminalRunning && underRoots && descends(parents, terminal.pid, pid):
		// After a continued-in handoff (including A -> B -> C), stale hooks from
		// any superseded ancestor must not steal the pin while the successor runs.
		if len(terminal.supersededNativeIDs) > 0 &&
			(s.AgentSessionID == "" || terminal.isSuperseded(s.AgentSessionID)) {
			break
		}
		g.pin(rec.ID, terminalProcess{
			launchID:            launchID,
			pid:                 pid,
			rootTerminalPID:     pid,
			nativeSessionID:     cmp.Or(s.AgentSessionID, rec.Metadata.AgentSessionID),
			supersededNativeIDs: cloneSuperseded(terminal.supersededNativeIDs),
		})
		return true
	case terminalRunning:
		// Another Claude process in the session's panes or worktree.
	case !terminalRunning && rootRunning:
		// The handed-off successor exited while the original terminal Claude
		// process is still alive: keep warm --bg-spare / unrelated descendants
		// blocked and accept only the root terminal process resuming.
		if pid == terminal.rootTerminalPID &&
			(s.AgentSessionID == "" || !terminal.isSuperseded(s.AgentSessionID) || rootResumed) {
			if cur, curOK := g.terminals[rec.ID]; curOK && cur.launchID == launchID &&
				(cur.pid != terminal.pid || cur.nativeSessionID != terminal.nativeSessionID) {
				break
			}
			superseded := cloneSuperseded(terminal.supersededNativeIDs)
			delete(superseded, s.AgentSessionID)
			g.pin(rec.ID, terminalProcess{
				launchID:            launchID,
				pid:                 pid,
				rootTerminalPID:     pid,
				nativeSessionID:     cmp.Or(s.AgentSessionID, rec.Metadata.AgentSessionID),
				supersededNativeIDs: superseded,
			})
			return true
		}
	case underRoots:
		g.pin(rec.ID, terminalProcess{
			launchID:        launchID,
			pid:             pid,
			rootTerminalPID: pid,
			nativeSessionID: cmp.Or(s.AgentSessionID, rec.Metadata.AgentSessionID),
		})
		return true
	default:
		// Nothing to place it against: apply, as before the gate.
		return true
	}
	if len(g.rejected) >= maxRejected {
		g.rejected = make(map[processKey]time.Time)
	}
	g.rejected[key] = g.now()
	return false
}

// supersededParentResumed reports whether a superseded native session's
// recorded transcript exists on disk and a successful read confirms it no
// longer has an active continued-in handoff (newer main-conversation activity
// was written).
func (g *Gate) supersededParentResumed(prevPath string) bool {
	if g.followContinuation == nil || prevPath == "" {
		return false
	}
	info, err := os.Stat(prevPath)
	if err != nil || !info.Mode().IsRegular() {
		return false
	}
	_, activeHandoff, err := g.cachedContinuationTarget(prevPath)
	return err == nil && !activeHandoff
}

// continuedInHandoff reports whether the session's tracked transcript wrote a
// "continued-in" chain pointing to s.AgentSessionID.
func (g *Gate) continuedInHandoff(rec domain.SessionRecord, terminal terminalProcess, pinned bool, s ports.ActivitySignal) (string, bool) {
	if !pinned || s.AgentSessionID == "" || g.followContinuation == nil ||
		rec.Metadata.NativeTranscriptPath == "" || s.AgentSessionID == rec.Metadata.AgentSessionID {
		return "", false
	}
	if target, ok, err := g.cachedContinuationTarget(rec.Metadata.NativeTranscriptPath); err == nil && ok && target == s.AgentSessionID {
		return cmp.Or(rec.Metadata.AgentSessionID, terminal.nativeSessionID), true
	}
	return "", false
}

func (g *Gate) cachedContinuationTarget(path string) (string, bool, error) {
	info, err := os.Stat(path)
	if err != nil {
		return "", false, err
	}
	if !info.Mode().IsRegular() {
		return "", false, nil
	}
	g.mu.Lock()
	cached, hit := g.continuationCache[path]
	g.mu.Unlock()
	if hit && !cached.found && cached.size == info.Size() && cached.modTime.Equal(info.ModTime()) {
		return "", false, nil
	}
	target, ok, err := g.followContinuation(path)
	if err != nil {
		return "", false, err
	}
	entry := cachedContinuation{size: info.Size(), modTime: info.ModTime(), target: target, found: ok}
	g.mu.Lock()
	if len(g.continuationCache) >= maxRejected {
		g.continuationCache = make(map[string]cachedContinuation)
	}
	g.continuationCache[path] = entry
	g.mu.Unlock()
	return entry.target, entry.found, nil
}

// pin makes proc the session's terminal process. Callers hold g.mu.
func (g *Gate) pin(id domain.SessionID, proc terminalProcess) {
	g.terminals[id] = proc
	for key := range g.rejected {
		if key.session == id {
			delete(g.rejected, key)
		}
	}
}

// descends reports whether pid is one of ancestors or runs under one.
func descends(parents map[int]int, pid int, ancestors ...int) bool {
	for steps := 0; pid > 1 && steps < 256; steps++ {
		for _, ancestor := range ancestors {
			if pid == ancestor {
				return true
			}
		}
		parent, ok := parents[pid]
		if !ok || parent == pid {
			return false
		}
		pid = parent
	}
	return false
}
