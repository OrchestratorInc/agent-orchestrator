package awake

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
)

type memoryStore struct {
	document string
	fail     bool
	writes   int
}

func (m *memoryStore) LoadAwake(context.Context) (string, error) {
	if m.document == "" {
		return "{}", nil
	}
	return m.document, nil
}
func (m *memoryStore) SaveAwake(_ context.Context, d string) error {
	if m.fail {
		return errors.New("disk full")
	}
	m.document = d
	m.writes++
	return nil
}

type fakeHost struct {
	active, lid           bool
	setups, starts, stops int
	setupError            error
	observation           domain.AwakeObservation
	reason                string
	percent               int
}

func (h *fakeHost) Supported() bool { return true }
func (h *fakeHost) Active() bool    { return h.active }
func (h *fakeHost) Start() error {
	if !h.active {
		h.starts++
	}
	h.active = true
	return nil
}
func (h *fakeHost) Stop() {
	if h.active {
		h.stops++
	}
	h.active = false
	h.lid = false
}
func (h *fakeHost) ConfigureLid(on, _ bool) error   { h.lid = on; return nil }
func (h *fakeHost) SetupLid() error                 { h.setups++; return h.setupError }
func (h *fakeHost) LidStatus() (bool, bool, string) { return true, h.active && h.lid, h.reason }
func (h *fakeHost) SetProtection(p int) error       { h.percent = p; return nil }
func (h *fakeHost) Observe(context.Context) (domain.AwakeObservation, error) {
	return h.observation, nil
}
func (h *fakeHost) Capabilities() []domain.AwakeCapability {
	return []domain.AwakeCapability{{ID: "idle", Available: true}, {ID: "native_guard", Available: true}}
}

func fixture(t *testing.T) (*Service, *memoryStore, *fakeHost, *time.Time) {
	t.Helper()
	store := &memoryStore{}
	ac := false
	percent := 80
	host := &fakeHost{observation: domain.AwakeObservation{OnBattery: &ac, BatteryPercent: &percent, Thermal: "nominal"}}
	s, err := New(context.Background(), store, host)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Date(2026, 10, 16, 12, 0, 0, 0, time.UTC)
	s.now = func() time.Time { return now }
	return s, store, host, &now
}
func tick(t *testing.T, s *Service) {
	t.Helper()
	s.mu.Lock()
	defer s.mu.Unlock()
	s.refresh(context.Background())
	if err := s.reconcile(context.Background()); err != nil {
		t.Fatal(err)
	}
}
func start(t *testing.T, s *Service, r domain.StartAwakeRequest) {
	t.Helper()
	if err := s.Start(context.Background(), r); err != nil {
		t.Fatal(err)
	}
}

func TestSetupFailurePreservesAllExistingIntent(t *testing.T) {
	s, store, h, _ := fixture(t)
	start(t, s, domain.StartAwakeRequest{Mode: "indefinite"})
	before := store.document
	writes := store.writes
	h.setupError = errors.New("registered helper upgrade required")
	if err := s.Start(context.Background(), domain.StartAwakeRequest{Mode: "indefinite", LidClosed: true}); err == nil {
		t.Fatal("setup failure ignored")
	}
	if store.document != before || store.writes != writes || !h.active || h.stops != 0 {
		t.Fatal("failed setup changed active sources")
	}
}
func TestPersistenceFailureDoesNotWithdrawExistingOwner(t *testing.T) {
	s, store, h, _ := fixture(t)
	start(t, s, domain.StartAwakeRequest{Mode: "indefinite"})
	store.fail = true
	if err := s.Start(context.Background(), domain.StartAwakeRequest{Mode: "indefinite"}); err == nil {
		t.Fatal("save failure ignored")
	}
	if !h.active || len(s.Status().Sessions) != 1 {
		t.Fatal("save failure corrupted ownership")
	}
}
func TestSafetyLatchRequiresExplicitFreshRearm(t *testing.T) {
	s, _, h, _ := fixture(t)
	start(t, s, domain.StartAwakeRequest{Mode: "indefinite", LidClosed: true})
	h.observation.Thermal = "critical"
	tick(t, s)
	if h.active || s.Status().Reason != "critical_heat" {
		t.Fatal("critical thermal state did not release")
	}
	h.observation.Thermal = "nominal"
	if err := s.Start(context.Background(), domain.StartAwakeRequest{Mode: "indefinite"}); err == nil {
		t.Fatal("new source cleared a safety latch")
	}
	h.observation.OnBattery = nil
	if err := s.Resume(context.Background()); err == nil {
		t.Fatal("unknown power cleared a safety latch")
	}
	ac := false
	h.observation.OnBattery = &ac
	if err := s.Resume(context.Background()); err != nil {
		t.Fatal(err)
	}
	if !h.active || s.Status().Reason != "" {
		t.Fatal("explicit safe rearm did not recover")
	}
}
func TestLowBatteryRecoversWithFreshSafeReadings(t *testing.T) {
	for _, test := range []struct {
		name                       string
		percent                    int
		onBattery                  bool
		thermal                    string
		unknown, stale, wantActive bool
	}{
		{name: "charged", percent: 87, onBattery: true, thermal: "nominal", wantActive: true},
		{name: "plugged in", percent: 9, thermal: "nominal", wantActive: true},
		{name: "still low", percent: 9, onBattery: true, thermal: "nominal"},
		{name: "at threshold", percent: 10, onBattery: true, thermal: "nominal"},
		{name: "unknown battery", percent: 87, onBattery: true, thermal: "nominal", unknown: true},
		{name: "unknown heat", percent: 87, onBattery: true, thermal: "unknown"},
		{name: "critical heat", percent: 87, onBattery: true, thermal: "critical"},
		{name: "stale", percent: 87, onBattery: true, thermal: "nominal", stale: true},
	} {
		t.Run(test.name, func(t *testing.T) {
			s, store, h, now := fixture(t)
			start(t, s, domain.StartAwakeRequest{Mode: "indefinite", LidClosed: true})
			low, battery := 9, true
			h.observation.BatteryPercent, h.observation.OnBattery = &low, &battery
			tick(t, s)
			if h.active || s.Status().Reason != "low_battery" || !s.needsObservations() {
				t.Fatal("battery stop must release wake and keep observing")
			}
			h.reason = "low_battery" // The helper can retain the previous stop reason.
			h.observation.BatteryPercent, h.observation.OnBattery = &test.percent, &test.onBattery
			h.observation.Thermal = test.thermal
			if test.unknown {
				h.observation.BatteryPercent = nil
			}
			s.refresh(context.Background())
			if test.stale {
				*now = now.Add(20 * time.Second)
			}
			if err := s.reconcile(context.Background()); err != nil {
				t.Fatal(err)
			}
			if h.active != test.wantActive {
				t.Fatalf("active=%v, want %v", h.active, test.wantActive)
			}
			if test.wantActive {
				var persisted domain.AwakeDocument
				if err := json.Unmarshal([]byte(store.document), &persisted); err != nil {
					t.Fatal(err)
				}
				if persisted.Paused || persisted.StopReason != "" || !h.lid {
					t.Fatal("recovery did not restore and persist existing intent")
				}
			}
		})
	}
}

func TestFreshBatteryReadingStillReleasesNativeBlockedLease(t *testing.T) {
	s, _, h, _ := fixture(t)
	start(t, s, domain.StartAwakeRequest{Mode: "indefinite"})
	// The helper can report its stop after the battery has already recovered.
	h.reason = "low_battery"
	tick(t, s)
	if h.active || s.Status().Reason != "low_battery" {
		t.Fatal("native stop did not release the blocked lease")
	}
	tick(t, s)
	if !h.active || s.Status().Paused {
		t.Fatal("fresh safe readings did not restart with new ownership")
	}
}

func TestBatteryRecoveryPersistsBeforeRestoringWake(t *testing.T) {
	s, store, h, _ := fixture(t)
	start(t, s, domain.StartAwakeRequest{Mode: "indefinite"})
	low, battery := 9, true
	h.observation.BatteryPercent, h.observation.OnBattery = &low, &battery
	tick(t, s)
	charged := 87
	h.observation.BatteryPercent = &charged
	s.refresh(context.Background())
	store.fail = true
	if err := s.reconcile(context.Background()); err == nil || h.active {
		t.Fatal("failed recovery persistence must not restore wake")
	}
	store.fail = false
	tick(t, s)
	if !h.active {
		t.Fatal("durable retry did not restore wake")
	}
}

func TestBatteryRecoveryDoesNotReviveStoppedRequests(t *testing.T) {
	s, _, h, _ := fixture(t)
	start(t, s, domain.StartAwakeRequest{Mode: "indefinite"})
	low, battery := 9, true
	h.observation.BatteryPercent, h.observation.OnBattery = &low, &battery
	tick(t, s)
	if err := s.StopAll(context.Background()); err != nil {
		t.Fatal(err)
	}
	charged := 87
	h.observation.BatteryPercent = &charged
	tick(t, s)
	if h.active || !s.Status().Paused || s.needsObservations() {
		t.Fatal("battery recovery undid the user's explicit off action")
	}
}

func TestSafetyLatchSaveRetriesBeforeRestart(t *testing.T) {
	for _, thermalOnRetry := range []string{"critical", "nominal"} {
		t.Run(thermalOnRetry, func(t *testing.T) {
			s, store, h, now := fixture(t)
			start(t, s, domain.StartAwakeRequest{Mode: "indefinite"})
			store.fail = true
			h.observation.Thermal = "critical"
			s.refresh(context.Background())
			if err := s.reconcile(context.Background()); err == nil {
				t.Fatal("failed safety save was not reported")
			}
			if state := s.Status(); state.Active || !state.Paused || state.Reason != "persistence_failed" {
				t.Fatalf("failed save did not keep ownership stopped: %+v", state)
			}
			var persisted domain.AwakeDocument
			if err := json.Unmarshal([]byte(store.document), &persisted); err != nil {
				t.Fatal(err)
			}
			if persisted.Paused || persisted.StopReason != "" {
				t.Fatal("failed store unexpectedly persisted the latch")
			}
			store.fail = false
			h.observation.Thermal = thermalOnRetry
			*now = now.Add(5 * time.Second)
			tick(t, s)
			if err := json.Unmarshal([]byte(store.document), &persisted); err != nil {
				t.Fatal(err)
			}
			if !persisted.Paused || persisted.StopReason != "critical_heat" {
				t.Fatal("storage recovery did not durably retry the safety latch")
			}
			if state := s.Status(); state.Active || state.Reason != "critical_heat" {
				t.Fatalf("retry did not preserve the safety stop: %+v", state)
			}
			writes := store.writes
			*now = now.Add(5 * time.Second)
			tick(t, s)
			if store.writes != writes {
				t.Fatal("durable latch was saved again on an unchanged tick")
			}
			nextHost := &fakeHost{observation: h.observation}
			nextHost.observation.Thermal = "nominal"
			next, err := New(context.Background(), store, nextHost)
			if err != nil {
				t.Fatal(err)
			}
			next.now = s.now
			for i := 0; i < 2; i++ {
				*now = now.Add(5 * time.Second)
				tick(t, next)
			}
			if state := next.Status(); state.Active || !state.Paused || state.Reason != "critical_heat" {
				t.Fatalf("restart lost the acknowledgment latch: %+v", state)
			}
			if err := next.Resume(context.Background()); err != nil {
				t.Fatal(err)
			}
			if state := next.Status(); state.Paused || state.Reason != "" {
				t.Fatalf("explicit Resume did not clear the latch: %+v", state)
			}
			start(t, next, domain.StartAwakeRequest{Mode: "indefinite"})
			if !next.Status().Active {
				t.Fatal("wake did not start after Resume")
			}
		})
	}
}

func TestRestartDoesNotResurrectManualSessions(t *testing.T) {
	s, store, _, _ := fixture(t)
	start(t, s, domain.StartAwakeRequest{Mode: "indefinite"})
	next, err := New(context.Background(), store, &fakeHost{})
	if err != nil {
		t.Fatal(err)
	}
	state := next.Status()
	if state.Active || state.Sessions[0].EndReason != "interrupted" || state.Sessions[0].EndedAt == nil {
		t.Fatal("manual request resurrected")
	}
	var persisted domain.AwakeDocument
	if err := json.Unmarshal([]byte(store.document), &persisted); err != nil {
		t.Fatal(err)
	}
	if persisted.Sessions[0].EndedAt == nil {
		t.Fatal("interruption not durable")
	}
}
func TestShutdownPersistsEndedRequestsAndClosesAdmission(t *testing.T) {
	s, store, h, _ := fixture(t)
	start(t, s, domain.StartAwakeRequest{Mode: "indefinite"})
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	s.Run(ctx)
	if h.active || s.Status().Sessions[0].EndReason != "shutdown" {
		t.Fatal("shutdown kept ownership")
	}
	var doc domain.AwakeDocument
	if err := json.Unmarshal([]byte(store.document), &doc); err != nil {
		t.Fatal(err)
	}
	if doc.Sessions[0].EndReason != "shutdown" {
		t.Fatal("shutdown fact not saved")
	}
	if err := s.Start(context.Background(), domain.StartAwakeRequest{}); err == nil {
		t.Fatal("shutdown admitted new request")
	}
}
func TestAwakeIdlePolicyDoesNotPollNativeHelper(t *testing.T) {
	s, _, _, _ := fixture(t)
	if s.needsObservations() {
		t.Fatal("unused feature scheduled native observations")
	}
	start(t, s, domain.StartAwakeRequest{Mode: "indefinite"})
	if !s.needsObservations() {
		t.Fatal("active policy lost native monitoring")
	}
}

func TestEndedSessionsNeverBlockNewRequests(t *testing.T) {
	s, _, _, _ := fixture(t)
	ended := time.Date(2026, 10, 1, 0, 0, 0, 0, time.UTC)
	for i := 0; i < maxAwakeSessions; i++ {
		s.doc.Sessions = append(s.doc.Sessions, domain.AwakeSession{ID: fmt.Sprintf("old-%d", i), EndedAt: &ended})
	}
	start(t, s, domain.StartAwakeRequest{Scope: "ao", Mode: "indefinite"})
	got := s.Status().Sessions
	if len(got) != maxAwakeSessions || got[0].ID != "old-1" || got[len(got)-1].EndedAt != nil {
		t.Fatalf("expected oldest ended session pruned and new one kept, got %d sessions", len(got))
	}
}

func TestActiveSessionsStillCapped(t *testing.T) {
	s, _, _, _ := fixture(t)
	for i := 0; i < maxAwakeSessions; i++ {
		s.doc.Sessions = append(s.doc.Sessions, domain.AwakeSession{ID: fmt.Sprintf("live-%d", i)})
	}
	if err := s.Start(context.Background(), domain.StartAwakeRequest{Scope: "ao", Mode: "indefinite"}); !errors.Is(err, ErrValidation) {
		t.Fatalf("expected validation error at active cap, got %v", err)
	}
}

func TestOldHelperOnlyBlocksLidRequests(t *testing.T) {
	s, _, h, _ := fixture(t)
	h.setupError = fmt.Errorf("%w: old helper", ErrLidHelperUpgrade)
	start(t, s, domain.StartAwakeRequest{Scope: "ao", Mode: "indefinite"})
	if !h.active {
		t.Fatal("idle-only request should fall back when the helper needs an upgrade")
	}
	if err := s.Start(context.Background(), domain.StartAwakeRequest{Scope: "ao", Mode: "indefinite", LidClosed: true}); !errors.Is(err, ErrLidHelperUpgrade) {
		t.Fatalf("closed-lid request must still report the upgrade, got %v", err)
	}
}

func TestLoadsDocumentsWithRemovedFeatures(t *testing.T) {
	store := &memoryStore{document: `{"version":1,"settings":{"lidClosed":true,"stopBatteryPercent":30,"lowPowerBatteryPercent":20,"muteAudio":true,"pauseApps":["com.example"]},"sessions":[{"id":"a","scope":"session","sessionId":"s1","mode":"duration","createdAt":"2026-10-01T00:00:00Z","deadline":"2026-10-01T01:00:00Z","boundId":"","boundIdentity":"","endReason":"","lidClosed":true}],"rules":[{"id":"r","enabled":true,"match":"all","conditions":[{"kind":"agent_activity"}]}],"paused":false,"stopReason":"","browserAttempts":[],"network":{"episode":"","attempts":0,"outcome":""}}`}
	s, err := New(context.Background(), store, &fakeHost{})
	if err != nil {
		t.Fatal(err)
	}
	state := s.Status()
	if state.Settings.StopBatteryPercent != 30 || state.Sessions[0].EndReason != "interrupted" {
		t.Fatalf("old document not preserved: %+v", state)
	}
}

type failAfterNthStore struct {
	memoryStore
	failAfter int
}

func (f *failAfterNthStore) SaveAwake(ctx context.Context, d string) error {
	if f.failAfter > 0 && f.writes >= f.failAfter {
		return errors.New("disk full")
	}
	return f.memoryStore.SaveAwake(ctx, d)
}

func TestStartReconcileFailureWakesIdleRunLoop(t *testing.T) {
	store := &failAfterNthStore{}
	ac := false
	percent := 80
	host := &fakeHost{observation: domain.AwakeObservation{OnBattery: &ac, BatteryPercent: &percent, Thermal: "nominal"}}
	s, err := New(context.Background(), store, host)
	if err != nil {
		t.Fatal(err)
	}
	s.wake = nil
	s.tickInterval = 10 * time.Millisecond
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		s.Run(ctx)
	}()
	t.Cleanup(func() {
		cancel()
		<-done
	})

	readyDeadline := time.Now().Add(2 * time.Second)
	for {
		s.mu.Lock()
		ready := s.wake != nil
		s.mu.Unlock()
		if ready {
			break
		}
		if time.Now().After(readyDeadline) {
			t.Fatal("Run loop did not complete initial reconciliation")
		}
		time.Sleep(10 * time.Millisecond)
	}

	s.mu.Lock()
	host.reason = "low_battery"
	store.failAfter = store.writes + 1
	s.mu.Unlock()
	if err := s.Start(ctx, domain.StartAwakeRequest{Scope: "ao", Mode: "indefinite"}); err == nil {
		t.Fatal("expected Start to fail when reconcile save fails")
	}
	s.mu.Lock()
	pending := s.reconcileSavePending
	store.failAfter = 0
	s.mu.Unlock()
	if !pending {
		t.Fatal("expected reconcileSavePending after failed reconcile and rollback save")
	}

	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		s.mu.Lock()
		cleared := !s.reconcileSavePending
		s.mu.Unlock()
		if cleared {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("Run loop did not wake after Start reconcile failure to clear reconcileSavePending")
}
