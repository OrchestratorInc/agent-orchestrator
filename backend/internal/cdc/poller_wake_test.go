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

func TestPollerWithWakeDeliversBackToBackWritesPromptly(t *testing.T) {
	src := &memorySource{}
	bc := NewBroadcaster()
	got := make(chan int64, 10)
	bc.Subscribe(func(e Event) { got <- e.Seq })
	wake := make(chan struct{}, 1)
	// Far past the 2 s deadline, so waiting an Interval between burst polls fails.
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
	// The +5 covers the polls that drain the storm's tail.
	if limit := burstPolls + int(stormed/DefaultPollInterval) + 5; reads > limit {
		t.Fatalf("%d polls for %d writes in %v, want at most %d", reads, writes, stormed, limit)
	}
}

func TestPollerUrgentWakeCutsExhaustedBurstSleep(t *testing.T) {
	src := &memorySource{}
	bc := NewBroadcaster()
	got := make(chan int64, 32)
	bc.Subscribe(func(e Event) { got <- e.Seq })
	wake := make(chan struct{}, 1)
	urgent := make(chan struct{}, 1)
	p := NewPoller(src, bc, PollerConfig{Interval: 10 * time.Second, Wake: wake, UrgentWake: urgent})
	p.fallback = time.Hour
	p.gap = time.Millisecond
	p.burst = 1
	ctx, cancel := context.WithCancel(context.Background())
	done := p.Start(ctx)
	defer func() { cancel(); <-done }()

	src.add(1)
	wake <- struct{}{}
	select {
	case seq := <-got:
		if seq != 1 {
			t.Fatalf("seq = %d, want 1", seq)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("event 1 not delivered")
	}

	src.add(2)
	urgent <- struct{}{}
	select {
	case seq := <-got:
		if seq != 2 {
			t.Fatalf("seq = %d, want 2", seq)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("event 2 stalled behind exhausted burst sleep despite urgent wake")
	}
}

func TestPollerUrgentWakeDoesNotAccumulateBurstDebt(t *testing.T) {
	t.Run("idle then rapid urgent wakes then ordinary wake", func(t *testing.T) {
		src := &memorySource{}
		bc := NewBroadcaster()
		got := make(chan int64, 64)
		bc.Subscribe(func(e Event) { got <- e.Seq })
		wake := make(chan struct{}, 1)
		urgent := make(chan struct{}, 1)
		p := NewPoller(src, bc, PollerConfig{Interval: 10 * time.Second, Wake: wake, UrgentWake: urgent})
		p.fallback = time.Hour
		p.gap = time.Millisecond
		p.burst = 1
		ctx, cancel := context.WithCancel(context.Background())
		done := p.Start(ctx)
		defer func() { cancel(); <-done }()

		for seq := int64(1); seq <= 20; seq++ {
			src.add(seq)
			select {
			case urgent <- struct{}{}:
			default:
			}
			select {
			case gotSeq := <-got:
				if gotSeq != seq {
					t.Fatalf("urgent seq = %d, want %d", gotSeq, seq)
				}
			case <-time.After(2 * time.Second):
				t.Fatalf("urgent event %d not delivered", seq)
			}
		}

		src.add(21)
		wake <- struct{}{}
		select {
		case gotSeq := <-got:
			if gotSeq != 21 {
				t.Fatalf("ordinary seq = %d, want 21", gotSeq)
			}
		case <-time.After(1 * time.Second):
			t.Fatal("ordinary event delayed after rapid urgent wakes")
		}
	})

	t.Run("exhausted burst with dual wake and urgent signals caps debt", func(t *testing.T) {
		src := &memorySource{}
		bc := NewBroadcaster()
		got := make(chan int64, 64)
		bc.Subscribe(func(e Event) { got <- e.Seq })
		wake := make(chan struct{}, 1)
		urgent := make(chan struct{}, 1)
		p := NewPoller(src, bc, PollerConfig{Interval: 150 * time.Millisecond, Wake: wake, UrgentWake: urgent})
		p.fallback = time.Hour
		p.gap = time.Millisecond
		p.burst = 1
		ctx, cancel := context.WithCancel(context.Background())
		done := p.Start(ctx)
		defer func() { cancel(); <-done }()

		src.add(1)
		wake <- struct{}{}
		select {
		case seq := <-got:
			if seq != 1 {
				t.Fatalf("seq = %d, want 1", seq)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("initial ordinary event not delivered")
		}

		for seq := int64(2); seq <= 31; seq++ {
			src.add(seq)
			select {
			case wake <- struct{}{}:
			default:
			}
			select {
			case urgent <- struct{}{}:
			default:
			}
			select {
			case gotSeq := <-got:
				if gotSeq != seq {
					t.Fatalf("urgent seq = %d, want %d", gotSeq, seq)
				}
			case <-time.After(2 * time.Second):
				t.Fatalf("urgent event %d not delivered", seq)
			}
		}

		src.add(32)
		select {
		case wake <- struct{}{}:
		default:
		}
		select {
		case gotSeq := <-got:
			if gotSeq != 32 {
				t.Fatalf("ordinary seq = %d, want 32", gotSeq)
			}
		case <-time.After(1500 * time.Millisecond):
			t.Fatal("ordinary event waited for accumulated urgent burst debt")
		}
	})
}
