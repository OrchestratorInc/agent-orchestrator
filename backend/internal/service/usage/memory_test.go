package usage

import (
	"context"
	"errors"
	"slices"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/procmem"
)

type memStore struct{ recs []domain.SessionRecord }

func (s memStore) ListLiveSessions(context.Context) ([]domain.SessionRecord, error) {
	return slices.DeleteFunc(slices.Clone(s.recs), func(rec domain.SessionRecord) bool { return rec.IsTerminated }), nil
}

type memRuntime struct{ roots map[string][]int }

func (r memRuntime) ProcessRootPIDs(_ context.Context, h ports.RuntimeHandle) ([]int, error) {
	if h.ID == "broken" {
		return nil, errors.New("probe failed")
	}
	return r.roots[h.ID], nil
}

const psTable = `
  100     1   900 tmux: server
  200   100  3000 bash
  300   200 1600000 claude
  400   100  2500 bash
`

func newTestMemoryReader(t *testing.T, recs []domain.SessionRecord, snapshots *int) *MemoryReader {
	t.Helper()
	return NewMemoryReader(MemoryReaderDeps{
		Store:   memStore{recs: recs},
		Runtime: memRuntime{roots: map[string][]int{"a": {200}, "b": {400}, "gone": {9999}}},
		Snapshot: func(context.Context) (*procmem.Table, error) {
			*snapshots++
			return procmem.Parse(psTable)
		},
		ChatHostPID: func(id domain.SessionID) (int, bool) {
			if id == "s-chat" {
				return 400, true
			}
			return 0, false
		},
		Now:      func() time.Time { return time.Unix(1000, 0) },
		CacheTTL: 2 * time.Second,
	})
}

func TestListMemoryMeasuresChatSessionsByHostPID(t *testing.T) {
	recs := []domain.SessionRecord{
		{ID: "s-chat", Mode: domain.SessionModeChat},
		{ID: "s-chat-gone", Mode: domain.SessionModeChat},
	}
	var snapshots int
	items, err := newTestMemoryReader(t, recs, &snapshots).ListMemory(context.Background(), "")
	if err != nil {
		t.Fatal(err)
	}
	if len(items) != 1 || items[0].SessionID != "s-chat" || items[0].RSSBytes != 2500*1024 {
		t.Fatalf("items = %+v, want only s-chat at 2500 KiB", items)
	}
}

func TestListMemorySkipsTerminatedAndUnprobeable(t *testing.T) {
	recs := []domain.SessionRecord{
		{ID: "s-a", Metadata: domain.SessionMetadata{RuntimeHandleID: "a"}},
		{ID: "s-b", Metadata: domain.SessionMetadata{RuntimeHandleID: "b"}, IsTerminated: true},
		{ID: "s-none"},
		{ID: "s-broken", Metadata: domain.SessionMetadata{RuntimeHandleID: "broken"}},
		{ID: "s-gone", Metadata: domain.SessionMetadata{RuntimeHandleID: "gone"}},
	}
	var snapshots int
	items, err := newTestMemoryReader(t, recs, &snapshots).ListMemory(context.Background(), "")
	if err != nil {
		t.Fatal(err)
	}
	if len(items) != 1 || items[0].SessionID != "s-a" {
		t.Fatalf("items = %+v, want only s-a", items)
	}
	if items[0].RSSBytes != (3000+1600000)*1024 || items[0].ProcessCount != 2 {
		t.Fatalf("reading = %+v", items[0])
	}
	if items[0].SampledAt != time.Unix(1000, 0) {
		t.Fatalf("sampledAt = %v", items[0].SampledAt)
	}
}

func TestListMemoryKeepsToTheProject(t *testing.T) {
	recs := []domain.SessionRecord{
		{ID: "s-a", ProjectID: "one", Metadata: domain.SessionMetadata{RuntimeHandleID: "a"}},
		{ID: "s-b", ProjectID: "two", Metadata: domain.SessionMetadata{RuntimeHandleID: "b"}},
	}
	var snapshots int
	items, err := newTestMemoryReader(t, recs, &snapshots).ListMemory(context.Background(), "two")
	if err != nil || len(items) != 1 || items[0].SessionID != "s-b" {
		t.Fatalf("items = %+v, %v; want only s-b", items, err)
	}
}

func TestListMemoryCachesProcessTable(t *testing.T) {
	recs := []domain.SessionRecord{{ID: "s-a", Metadata: domain.SessionMetadata{RuntimeHandleID: "a"}}}
	var snapshots int
	r := newTestMemoryReader(t, recs, &snapshots)
	for range 3 {
		if _, err := r.ListMemory(context.Background(), ""); err != nil {
			t.Fatal(err)
		}
	}
	if snapshots != 1 {
		t.Fatalf("snapshots = %d, want 1 within cache ttl", snapshots)
	}
}

func TestListMemoryUnsupportedPassesThrough(t *testing.T) {
	r := NewMemoryReader(MemoryReaderDeps{
		Store: memStore{}, Runtime: memRuntime{},
		Snapshot: func(context.Context) (*procmem.Table, error) { return nil, procmem.ErrUnsupported },
	})
	if _, err := r.ListMemory(context.Background(), ""); !errors.Is(err, procmem.ErrUnsupported) {
		t.Fatalf("err = %v, want ErrUnsupported", err)
	}
}

func TestAppMemorySumsAppRootsAndSessionsOnce(t *testing.T) {
	recs := []domain.SessionRecord{
		{ID: "s-a", Metadata: domain.SessionMetadata{RuntimeHandleID: "a"}},
		{ID: "s-b", Metadata: domain.SessionMetadata{RuntimeHandleID: "b"}, IsTerminated: true},
	}
	var snapshots int
	reader := newTestMemoryReader(t, recs, &snapshots)
	// The tmux server (100) already contains session a (200 → 300) and the
	// terminated session's shell (400); every pid must count exactly once.
	reader.deps.AppRootPIDs = func() []int { return []int{100} }
	app, err := reader.AppMemory(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	want := uint64(900+3000+1600000+2500) * 1024
	if app.RSSBytes != want || app.ProcessCount != 4 {
		t.Fatalf("app = %+v, want %d bytes across 4 processes", app, want)
	}
}

func TestAppMemoryWithoutAppRootsCountsLiveSessionsOnly(t *testing.T) {
	recs := []domain.SessionRecord{
		{ID: "s-a", Metadata: domain.SessionMetadata{RuntimeHandleID: "a"}},
		{ID: "s-b", Metadata: domain.SessionMetadata{RuntimeHandleID: "b"}, IsTerminated: true},
	}
	var snapshots int
	app, err := newTestMemoryReader(t, recs, &snapshots).AppMemory(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if want := uint64(3000+1600000) * 1024; app.RSSBytes != want || app.ProcessCount != 2 {
		t.Fatalf("app = %+v, want %d bytes across 2 processes", app, want)
	}
}

func TestListMemoryReportsCPUAsRateBetweenSamples(t *testing.T) {
	recs := []domain.SessionRecord{{ID: "s-a", Metadata: domain.SessionMetadata{RuntimeHandleID: "a"}}}
	tables := []string{
		"200 100 3000 00:00:10 bash\n300 200 1600000 00:01:00 claude\n",
		"200 100 3000 00:00:10 bash\n300 200 1600000 00:01:04 claude\n",
	}
	now := time.Unix(1000, 0)
	var calls int
	r := NewMemoryReader(MemoryReaderDeps{
		Store:   memStore{recs: recs},
		Runtime: memRuntime{roots: map[string][]int{"a": {200}}},
		Snapshot: func(context.Context) (*procmem.Table, error) {
			calls++
			return procmem.Parse(tables[calls-1])
		},
		Now: func() time.Time { return now },
	})
	first, err := r.ListMemory(context.Background(), "")
	if err != nil {
		t.Fatal(err)
	}
	if first[0].CPUPercent != 0 {
		t.Fatalf("first sample cpu = %v, want 0 (no rate yet)", first[0].CPUPercent)
	}
	now = now.Add(8 * time.Second)
	second, err := r.ListMemory(context.Background(), "")
	if err != nil {
		t.Fatal(err)
	}
	// 4s of CPU over 8s: half a core, all of it claude's.
	if second[0].CPUPercent != 50 || second[0].Processes[1].CPUPercent != 50 || second[0].Processes[0].CPUPercent != 0 {
		t.Fatalf("second sample = %+v, want 50%% on claude", second[0])
	}
}

func TestSystemMemoryDerivesSwapRateFromCounters(t *testing.T) {
	now := time.Unix(1000, 0)
	pages := uint64(100)
	busy, idle := uint64(500), uint64(1000)
	r := NewMemoryReader(MemoryReaderDeps{Store: memStore{}, Runtime: memRuntime{}, Now: func() time.Time { return now }})
	r.ReadSystem = func() (procmem.System, error) {
		return procmem.System{
			TotalBytes: 16 << 30, AvailableBytes: 4 << 30, SwapTotalBytes: 8 << 30, SwapUsedBytes: 1 << 30,
			SwapPages: pages, SwapPageBytes: 4096, CPUCount: 8, Load1: 2.5, CPUBusyTicks: busy, CPUTotalTicks: busy + idle,
		}, nil
	}
	first, err := r.SystemMemory(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if first.SwapBytesPerSec != 0 || first.CPUPercent != 0 || first.SwapUsedBytes != 1<<30 || first.CPUCount != 8 || first.Load1 != 2.5 {
		t.Fatalf("first = %+v", first)
	}
	// Nothing earlier to measure against: the zero is unknown, and the graph
	// must be able to tell it from an idle machine.
	if first.CPUMeasured {
		t.Fatal("first sample must not claim a measured CPU rate")
	}
	pages += 1024                   // 4 MiB in 2s
	busy, idle = busy+300, idle+300 // half the elapsed ticks were busy
	now = now.Add(2 * time.Second)
	second, err := r.SystemMemory(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if second.SwapBytesPerSec != 2<<20 {
		t.Fatalf("swap rate = %v, want 2 MiB/s", second.SwapBytesPerSec)
	}
	if second.CPUPercent != 50 || !second.CPUMeasured {
		t.Fatalf("cpu = %v measured=%v, want 50 measured", second.CPUPercent, second.CPUMeasured)
	}
}

// TestSystemMemoryDerivesSwapRateFromReportedPageSize guards against
// hardcoding 4 KiB pages: on Apple Silicon vm_stat reports 16 KiB pages, and
// the swap rate must scale with whatever page size this reading carries.
func TestSystemMemoryDerivesSwapRateFromReportedPageSize(t *testing.T) {
	now := time.Unix(2000, 0)
	pages := uint64(100)
	r := NewMemoryReader(MemoryReaderDeps{Store: memStore{}, Runtime: memRuntime{}, Now: func() time.Time { return now }})
	r.ReadSystem = func() (procmem.System, error) {
		return procmem.System{TotalBytes: 16 << 30, AvailableBytes: 4 << 30, SwapPages: pages, SwapPageBytes: 16384, CPUCount: 8}, nil
	}
	if _, err := r.SystemMemory(context.Background()); err != nil {
		t.Fatal(err)
	}
	pages += 1024 // 16 MiB at a 16 KiB page size, in 2s
	now = now.Add(2 * time.Second)
	second, err := r.SystemMemory(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if second.SwapBytesPerSec != 8<<20 {
		t.Fatalf("swap rate = %v, want 8 MiB/s at a 16 KiB page size", second.SwapBytesPerSec)
	}
}

// TestSystemMemorySharesOneReadingWithinCacheTTL guards the host read's cost:
// on macOS each read runs vm_stat, and every open window polls this, so
// callers inside CacheTTL must share one reading rather than each run their own.
func TestSystemMemorySharesOneReadingWithinCacheTTL(t *testing.T) {
	now := time.Unix(2000, 0)
	reads := 0
	r := NewMemoryReader(MemoryReaderDeps{Store: memStore{}, Runtime: memRuntime{}, Now: func() time.Time { return now }, CacheTTL: 2 * time.Second})
	r.ReadSystem = func() (procmem.System, error) {
		reads++
		return procmem.System{TotalBytes: 16 << 30, AvailableBytes: uint64(reads) << 30, CPUCount: 8}, nil
	}
	first, err := r.SystemMemory(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	now = now.Add(time.Second)
	second, err := r.SystemMemory(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if reads != 1 || second.AvailableBytes != first.AvailableBytes {
		t.Fatalf("reads = %d, available %d then %d; want one shared reading", reads, first.AvailableBytes, second.AvailableBytes)
	}
	now = now.Add(2 * time.Second)
	third, err := r.SystemMemory(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if reads != 2 || third.AvailableBytes != 2<<30 {
		t.Fatalf("reads = %d, available %d; want a fresh reading after the TTL", reads, third.AvailableBytes)
	}
}

func TestSystemMemoryDerivesCPUFromTheProcessTableWhenTheHostHasNoTicks(t *testing.T) {
	// macOS today: ReadSystem cannot report system-wide ticks (no cgo), so
	// SystemMemory must fall back to what it already samples for the session
	// rows: every process's own CPU-seconds, divided by elapsed time and core
	// count to land in the same 0..100 range a tick counter would give.
	now := time.Unix(2000, 0)
	table, err := procmem.Parse("100 1 900 00:00:10 launchd\n200 100 3000 00:00:00 claude\n")
	if err != nil {
		t.Fatal(err)
	}
	r := NewMemoryReader(MemoryReaderDeps{
		Store: memStore{}, Runtime: memRuntime{}, Now: func() time.Time { return now },
		Snapshot: func(context.Context) (*procmem.Table, error) { return table, nil },
	})
	r.ReadSystem = func() (procmem.System, error) {
		return procmem.System{TotalBytes: 16 << 30, AvailableBytes: 4 << 30, CPUCount: 4}, nil
	}
	first, err := r.SystemMemory(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if first.CPUPercent != 0 {
		t.Fatalf("first sample has nothing to compare against, want 0, got %v", first.CPUPercent)
	}

	// 4 seconds of CPU across all processes over 2 elapsed seconds, on 4
	// cores: 4 core-seconds used / (2s * 4 cores) = 50%.
	table, err = procmem.Parse("100 1 900 00:00:14 launchd\n200 100 3000 00:00:00 claude\n")
	if err != nil {
		t.Fatal(err)
	}
	now = now.Add(2 * time.Second)
	second, err := r.SystemMemory(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if second.CPUPercent != 50 {
		t.Fatalf("cpu = %v, want 50", second.CPUPercent)
	}
}

func TestSystemMemoryCPUFallbackNeverExceedsOneHundred(t *testing.T) {
	now := time.Unix(3000, 0)
	table, err := procmem.Parse("100 1 900 00:00:00 a\n")
	if err != nil {
		t.Fatal(err)
	}
	r := NewMemoryReader(MemoryReaderDeps{
		Store: memStore{}, Runtime: memRuntime{}, Now: func() time.Time { return now },
		Snapshot: func(context.Context) (*procmem.Table, error) { return table, nil },
	})
	r.ReadSystem = func() (procmem.System, error) {
		return procmem.System{TotalBytes: 1, AvailableBytes: 1, CPUCount: 1}, nil
	}
	if _, err := r.SystemMemory(context.Background()); err != nil {
		t.Fatal(err)
	}
	// One process alone used far more than one core's worth of wall time.
	table, err = procmem.Parse("100 1 900 00:03:00 a\n")
	if err != nil {
		t.Fatal(err)
	}
	now = now.Add(1 * time.Second)
	out, err := r.SystemMemory(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if out.CPUPercent != 100 {
		t.Fatalf("cpu = %v, want capped at 100", out.CPUPercent)
	}
}

func TestAppMemoryOwnExcludesSessionsUnderTheDaemon(t *testing.T) {
	recs := []domain.SessionRecord{{ID: "s-a", Metadata: domain.SessionMetadata{RuntimeHandleID: "a"}}}
	var snapshots int
	reader := newTestMemoryReader(t, recs, &snapshots)
	// The tmux server (100) is the daemon's child in practice; session a
	// (200 → 300) hangs under it. Own must not count the session's 1.6 GB.
	reader.deps.AppRootPIDs = func() []int { return []int{100} }
	app, err := reader.AppMemory(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if want := uint64(900+2500) * 1024; app.Own.RSSBytes != want || app.Own.ProcessCount != 2 {
		t.Fatalf("own = %+v, want %d bytes across 2 processes (tmux + the other shell)", app.Own, want)
	}
	if want := uint64(900+3000+1600000+2500) * 1024; app.RSSBytes != want {
		t.Fatalf("total = %d, want %d", app.RSSBytes, want)
	}
}

// reviewerHandleStore fakes the review store's live-handle listing.
type reviewerHandleStore struct{ handles []domain.ReviewerHandle }

func (s reviewerHandleStore) ListLiveReviewerHandles(context.Context) ([]domain.ReviewerHandle, error) {
	return s.handles, nil
}

// TestAppMemoryIncludesDetachedReviewerRoot covers issue #5948: a reviewer
// pane has no session row, is not necessarily a descendant of the daemon,
// and can outlive the worker that spawned it. AppMemory must still find it
// (through the review record, not the session-root walk) and report it
// separately enough to name in a "why is AO using memory" breakdown.
func TestAppMemoryIncludesDetachedReviewerRoot(t *testing.T) {
	// 100 (tmux server) -> 200 (worker's shell) -> 300 (claude): the live
	// worker's tree, same as the other fixtures. 500 -> 600 is the reviewer:
	// PPID 1, reparented to init, no relation to 100 at all — exactly what a
	// detached reviewer host looks like once nothing is tracking it anymore.
	table := `
  100     1   900 tmux: server
  200   100  3000 bash
  300   200 1600000 claude
  500     1   700 reviewer-pty-host
  600   500 50000 claude
`
	recs := []domain.SessionRecord{{ID: "s-a", Metadata: domain.SessionMetadata{RuntimeHandleID: "a"}}}
	var snapshots int
	reader := NewMemoryReader(MemoryReaderDeps{
		Store: memStore{recs: recs},
		Runtime: memRuntime{roots: map[string][]int{
			"a": {200}, "reviewer-handle": {500},
		}},
		Reviewers: reviewerHandleStore{handles: []domain.ReviewerHandle{
			{ReviewID: "rv-1", SessionID: "s-a", Harness: domain.ReviewerHarness("claude"), HandleID: "reviewer-handle"},
		}},
		Snapshot: func(context.Context) (*procmem.Table, error) {
			snapshots++
			return procmem.Parse(table)
		},
		Now:      func() time.Time { return time.Unix(1000, 0) },
		CacheTTL: 2 * time.Second,
	})
	reader.deps.AppRootPIDs = func() []int { return []int{100} }

	app, err := reader.AppMemory(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	ao := uint64(900) * 1024
	worker := uint64(3000+1600000) * 1024
	reviewer := uint64(700+50000) * 1024
	if want := ao + worker + reviewer; app.RSSBytes != want {
		t.Fatalf("AppMemory = %d, want AO own + worker tree + reviewer tree = %d", app.RSSBytes, want)
	}
	if app.ProcessCount != 5 {
		t.Fatalf("ProcessCount = %d, want 5 (tmux, worker's shell + claude, reviewer's host + claude)", app.ProcessCount)
	}
	if len(app.Reviewers) != 1 {
		t.Fatalf("Reviewers = %+v, want exactly one entry so it can be named separately", app.Reviewers)
	}
	rv := app.Reviewers[0]
	if rv.ReviewID != "rv-1" || rv.SessionID != "s-a" || rv.Harness != domain.ReviewerHarness("claude") {
		t.Fatalf("reviewer attribution = %+v, want rv-1/s-a/claude", rv)
	}
	if rv.Memory.RSSBytes != reviewer || rv.Memory.ProcessCount != 2 {
		t.Fatalf("reviewer memory = %+v, want %d bytes across 2 processes", rv.Memory, reviewer)
	}
}

// TestSystemMemoryCoalescesConcurrentReads: callers that miss the cache at the
// same moment share one host read. Separate reads would each move the swap and
// CPU baseline, and the later ones would report a rate over almost no time.
func TestSystemMemoryCoalescesConcurrentReads(t *testing.T) {
	now := time.Unix(2000, 0)
	var reads atomic.Int32
	release := make(chan struct{})
	r := NewMemoryReader(MemoryReaderDeps{Store: memStore{}, Runtime: memRuntime{}, Now: func() time.Time { return now }, CacheTTL: 2 * time.Second})
	r.ReadSystem = func() (procmem.System, error) {
		reads.Add(1)
		<-release
		return procmem.System{TotalBytes: 16 << 30, AvailableBytes: 4 << 30, CPUCount: 8}, nil
	}
	const callers = 10
	var started, done sync.WaitGroup
	errs := make(chan error, callers)
	for range callers {
		started.Add(1)
		done.Add(1)
		go func() {
			defer done.Done()
			started.Done()
			_, err := r.SystemMemory(context.Background())
			errs <- err
		}()
	}
	started.Wait()
	// Let every caller reach the shared read before the host answers.
	for reads.Load() == 0 {
		time.Sleep(time.Millisecond)
	}
	time.Sleep(20 * time.Millisecond)
	close(release)
	done.Wait()
	close(errs)
	for err := range errs {
		if err != nil {
			t.Fatal(err)
		}
	}
	if got := reads.Load(); got != 1 {
		t.Fatalf("host read %d times for %d concurrent callers; want one shared read", got, callers)
	}
}

func TestListMemoryAttachesGPUReadings(t *testing.T) {
	recs := []domain.SessionRecord{
		{ID: "s-a", Metadata: domain.SessionMetadata{RuntimeHandleID: "a"}},
	}
	var snapshots int
	reader := NewMemoryReader(MemoryReaderDeps{
		Store:   memStore{recs: recs},
		Runtime: memRuntime{roots: map[string][]int{"a": {200}}},
		Snapshot: func(context.Context) (*procmem.Table, error) {
			snapshots++
			return procmem.Parse(psTable)
		},
		Now:      func() time.Time { return time.Unix(1000, 0) },
		CacheTTL: 2 * time.Second,
		ReadGPU: func(context.Context) procmem.GPUSample {
			return procmem.GPUSample{
				Supported:           true,
				PerProcessSupported: true,
				UtilPercent:         61,
				UsedBytes:           700 * 1024 * 1024,
				TotalBytes:          8000 * 1024 * 1024,
				PerProcess: map[int]procmem.ProcessGPU{
					300: {UtilPercent: 40, UtilMeasured: true, MemoryBytes: 100 * 1024 * 1024},
				},
			}
		},
	})
	items, err := reader.ListMemory(context.Background(), "")
	if err != nil {
		t.Fatal(err)
	}
	if len(items) != 1 {
		t.Fatalf("items = %+v, want s-a", items)
	}
	item := items[0]
	if !item.GPUMeasured || item.GPUPercent != 40 || item.GPUMemoryBytes != 100*1024*1024 {
		t.Fatalf("gpu = measured=%v percent=%v bytes=%d", item.GPUMeasured, item.GPUPercent, item.GPUMemoryBytes)
	}
	found := false
	for _, p := range item.Processes {
		if p.PID == 300 {
			found = true
			if !p.GPUMeasured || p.GPUPercent != 40 {
				t.Fatalf("process gpu = %+v", p)
			}
		}
	}
	if !found {
		t.Fatal("process 300 missing from reading")
	}
	reader.ReadSystem = func() (procmem.System, error) {
		return procmem.System{TotalBytes: 1000, AvailableBytes: 400, CPUCount: 4, PressureSource: "available_pct"}, nil
	}
	system, err := reader.SystemMemory(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if !system.GPUSupported || !system.GPUPerProcessSupported || system.GPUPercent != 61 || system.GPUUsedBytes != 700*1024*1024 || system.GPUTotalBytes != 8000*1024*1024 {
		t.Fatalf("system gpu = %+v", system)
	}
}

// TestPerProcessGPUCapabilityMarksEmptyAOReadingMeasured covers a GPU host
// whose per-process probe works while no AO process is using the GPU: the
// Orchestrator figure is a measured zero, not "not measured on this platform".
func TestPerProcessGPUCapabilityMarksEmptyAOReadingMeasured(t *testing.T) {
	newReader := func(t *testing.T, sample procmem.GPUSample) *MemoryReader {
		t.Helper()
		var snapshots int
		reader := newTestMemoryReader(t, []domain.SessionRecord{
			{ID: "s-a", Metadata: domain.SessionMetadata{RuntimeHandleID: "a"}},
		}, &snapshots)
		reader.deps.AppRootPIDs = func() []int { return []int{100} }
		reader.deps.ReadGPU = func(context.Context) procmem.GPUSample { return sample }
		reader.ReadSystem = func() (procmem.System, error) {
			return procmem.System{TotalBytes: 1000, AvailableBytes: 400, CPUCount: 4, PressureSource: "available_pct"}, nil
		}
		return reader
	}
	empty := procmem.GPUSample{
		Supported: true, PerProcessSupported: true, UtilPercent: 44,
		UsedBytes: 700 << 20, TotalBytes: 8000 << 20, PerProcess: map[int]procmem.ProcessGPU{},
	}
	reader := newReader(t, empty)
	items, err := reader.ListMemory(context.Background(), "")
	if err != nil {
		t.Fatal(err)
	}
	if len(items) != 1 || !items[0].GPUMeasured || items[0].GPUPercent != 0 || items[0].GPUMemoryBytes != 0 {
		t.Fatalf("session gpu = %+v, want measured zero on a per-process-capable host", items)
	}
	app, err := reader.AppMemory(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if !app.GPUMeasured || app.GPUPercent != 0 || app.GPUMemoryBytes != 0 {
		t.Fatalf("app gpu = %+v, want measured zero with no AO process on the GPU", app)
	}
	system, err := reader.SystemMemory(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if !system.GPUSupported || !system.GPUPerProcessSupported || system.GPUPercent != 44 {
		t.Fatalf("system gpu = %+v, want machine reading with per-process capability", system)
	}

	// macOS ioreg reports the device only: with no readings the zero stays unknown.
	deviceOnly := procmem.GPUSample{
		Supported: true, PerProcessSupported: false, UtilPercent: 44,
		UsedBytes: 700 << 20, TotalBytes: 8000 << 20, PerProcess: map[int]procmem.ProcessGPU{},
	}
	reader = newReader(t, deviceOnly)
	items, err = reader.ListMemory(context.Background(), "")
	if err != nil {
		t.Fatal(err)
	}
	if len(items) != 1 || items[0].GPUMeasured || items[0].GPUPercent != 0 {
		t.Fatalf("session gpu = %+v, want unmeasured on a device-only host", items)
	}
	app, err = reader.AppMemory(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if app.GPUMeasured {
		t.Fatalf("app gpu = %+v, want unmeasured on a device-only host", app)
	}
	system, err = reader.SystemMemory(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if system.GPUPerProcessSupported {
		t.Fatalf("system gpu = %+v, want per-process unsupported on a device-only host", system)
	}
}

func TestGPUFailureIsNotCachedAsFreshSample(t *testing.T) {
	calls := 0
	reader := NewMemoryReader(MemoryReaderDeps{
		Store:    memStore{},
		Runtime:  memRuntime{},
		Now:      func() time.Time { return time.Unix(1000, 0) },
		CacheTTL: 2 * time.Second,
		ReadGPU: func(context.Context) procmem.GPUSample {
			calls++
			if calls == 1 {
				return procmem.GPUSample{}
			}
			return procmem.GPUSample{Supported: true, UtilPercent: 17}
		},
	})
	first := reader.gpuSample(context.Background())
	if first.Supported {
		t.Fatal("first sample supported")
	}
	second := reader.gpuSample(context.Background())
	if !second.Supported || second.UtilPercent != 17 {
		t.Fatalf("second sample = %+v, want collected after the failure", second)
	}
	third := reader.gpuSample(context.Background())
	if !third.Supported || calls != 2 {
		t.Fatalf("third sample = %+v calls=%d, want the cached success", third, calls)
	}
}
