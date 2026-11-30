package cdc

import (
	"context"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type memorySource struct {
	mu     sync.Mutex
	events []Event
	reads  int
}

func (m *memorySource) add(seqs ...int64) {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, seq := range seqs {
		m.events = append(m.events, Event{Seq: seq})
	}
}

func (m *memorySource) EventsAfter(_ context.Context, after int64, limit int) ([]Event, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.reads++
	var out []Event
	for _, e := range m.events {
		if e.Seq > after && len(out) < limit {
			out = append(out, e)
		}
	}
	return out, nil
}

func (m *memorySource) LatestSeq(context.Context) (int64, error) { return 0, nil }

func TestPollerWithWakePollsOnSignalAndDrainsFullBatches(t *testing.T) {
	src := &memorySource{}
	bc := NewBroadcaster()
	got := make(chan int64, 10)
	bc.Subscribe(func(e Event) { got <- e.Seq })
	wake := make(chan struct{}, 1)
	p := NewPoller(src, bc, PollerConfig{Interval: time.Millisecond, Batch: 2, Wake: wake})
	p.fallback = time.Hour
	ctx, cancel := context.WithCancel(context.Background())
	done := p.Start(ctx)
	defer func() { cancel(); <-done }()

	src.add(1, 2, 3)
	time.Sleep(50 * time.Millisecond)
	src.mu.Lock()
	reads := src.reads
	src.mu.Unlock()
	if reads != 0 {
		t.Fatalf("polled %d times without a signal", reads)
	}

	wake <- struct{}{}
	for want := int64(1); want <= 3; want++ {
		select {
		case seq := <-got:
			if seq != want {
				t.Fatalf("event seq %d, want %d", seq, want)
			}
		case <-time.After(5 * time.Second):
			t.Fatalf("event %d not delivered after one signal", want)
		}
	}
}

// A write committed right after another is published promptly: what spaces
// the polls of a burst is a short gap, not the interval of a poller without a
// signal. Each write here comes as soon as the previous event arrived, as
// back-to-back changes from one client do.
func TestPollerWithWakeDeliversBackToBackWritesPromptly(t *testing.T) {
	src := &memorySource{}
	bc := NewBroadcaster()
	got := make(chan int64, 10)
	bc.Subscribe(func(e Event) { got <- e.Seq })
	wake := make(chan struct{}, 1)
	// An interval far past the deadline below: a poller that waited it out
	// between the polls of a burst would miss it.
	p := NewPoller(src, bc, PollerConfig{Interval: 10 * time.Second, Wake: wake})
	p.fallback = time.Hour
	ctx, cancel := context.WithCancel(context.Background())
	done := p.Start(ctx)
	defer func() { cancel(); <-done }()

	for seq := int64(1); seq <= 3; seq++ {
		src.add(seq)
		// As the store signals: one slot, never blocking the writer.
		select {
		case wake <- struct{}{}:
		default:
		}
		select {
		case got := <-got:
			if got != seq {
				t.Fatalf("event seq %d, want %d", got, seq)
			}
		case <-time.After(2 * time.Second):
			t.Fatalf("event %d not delivered within 2s of its write", seq)
		}
	}
}

// A storm of writes still shares polls: however fast the signals come, the
// poller makes its burst of polls and then polls at most once an Interval, and
// every event is delivered.
func TestPollerWithWakeCoalescesAWriteStorm(t *testing.T) {
	src := &memorySource{}
	bc := NewBroadcaster()
	var delivered atomic.Int64
	bc.Subscribe(func(Event) { delivered.Add(1) })
	wake := make(chan struct{}, 1)
	p := NewPoller(src, bc, PollerConfig{Wake: wake})
	p.fallback = time.Hour
	ctx, cancel := context.WithCancel(context.Background())
	done := p.Start(ctx)
	defer func() { cancel(); <-done }()

	start := time.Now()
	var writes int64
	for time.Since(start) < 300*time.Millisecond {
		writes++
		src.add(writes)
		select {
		case wake <- struct{}{}:
		default:
		}
		time.Sleep(100 * time.Microsecond)
	}
	stormed := time.Since(start)
	for deadline := time.Now().Add(5 * time.Second); delivered.Load() < writes && time.Now().Before(deadline); {
		time.Sleep(time.Millisecond)
	}
	if got := delivered.Load(); got != writes {
		t.Fatalf("delivered %d of %d events", got, writes)
	}
	src.mu.Lock()
	reads := src.reads
	src.mu.Unlock()
	// The burst, one poll an Interval while the storm lasts, and a few to drain
	// its tail.
	if limit := burstPolls + int(stormed/DefaultPollInterval) + 5; reads > limit {
		t.Fatalf("%d polls for %d writes in %v, want at most %d", reads, writes, stormed, limit)
	}
}
