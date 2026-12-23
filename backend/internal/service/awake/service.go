// Package awake owns desktop wake intent independently of Connect Mobile.
package awake

import (
	"context"
	"encoding/json"
	"sync"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"

	"github.com/google/uuid"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
)

// Store persists desktop wake intent.
type Store interface {
	LoadAwake(context.Context) (string, error)
	SaveAwake(context.Context, string) error
}

// Host defines native ownership and observation operations.
type Host interface {
	Supported() bool
	Active() bool
	Start() error
	Stop()
	ConfigureLid(bool, bool) error
	SetupLid() error
	LidStatus() (bool, bool, string)
	SetProtection(int) error
	Observe(context.Context) (domain.AwakeObservation, error)
	Capabilities() []domain.AwakeCapability
}

// Service serializes requests and recovery.
type Service struct {
	mu           sync.Mutex
	store        Store
	host         Host
	doc          domain.AwakeDocument
	observation  domain.AwakeObservation
	started      *time.Time
	reason       string
	now          func() time.Time
	closed       bool
	wake         chan struct{}
	tickInterval time.Duration

	// Reconciliation keeps failed document changes in memory; retry until durable.
	reconcileSavePending bool
}

// ErrValidation identifies invalid wake requests.
var ErrValidation = errors.New("invalid stay-awake request")

// New loads intent and ends interrupted manual requests.
func New(ctx context.Context, store Store, host Host) (*Service, error) {
	s := &Service{store: store, host: host, now: time.Now, wake: make(chan struct{}, 1)}
	raw, err := store.LoadAwake(ctx)
	if err != nil {
		return nil, err
	}
	s.doc = domain.AwakeDocument{Version: 1, Settings: domain.AwakeSettings{StopBatteryPercent: 10}, Sessions: []domain.AwakeSession{}}
	if raw != "{}" {
		if err = json.Unmarshal([]byte(raw), &s.doc); err != nil {
			return nil, errors.Errorf("read awake intent: %w", err)
		}
		if s.doc.Version != 1 {
			return nil, errors.New("unsupported awake settings version")
		}
	}
	changed := false
	// A daemon restart never resurrects an unbounded manual request.
	for i := range s.doc.Sessions {
		if s.doc.Sessions[i].EndedAt == nil {
			now := s.now()
			s.doc.Sessions[i].EndedAt = &now
			s.doc.Sessions[i].EndReason = "interrupted"
			changed = true
		}
	}
	if changed {
		if err := s.save(ctx); err != nil {
			return nil, err
		}
	}
	return s, nil
}

func clone(doc domain.AwakeDocument) domain.AwakeDocument {
	data, _ := json.Marshal(doc)
	var out domain.AwakeDocument
	_ = json.Unmarshal(data, &out)
	return out
}
func (s *Service) save(ctx context.Context) error {
	data, err := json.Marshal(s.doc)
	if err != nil {
		return err
	}
	if err := s.store.SaveAwake(ctx, string(data)); err != nil {
		return err
	}
	// Every successful save includes any pending reconciliation changes.
	s.reconcileSavePending = false
	return nil
}

// Status returns current wake state.
func (s *Service) Status() domain.AwakeState {
	s.mu.Lock()
	defer s.mu.Unlock()
	d := clone(s.doc)
	if d.Sessions == nil {
		d.Sessions = []domain.AwakeSession{}
	}
	_, lidActive, lidReason := s.host.LidStatus()
	reason := s.reason
	if reason == "" && lidReason != "" && lidReason != "setup_needed" {
		reason = lidReason
	}
	return domain.AwakeState{Settings: d.Settings, Sessions: d.Sessions, Capabilities: s.host.Capabilities(), Observation: s.observation, Active: s.host.Active(), LidActive: lidActive, Reason: reason, Paused: d.Paused, StartedAt: s.started}
}
func invalid(message string) error { return errors.Errorf("%w: %s", ErrValidation, message) }

// Start starts a wake request.
func (s *Service) Start(ctx context.Context, req domain.StartAwakeRequest) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return errors.New("stay awake is shutting down")
	}
	if !s.host.Supported() {
		return errors.New("stay awake requires macOS")
	}
	s.refresh(ctx)
	if s.doc.StopReason != "" {
		return invalid("resume after the safety stop before starting another session")
	}
	if req.Scope == "" {
		req.Scope = "ao"
	}
	if req.Mode == "" {
		req.Mode = "indefinite"
	}
	if req.Scope != "ao" {
		return invalid("unknown awake scope")
	}
	if req.Mode != "indefinite" {
		return invalid("unknown awake session mode")
	}
	source := domain.AwakeSession{ID: uuid.NewString(), Scope: req.Scope, Mode: req.Mode, CreatedAt: s.now(), Label: "For Orchestrator", LidClosed: req.LidClosed}
	s.pruneEndedSessions()
	if len(s.doc.Sessions) >= maxAwakeSessions {
		return invalid("too many active awake sessions; end some first")
	}
	nativeGuard := false
	for _, cap := range s.host.Capabilities() {
		if cap.ID == "native_guard" {
			nativeGuard = cap.Available
		}
	}
	if req.LidClosed {
		supported, _, reason := s.host.LidStatus()
		if !supported {
			return errors.Errorf("closed-lid wake is unavailable: %s", reason)
		}
	}
	if req.LidClosed || nativeGuard {
		if err := s.host.SetupLid(); err != nil && (req.LidClosed || !errors.Is(err, ErrLidHelperUpgrade)) {
			return err
		}
	}
	previous := clone(s.doc)
	// A new explicit request can rearm only after fresh observations are safe.
	s.refresh(ctx)
	if reason := s.safety(); reason != "" {
		return errors.Errorf("stay awake stopped: %s", reason)
	}
	s.doc.Sessions = append(s.doc.Sessions, source)
	if err := s.save(ctx); err != nil {
		s.doc = previous
		return err
	}
	if err := s.reconcile(ctx); err != nil {
		s.doc = previous
		rollback := s.save(ctx)
		_ = s.reconcile(ctx)
		s.notifyWake()
		return errors.Join(err, rollback)
	}
	s.notifyWake()
	return nil
}

// StopAll ends desktop requests.
func (s *Service) StopAll(ctx context.Context) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return errors.New("stay awake is shutting down")
	}
	previous := clone(s.doc)
	now := s.now()
	for i := range s.doc.Sessions {
		if s.doc.Sessions[i].EndedAt == nil {
			s.doc.Sessions[i].EndedAt = &now
			s.doc.Sessions[i].EndReason = "stopped"
		}
	}
	s.doc.Paused = true
	s.doc.StopReason = ""
	if err := s.save(ctx); err != nil {
		s.doc = previous
		return err
	}
	err := s.reconcile(ctx)
	s.notifyWake()
	return err
}

// Resume checks fresh host readings before clearing a safety stop.
func (s *Service) Resume(ctx context.Context) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return errors.New("stay awake is shutting down")
	}
	s.refresh(ctx)
	if reason := s.safety(); reason != "" {
		return errors.Errorf("cannot rearm: %s", reason)
	}
	if s.doc.StopReason != "" && (s.observation.Thermal == "" || s.observation.Thermal == "unknown" || s.observation.OnBattery == nil || (*s.observation.OnBattery && s.observation.BatteryPercent == nil)) {
		return errors.New("fresh battery and thermal observations are required to rearm")
	}

	previous := clone(s.doc)
	s.doc.Paused = false
	s.doc.StopReason = ""
	if err := s.save(ctx); err != nil {
		s.doc = previous
		return err
	}
	err := s.reconcile(ctx)
	s.notifyWake()
	return err
}

func (s *Service) refresh(ctx context.Context) {
	observation, err := s.host.Observe(ctx)
	if err != nil {
		observation = domain.AwakeObservation{}
	}
	observation.ObservedAt = s.now()
	s.observation = observation
}
func (s *Service) safety() string {
	if s.observation.Thermal == "critical" {
		return "critical_heat"
	}
	if s.observation.OnBattery != nil && *s.observation.OnBattery && s.observation.BatteryPercent != nil && *s.observation.BatteryPercent < s.doc.Settings.StopBatteryPercent {
		return "low_battery"
	}
	return ""
}

// batteryRecovered requires a current reading above the stop threshold, with
// one percent of hysteresis to avoid repeatedly restarting at the boundary.
func (s *Service) batteryRecovered() bool {
	o := s.observation
	return !o.ObservedAt.IsZero() && s.now().Sub(o.ObservedAt) < 15*time.Second &&
		o.OnBattery != nil && (!*o.OnBattery || (o.BatteryPercent != nil && *o.BatteryPercent > s.doc.Settings.StopBatteryPercent)) &&
		(o.Thermal == "nominal" || o.Thermal == "fair" || o.Thermal == "serious")
}

func (s *Service) reconcile(ctx context.Context) error {
	now := s.now()
	changed := s.reconcileSavePending
	// Battery stops are temporary. Only fresh, complete observations may
	// restore the existing owners.
	recoveredBattery := s.doc.StopReason == "low_battery" && s.batteryRecovered()
	if recoveredBattery {
		s.doc.StopReason = ""
		s.doc.Paused = false
		changed = true
	}
	count := 0
	lid := false
	for i := range s.doc.Sessions {
		source := &s.doc.Sessions[i]
		if source.EndedAt != nil {
			continue
		}
		count++
		lid = lid || source.LidClosed
	}
	_, _, nativeReason := s.host.LidStatus()
	reason := s.safety()
	// A recovered battery stop creates a new lease; the helper may still
	// report the old lease's latch until its next scan.
	if reason == "" && (nativeReason != "low_battery" || !recoveredBattery) && (nativeReason == "critical_heat" || nativeReason == "low_battery" || nativeReason == "battery_unknown") {
		reason = nativeReason
	}
	if reason != "" && (count > 0 || s.doc.StopReason != "") {
		changed = changed || s.doc.StopReason != reason || !s.doc.Paused
		s.doc.Paused = true
		s.doc.StopReason = reason
	}
	if changed {
		if err := s.save(ctx); err != nil {
			s.reconcileSavePending = true
			s.host.Stop()
			s.reason = "persistence_failed"
			return err
		}
	}
	if s.doc.StopReason != "" || count == 0 {
		s.host.Stop()
		s.started = nil
		s.reason = s.doc.StopReason
		return nil
	}
	if err := s.host.SetProtection(s.doc.Settings.StopBatteryPercent); err != nil {
		return err
	}
	if err := s.host.ConfigureLid(lid, false); err != nil {
		s.reason = "native_failed"
		return err
	}
	if err := s.host.Start(); err != nil {
		s.reason = "native_failed"
		return err
	}
	if s.started == nil {
		s.started = &now
	}
	s.reason = ""
	return nil
}

// Run reconciles requests until shutdown.
func (s *Service) Run(ctx context.Context) {
	s.mu.Lock()
	if s.wake == nil {
		s.wake = make(chan struct{}, 1)
	}
	wakeCh := s.wake
	tickInterval := s.tickInterval
	if s.needsObservations() {
		s.refresh(ctx)
	}
	_ = s.reconcile(ctx)
	ticking := s.needsTick()
	s.mu.Unlock()
	if tickInterval <= 0 {
		tickInterval = 5 * time.Second
	}
	var ticker *time.Ticker
	var tickC <-chan time.Time
	syncTicker := func(want bool) {
		if want && ticker == nil {
			ticker = time.NewTicker(tickInterval)
			tickC = ticker.C
		} else if !want && ticker != nil {
			ticker.Stop()
			ticker = nil
			tickC = nil
		}
	}
	syncTicker(ticking)
	defer func() {
		if ticker != nil {
			ticker.Stop()
		}
	}()
	for {
		select {
		case <-ctx.Done():
			s.mu.Lock()
			s.closed = true
			s.host.Stop()
			now := s.now()
			for i := range s.doc.Sessions {
				if s.doc.Sessions[i].EndedAt == nil {
					s.doc.Sessions[i].EndedAt = &now
					s.doc.Sessions[i].EndReason = "shutdown"
				}
			}
			saveCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
			_ = s.save(saveCtx)
			cancel()
			s.mu.Unlock()
			return
		case <-wakeCh:
			s.mu.Lock()
			ticking = s.needsTick()
			s.mu.Unlock()
			syncTicker(ticking)
		case <-tickC:
			s.mu.Lock()
			if s.needsObservations() {
				s.refresh(ctx)
			}
			_ = s.reconcile(ctx)
			ticking = s.needsTick()
			s.mu.Unlock()
			syncTicker(ticking)
		}
	}
}

const maxAwakeSessions = 1000

// pruneEndedSessions drops the oldest ended sessions once the document is at
// capacity, so history never blocks a new request. Only active sessions count
// toward the limit.
func (s *Service) pruneEndedSessions() {
	excess := len(s.doc.Sessions) - maxAwakeSessions + 1
	if excess <= 0 {
		return
	}
	kept := make([]domain.AwakeSession, 0, len(s.doc.Sessions))
	for _, source := range s.doc.Sessions {
		if excess > 0 && source.EndedAt != nil {
			excess--
			continue
		}
		kept = append(kept, source)
	}
	s.doc.Sessions = kept
}

// Detailed observations are requested only by active policy. An unused
// feature must not spawn a native process every five seconds.
func (s *Service) needsObservations() bool {
	if s.doc.StopReason != "" {
		return s.doc.StopReason == "low_battery"
	}
	for _, source := range s.doc.Sessions {
		if source.EndedAt == nil {
			return true
		}
	}
	return false
}
func (s *Service) needsTick() bool {
	return s.needsObservations() || s.reconcileSavePending || s.host.Active()
}

func (s *Service) notifyWake() {
	if s.wake == nil {
		return
	}
	select {
	case s.wake <- struct{}{}:
	default:
	}
}
