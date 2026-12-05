// Package sessionstates turns the derived session display status into two
// telemetry events: ao.sessions.state_rollup (how many times sessions entered
// each status and how long they sat in it, one event per window) and
// ao.sessions.state_snapshot (how many live sessions are in each status right
// now). The display status is derived on read and never stored, so the
// recorder watches every derivation (Observe) and samples the live sessions
// once a minute so a change is seen even when nobody is looking.
//
// Payloads carry counts and durations keyed by the closed status vocabulary:
// never a session ID, title, path, branch or prompt.
package sessionstates

import (
	"context"
	"encoding/json"
	"log/slog"
	"sync"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// Event names.
const (
	RollupEvent   = "ao.sessions.state_rollup"
	SnapshotEvent = "ao.sessions.state_snapshot"
)

// Rollup triggers.
const (
	TriggerHourly    = "hourly"
	TriggerQuit      = "quit"
	TriggerShutdown  = "shutdown"
	TriggerRecovered = "recovered"
	// TriggerHidden is the rollup sent when the desktop window was closed to
	// the menu bar (the app keeps running), as opposed to a quit.
	TriggerHidden = "hidden"
	// TriggerAppQuit and TriggerAppHidden are the snapshot triggers for the
	// desktop's quit call: a real quit, or a close to the menu bar.
	TriggerAppQuit   = "app_quit"
	TriggerAppHidden = "app_hidden"
)

// Window is how long one rollup window stays open before an hourly send.
const Window = time.Hour

// SampleEvery is how often the live sessions are sampled.
const SampleEvery = time.Minute

// Statuses is the closed vocabulary the payload keys are built from. A status
// outside it is never sent.
var Statuses = []domain.SessionStatus{
	domain.StatusWorking, domain.StatusNeedsInput, domain.StatusIdle, domain.StatusNoSignal,
	domain.StatusExited, domain.StatusTerminated, domain.StatusPROpen, domain.StatusDraft,
	domain.StatusCIFailed, domain.StatusReviewPending, domain.StatusChangesRequested,
	domain.StatusCommented, domain.StatusApproved, domain.StatusMergeable, domain.StatusMerged,
}

// QuitMethods is the closed vocabulary of quit_method, matching the desktop's
// ao.app.quit_requested method.
var QuitMethods = map[string]struct{}{
	"window_close": {}, "cmd_q": {}, "app_menu_quit": {}, "tray_quit": {},
	"tray_quit_completely": {}, "update_restart": {}, "os_shutdown": {}, "other": {},
}

// CountKeys are the live-session count properties on the snapshot and the
// daily heartbeats.
func CountKeys() []string {
	keys := []string{"workers_live", "orchestrators_live", "oldest_needs_input_age_ms"}
	for _, s := range Statuses {
		if s != domain.StatusTerminated {
			keys = append(keys, "sessions_"+string(s))
		}
	}
	return keys
}

// RollupKeys are the ao.sessions.state_rollup properties.
func RollupKeys() []string {
	keys := make([]string, 0, 10+2*len(Statuses))
	keys = append(keys,
		"trigger", "quit_method", "window_start", "window_ms", "transitions_total", "sessions_seen",
		"worker_transitions", "orchestrator_transitions", "worker_sessions_seen", "orchestrator_sessions_seen",
	)
	for _, s := range Statuses {
		keys = append(keys, string(s)+"_entered", string(s)+"_ms")
	}
	return keys
}

func knownStatus(status domain.SessionStatus) bool {
	for _, s := range Statuses {
		if s == status {
			return true
		}
	}
	return false
}

// Store persists the open window.
type Store interface {
	LoadSessionStateRollup(ctx context.Context) ([]byte, error)
	SaveSessionStateRollup(ctx context.Context, state []byte) error
}

// Source lists the live (not terminated) sessions with their derived status.
type Source func(ctx context.Context) ([]domain.Session, error)

type tracked struct {
	Status domain.SessionStatus `json:"status"`
	Kind   string               `json:"kind"`
	// Since is the rollup accrual baseline: an opted-out sample moves it so
	// opted-out time is never counted.
	Since time.Time `json:"since"`
	// EnteredAt is when the session entered Status, kept across that reset
	// so a status age (oldest_needs_input_age_ms) stays true.
	EnteredAt time.Time `json:"entered_at"`
}

type window struct {
	Start      time.Time          `json:"start"`
	LastSeenAt time.Time          `json:"last_seen_at"`
	Sessions   map[string]tracked `json:"sessions"`
	Seen       map[string]string  `json:"seen"`
	Entered    map[string]int64   `json:"entered"`
	Ms         map[string]int64   `json:"ms"`
	ByKind     map[string]int64   `json:"transitions_by_kind"`
	Total      int64              `json:"transitions_total"`
}

func newWindow(start time.Time) window {
	return window{
		Start: start, LastSeenAt: start,
		Sessions: map[string]tracked{}, Seen: map[string]string{},
		Entered: map[string]int64{}, Ms: map[string]int64{}, ByKind: map[string]int64{},
	}
}

// Recorder accumulates the open window and sends it.
type Recorder struct {
	store      Store
	sink       ports.EventSink
	source     Source
	suppressed func() bool
	now        func() time.Time
	log        *slog.Logger

	mu sync.Mutex
	w  window
	// optedOut is the opt-out state the last sample saw. Reads use it rather
	// than checking the opt-out file once per session; on the change back to
	// opted in, every accrual baseline restarts, so time spent opted out never
	// reaches a rollup.
	optedOut bool
}

// syncOptOutLocked reports whether export is opted out now, rebasing every
// accrual baseline to at when it notices an opt-in. The rebase happens no
// earlier than the opt-in itself.
func (r *Recorder) syncOptOutLocked(at time.Time) bool {
	out := r.suppressed()
	if r.optedOut && !out {
		for id, t := range r.w.Sessions {
			t.Since = at
			r.w.Sessions[id] = t
		}
	}
	r.optedOut = out
	return out
}

// New builds a recorder. suppressed reports a remote-telemetry opt-out; a
// window collected while suppressed is discarded, never sent after an opt-in.
func New(store Store, sink ports.EventSink, source Source, suppressed func() bool, log *slog.Logger) *Recorder {
	if log == nil {
		log = slog.Default()
	}
	if suppressed == nil {
		suppressed = func() bool { return false }
	}
	r := &Recorder{store: store, sink: sink, source: source, suppressed: suppressed, now: time.Now, log: log}
	r.w = newWindow(r.now().UTC())
	return r
}

// SessionKind is the payload kind: orchestrator or worker (bots count as
// workers, they do the work).
func SessionKind(kind domain.SessionKind) string {
	if kind == domain.KindOrchestrator {
		return "orchestrator"
	}
	return "worker"
}

// Recover sends a window a previous run left unsent (trigger recovered),
// closed at the last moment that run was seen alive, then starts fresh. The
// statuses of sessions are not carried over: the first sighting after a
// start is not a transition.
func (r *Recorder) Recover(ctx context.Context) {
	r.mu.Lock()
	defer r.mu.Unlock()
	raw, err := r.store.LoadSessionStateRollup(ctx)
	if err != nil {
		r.log.Warn("session state rollup: load", "err", err)
	}
	now := r.now().UTC()
	if len(raw) > 0 {
		var prev window
		if json.Unmarshal(raw, &prev) == nil && prev.Entered != nil {
			if prev.LastSeenAt.IsZero() || prev.LastSeenAt.Before(prev.Start) {
				prev.LastSeenAt = prev.Start
			}
			r.w = prev
			if r.w.Total > 0 {
				r.sendLocked(ctx, TriggerRecovered, prev.LastSeenAt, nil)
			} else {
				// No transition yet: keep the time already spent (up to when the
				// previous run was last seen) in the window that carries on.
				for _, cur := range r.w.Sessions {
					r.accrueLocked(cur, prev.LastSeenAt)
				}
				carried := newWindow(now)
				carried.Start, carried.Ms, carried.Seen = prev.Start, r.w.Ms, prev.Seen
				r.w = carried
				r.saveLocked(ctx)
				return
			}
		}
	}
	r.w = newWindow(now)
	r.saveLocked(ctx)
}

// Observe records the status the read model just derived for a session.
func (r *Recorder) Observe(rec domain.SessionRecord, status domain.SessionStatus, at time.Time) {
	if r == nil || rec.IsTaskPreparation || !knownStatus(status) {
		return
	}
	if rec.IsTerminated {
		// An archived session can still derive a PR status (merged); it is not
		// live, so it reads as terminated (an untracked one is then ignored).
		status = domain.StatusTerminated
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	at = at.UTC()
	// In memory only: the read path never stats the opt-out file or writes
	// SQLite. The minute sample re-reads the opt-out (discarding anything
	// counted since an opt-out) and saves.
	if r.optedOut {
		// Opted out: track the status as a baseline but count nothing, so no
		// transition seen now can be exported after an opt-in.
		if status == domain.StatusTerminated {
			delete(r.w.Sessions, string(rec.ID))
		} else if cur, ok := r.w.Sessions[string(rec.ID)]; !ok || cur.Status != status {
			r.w.Sessions[string(rec.ID)] = tracked{Status: status, Kind: SessionKind(rec.Kind), Since: at, EnteredAt: at}
		}
		return
	}
	r.observeLocked(string(rec.ID), SessionKind(rec.Kind), status, at)
}

// observeLocked records one derived status and reports whether it was a
// transition.
func (r *Recorder) observeLocked(id, kind string, status domain.SessionStatus, at time.Time) bool {
	cur, ok := r.w.Sessions[id]
	if !ok {
		// A first sighting starts the clock; a session first seen already
		// terminated is an archive read, not a live one.
		if status == domain.StatusTerminated {
			return false
		}
		r.w.Sessions[id] = tracked{Status: status, Kind: kind, Since: at, EnteredAt: at}
		r.w.Seen[id] = kind
		return false
	}
	r.w.Seen[id] = kind
	if cur.Status == status {
		return false
	}
	r.transitionLocked(id, cur, status, at)
	return true
}

func (r *Recorder) transitionLocked(id string, cur tracked, status domain.SessionStatus, at time.Time) {
	r.accrueLocked(cur, at)
	r.w.Entered[string(status)]++
	r.w.Total++
	r.w.ByKind[cur.Kind]++
	if status == domain.StatusTerminated {
		delete(r.w.Sessions, id)
		return
	}
	r.w.Sessions[id] = tracked{Status: status, Kind: cur.Kind, Since: at, EnteredAt: at}
}

// accrueLocked adds the time a session spent in its status inside the window,
// up to at.
func (r *Recorder) accrueLocked(cur tracked, at time.Time) {
	from := cur.Since
	if from.Before(r.w.Start) {
		from = r.w.Start
	}
	if at.After(from) {
		r.w.Ms[string(cur.Status)] += at.Sub(from).Milliseconds()
	}
}

// Sample derives the status of every live session, records changes, and
// treats a session that left the live list as terminated.
func (r *Recorder) Sample(ctx context.Context) {
	if r == nil {
		return
	}
	// Statuses a read records after this moment are newer than the list
	// below and win over it.
	readAt := r.now().UTC()
	var live []domain.Session
	if r.source != nil {
		var err error
		if live, err = r.source(ctx); err != nil {
			r.log.Debug("session state rollup: sample", "err", err)
			return
		}
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	now := r.now().UTC()
	optedOut := r.syncOptOutLocked(now)
	present := make(map[string]struct{}, len(live))
	for _, sess := range live {
		if sess.IsTaskPreparation || !knownStatus(sess.Status) {
			continue
		}
		id := string(sess.ID)
		present[id] = struct{}{}
		if cur, ok := r.w.Sessions[id]; ok && cur.EnteredAt.After(readAt) {
			continue // a read already recorded a newer status
		}
		r.observeLocked(id, SessionKind(sess.Kind), sess.Status, now)
	}
	if r.source != nil {
		for id, cur := range r.w.Sessions {
			// A session first seen or changed after the list was read (a
			// spawn in that gap) is not missing from it.
			if _, ok := present[id]; !ok && !cur.EnteredAt.After(readAt) {
				r.transitionLocked(id, cur, domain.StatusTerminated, now)
			}
		}
	}
	if optedOut {
		// Opted out: keep the live baseline, discard every count (including
		// transitions this sample just recorded) before it is saved.
		sessions := r.w.Sessions
		r.w = newWindow(now)
		for id, t := range sessions {
			t.Since = now
			r.w.Sessions[id] = t
		}
	}
	r.w.LastSeenAt = now
	if now.Sub(r.w.Start) >= Window {
		r.closeWindowLocked(ctx, TriggerHourly, now, nil)
	}
	r.saveLocked(ctx)
}

// Flush sends the open window now (quit, hide, shutdown) and starts a new
// one; a window with no transition carries on instead (closeWindowLocked).
// quitMethod is set only for the desktop's quit call.
func (r *Recorder) Flush(ctx context.Context, trigger, quitMethod string) {
	if r == nil {
		return
	}
	r.Sample(ctx)
	r.mu.Lock()
	defer r.mu.Unlock()
	now := r.now().UTC()
	var extra map[string]any
	if quitMethod != "" {
		if _, ok := QuitMethods[quitMethod]; !ok {
			quitMethod = "other"
		}
		extra = map[string]any{"quit_method": quitMethod}
	}
	r.closeWindowLocked(ctx, trigger, now, extra)
	r.saveLocked(ctx)
}

// closeWindowLocked sends the window and opens a new one. A window with no
// transition is neither sent nor closed: it carries on, so time in a steady
// status (a session waiting all night) reaches the first window that is sent.
func (r *Recorder) closeWindowLocked(ctx context.Context, trigger string, end time.Time, extra map[string]any) {
	if r.w.Total == 0 {
		return
	}
	r.sendLocked(ctx, trigger, end, extra)
	r.resetLocked(end)
}

// resetLocked opens a new window at now, keeping each live session's status
// and the moment it entered it.
func (r *Recorder) resetLocked(now time.Time) {
	sessions := r.w.Sessions
	r.w = newWindow(now)
	r.w.Sessions = sessions
	for id, t := range sessions {
		r.w.Seen[id] = t.Kind
	}
}

// sendLocked closes the window at end and emits it, unless it saw no
// transition or export is suppressed.
func (r *Recorder) sendLocked(ctx context.Context, trigger string, end time.Time, extra map[string]any) {
	if r.w.Total == 0 || r.sink == nil || r.suppressed() {
		return
	}
	for _, cur := range r.w.Sessions {
		r.accrueLocked(cur, end)
	}
	payload := map[string]any{
		"trigger":           trigger,
		"window_start":      r.w.Start.Format(time.RFC3339),
		"window_ms":         max(end.Sub(r.w.Start).Milliseconds(), 0),
		"transitions_total": r.w.Total,
		"sessions_seen":     len(r.w.Seen),
	}
	for _, kind := range []string{"worker", "orchestrator"} {
		payload[kind+"_transitions"] = r.w.ByKind[kind]
		seen := 0
		for _, k := range r.w.Seen {
			if k == kind {
				seen++
			}
		}
		payload[kind+"_sessions_seen"] = seen
	}
	for _, status := range Statuses {
		payload[string(status)+"_entered"] = r.w.Entered[string(status)]
		payload[string(status)+"_ms"] = r.w.Ms[string(status)]
	}
	for k, v := range extra {
		payload[k] = v
	}
	r.sink.Emit(ctx, ports.TelemetryEvent{
		Name: RollupEvent, Source: "daemon", OccurredAt: end, Level: ports.TelemetryLevelInfo, Payload: payload,
	})
}

// saveTimeout bounds each save: it runs under the recorder lock and inside
// the 3 s shutdown flush, which saves at most twice.
const saveTimeout = time.Second

func (r *Recorder) saveLocked(ctx context.Context) {
	raw, err := json.Marshal(r.w)
	if err != nil {
		return
	}
	// Detached from the caller (a desktop quit request may be abandoned at
	// 1 s), but never longer than saveTimeout.
	saveCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), saveTimeout)
	defer cancel()
	if err := r.store.SaveSessionStateRollup(saveCtx, raw); err != nil {
		r.log.Warn("session state rollup: save", "err", err)
	}
}

// Counts is the live-session breakdown sent on the snapshot and the daily
// heartbeats.
func (r *Recorder) Counts(ctx context.Context) map[string]any {
	if r == nil {
		return nil
	}
	r.Sample(ctx)
	r.mu.Lock()
	defer r.mu.Unlock()
	now := r.now().UTC()
	byStatus := map[domain.SessionStatus]int{}
	workers, orchestrators := 0, 0
	var oldest int64 = -1
	for _, t := range r.w.Sessions {
		byStatus[t.Status]++
		if t.Kind == "orchestrator" {
			orchestrators++
		} else {
			workers++
		}
		if t.Status == domain.StatusNeedsInput {
			entered := t.EnteredAt
			if entered.IsZero() {
				entered = t.Since // a window saved before entered_at existed
			}
			if age := now.Sub(entered).Milliseconds(); age > oldest {
				oldest = age
			}
		}
	}
	out := map[string]any{}
	for _, status := range Statuses {
		if status != domain.StatusTerminated {
			out["sessions_"+string(status)] = byStatus[status]
		}
	}
	out["workers_live"] = workers
	out["orchestrators_live"] = orchestrators
	if oldest >= 0 {
		out["oldest_needs_input_age_ms"] = oldest
	}
	return out
}

// Snapshot emits ao.sessions.state_snapshot.
func (r *Recorder) Snapshot(ctx context.Context, trigger string) {
	if r == nil || r.sink == nil || r.suppressed() {
		return
	}
	payload := r.Counts(ctx)
	payload["trigger"] = trigger
	r.sink.Emit(ctx, ports.TelemetryEvent{
		Name: SnapshotEvent, Source: "daemon", OccurredAt: r.now().UTC(), Level: ports.TelemetryLevelInfo, Payload: payload,
	})
}

// Quit handles the desktop's quit call. hidden is a close to the menu bar
// (the app keeps running) rather than a quit; each gets its own triggers so
// the two never mix: snapshot app_quit / app_hidden, rollup quit / hidden.
func (r *Recorder) Quit(ctx context.Context, method string, hidden bool) {
	if r == nil {
		return
	}
	if hidden {
		r.Snapshot(ctx, TriggerAppHidden)
		r.Flush(ctx, TriggerHidden, method)
		return
	}
	r.Snapshot(ctx, TriggerAppQuit)
	r.Flush(ctx, TriggerQuit, method)
}

// Run samples every SampleEvery until ctx is done. Recover must run first.
func (r *Recorder) Run(ctx context.Context) {
	if r == nil {
		return
	}
	t := time.NewTicker(SampleEvery)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			r.Sample(ctx)
		}
	}
}
