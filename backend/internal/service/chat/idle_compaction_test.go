package chat_test

import (
	"context"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	chatsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/chat"
)

// idleClock is the hibernation harness's starting time.
var idleClock = time.Date(2026, 8, 2, 10, 0, 0, 0, time.UTC)

type promptCacheDriver struct {
	fakeDriver
	mu    sync.Mutex
	cache ports.PromptCache
	reads atomic.Int32
}

func (d *promptCacheDriver) ReadPromptCache(context.Context, ports.PromptCacheRequest) (ports.PromptCache, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.reads.Add(1)
	return d.cache, nil
}

func (d *promptCacheDriver) set(cache ports.PromptCache) {
	d.mu.Lock()
	d.cache = cache
	d.mu.Unlock()
}

type idleTimer struct {
	delay   time.Duration
	fire    func()
	stopped atomic.Bool
}

type idleTimers struct {
	mu     sync.Mutex
	timers []*idleTimer
}

func (ts *idleTimers) afterFunc(delay time.Duration, fire func()) func() bool {
	timer := &idleTimer{delay: delay}
	timer.fire = func() {
		timer.stopped.Store(true)
		fire()
	}
	ts.mu.Lock()
	ts.timers = append(ts.timers, timer)
	ts.mu.Unlock()
	return func() bool { return !timer.stopped.Swap(true) }
}

// live returns the armed timers.
func (ts *idleTimers) live() []*idleTimer {
	ts.mu.Lock()
	defer ts.mu.Unlock()
	var live []*idleTimer
	for _, timer := range ts.timers {
		if !timer.stopped.Load() {
			live = append(live, timer)
		}
	}
	return live
}

// installedRule stands for the rule read from the installed Claude Code.
func installedRule() *ports.IdleCompactionRule {
	return &ports.IdleCompactionRule{
		MinTokens: 200_000, CacheTTL: time.Hour, FireAt: 0.9, Lapse: time.Minute, WarningUtilizationBelow: 0.7,
	}
}

// warmCache is a request ten minutes ago that wrote a one-hour cache over a
// context above the threshold.
func warmCache() ports.PromptCache {
	return ports.PromptCache{
		RequestID: "msg-1", RequestAt: idleClock.Add(-10 * time.Minute), TTL: time.Hour,
		ContextTokens: 250_000, IdleCompaction: installedRule(),
	}
}

// idleCompactionHarness is a settled, idle chat whose controller has planned
// twice: once on start and once when its turn completed.
func idleCompactionHarness(t *testing.T, cache ports.PromptCache) (*harness, *hibernationConversation, *promptCacheDriver, *idleTimers) {
	t.Helper()
	h, conv, driver, timers := newIdleCompactionHarness(t, cache, false)
	awaitReads(t, driver, 2)
	return h, conv, driver, timers
}

func newIdleCompactionHarness(t *testing.T, cache ports.PromptCache, native bool) (*harness, *hibernationConversation, *promptCacheDriver, *idleTimers) {
	t.Helper()
	timers := &idleTimers{}
	t.Cleanup(chatsvc.SetIdleCompactionAfterFunc(timers.afterFunc))
	driver := &promptCacheDriver{cache: cache}
	h, conv := hibernationHarnessWith(t, domain.TurnStateCompleted, func(opts *chatsvc.Options) {
		opts.HibernationEnabled = func() bool { return true }
		driver.fakeDriver = opts.Drivers.(fakeRegistry).driver.(fakeDriver)
		driver.conv.(*hibernationConversation).nativeIdleCompact.Store(native)
		opts.Drivers = fakeRegistry{driver: driver}
	})
	caps := conv.Capabilities()
	caps[ports.ChatCapabilityCompaction] = true
	conv.setCapabilities(caps)
	return h, conv, driver, timers
}

func awaitReads(t *testing.T, driver *promptCacheDriver, reads int32) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for driver.reads.Load() < reads {
		if time.Now().After(deadline) {
			t.Fatalf("prompt cache reads = %d, want %d", driver.reads.Load(), reads)
		}
		time.Sleep(time.Millisecond)
	}
}

// armedTimer waits for the one live timer.
func armedTimer(t *testing.T, timers *idleTimers) *idleTimer {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for {
		if live := timers.live(); len(live) == 1 {
			return live[0]
		} else if len(live) > 1 {
			t.Fatalf("%d idle compaction timers armed, want 1", len(live))
		}
		if time.Now().After(deadline) {
			t.Fatal("idle compaction never armed")
		}
		time.Sleep(time.Millisecond)
	}
}

func assertNotArmed(t *testing.T, timers *idleTimers) {
	t.Helper()
	deadline := time.Now().Add(50 * time.Millisecond)
	for time.Now().Before(deadline) {
		if live := timers.live(); len(live) != 0 {
			t.Fatalf("idle compaction armed with delay %s", live[0].delay)
		}
		time.Sleep(time.Millisecond)
	}
}

func TestIdleCompactionCompactsAtNineTenthsOfTheCacheTTL(t *testing.T) {
	h, conv, _, timers := idleCompactionHarness(t, warmCache())
	timer := armedTimer(t, timers)
	if timer.delay != 44*time.Minute {
		t.Fatalf("delay = %s, want 44m (54m after the request, which was 10m ago)", timer.delay)
	}
	h.advance(44 * time.Minute)
	timer.fire()
	if got := conv.compacts.Load(); got != 1 {
		t.Fatalf("compactions = %d, want 1", got)
	}
}

func TestIdleCompactionFollowsTheInstalledRule(t *testing.T) {
	cache := warmCache()
	cache.IdleCompaction.FireAt, cache.IdleCompaction.MinTokens = 0.5, 100_000
	cache.ContextTokens = 150_000
	_, _, _, timers := idleCompactionHarness(t, cache)
	if timer := armedTimer(t, timers); timer.delay != 20*time.Minute {
		t.Fatalf("delay = %s, want 20m (half the hour after the request, which was 10m ago)", timer.delay)
	}
}

func TestIdleCompactionIsNotArmedUnlessClaudeWouldCompact(t *testing.T) {
	for name, edit := range map[string]func(*ports.PromptCache){
		"no readable rule":  func(c *ports.PromptCache) { c.IdleCompaction = nil },
		"five minute cache": func(c *ports.PromptCache) { c.TTL = 5 * time.Minute },
		"unknown TTL":       func(c *ports.PromptCache) { c.TTL = 0 },
		"small context":     func(c *ports.PromptCache) { c.ContextTokens = 199_999 },
		"turned off":        func(c *ports.PromptCache) { c.IdleCompaction.Off = "DISABLE_COMPACT" },
		"already compacted": func(c *ports.PromptCache) { c.CompactedAfter = true },
		"no request":        func(c *ports.PromptCache) { c.RequestID, c.RequestAt = "", time.Time{} },
		"cache lapsed":      func(c *ports.PromptCache) { c.RequestAt = idleClock.Add(-56 * time.Minute) },
	} {
		t.Run(name, func(t *testing.T) {
			cache := warmCache()
			edit(&cache)
			h, conv, _, timers := idleCompactionHarness(t, cache)
			assertNotArmed(t, timers)
			if hibernated, err := h.svc.HibernateChat(context.Background(), testSession); err != nil || !hibernated {
				t.Fatalf("hibernate = %v, %v, want hibernated", hibernated, err)
			}
			if got := conv.compacts.Load(); got != 0 {
				t.Fatalf("compactions = %d, want 0", got)
			}
		})
	}
}

func TestIdleCompactionArmsAtOnceWhenTheDeadlineJustPassed(t *testing.T) {
	cache := warmCache()
	cache.RequestAt = idleClock.Add(-54*time.Minute - 30*time.Second)
	_, conv, _, timers := idleCompactionHarness(t, cache)
	timer := armedTimer(t, timers)
	if timer.delay != 0 {
		t.Fatalf("delay = %s, want 0", timer.delay)
	}
	timer.fire()
	if got := conv.compacts.Load(); got != 1 {
		t.Fatalf("compactions = %d, want 1", got)
	}
}

func TestIdleCompactionRechecksAtTheDeadline(t *testing.T) {
	for name, tc := range map[string]struct {
		change func(*testing.T, *harness, *hibernationConversation, *promptCacheDriver)
		// rearms is the delay of a timer armed instead, zero for none.
		rearms time.Duration
	}{
		"newer request": {change: func(_ *testing.T, h *harness, _ *hibernationConversation, d *promptCacheDriver) {
			cache := warmCache()
			cache.RequestID, cache.RequestAt = "msg-2", h.now().Add(-time.Minute)
			d.set(cache)
		}, rearms: 53 * time.Minute},
		"compacted meanwhile": {change: func(_ *testing.T, _ *harness, _ *hibernationConversation, d *promptCacheDriver) {
			cache := warmCache()
			cache.CompactedAfter = true
			d.set(cache)
		}},
		"turned off meanwhile": {change: func(_ *testing.T, _ *harness, _ *hibernationConversation, d *promptCacheDriver) {
			cache := warmCache()
			cache.IdleCompaction.Off = "idleCompaction setting"
			d.set(cache)
		}},
		"timer fired late": {change: func(_ *testing.T, h *harness, _ *hibernationConversation, _ *promptCacheDriver) {
			h.advance(2 * time.Minute)
		}},
		"near the usage limit": {change: func(_ *testing.T, _ *harness, c *hibernationConversation, _ *promptCacheDriver) {
			utilization := 0.8
			c.rateLimit.Store(&ports.ChatRateLimit{Status: "allowed_warning", Utilization: &utilization})
		}},
		"past a warning threshold": {change: func(_ *testing.T, _ *harness, c *hibernationConversation, _ *promptCacheDriver) {
			utilization, threshold := 0.5, 0.5
			c.rateLimit.Store(&ports.ChatRateLimit{Status: "allowed_warning", Utilization: &utilization, SurpassedThreshold: &threshold})
		}},
		"turn in flight": {change: func(t *testing.T, h *harness, _ *hibernationConversation, _ *promptCacheDriver) {
			if _, err := h.svc.Send(context.Background(), testSession, ports.ChatUserMessage{Text: "more", ClientMessageID: "more"}); err != nil {
				t.Fatal(err)
			}
		}},
	} {
		t.Run(name, func(t *testing.T) {
			h, conv, driver, timers := idleCompactionHarness(t, warmCache())
			timer := armedTimer(t, timers)
			h.advance(44 * time.Minute)
			tc.change(t, h, conv, driver)
			timer.fire()
			if got := conv.compacts.Load(); got != 0 {
				t.Fatalf("compactions = %d, want 0", got)
			}
			if tc.rearms == 0 {
				return
			}
			if next := armedTimer(t, timers); next.delay != tc.rearms {
				t.Fatalf("re-armed delay = %s, want %s", next.delay, tc.rearms)
			}
		})
	}
}

func TestIdleCompactionRunsUnderAWarningBelowTheRuleUtilization(t *testing.T) {
	h, conv, _, timers := idleCompactionHarness(t, warmCache())
	timer := armedTimer(t, timers)
	utilization := 0.6
	conv.rateLimit.Store(&ports.ChatRateLimit{Status: "allowed_warning", Utilization: &utilization})
	h.advance(44 * time.Minute)
	timer.fire()
	if got := conv.compacts.Load(); got != 1 {
		t.Fatalf("compactions = %d, want 1", got)
	}
}

func TestIdleCompactionRunsOncePerRequest(t *testing.T) {
	h, conv, driver, timers := idleCompactionHarness(t, warmCache())
	timer := armedTimer(t, timers)
	h.advance(44 * time.Minute)
	timer.fire()
	if got := conv.compacts.Load(); got != 1 {
		t.Fatalf("compactions = %d, want 1", got)
	}
	// The compaction ends without a boundary, as a failed one does. Planning
	// again finds the same request and leaves it.
	reads := driver.reads.Load()
	conv.emit(ports.ChatEvent{Kind: ports.ChatEventCompacted, ProviderTurnID: "compact-turn", TurnState: domain.TurnStateFailed})
	awaitReads(t, driver, reads+1)
	assertNotArmed(t, timers)
}

func TestIdleCompactionHoldsHibernationUntilItRunsOrLapses(t *testing.T) {
	h, _, _, timers := idleCompactionHarness(t, warmCache())
	armedTimer(t, timers)
	ctx := context.Background()
	if hibernated, err := h.svc.HibernateChat(ctx, testSession); err != nil || hibernated {
		t.Fatalf("hibernate while armed = %v, %v, want held", hibernated, err)
	}
	h.advance(44*time.Minute + installedRule().Lapse + time.Second)
	if h.ctrl.IdleCompactionArmed(h.now()) {
		t.Fatal("still armed after the deadline lapsed")
	}
	if hibernated, err := h.svc.HibernateChat(ctx, testSession); err != nil || !hibernated {
		t.Fatalf("hibernate after the lapse = %v, %v, want hibernated", hibernated, err)
	}
}

func TestIdleCompactionDoesNotHoldAnUpdate(t *testing.T) {
	h, _, _, timers := idleCompactionHarness(t, warmCache())
	armedTimer(t, timers)
	if stopped, err := h.svc.HibernateChatForUpdate(context.Background(), testSession); err != nil || !stopped {
		t.Fatalf("stop for update while armed = %v, %v, want stopped", stopped, err)
	}
}

func TestIdleCompactionStepsAsideForAnAdapterThatRunsItsOwn(t *testing.T) {
	h, conv, driver, timers := newIdleCompactionHarness(t, warmCache(), true)
	assertNotArmed(t, timers)
	if got := driver.reads.Load(); got != 0 {
		t.Fatalf("prompt cache reads = %d, want 0", got)
	}
	if h.ctrl.IdleCompactionArmed(h.now()) || conv.compacts.Load() != 0 {
		t.Fatal("AO ran idle compaction for an adapter that runs its own")
	}
}
