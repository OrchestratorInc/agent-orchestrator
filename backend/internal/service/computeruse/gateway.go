package computeruse

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"slices"
	"sync"
	"time"
)

const maxExecutedIDs = 256

type FrameObservation struct {
	Revision    int64
	Window      WindowBinding
	ImageBytes  []byte
	MimeType    string
	TreeSummary string
	Goal        string
	CursorOnly  bool
	Pointer     *[2]int
	CapturedAt  time.Time
	CaptureMS   int64
}

type SessionSnapshot struct {
	SessionID      string        `json:"sessionId"`
	AOSessionID    string        `json:"aoSessionId,omitempty"`
	Goal           string        `json:"goal,omitempty"`
	Window         WindowBinding `json:"window"`
	LatestRevision int64         `json:"latestRevision"`
	ActiveRequest  bool          `json:"activeRequest"`
	HasPending     bool          `json:"hasPending"`
	Stopped        bool          `json:"stopped"`
	StopReason     string        `json:"stopReason,omitempty"`
	StepsExecuted  int           `json:"stepsExecuted"`
	StartedAt      time.Time     `json:"startedAt"`
	LastActivityAt time.Time     `json:"lastActivityAt"`
}

// GatewaySession implements the single-active-request + newest-pending-frame
// revision state machine with stale reply rejection, duplicate suppression,
// and emergency stop.
type GatewaySession struct {
	mu             sync.Mutex
	sessionID      string
	aoSessionID    string
	goal           string
	window         WindowBinding
	latestRevision int64
	lastFrameHash  string
	active         bool
	activeCancel   context.CancelFunc
	pending        *FrameObservation
	inFlightCmdID  string
	inFlightRev    int64
	executedIDs    map[string]struct{}
	executedOrder  []string
	lastScroll     *ScrollMemory
	stopped        bool
	stopReason     string
	stepsExecuted  int
	startedAt      time.Time
	lastActivityAt time.Time
}

func newGatewaySession(sessionID, aoSessionID, goal string, window WindowBinding) *GatewaySession {
	now := time.Now().UTC()
	return &GatewaySession{
		sessionID:      sessionID,
		aoSessionID:    aoSessionID,
		goal:           goal,
		window:         window,
		executedIDs:    map[string]struct{}{},
		startedAt:      now,
		lastActivityAt: now,
	}
}

func (gs *GatewaySession) Snapshot() SessionSnapshot {
	gs.mu.Lock()
	defer gs.mu.Unlock()
	return SessionSnapshot{
		SessionID:      gs.sessionID,
		AOSessionID:    gs.aoSessionID,
		Goal:           gs.goal,
		Window:         gs.window,
		LatestRevision: gs.latestRevision,
		ActiveRequest:  gs.active,
		HasPending:     gs.pending != nil,
		Stopped:        gs.stopped,
		StopReason:     gs.stopReason,
		StepsExecuted:  gs.stepsExecuted,
		StartedAt:      gs.startedAt,
		LastActivityAt: gs.lastActivityAt,
	}
}

func frameDigest(obs FrameObservation) string {
	sum := sha256.New()
	_, _ = fmt.Fprintf(sum, "%d:%d:%dx%d:", obs.Window.PID, obs.Window.WindowID, obs.Window.Geometry.Width, obs.Window.Geometry.Height)
	sum.Write(obs.ImageBytes)
	return hex.EncodeToString(sum.Sum(nil))
}

// SubmitObservation accepts a frame when its revision is strictly newer and it
// carries a meaningful change (ignoring cursor-only updates and unchanged
// pixels). While a request is active, only the newest pending frame is kept.
func (gs *GatewaySession) SubmitObservation(obs FrameObservation) (startNow bool, accepted bool, skipReason string) {
	gs.mu.Lock()
	defer gs.mu.Unlock()
	if gs.stopped {
		return false, false, "stopped"
	}
	if obs.Revision <= gs.latestRevision {
		return false, false, "stale_revision"
	}
	if obs.CursorOnly {
		return false, false, "cursor_only"
	}
	if gs.window.WindowID != 0 && obs.Window.WindowID != 0 &&
		(obs.Window.WindowID != gs.window.WindowID || (gs.window.PID != 0 && obs.Window.PID != gs.window.PID)) {
		return false, false, "window_mismatch"
	}
	digest := frameDigest(obs)
	if len(obs.ImageBytes) > 0 && digest == gs.lastFrameHash && obs.Goal == gs.goal {
		return false, false, "unchanged_frame"
	}
	gs.latestRevision = obs.Revision
	gs.lastFrameHash = digest
	if obs.Goal != "" {
		gs.goal = obs.Goal
	}
	if obs.Window.Geometry.Width > 0 && obs.Window.Geometry.Height > 0 {
		gs.window.Geometry = obs.Window.Geometry
	}
	gs.lastActivityAt = time.Now().UTC()

	if gs.active {
		copyObs := obs
		gs.pending = &copyObs
		return false, true, "queued_latest"
	}
	gs.active = true
	return true, true, ""
}

func (gs *GatewaySession) SetActiveCancel(cancel context.CancelFunc) {
	gs.mu.Lock()
	defer gs.mu.Unlock()
	gs.activeCancel = cancel
}

// FinishActive checks whether the completed plan for revision is still fresh.
// If a newer frame arrived (or the session stopped), the reply is rejected as
// stale and the newest pending frame is handed back to run next.
func (gs *GatewaySession) FinishActive(revision int64) (fresh bool, nextPending *FrameObservation) {
	gs.mu.Lock()
	defer gs.mu.Unlock()
	gs.activeCancel = nil
	if gs.stopped {
		gs.active = false
		gs.pending = nil
		return false, nil
	}
	if gs.pending != nil {
		next := gs.pending
		gs.pending = nil
		// Keep gs.active = true because the caller will immediately process next.
		return false, next
	}
	gs.active = false
	if revision < gs.latestRevision {
		return false, nil
	}
	return true, nil
}

// ValidateDispatch checks revision freshness, window binding, and duplicate
// command IDs immediately before local execution or dispatch.
func (gs *GatewaySession) ValidateDispatch(cmd Command) (ok bool, rejectCode string) {
	gs.mu.Lock()
	defer gs.mu.Unlock()
	if gs.stopped {
		return false, "stopped"
	}
	if cmd.Revision < gs.latestRevision {
		return false, "stale_rejected"
	}
	if gs.window.WindowID != 0 && cmd.WindowID != 0 && cmd.WindowID != gs.window.WindowID {
		return false, "window_mismatch"
	}
	if gs.window.PID != 0 && cmd.PID != 0 && cmd.PID != gs.window.PID {
		return false, "window_mismatch"
	}
	if cmd.ID != "" {
		if _, seen := gs.executedIDs[cmd.ID]; seen {
			return false, "duplicate_rejected"
		}
		gs.executedIDs[cmd.ID] = struct{}{}
		gs.executedOrder = append(gs.executedOrder, cmd.ID)
		if len(gs.executedOrder) > maxExecutedIDs {
			delete(gs.executedIDs, gs.executedOrder[0])
			gs.executedOrder = gs.executedOrder[1:]
		}
	}
	gs.inFlightCmdID = cmd.ID
	gs.inFlightRev = cmd.Revision
	gs.stepsExecuted++
	gs.lastActivityAt = time.Now().UTC()
	if cmd.Action == "scroll" && (cmd.DX != 0 || cmd.DY != 0) {
		gs.lastScroll = &ScrollMemory{At: time.Now(), DX: cmd.DX, DY: cmd.DY}
	}
	return true, ""
}

func (gs *GatewaySession) AckCommand(commandID string, revision int64) bool {
	gs.mu.Lock()
	defer gs.mu.Unlock()
	if gs.inFlightCmdID == "" || gs.inFlightCmdID != commandID || revision != gs.inFlightRev {
		return false
	}
	gs.inFlightCmdID = ""
	gs.lastActivityAt = time.Now().UTC()
	return true
}

func (gs *GatewaySession) LastScroll() *ScrollMemory {
	gs.mu.Lock()
	defer gs.mu.Unlock()
	if gs.lastScroll == nil {
		return nil
	}
	copyMem := *gs.lastScroll
	return &copyMem
}

func (gs *GatewaySession) Stop(reason string) {
	gs.mu.Lock()
	cancel := gs.activeCancel
	gs.stopped = true
	if gs.stopReason == "" {
		gs.stopReason = reason
	}
	gs.active = false
	gs.activeCancel = nil
	gs.pending = nil
	gs.inFlightCmdID = ""
	gs.lastActivityAt = time.Now().UTC()
	gs.mu.Unlock()
	if cancel != nil {
		cancel()
	}
}

func (gs *GatewaySession) IsStopped() bool {
	gs.mu.Lock()
	defer gs.mu.Unlock()
	return gs.stopped
}

// Gateway tracks live local computer-use sessions and enforces emergency stops.
type Gateway struct {
	mu       sync.Mutex
	sessions map[string]*GatewaySession
}

func newGateway() *Gateway {
	return &Gateway{sessions: map[string]*GatewaySession{}}
}

func (g *Gateway) Register(gs *GatewaySession) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.sessions[gs.sessionID] = gs
}

func (g *Gateway) Remove(sessionID string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	delete(g.sessions, sessionID)
}

func (g *Gateway) Get(sessionID string) (*GatewaySession, bool) {
	g.mu.Lock()
	defer g.mu.Unlock()
	gs, ok := g.sessions[sessionID]
	return gs, ok
}

func (g *Gateway) ActiveCount() int {
	g.mu.Lock()
	defer g.mu.Unlock()
	count := 0
	for _, gs := range g.sessions {
		if !gs.IsStopped() {
			count++
		}
	}
	return count
}

func (g *Gateway) List() []SessionSnapshot {
	g.mu.Lock()
	list := make([]SessionSnapshot, 0, len(g.sessions))
	for _, gs := range g.sessions {
		list = append(list, gs.Snapshot())
	}
	g.mu.Unlock()
	slices.SortFunc(list, func(a, b SessionSnapshot) int {
		if a.StartedAt.After(b.StartedAt) {
			return -1
		}
		if a.StartedAt.Before(b.StartedAt) {
			return 1
		}
		return 0
	})
	return list
}

// StopSession cancels a gateway session by its own ID or by its AO session ID.
func (g *Gateway) StopSession(id, reason string) int {
	g.mu.Lock()
	targets := []*GatewaySession{}
	for _, gs := range g.sessions {
		snap := gs.Snapshot()
		if snap.SessionID == id || (id != "" && snap.AOSessionID == id) {
			targets = append(targets, gs)
		}
	}
	g.mu.Unlock()
	for _, gs := range targets {
		gs.Stop(reason)
	}
	return len(targets)
}

func (g *Gateway) StopAll(reason string) {
	g.mu.Lock()
	targets := make([]*GatewaySession, 0, len(g.sessions))
	for _, gs := range g.sessions {
		targets = append(targets, gs)
	}
	g.mu.Unlock()
	for _, gs := range targets {
		gs.Stop(reason)
	}
}
