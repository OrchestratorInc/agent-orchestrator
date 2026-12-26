// Package resourcestop says when a local agent stopped because this computer ran out of disk space or memory.
//
// Everything lives in memory first, because the usual reason to need it is a disk nothing can be written to. A small
// file, written in place so a full disk does not stop it, carries the list over a daemon restart.
package resourcestop

import (
	"context"
	"fmt"
	"log/slog"
	"maps"
	"os"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/agentexit"
	"github.com/aoagents/agent-orchestrator/backend/internal/diskspace"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

const (
	sampleEvery = 5 * time.Second
	// sessionsEvery is how often the list of live sessions, whose volumes are sampled, is read again.
	sessionsEvery = 15 * time.Second
	// lowFor and criticalFor are how long a past reading still explains a stop. Files an agent held open go with it,
	// so the disk can look better right after than it did right before.
	lowFor      = 2 * time.Minute
	criticalFor = 30 * time.Second
	// reclaimableFor is how long macOS's own answer about space it can free is kept, and reclaimableAtStop how old it
	// may be when a stop is judged: by then macOS may have freed that space and an agent used it.
	reclaimableFor    = time.Minute
	reclaimableAtStop = 5 * time.Second
	// resumedAfter separates the end of the stopped turn from later work.
	resumedAfter = 3 * time.Second
	// recoveredFor is how long a volume must have room again before the notice goes.
	recoveredFor = 20 * time.Second
	// tellAfter gathers agents that stop together into one message.
	tellAfter  = 5 * time.Second
	readWithin = 2 * time.Second

	recoverBytes   = 1 << 30
	recoverDivisor = 20
)

// tellAgain is how long to wait after each failed message to an orchestrator before the next; after the last it is left.
var tellAgain = []time.Duration{5 * time.Second, 30 * time.Second, 2 * time.Minute, 10 * time.Minute}

// Stop is one agent that stopped because the computer ran out of something.
type Stop struct {
	SessionID domain.SessionID   `json:"sessionId"`
	ProjectID domain.ProjectID   `json:"projectId,omitempty"`
	Kind      domain.SessionKind `json:"kind,omitempty"`
	Name      string             `json:"name,omitempty"`
	Cause     Cause              `json:"cause"`
	At        time.Time          `json:"at"`
	// LowPath and FreeAtStop name the volume that was low, so freeing space on it ends the notice.
	LowPath    string `json:"lowPath,omitempty"`
	FreeAtStop uint64 `json:"freeAtStop,omitempty"`
	// Told says the project's orchestrator knows, or could not be reached.
	Told bool `json:"told,omitempty"`
	// Cleared keeps a stop whose notice is gone only until the orchestrator has been told.
	Cleared bool `json:"cleared,omitempty"`
	// Recovered says the volume has room again, which a notice the person closed does not.
	Recovered bool `json:"recovered,omitempty"`

	recoveredSince time.Time
	failedTells    int
	tellAt         time.Time
}

// Disk is the volume with the least room among those local agents use.
type Disk struct {
	FreeBytes  uint64
	TotalBytes uint64
	Low        bool
}

// Sessions reads session rows.
type Sessions interface {
	GetSession(ctx context.Context, id domain.SessionID) (domain.SessionRecord, bool, error)
	ListAllSessions(ctx context.Context) ([]domain.SessionRecord, error)
}

// Deps wires a Tracker. The readers default to this computer's.
type Deps struct {
	DataDir  string
	Sessions Sessions
	// Stopping says AO itself is stopping or replacing the session's agent.
	Stopping func(domain.SessionID) bool
	// Output is the end of a terminal session's screen.
	Output func(ctx context.Context, rec domain.SessionRecord) (string, error)
	// Tell sends message to the project's live orchestrators other than skip. An error means none of them has it.
	Tell func(ctx context.Context, project domain.ProjectID, skip []domain.SessionID, message string) error
	// Offload says orchestrators may start work in the cloud themselves.
	Offload func(context.Context) bool

	ReadVolume     func(path string) (diskspace.Volume, error)
	Reclaimable    func(path string, v diskspace.Volume) diskspace.Volume
	MemoryCritical func() bool
	OOMKills       func() (uint64, bool)
	SwapOnDisk     bool
	Paths          []string
	Now            func() time.Time
	Logger         *slog.Logger
}

type history struct {
	low, critical time.Time
}

// volumeRead is one question to a volume, shared by everyone who asks before it answers.
type volumeRead struct {
	since time.Time
	done  chan struct{}
	v     diskspace.Volume
	err   error
}

type reclaimed struct {
	at   time.Time
	free uint64
	raw  uint64
}

// Tracker holds the stops.
type Tracker struct {
	deps Deps

	mu        sync.Mutex
	stops     map[domain.SessionID]*Stop
	volumes   map[string]*history
	reclaim   map[string]reclaimed
	reads     map[string]*volumeRead
	memoryAt  time.Time
	oomAt     time.Time
	oomKills  uint64
	oomKnown  bool
	worktrees []string
	listedAt  time.Time
	disk      Disk
	// screens is, by session, the launch whose end was already read from its terminal's screen, where it stays.
	screens map[domain.SessionID]string
	// judging holds a channel per observation still being judged, closed once its stop, if any, is listed.
	judging map[chan struct{}]struct{}
	pending sync.WaitGroup

	saveMu sync.Mutex
	saved  string
}

// New returns a tracker holding what the last daemon left.
func New(deps Deps) *Tracker {
	if deps.ReadVolume == nil {
		deps.ReadVolume = diskspace.Read
	}
	if deps.Reclaimable == nil {
		deps.Reclaimable = diskspace.Reclaimable
	}
	if deps.MemoryCritical == nil {
		deps.MemoryCritical = memoryCritical
	}
	if deps.OOMKills == nil {
		deps.OOMKills = oomKills
	}
	if deps.Now == nil {
		deps.Now = time.Now
	}
	if deps.Logger == nil {
		deps.Logger = slog.Default()
	}
	if deps.Paths == nil {
		deps.Paths = []string{deps.DataDir, os.TempDir()}
		if home, err := os.UserHomeDir(); err == nil {
			deps.Paths = append(deps.Paths, home)
		}
	}
	t := &Tracker{deps: deps, stops: map[domain.SessionID]*Stop{}, volumes: map[string]*history{}, reclaim: map[string]reclaimed{}, reads: map[string]*volumeRead{}, screens: map[domain.SessionID]string{}, judging: map[chan struct{}]struct{}{}}
	t.load()
	return t
}

// Start samples the computer until ctx ends, and returns its completion signal.
func (t *Tracker) Start(ctx context.Context) <-chan struct{} {
	done := make(chan struct{})
	go func() {
		defer close(done)
		defer t.pending.Wait()
		t.Tick(ctx)
		agentexit.Drain(t.deps.DataDir, t.deps.Now(), func(r agentexit.Report) { t.ObserveExit(ctx, r) })
		t.recoverTerminals(ctx)
		ticker := time.NewTicker(sampleEvery)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				t.Tick(ctx)
			}
		}
	}()
	return done
}

// Tick takes one reading, drops the notices that no longer hold and tells orchestrators what is new.
func (t *Tracker) Tick(ctx context.Context) {
	t.listWorktrees(ctx)
	t.sample()
	t.settle(ctx)
	t.tell(ctx)
	t.save()
}

// listWorktrees refreshes the folders live local sessions work in.
func (t *Tracker) listWorktrees(ctx context.Context) {
	now := t.deps.Now()
	t.mu.Lock()
	fresh := !t.listedAt.IsZero() && now.Sub(t.listedAt) < sessionsEvery
	t.mu.Unlock()
	if fresh {
		return
	}
	recs, err := t.deps.Sessions.ListAllSessions(context.WithoutCancel(ctx))
	if err != nil {
		return
	}
	var paths []string
	for _, rec := range recs {
		if !rec.IsTerminated && rec.Metadata.WorkspacePath != "" {
			paths = append(paths, rec.Metadata.WorkspacePath)
		}
	}
	t.mu.Lock()
	t.worktrees, t.listedAt = paths, now
	t.mu.Unlock()
}

func (t *Tracker) sample() {
	now := t.deps.Now()
	memory := t.deps.MemoryCritical()
	kills, known := t.deps.OOMKills()
	t.mu.Lock()
	paths := slices.Concat(t.deps.Paths, t.worktrees)
	if memory {
		t.memoryAt = now
	}
	if known && t.oomKnown && kills > t.oomKills {
		t.oomAt = now
	}
	t.oomKills, t.oomKnown = kills, known
	t.mu.Unlock()

	var worst Disk
	for _, r := range t.read(paths, reclaimableFor) {
		if worst.TotalBytes == 0 || (r.v.Low() && !worst.Low) || (r.v.Low() == worst.Low && r.v.Free < worst.FreeBytes) {
			worst = Disk{FreeBytes: r.v.Free, TotalBytes: r.v.Total, Low: r.v.Low()}
		}
	}
	t.mu.Lock()
	t.disk = worst
	for id, h := range t.volumes {
		if now.Sub(h.low) > lowFor {
			delete(t.volumes, id)
		}
	}
	t.mu.Unlock()
}

type reading struct {
	path string
	// v counts space the OS frees by itself; low is the plain reading's verdict.
	v   diskspace.Volume
	low bool
}

// read returns one reading per volume behind paths and remembers which were low. An answer about reclaimable space
// may be as old as reclaimableAge.
func (t *Tracker) read(paths []string, reclaimableAge time.Duration) []reading {
	var out []reading
	seen := map[string]bool{}
	for _, path := range paths {
		v, ok := t.readVolume(path)
		if !ok || seen[v.ID] {
			continue
		}
		seen[v.ID] = true
		r := reading{path: path, v: v, low: v.Low()}
		if r.low {
			r.v = t.withReclaimable(path, v, reclaimableAge)
		}
		now := t.deps.Now()
		t.mu.Lock()
		if r.low {
			h := t.volumes[v.ID]
			if h == nil {
				h = &history{}
				t.volumes[v.ID] = h
			}
			h.low = now
			if r.v.Critical() {
				h.critical = now
			}
		}
		t.mu.Unlock()
		out = append(out, r)
	}
	return out
}

// readVolume gives up on a volume that does not answer, such as a network share that went away, and does not ask it
// again before it has.
func (t *Tracker) readVolume(path string) (diskspace.Volume, bool) {
	t.mu.Lock()
	r := t.reads[path]
	if r == nil {
		r = &volumeRead{since: time.Now(), done: make(chan struct{})}
		t.reads[path] = r
		go func() {
			r.v, r.err = t.deps.ReadVolume(path)
			t.mu.Lock()
			delete(t.reads, path)
			t.mu.Unlock()
			close(r.done)
		}()
	}
	t.mu.Unlock()
	select {
	case <-r.done:
		return r.v, r.err == nil
	case <-time.After(readWithin - time.Since(r.since)):
		return diskspace.Volume{}, false
	}
}

func (t *Tracker) withReclaimable(path string, v diskspace.Volume, maxAge time.Duration) diskspace.Volume {
	now := t.deps.Now()
	t.mu.Lock()
	kept, ok := t.reclaim[v.ID]
	t.mu.Unlock()
	if !ok || now.Sub(kept.at) >= maxAge {
		full := t.deps.Reclaimable(path, v)
		kept = reclaimed{at: now, raw: v.Free, free: full.Free}
		// The answer takes a moment. What was freed meanwhile is not what macOS could still free.
		if after, ok := t.readVolume(path); ok {
			kept.raw = max(kept.raw, after.Free)
		}
		t.mu.Lock()
		t.reclaim[v.ID] = kept
		t.mu.Unlock()
	}
	// What the OS could free then still stands; what is free now is read each time.
	if kept.free > kept.raw {
		v.Free = min(v.Total, v.Free+kept.free-kept.raw)
	}
	return v
}

// machine is what the computer looked like around a stop of rec, and the volume to blame.
func (t *Tracker) machine(rec domain.SessionRecord) (Machine, reading) {
	paths := slices.Clone(t.deps.Paths)
	if wt := rec.Metadata.WorkspacePath; wt != "" {
		paths = append([]string{wt}, paths...)
	}
	readings := t.read(paths, reclaimableAtStop)
	memory := t.deps.MemoryCritical()
	kills, known := t.deps.OOMKills()
	now := t.deps.Now()
	t.mu.Lock()
	defer t.mu.Unlock()
	m := Machine{SwapOnDisk: t.deps.SwapOnDisk}
	m.MemoryCritical = memory || (!t.memoryAt.IsZero() && now.Sub(t.memoryAt) <= criticalFor)
	m.OOMKill = (known && t.oomKnown && kills > t.oomKills) || (!t.oomAt.IsZero() && now.Sub(t.oomAt) <= criticalFor)
	var blamed reading
	for _, r := range readings {
		h := t.volumes[r.v.ID]
		if h == nil {
			continue
		}
		wasLow := now.Sub(h.low) <= lowFor
		m.DiskLow = m.DiskLow || wasLow
		m.DiskCritical = m.DiskCritical || (!h.critical.IsZero() && now.Sub(h.critical) <= criticalFor)
		// One that is low now is blamed before one that was moments ago.
		if wasLow && (blamed.path == "" || (r.low && !blamed.low) || (r.low == blamed.low && r.v.Free < blamed.v.Free)) {
			blamed = r
		}
	}
	return m, blamed
}

// ObserveExit takes the report of an agent process that ended by itself.
func (t *Tracker) ObserveExit(ctx context.Context, r agentexit.Report) {
	t.observeExit(ctx, r, func() {})
}

// observeExit calls judged once the report has been weighed, whatever came of it.
func (t *Tracker) observeExit(ctx context.Context, r agentexit.Report, judged func()) {
	id := domain.SessionID(r.SessionID)
	if t.deps.Stopping != nil && t.deps.Stopping(id) {
		return
	}
	t.async(ctx, func(ctx context.Context) {
		rec, ok := t.local(ctx, id)
		if !ok || released(rec) {
			return
		}
		chat := domain.NormalizeSessionMode(rec.Mode) == domain.SessionModeChat
		if chat != (r.LaunchID == "") || (!chat && r.LaunchID != rec.Metadata.RuntimeLaunchID) {
			return
		}
		output := r.Output
		if !chat && t.deps.Output != nil {
			if screen, err := t.deps.Output(ctx, rec); err == nil {
				output = screen
			}
		}
		m, blamed := t.machine(rec)
		if t.deps.Now().Sub(r.At) > criticalFor {
			// What is short now says nothing about then: only the agent's own words and the helper's reading do.
			m.DiskCritical, m.MemoryCritical, m.OOMKill = false, false, false
		}
		m.MemoryCritical = m.MemoryCritical || r.MemoryCritical
		cause := ClassifyExit(r, output, m)
		t.deps.Logger.Debug("local agent ended by itself", "session", rec.ID, "code", r.ExitCode, "signal", r.Signal, "cause", cause,
			"diskLow", m.DiskLow, "diskCritical", m.DiskCritical, "memoryCritical", m.MemoryCritical, "oomKill", m.OOMKill)
		t.record(rec, cause, r.At, blamed)
		judged()
	})
}

// ObserveFailure takes a turn, or an agent's connection, that failed with err.
func (t *Tracker) ObserveFailure(ctx context.Context, id domain.SessionID, err error) {
	if err == nil || (!causeWorthReading(err.Error())) {
		return
	}
	at := t.deps.Now()
	t.async(ctx, func(ctx context.Context) {
		rec, ok := t.local(ctx, id)
		if !ok {
			return
		}
		m, blamed := t.machine(rec)
		t.record(rec, ClassifyFailure(err.Error(), m), at, blamed)
	})
}

// ObserveOwnWrite takes a write of AO's that failed and stopped the session's agent.
func (t *Tracker) ObserveOwnWrite(ctx context.Context, id domain.SessionID, err error) {
	full := OwnWriteFull(err)
	if !full && !ownWriteBroken(err) {
		return
	}
	at := t.deps.Now()
	t.async(ctx, func(ctx context.Context) {
		rec, ok := t.local(ctx, id)
		if !ok {
			return
		}
		m, blamed := t.machine(rec)
		if full || m.DiskCritical {
			t.record(rec, CauseDisk, at, blamed)
		}
	})
}

func causeWorthReading(text string) bool {
	disk, quota := diskSaid(text)
	return disk || quota || memoryText.MatchString(text) || killedText.MatchString(text)
}

func (t *Tracker) async(ctx context.Context, observe func(context.Context)) {
	judged := make(chan struct{})
	t.mu.Lock()
	t.judging[judged] = struct{}{}
	t.mu.Unlock()
	t.pending.Go(func() {
		ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 15*time.Second)
		defer cancel()
		func() {
			defer func() {
				t.mu.Lock()
				delete(t.judging, judged)
				t.mu.Unlock()
				close(judged)
			}()
			observe(ctx)
		}()
		t.save()
	})
}

// Settled returns once every observation taken so far is judged, or when ctx ends. An agent's exit is taken before it is
// judged, so a List in between would not show the stop yet.
func (t *Tracker) Settled(ctx context.Context) {
	t.mu.Lock()
	judging := slices.Collect(maps.Keys(t.judging))
	t.mu.Unlock()
	for _, judged := range judging {
		select {
		case <-judged:
		case <-ctx.Done():
			return
		}
	}
}

// Wait returns once every observation so far is judged.
func (t *Tracker) Wait() { t.pending.Wait() }

func (t *Tracker) local(ctx context.Context, id domain.SessionID) (domain.SessionRecord, bool) {
	rec, ok, err := t.deps.Sessions.GetSession(ctx, id)
	return rec, err == nil && ok && !rec.IsTerminated && rec.MovedTo == nil && rec.MoveStarted == ""
}

// released reports a terminal launch AO ended on purpose, from the moment it decided to rather than once it is gone.
func released(rec domain.SessionRecord) bool {
	launch := rec.Metadata.RuntimeLaunchID
	return launch != "" && rec.Metadata.RuntimeReleasedLaunchID == launch
}

func (t *Tracker) record(rec domain.SessionRecord, cause Cause, at time.Time, blamed reading) {
	if cause == CauseNone {
		return
	}
	if at.IsZero() || at.After(t.deps.Now()) {
		at = t.deps.Now()
	}
	stop := &Stop{SessionID: rec.ID, ProjectID: rec.ProjectID, Kind: rec.Kind, Name: rec.DisplayName, Cause: cause, At: at.UTC()}
	if cause == CauseDisk && blamed.path != "" {
		stop.LowPath, stop.FreeAtStop = blamed.path, blamed.v.Free
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if prev := t.stops[rec.ID]; prev != nil && !prev.Cleared && at.Sub(prev.At) < resumedAfter {
		// One stop can show up twice: the failed turn, then the process.
		return
	}
	t.stops[rec.ID] = stop
	t.deps.Logger.Warn("agent stopped because the computer ran out of a resource", "session", rec.ID, "cause", cause)
}

// settle drops notices whose agent works again or is gone, and disk notices once there is room.
func (t *Tracker) settle(ctx context.Context) {
	for _, stop := range t.snapshot() {
		rec, ok, err := t.deps.Sessions.GetSession(context.WithoutCancel(ctx), stop.SessionID)
		if err != nil {
			continue
		}
		working := rec.Activity.State != domain.ActivityExited && rec.Activity.LastActivityAt.After(stop.At.Add(resumedAfter))
		if !ok || rec.IsTerminated || rec.MovedTo != nil || working {
			t.drop(stop)
			continue
		}
		if stop.Recovered || stop.Cause != CauseDisk || stop.LowPath == "" {
			continue
		}
		v, read := t.readVolume(stop.LowPath)
		if !read {
			continue
		}
		if v.Low() {
			v = t.withReclaimable(stop.LowPath, v, reclaimableFor)
		}
		t.recovered(stop, !v.Low() || (!v.Critical() && v.Free >= stop.FreeAtStop+min(recoverBytes, v.Total/recoverDivisor)))
	}
}

func (t *Tracker) drop(stop Stop) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if cur := t.stops[stop.SessionID]; cur != nil && cur.At.Equal(stop.At) {
		delete(t.stops, stop.SessionID)
	}
}

func (t *Tracker) recovered(stop Stop, room bool) {
	now := t.deps.Now()
	t.mu.Lock()
	defer t.mu.Unlock()
	cur := t.stops[stop.SessionID]
	if cur == nil || !cur.At.Equal(stop.At) {
		return
	}
	switch {
	case !room:
		cur.recoveredSince = time.Time{}
	case cur.recoveredSince.IsZero():
		cur.recoveredSince = now
	case now.Sub(cur.recoveredSince) >= recoveredFor:
		cur.Recovered = true
		t.clearLocked(cur)
	}
}

// clearLocked ends a notice, keeping the stop until its orchestrator has heard of it.
func (t *Tracker) clearLocked(stop *Stop) {
	if stop.Told || stop.Kind != domain.KindWorker || stop.ProjectID == "" {
		delete(t.stops, stop.SessionID)
		return
	}
	stop.Cleared = true
}

// Dismiss ends the notice of a session the person closed.
func (t *Tracker) Dismiss(id domain.SessionID) {
	t.mu.Lock()
	if stop := t.stops[id]; stop != nil {
		t.clearLocked(stop)
	}
	t.mu.Unlock()
	t.save()
}

func (t *Tracker) snapshot() []Stop {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.snapshotLocked()
}

func (t *Tracker) snapshotLocked() []Stop {
	out := make([]Stop, 0, len(t.stops))
	for _, stop := range t.stops {
		out = append(out, *stop)
	}
	slices.SortFunc(out, func(a, b Stop) int {
		if c := a.At.Compare(b.At); c != 0 {
			return c
		}
		return strings.Compare(string(a.SessionID), string(b.SessionID))
	})
	return out
}

// List returns the stops to show, oldest first, and the tightest volume.
func (t *Tracker) List() ([]Stop, Disk) {
	stops := slices.DeleteFunc(t.snapshot(), func(s Stop) bool { return s.Cleared })
	t.mu.Lock()
	defer t.mu.Unlock()
	return stops, t.disk
}

// tell sends each project's orchestrator one message about the workers that stopped together, and tries a failed one
// again after each of tellAgain. While a disk is full it waits: the turn the message starts would stop the orchestrator
// too.
func (t *Tracker) tell(ctx context.Context) {
	if t.deps.Tell == nil {
		return
	}
	now := t.deps.Now()
	type group struct {
		project   domain.ProjectID
		cause     Cause
		recovered bool
	}
	groups := map[group][]Stop{}
	waiting := map[group]bool{}
	var stopped []domain.SessionID
	for _, stop := range t.snapshot() {
		if !stop.Cleared {
			stopped = append(stopped, stop.SessionID)
		}
		if stop.Told || stop.Kind != domain.KindWorker || stop.ProjectID == "" {
			continue
		}
		g := group{stop.ProjectID, stop.Cause, stop.Recovered}
		groups[g] = append(groups[g], stop)
		waiting[g] = waiting[g] || now.Sub(stop.At) < tellAfter || now.Before(stop.tellAt)
	}
	for _, g := range slices.SortedFunc(maps.Keys(groups), func(a, b group) int {
		return strings.Compare(fmt.Sprint(a), fmt.Sprint(b))
	}) {
		if waiting[g] || t.diskFull(groups[g]) {
			continue
		}
		offload := t.deps.Offload != nil && t.deps.Offload(ctx)
		err := t.deps.Tell(ctx, g.project, stopped, orchestratorMessage(groups[g], g.cause, g.recovered, offload))
		t.mu.Lock()
		for _, stop := range groups[g] {
			cur := t.stops[stop.SessionID]
			if cur == nil || !cur.At.Equal(stop.At) {
				continue
			}
			if err != nil && cur.failedTells < len(tellAgain) {
				cur.tellAt = now.Add(tellAgain[cur.failedTells])
				cur.failedTells++
				continue
			}
			cur.Told = true
			if cur.Cleared {
				delete(t.stops, stop.SessionID)
			}
		}
		t.mu.Unlock()
	}
}

// diskFull says whether a volume AO writes to, or one of these stops was on, has practically no room now.
func (t *Tracker) diskFull(stops []Stop) bool {
	paths := slices.Clone(t.deps.Paths)
	for _, stop := range stops {
		if stop.LowPath != "" {
			paths = append(paths, stop.LowPath)
		}
	}
	return slices.ContainsFunc(t.read(paths, reclaimableFor), func(r reading) bool { return r.v.Critical() })
}

func orchestratorMessage(stops []Stop, cause Cause, recovered, offload bool) string {
	ids := make([]string, 0, len(stops))
	for _, stop := range stops {
		ids = append(ids, string(stop.SessionID))
	}
	who, its := "Worker "+ids[0], "Its"
	if len(ids) > 1 {
		who, its = "Workers "+strings.Join(ids[:len(ids)-1], ", ")+" and "+ids[len(ids)-1], "Their"
	}
	what, wait := "disk space", "Do not restart it until space has been freed: it would stop the same way."
	if cause == CauseMemory {
		what, wait = "memory", "Do not restart it while other local agents are running: it could stop the same way."
	}
	if len(ids) > 1 {
		wait = strings.NewReplacer("restart it", "restart them", "it would", "they would", "it could", "they could").Replace(wait)
	}
	if recovered {
		wait = "There is room again, so you can restart what you still need."
	}
	message := fmt.Sprintf("%s stopped because this computer ran out of %s. %s work so far is kept in the worktree. %s", who, what, its, wait)
	if offload && !recovered {
		message += " Before you start other work, run `ao cloud advise --json`: when offload.canOffload is true you may start it in Orchestrator Cloud."
	}
	return message
}

// recoverTerminals finds agents that ended while no daemon was running and nothing could be written: the supervisor
// left the end on the terminal's screen. It stays there, so one already judged is passed over.
func (t *Tracker) recoverTerminals(ctx context.Context) {
	if t.deps.Output == nil {
		return
	}
	recs, err := t.deps.Sessions.ListAllSessions(context.WithoutCancel(ctx))
	if err != nil {
		return
	}
	// An ended session's screen is not read again, so nothing is kept of it.
	launches := map[domain.SessionID]string{}
	for _, rec := range recs {
		if !rec.IsTerminated {
			launches[rec.ID] = rec.Metadata.RuntimeLaunchID
		}
	}
	t.mu.Lock()
	maps.DeleteFunc(t.screens, func(id domain.SessionID, launch string) bool { return launches[id] != launch })
	seen := maps.Clone(t.screens)
	t.mu.Unlock()
	for _, rec := range recs {
		if ctx.Err() != nil {
			return
		}
		if rec.IsTerminated || released(rec) || domain.NormalizeSessionMode(rec.Mode) == domain.SessionModeChat ||
			rec.Metadata.RuntimeLaunchID == "" || rec.Metadata.RuntimeHandleID == "" {
			continue
		}
		screen, err := t.deps.Output(ctx, rec)
		if err != nil {
			continue
		}
		if r, ok := agentexit.ParseUndelivered(screen); ok && r.LaunchID == rec.Metadata.RuntimeLaunchID && seen[rec.ID] != r.LaunchID {
			r.SessionID, r.Output = string(rec.ID), screen
			t.observeExit(ctx, r, func() {
				t.mu.Lock()
				defer t.mu.Unlock()
				t.screens[rec.ID] = r.LaunchID
			})
		}
	}
}
