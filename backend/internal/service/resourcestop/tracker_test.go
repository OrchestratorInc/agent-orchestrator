package resourcestop

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/agentexit"
	"github.com/aoagents/agent-orchestrator/backend/internal/diskspace"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

const gib = 1 << 30

type computer struct {
	t        *testing.T
	mu       sync.Mutex
	now      time.Time
	recs     map[domain.SessionID]domain.SessionRecord
	free     map[string]uint64
	memory   bool
	kills    uint64
	stopping map[domain.SessionID]bool
	screen   string
	told     []string
	skipped  [][]domain.SessionID
	tellErr  error
	tries    int
	offload  bool
	dataDir  string
	// purgeable answers what the system could free on a volume; nil is nothing.
	purgeable func(free uint64) uint64
	// output answers for a terminal's screen; nil is screen.
	output func() (string, error)
}

func newComputer(t *testing.T) *computer {
	return &computer{
		t: t, now: time.Date(2026, 3, 1, 10, 0, 0, 0, time.UTC), dataDir: t.TempDir(),
		recs: map[domain.SessionID]domain.SessionRecord{}, stopping: map[domain.SessionID]bool{},
		free: map[string]uint64{"/data": 100 * gib, "/work": 100 * gib},
	}
}

func (c *computer) GetSession(_ context.Context, id domain.SessionID) (domain.SessionRecord, bool, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	rec, ok := c.recs[id]
	return rec, ok, nil
}

func (c *computer) ListAllSessions(context.Context) ([]domain.SessionRecord, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	var out []domain.SessionRecord
	for _, rec := range c.recs {
		out = append(out, rec)
	}
	return out, nil
}

func (c *computer) add(id domain.SessionID, kind domain.SessionKind, mode domain.SessionMode) {
	rec := domain.SessionRecord{ID: id, ProjectID: "shop", Kind: kind, Mode: mode, DisplayName: "name of " + string(id)}
	rec.Activity = domain.Activity{State: domain.ActivityActive, LastActivityAt: c.now.Add(-time.Minute)}
	rec.Metadata.WorkspacePath = "/work"
	if mode != domain.SessionModeChat {
		rec.Metadata.RuntimeLaunchID, rec.Metadata.RuntimeHandleID = "launch-"+string(id), "pane"
	}
	c.recs[id] = rec
}

func (c *computer) update(id domain.SessionID, change func(*domain.SessionRecord)) {
	c.mu.Lock()
	defer c.mu.Unlock()
	rec := c.recs[id]
	change(&rec)
	c.recs[id] = rec
}

func (c *computer) set(change func()) {
	c.mu.Lock()
	defer c.mu.Unlock()
	change()
}

func (c *computer) tracker() *Tracker {
	return New(Deps{
		DataDir: c.dataDir, Sessions: c, Paths: []string{"/data"},
		Stopping: func(id domain.SessionID) bool { return c.stopping[id] },
		Output: func(context.Context, domain.SessionRecord) (string, error) {
			if c.output != nil {
				return c.output()
			}
			return c.screen, nil
		},
		Tell: func(_ context.Context, _ domain.ProjectID, skip []domain.SessionID, message string) error {
			c.tries++
			if c.tellErr != nil {
				return c.tellErr
			}
			c.told, c.skipped = append(c.told, message), append(c.skipped, skip)
			return nil
		},
		Offload: func(context.Context) bool { return c.offload },
		ReadVolume: func(path string) (diskspace.Volume, error) {
			c.mu.Lock()
			defer c.mu.Unlock()
			free, ok := c.free[path]
			if !ok {
				return diskspace.Volume{}, os.ErrNotExist
			}
			return diskspace.Volume{ID: path, Total: 500 * gib, Free: free}, nil
		},
		Reclaimable: func(_ string, v diskspace.Volume) diskspace.Volume {
			if c.purgeable != nil {
				v.Free = c.purgeable(v.Free)
			}
			return v
		},
		MemoryCritical: func() bool { c.mu.Lock(); defer c.mu.Unlock(); return c.memory },
		OOMKills:       func() (uint64, bool) { c.mu.Lock(); defer c.mu.Unlock(); return c.kills, true },
		Now:            func() time.Time { c.mu.Lock(); defer c.mu.Unlock(); return c.now },
	})
}

func (c *computer) pass(tr *Tracker, d time.Duration) {
	c.set(func() { c.now = c.now.Add(d) })
	tr.Tick(context.Background())
}

func (c *computer) exit(tr *Tracker, id domain.SessionID, code int64, signal int, output string) {
	r := agentexit.Report{SessionID: string(id), LaunchID: c.recs[id].Metadata.RuntimeLaunchID, ExitCode: code, Signal: signal, Output: output, At: c.now}
	tr.ObserveExit(context.Background(), r)
	tr.Wait()
}

func shown(tr *Tracker) string {
	stops, _ := tr.List()
	var out []string
	for _, s := range stops {
		out = append(out, string(s.SessionID)+":"+string(s.Cause))
	}
	return strings.Join(out, " ")
}

func wantShown(t *testing.T, tr *Tracker, want string) {
	t.Helper()
	if got := shown(tr); got != want {
		t.Fatalf("shown = %q, want %q", got, want)
	}
}

func TestSeveralAgentsStopTogether(t *testing.T) {
	c := newComputer(t)
	c.offload = true
	c.add("term", domain.KindWorker, domain.SessionModeTUI)
	c.add("chat", domain.KindWorker, domain.SessionModeChat)
	c.add("lead", domain.KindOrchestrator, domain.SessionModeChat)
	c.free["/work"], c.screen = 0, "ENOSPC: no space left on device, write"
	tr := c.tracker()
	c.exit(tr, "term", 1, 0, "")
	c.pass(tr, time.Second)
	tr.ObserveFailure(context.Background(), "chat", errors.New("ENOSPC: no space left on device"))
	tr.ObserveOwnWrite(context.Background(), "lead", dbError(13))
	tr.Wait()
	wantShown(t, tr, "term:out_of_disk chat:out_of_disk lead:out_of_disk")

	// A message starts a turn, which on a full disk would stop an orchestrator that still runs.
	c.pass(tr, 10*time.Second)
	if len(c.told) != 0 {
		t.Fatalf("told on a full disk: %q", c.told)
	}
	c.free["/work"], c.tellErr = gib/2, errors.New("database is locked")
	c.pass(tr, 5*time.Second)
	if len(c.told) != 0 {
		t.Fatalf("told = %q", c.told)
	}
	c.tellErr = nil
	c.pass(tr, 5*time.Second)
	c.pass(tr, 5*time.Second)
	if len(c.told) != 1 || !strings.Contains(c.told[0], "Workers term and chat stopped because this computer ran out of disk space.") ||
		!strings.Contains(c.told[0], "ao cloud advise") || strings.Contains(c.told[0], "lead") {
		t.Fatalf("told = %q, want one message about both workers", c.told)
	}
	if !strings.Contains(strings.Join(strs(c.skipped[0]), " "), "lead") {
		t.Fatalf("skipped = %v: an orchestrator that stopped itself must not be messaged", c.skipped)
	}
}

func TestStopsSecondsApartAreOneMessage(t *testing.T) {
	c := newComputer(t)
	c.memory = true
	c.add("a", domain.KindWorker, domain.SessionModeTUI)
	c.add("b", domain.KindWorker, domain.SessionModeTUI)
	tr := c.tracker()
	for _, id := range []domain.SessionID{"a", "b"} {
		c.exit(tr, id, 0, 9, "")
		c.pass(tr, 3*time.Second)
	}
	if len(c.told) != 0 {
		t.Fatalf("told too early: %q", c.told)
	}
	c.pass(tr, 3*time.Second)
	if len(c.told) != 1 || !strings.Contains(c.told[0], "Workers a and b stopped because this computer ran out of memory.") {
		t.Fatalf("told = %q, want one message", c.told)
	}
}

func strs(ids []domain.SessionID) (out []string) {
	for _, id := range ids {
		out = append(out, string(id))
	}
	return out
}

func TestStopsAOCausedAreSilent(t *testing.T) {
	c := newComputer(t)
	c.memory = true
	c.free["/work"], c.screen = 0, "no space left on device"
	for _, id := range []domain.SessionID{"stopping", "archived", "released", "moving", "newer", "watch"} {
		c.add(id, domain.KindWorker, domain.SessionModeTUI)
	}
	tr := c.tracker()
	c.stopping["stopping"] = true
	c.update("archived", func(r *domain.SessionRecord) { r.IsTerminated = true })
	c.update("released", func(r *domain.SessionRecord) { r.Metadata.RuntimeReleasedLaunchID = r.Metadata.RuntimeLaunchID })
	c.update("moving", func(r *domain.SessionRecord) { r.MoveStarted = "move" })
	for _, id := range []domain.SessionID{"stopping", "archived", "released", "moving"} {
		c.exit(tr, id, 0, 9, "")
	}
	tr.ObserveExit(context.Background(), agentexit.Report{SessionID: "newer", LaunchID: "an-older-launch", Signal: 9, At: c.now})
	tr.Wait()
	wantShown(t, tr, "")
	c.exit(tr, "watch", 0, 9, "")
	wantShown(t, tr, "watch:out_of_memory")
}

func TestTheReadingJustBeforeTheStopCounts(t *testing.T) {
	c := newComputer(t)
	c.add("w", domain.KindWorker, domain.SessionModeTUI)
	tr := c.tracker()
	c.free["/work"], c.memory, c.screen = 0, true, "write failed: no space left on device"
	c.pass(tr, time.Second)
	// The agent's files and memory went with it.
	c.free["/work"], c.memory = 100*gib, false
	c.set(func() { c.now = c.now.Add(10 * time.Second) })
	c.exit(tr, "w", 1, 0, "")
	wantShown(t, tr, "w:out_of_disk")
	tr.Dismiss("w")
	said := c.screen
	c.screen = ""
	c.exit(tr, "w", 1, 0, "")
	wantShown(t, tr, "w:out_of_disk")
	c.screen = said
	tr.Dismiss("w")
	c.exit(tr, "w", 0, 9, "")
	wantShown(t, tr, "w:out_of_memory")

	// Long after, the same words prove nothing.
	tr.Dismiss("w")
	c.pass(tr, 10*time.Minute)
	c.exit(tr, "w", 1, 0, "")
	c.exit(tr, "w", 0, 9, "")
	wantShown(t, tr, "")
	c.kills++
	c.exit(tr, "w", 0, 9, "")
	wantShown(t, tr, "w:out_of_memory")
}

func TestSpaceTheSystemCanFreeIsRoom(t *testing.T) {
	const mib = 1 << 20
	start := func() (*computer, *Tracker) {
		c := newComputer(t)
		c.add("w", domain.KindWorker, domain.SessionModeTUI)
		c.free["/work"] = 100 * mib
		return c, c.tracker()
	}

	t.Run("room the system makes on demand", func(t *testing.T) {
		c, tr := start()
		c.purgeable = func(free uint64) uint64 { return free + 20*gib }
		c.pass(tr, time.Second)
		c.exit(tr, "w", 134, 0, "Aborted")
		wantShown(t, tr, "")
	})
	t.Run("space freed while the system answers is not more of it", func(t *testing.T) {
		c, tr := start()
		c.purgeable = func(uint64) uint64 {
			c.set(func() { c.free["/work"] = gib })
			return gib
		}
		c.pass(tr, time.Second)
		c.purgeable = nil
		c.free["/work"] = 0
		c.exit(tr, "w", 134, 0, "Aborted")
		wantShown(t, tr, "w:out_of_disk")
	})
	t.Run("the system freed it and it is used up too", func(t *testing.T) {
		c, tr := start()
		c.purgeable = func(free uint64) uint64 { return free + 20*gib }
		c.pass(tr, time.Second)
		c.purgeable = nil
		c.free["/work"] = 0
		c.set(func() { c.now = c.now.Add(10 * time.Second) })
		c.exit(tr, "w", 134, 0, "Aborted")
		wantShown(t, tr, "w:out_of_disk")
	})
}

func TestADiskTheSessionDoesNotUseIsNoCause(t *testing.T) {
	c := newComputer(t)
	c.add("w", domain.KindWorker, domain.SessionModeTUI)
	c.add("elsewhere", domain.KindWorker, domain.SessionModeTUI)
	c.update("elsewhere", func(r *domain.SessionRecord) { r.Metadata.WorkspacePath = "/other" })
	c.free["/other"], c.screen = 0, "no space left on device"
	tr := c.tracker()
	c.pass(tr, time.Second)
	c.exit(tr, "w", 1, 0, "")
	c.exit(tr, "elsewhere", 1, 0, "")
	wantShown(t, tr, "elsewhere:out_of_disk")
}

func TestNoticeEnds(t *testing.T) {
	c := newComputer(t)
	c.add("w", domain.KindWorker, domain.SessionModeTUI)
	c.free["/work"], c.screen = 0, "no space left on device"
	tr := c.tracker()
	stop := func() {
		t.Helper()
		c.update("w", func(r *domain.SessionRecord) {
			r.IsTerminated = false
			r.Activity = domain.Activity{State: domain.ActivityExited, LastActivityAt: c.now}
		})
		c.exit(tr, "w", 1, 0, "")
		c.pass(tr, 10*time.Second)
		wantShown(t, tr, "w:out_of_disk")
	}
	stop()
	c.free["/work"] = gib / 2
	c.pass(tr, time.Minute)
	c.pass(tr, time.Minute)
	wantShown(t, tr, "w:out_of_disk")
	c.free["/work"] = 2 * gib
	c.pass(tr, 5*time.Second)
	c.free["/work"] = 0
	c.pass(tr, 5*time.Second)
	c.free["/work"] = 2 * gib
	c.pass(tr, 19*time.Second)
	c.pass(tr, 19*time.Second)
	wantShown(t, tr, "w:out_of_disk")
	c.pass(tr, time.Second)
	wantShown(t, tr, "")

	c.free["/work"] = 0
	stop()
	c.update("w", func(r *domain.SessionRecord) {
		r.Activity = domain.Activity{State: domain.ActivityActive, LastActivityAt: c.now}
	})
	c.pass(tr, time.Second)
	wantShown(t, tr, "")

	stop()
	c.update("w", func(r *domain.SessionRecord) { r.IsTerminated = true })
	c.pass(tr, time.Second)
	wantShown(t, tr, "")
}

func TestRestartKeepsStopsAndFindsTheOnesItMissed(t *testing.T) {
	c := newComputer(t)
	for _, id := range []domain.SessionID{"before", "noted", "onscreen"} {
		c.add(id, domain.KindWorker, domain.SessionModeTUI)
	}
	c.free["/work"], c.screen = 0, "no space left on device"
	tr := c.tracker()
	info, err := os.Stat(filepath.Join(c.dataDir, "resource-stops.json"))
	if err != nil || info.Size() != stateBytes {
		t.Fatalf("state file = %v, %v; want it made at full size before it is needed", info, err)
	}
	c.exit(tr, "before", 1, 0, "")

	noted := agentexit.Report{SessionID: "noted", LaunchID: "launch-noted", ExitCode: 1, At: c.now}
	if err := agentexit.Deliver(context.Background(), filepath.Join(c.dataDir, "no-daemon.json"), c.dataDir, noted); err != nil {
		t.Fatal(err)
	}
	c.screen = "ENOSPC: no space left on device\n" + agentexit.Undelivered(agentexit.Report{LaunchID: "launch-onscreen", ExitCode: 1, At: c.now})
	ctx, cancel := context.WithCancel(context.Background())
	tr = c.tracker()
	done := tr.Start(ctx)
	deadline := time.Now().Add(5 * time.Second)
	for shown(tr) != "before:out_of_disk noted:out_of_disk onscreen:out_of_disk" && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	cancel()
	<-done
	wantShown(t, tr, "before:out_of_disk noted:out_of_disk onscreen:out_of_disk")
}

func TestAMessageThatFailsIsTriedAFewTimes(t *testing.T) {
	c := newComputer(t)
	c.memory, c.tellErr = true, errors.New("the terminal is gone")
	c.add("w", domain.KindWorker, domain.SessionModeTUI)
	tr := c.tracker()
	c.exit(tr, "w", 0, 9, "")
	for range 12 {
		c.pass(tr, 5*time.Second)
	}
	if c.tries != 3 {
		t.Fatalf("tried %d times in the first minute, want 3", c.tries)
	}
	for range 12 * 60 {
		c.pass(tr, 5*time.Second)
	}
	if c.tries != 5 {
		t.Fatalf("tried %d times in an hour, want 5", c.tries)
	}
	wantShown(t, tr, "w:out_of_memory")
	c.pass(c.tracker(), 5*time.Second)
	if c.tries != 5 {
		t.Fatal("a restarted daemon started over")
	}
}

func TestAnOldReportIsNotJudgedByTheDiskOfNow(t *testing.T) {
	c := newComputer(t)
	c.add("w", domain.KindWorker, domain.SessionModeTUI)
	c.free["/work"], c.memory, c.screen = 0, true, "Error: boom"
	tr := c.tracker()
	old := agentexit.Report{SessionID: "w", LaunchID: "launch-w", ExitCode: 1, At: c.now.Add(-20 * time.Hour)}
	killed := old
	killed.ExitCode, killed.Signal = 0, 9
	for _, r := range []agentexit.Report{old, killed} {
		tr.ObserveExit(context.Background(), r)
		tr.Wait()
		wantShown(t, tr, "")
	}
	killed.MemoryCritical = true
	tr.ObserveExit(context.Background(), killed)
	tr.Wait()
	wantShown(t, tr, "w:out_of_memory")
	tr.Dismiss("w")
	c.screen = "ENOSPC: no space left on device, write"
	tr.ObserveExit(context.Background(), old)
	tr.Wait()
	wantShown(t, tr, "w:out_of_disk")
}

func TestAClosedNoticeSaysNothingAboutRoom(t *testing.T) {
	const closed, room = "Do not restart it until space has been freed", "There is room again"
	for _, tc := range []struct {
		name    string
		free    uint64
		tellErr error
		want    string
	}{
		{"the disk is still low", gib, nil, closed},
		{"room came back before the message went out", 100 * gib, errors.New("database is locked"), room},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c := newComputer(t)
			c.add("w", domain.KindWorker, domain.SessionModeTUI)
			c.free["/work"], c.screen, c.tellErr = 0, "no space left on device", tc.tellErr
			tr := c.tracker()
			c.exit(tr, "w", 1, 0, "")
			tr.Dismiss("w")
			wantShown(t, tr, "")
			c.free["/work"] = tc.free
			for range 6 {
				c.pass(tr, 10*time.Second)
			}
			c.tellErr = nil
			c.pass(tr, 10*time.Minute)
			c.pass(tr, time.Minute)
			if len(c.told) != 1 || !strings.Contains(c.told[0], tc.want) {
				t.Fatalf("told = %q, want one message with %q", c.told, tc.want)
			}
		})
	}
}

func TestAVolumeThatNeverAnswersIsAskedOnce(t *testing.T) {
	c := newComputer(t)
	c.add("w", domain.KindWorker, domain.SessionModeTUI)
	tr := c.tracker()
	read, answer := tr.deps.ReadVolume, make(chan struct{})
	var asked atomic.Int32
	tr.deps.ReadVolume = func(path string) (diskspace.Volume, error) {
		if path == "/work" {
			asked.Add(1)
			<-answer
		}
		return read(path)
	}
	for range 3 {
		c.pass(tr, 5*time.Second)
	}
	if got := asked.Load(); got != 1 {
		t.Fatalf("asked %d times while the first read hangs, want 1", got)
	}
	c.free["/work"] = 0
	close(answer)
	for deadline := time.Now().Add(5 * time.Second); time.Now().Before(deadline); time.Sleep(10 * time.Millisecond) {
		c.pass(tr, 5*time.Second)
		if _, disk := tr.List(); disk.Low {
			return
		}
	}
	t.Fatal("a volume that answers again is not read")
}

func TestAStopOnADiskThatHasRoomAgainEndsByItself(t *testing.T) {
	c := newComputer(t)
	c.add("w", domain.KindWorker, domain.SessionModeTUI)
	c.free["/work"], c.screen = 0, "no space left on device"
	tr := c.tracker()
	c.pass(tr, time.Second)
	c.free["/work"] = 100 * gib
	c.exit(tr, "w", 1, 0, "")
	wantShown(t, tr, "w:out_of_disk")
	for range 6 {
		c.pass(tr, 5*time.Second)
	}
	wantShown(t, tr, "")
}

func TestAClosedNoticeStaysClosedThoughTheScreenStillTellsOfIt(t *testing.T) {
	c := newComputer(t)
	c.add("w", domain.KindWorker, domain.SessionModeTUI)
	c.free["/work"] = 0
	c.screen = "ENOSPC: no space left on device\n" + agentexit.Undelivered(agentexit.Report{LaunchID: "launch-w", ExitCode: 1, At: c.now})
	start := func() *Tracker {
		c.now = c.now.Add(time.Minute)
		tr := c.tracker()
		tr.recoverTerminals(context.Background())
		tr.Wait()
		tr.save()
		return tr
	}
	tr := start()
	wantShown(t, tr, "w:out_of_disk")
	tr.Dismiss("w")
	c.tellErr = nil
	c.free["/work"] = 2 * gib
	c.pass(tr, 10*time.Second)
	c.free["/work"] = 0
	wantShown(t, start(), "")

	c.update("w", func(rec *domain.SessionRecord) { rec.Metadata.RuntimeLaunchID = "launch-2" })
	c.screen = "ENOSPC: no space left on device\n" + agentexit.Undelivered(agentexit.Report{LaunchID: "launch-2", ExitCode: 1, At: c.now})
	wantShown(t, start(), "w:out_of_disk")
}

func TestAnEndedSessionLeavesNothingInTheSavedState(t *testing.T) {
	c := newComputer(t)
	c.add("w", domain.KindWorker, domain.SessionModeTUI)
	c.add("open", domain.KindWorker, domain.SessionModeTUI)
	c.free["/work"] = 0
	start := func() string {
		tr := c.tracker()
		tr.recoverTerminals(context.Background())
		tr.Wait()
		tr.save()
		body, err := os.ReadFile(tr.statePath())
		if err != nil {
			t.Fatal(err)
		}
		return string(body)
	}
	c.screen = agentexit.Undelivered(agentexit.Report{LaunchID: "launch-w", ExitCode: 1, At: c.now})
	if body := start(); !strings.Contains(body, `"w":"launch-w"`) {
		t.Fatalf("the end read from the screen was not kept: %s", body)
	}
	c.update("w", func(r *domain.SessionRecord) { r.IsTerminated = true })
	c.screen = agentexit.Undelivered(agentexit.Report{LaunchID: "launch-open", ExitCode: 1, At: c.now})
	if body := start(); strings.Contains(body, `"w":"launch-w"`) || !strings.Contains(body, `"open":"launch-open"`) {
		t.Fatalf("want only the open session's end: %s", body)
	}
}

// The app reads the list before it starts a stopped agent again, which can be while the exit is still being judged.
func TestSettledWaitsForAnExitStillBeingJudged(t *testing.T) {
	c := newComputer(t)
	c.add("w", domain.KindWorker, domain.SessionModeTUI)
	c.free["/work"] = 0
	judging, judge := make(chan struct{}), make(chan struct{})
	c.output = func() (string, error) {
		close(judging)
		<-judge
		return "ENOSPC: no space left on device", nil
	}
	tr := c.tracker()
	tr.Settled(context.Background()) // Nothing to wait for.
	tr.ObserveExit(context.Background(), agentexit.Report{SessionID: "w", LaunchID: "launch-w", ExitCode: 1, At: c.now})
	<-judging

	short, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer cancel()
	tr.Settled(short)
	if short.Err() == nil {
		t.Fatal("Settled returned while the exit was still being judged")
	}
	wantShown(t, tr, "")

	settled := make(chan struct{})
	go func() { tr.Settled(context.Background()); close(settled) }()
	close(judge)
	select {
	case <-settled:
	case <-time.After(10 * time.Second):
		t.Fatal("Settled did not return once the exit was judged")
	}
	wantShown(t, tr, "w:out_of_disk")
	tr.Wait()
}

func TestAStopOnAScreenIsNotLostBeforeItIsJudged(t *testing.T) {
	marker := func(c *computer) string {
		return "ENOSPC: no space left on device\n" + agentexit.Undelivered(agentexit.Report{LaunchID: "launch-w", ExitCode: 1, At: c.now})
	}
	found := func(t *testing.T, c *computer) {
		t.Helper()
		next := c.tracker()
		next.recoverTerminals(context.Background())
		next.Wait()
		wantShown(t, next, "w:out_of_disk")
	}
	t.Run("the screen could not be read", func(t *testing.T) {
		c := newComputer(t)
		c.add("w", domain.KindWorker, domain.SessionModeTUI)
		c.free["/work"], c.screen = 0, marker(c)
		c.now = c.now.Add(time.Minute)
		c.output = func() (string, error) { return "", errors.New("no terminal yet") }
		tr := c.tracker()
		tr.recoverTerminals(context.Background())
		tr.Wait()
		tr.save()
		c.output = nil
		found(t, c)
	})
	t.Run("the daemon ended first", func(t *testing.T) {
		c := newComputer(t)
		c.add("w", domain.KindWorker, domain.SessionModeTUI)
		c.free["/work"], c.screen = 0, marker(c)
		c.now = c.now.Add(time.Minute)
		var reads atomic.Int32
		judging, judge := make(chan struct{}), make(chan struct{})
		c.output = func() (string, error) {
			if reads.Add(1) == 2 {
				close(judging)
				<-judge
			}
			return c.screen, nil
		}
		tr := c.tracker()
		defer func() {
			close(judge)
			tr.Wait()
		}()
		tr.recoverTerminals(context.Background())
		<-judging
		tr.save()
		found(t, c)
	})
}
