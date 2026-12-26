package settings

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/config"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
)

type hibernationSettingsStore struct{ err error }

func (s *hibernationSettingsStore) GetAppSettings(context.Context) (Snapshot, error) {
	return Snapshot{DefaultSessionMode: domain.SessionModeChat}, s.err
}
func (*hibernationSettingsStore) SetDefaultSessionMode(context.Context, domain.SessionMode, time.Time) error {
	return nil
}
func (*hibernationSettingsStore) SetVersionRefresh(context.Context, bool, time.Time) error {
	return nil
}
func (*hibernationSettingsStore) SetComputerUse(context.Context, bool, time.Time) error {
	return nil
}
func (*hibernationSettingsStore) SetSessionRetentionDays(context.Context, int, time.Time) error {
	return nil
}
func (*hibernationSettingsStore) SetAccountHandoff(context.Context, bool, time.Time) error {
	return nil
}
func (*hibernationSettingsStore) SetStandaloneDefault(context.Context, domain.StandaloneDefault, time.Time) error {
	return nil
}

func (*hibernationSettingsStore) SetArchiveOnMerge(context.Context, bool, time.Time) error {
	return nil
}

func (*hibernationSettingsStore) SetSkillSharing(context.Context, bool, time.Time) error {
	return nil
}

func (*hibernationSettingsStore) SetCanvas(context.Context, bool, time.Time) error {
	return nil
}

func (*hibernationSettingsStore) SetCommitAttribution(context.Context, bool, time.Time) error {
	return nil
}

func TestChatHibernationGateResetsOnDaemonBoot(t *testing.T) {
	ctx := context.Background()
	store := &hibernationSettingsStore{}
	first := New(store, nil, Offering{}, nil)
	if first.ChatHibernationEnabled() {
		t.Fatal("new daemon enabled chat hibernation")
	}
	snapshot, err := first.SetChatHibernationEnabled(ctx, true)
	if err != nil || !snapshot.ChatHibernationEnabled || !first.ChatHibernationEnabled() {
		t.Fatalf("enable chat hibernation: snapshot=%+v err=%v", snapshot, err)
	}
	second := New(store, nil, Offering{}, nil)
	snapshot, err = second.Get(ctx)
	if err != nil || snapshot.ChatHibernationEnabled || second.ChatHibernationEnabled() {
		t.Fatalf("restarted daemon retained chat hibernation: snapshot=%+v err=%v", snapshot, err)
	}
}

func TestDisablingChatHibernationSurvivesSettingsReadFailure(t *testing.T) {
	ctx := context.Background()
	store := &hibernationSettingsStore{}
	svc := New(store, nil, Offering{}, nil)
	if _, err := svc.SetChatHibernationEnabled(ctx, true); err != nil {
		t.Fatal(err)
	}
	store.err = errors.New("database unavailable")
	if _, err := svc.SetChatHibernationEnabled(ctx, false); err == nil || svc.ChatHibernationEnabled() {
		t.Fatalf("disable after read error = %v, enabled=%v", err, svc.ChatHibernationEnabled())
	}
}

func TestOfferingFromConfigCarriesTrackerIntake(t *testing.T) {
	for _, on := range []bool{true, false} {
		got := OfferingFromConfig(config.Config{TrackerIntake: on})
		if got.TrackerIntakeEnabled != on {
			t.Errorf("OfferingFromConfig(TrackerIntake=%v).TrackerIntakeEnabled = %v, want %v", on, got.TrackerIntakeEnabled, on)
		}
	}
}

// Cloud is on for everyone with a configured control plane. Only the
// AO_CLOUD_OFFERING escape hatch or a missing control-plane URL turns it off.
func TestOfferingCloudEnabled(t *testing.T) {
	const url = "https://cp.example.com"
	cases := []struct {
		name     string
		offering bool // AO_CLOUD_OFFERING, on unless switched off
		cpURL    string
		want     bool
	}{
		{"default on with the baked url", true, url, true},
		{"switched off by the env", false, url, false},
		{"no control plane", true, "", false},
		{"all off", false, "", false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			offering := Offering{CloudOffering: tc.offering, CloudControlPlaneURL: tc.cpURL}
			if got := offering.CloudEnabled(); got != tc.want {
				t.Errorf("CloudEnabled(offering=%v, url=%q) = %v, want %v", tc.offering, tc.cpURL, got, tc.want)
			}
		})
	}
}

func (*hibernationSettingsStore) SetHarnessDefault(context.Context, domain.AgentHarness, domain.HarnessDefault, time.Time) error {
	return nil
}

type versionRefreshStore struct {
	hibernationSettingsStore
	refresh bool
	reads   int
}

func (s *versionRefreshStore) GetAppSettings(context.Context) (Snapshot, error) {
	s.reads++
	return Snapshot{VersionRefresh: s.refresh}, nil
}

func (s *versionRefreshStore) SetVersionRefresh(_ context.Context, enabled bool, _ time.Time) error {
	s.refresh = enabled
	return nil
}

func TestVersionRefreshToggleIsReadOnceAndCached(t *testing.T) {
	ctx := context.Background()
	store := &versionRefreshStore{refresh: true}
	svc := New(store, nil, Offering{}, nil)
	first := svc.VersionRefreshEnabled(ctx)
	if second := svc.VersionRefreshEnabled(ctx); !first || !second || store.reads != 1 {
		t.Fatalf("enabled reads = %d, want one cached read", store.reads)
	}
	snapshot, err := svc.SetVersionRefresh(ctx, false)
	if err != nil || snapshot.VersionRefresh || svc.VersionRefreshEnabled(ctx) {
		t.Fatalf("turn off: snapshot=%+v err=%v enabled=%t", snapshot, err, svc.VersionRefreshEnabled(ctx))
	}
}

type computerUseStore struct {
	hibernationSettingsStore
	enabled bool
	err     error
}

func (s *computerUseStore) GetAppSettings(context.Context) (Snapshot, error) {
	return Snapshot{ComputerUse: s.enabled}, s.err
}

func (s *computerUseStore) SetComputerUse(_ context.Context, enabled bool, _ time.Time) error {
	s.enabled = enabled
	return nil
}

// The toggle is read at every spawn, so a change applies to the next session
// without a daemon restart, and an unreadable store never turns it on.
func TestComputerUseToggle(t *testing.T) {
	ctx := context.Background()
	store := &computerUseStore{}
	svc := New(store, nil, Offering{}, nil)
	if svc.ComputerUseEnabled(ctx) {
		t.Fatal("computer use is on by default")
	}
	snapshot, err := svc.SetComputerUse(ctx, true)
	if err != nil || !snapshot.ComputerUse || !svc.ComputerUseEnabled(ctx) {
		t.Fatalf("after enabling: snapshot=%+v err=%v enabled=%v", snapshot, err, svc.ComputerUseEnabled(ctx))
	}
	store.err = errors.New("database is locked")
	if svc.ComputerUseEnabled(ctx) {
		t.Fatal("an unreadable store must count as off")
	}
}

// Turning computer use on needs Cua Driver installed, whatever client asks;
// turning it off always works.
func TestComputerUseNeedsCuaDriverToTurnOn(t *testing.T) {
	ctx := context.Background()
	store := &computerUseStore{}
	svc := New(store, nil, Offering{}, nil)
	installed, checkErr := false, error(nil)
	svc.SetCuaDriverInstalled(func(context.Context) (bool, error) { return installed, checkErr })

	_, err := svc.SetComputerUse(ctx, true)
	var apiErr *apierr.Error
	if !errors.As(err, &apiErr) || apiErr.Code != "COMPUTER_USE_NOT_INSTALLED" || apiErr.Kind != apierr.KindConflict {
		t.Fatalf("enable without Cua Driver: err = %v, want COMPUTER_USE_NOT_INSTALLED", err)
	}
	if svc.ComputerUseEnabled(ctx) {
		t.Fatal("computer use turned on without Cua Driver")
	}

	checkErr = errors.New("permission denied")
	if _, err := svc.SetComputerUse(ctx, true); !errors.Is(err, checkErr) {
		t.Fatalf("enable with a failed check: err = %v, want the check's error", err)
	}

	installed, checkErr = true, nil
	if snapshot, err := svc.SetComputerUse(ctx, true); err != nil || !snapshot.ComputerUse {
		t.Fatalf("enable with Cua Driver: snapshot=%+v err=%v", snapshot, err)
	}

	installed = false
	if snapshot, err := svc.SetComputerUse(ctx, false); err != nil || snapshot.ComputerUse {
		t.Fatalf("disable after Cua Driver was removed: snapshot=%+v err=%v", snapshot, err)
	}
}

type retentionStore struct {
	hibernationSettingsStore
	days int
}

func (s *retentionStore) GetAppSettings(context.Context) (Snapshot, error) {
	return Snapshot{SessionRetentionDays: s.days}, nil
}

func (s *retentionStore) SetSessionRetentionDays(_ context.Context, days int, _ time.Time) error {
	s.days = days
	return nil
}

// Retention is days a session stays archived; anything outside 0 (keep) to ten
// years is refused before it is stored.
func TestSessionRetentionDays(t *testing.T) {
	ctx := context.Background()
	store := &retentionStore{days: 30}
	svc := New(store, nil, Offering{}, nil)
	for _, days := range []int{-1, maxSessionRetentionDays + 1} {
		var apiErr *apierr.Error
		if _, err := svc.SetSessionRetentionDays(ctx, days); !errors.As(err, &apiErr) || apiErr.Code != "SESSION_RETENTION_INVALID" || store.days != 30 {
			t.Fatalf("days=%d: err=%v stored=%d, want SESSION_RETENTION_INVALID and no change", days, err, store.days)
		}
	}
	for _, days := range []int{0, 90} {
		if snapshot, err := svc.SetSessionRetentionDays(ctx, days); err != nil || snapshot.SessionRetentionDays != days {
			t.Fatalf("days=%d: snapshot=%+v err=%v", days, snapshot, err)
		}
	}
}

type commitAttributionStore struct {
	hibernationSettingsStore
	enabled bool
	err     error
}

func (s *commitAttributionStore) GetAppSettings(context.Context) (Snapshot, error) {
	return Snapshot{CommitAttribution: s.enabled}, s.err
}

func (s *commitAttributionStore) SetCommitAttribution(_ context.Context, enabled bool, _ time.Time) error {
	s.enabled = enabled
	return nil
}

// The beta is off by default, read at every spawn, and an unreadable store
// never turns it on.
func TestCommitAttributionToggle(t *testing.T) {
	ctx := context.Background()
	store := &commitAttributionStore{}
	svc := New(store, nil, Offering{}, nil)
	if svc.CommitAttributionEnabled(ctx) {
		t.Fatal("commit attribution is on by default")
	}
	snapshot, err := svc.SetCommitAttribution(ctx, true)
	if err != nil || !snapshot.CommitAttribution || !svc.CommitAttributionEnabled(ctx) {
		t.Fatalf("after enabling: snapshot=%+v err=%v", snapshot, err)
	}
	store.err = errors.New("database is locked")
	if svc.CommitAttributionEnabled(ctx) {
		t.Fatal("unreadable store reported the beta on")
	}
	store.err = nil
	if snapshot, err := svc.SetCommitAttribution(ctx, false); err != nil || snapshot.CommitAttribution || svc.CommitAttributionEnabled(ctx) {
		t.Fatalf("after disabling: snapshot=%+v err=%v", snapshot, err)
	}
}

type claudeInChromeStore struct {
	hibernationSettingsStore
	mu      sync.Mutex
	mode    domain.ClaudeInChromeMode
	readErr error
	// stall, when set, runs once after a read takes its value.
	stall func()
}

func (s *claudeInChromeStore) GetAppSettings(context.Context) (Snapshot, error) {
	s.mu.Lock()
	mode, err, stall := s.mode, s.readErr, s.stall
	s.stall = nil
	s.mu.Unlock()
	if err != nil {
		return Snapshot{}, err
	}
	if stall != nil {
		stall()
	}
	return Snapshot{ClaudeInChrome: mode}, nil
}

func (s *claudeInChromeStore) SetClaudeInChrome(_ context.Context, mode domain.ClaudeInChromeMode, _ time.Time) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.mode = mode
	return nil
}

// A failed read keeps the last choice: falling back to Follow could turn
// Claude in Chrome on for a user who chose Off.
func TestClaudeInChromeModeKeepsTheLastChoiceWhenAReadFails(t *testing.T) {
	ctx := context.Background()
	store := &claudeInChromeStore{readErr: errors.New("database is locked")}
	svc := New(store, nil, Offering{}, nil)
	if got := svc.ClaudeInChromeMode(ctx); got != domain.ClaudeInChromeFollow {
		t.Fatalf("unread mode = %q, want follow", got)
	}
	store.readErr = nil
	saved := 0
	svc.SetClaudeInChromeObserver(func() { saved++ })
	if _, err := svc.SetClaudeInChrome(ctx, domain.ClaudeInChromeOff); err != nil {
		t.Fatal(err)
	}
	store.readErr = errors.New("database is locked")
	if got := svc.ClaudeInChromeMode(ctx); got != domain.ClaudeInChromeOff || saved != 1 {
		t.Fatalf("mode after failed read = %q, observer calls = %d; want off, 1", got, saved)
	}
	if _, err := svc.SetClaudeInChrome(ctx, "sideways"); !errors.Is(err, ErrInvalidClaudeInChrome) {
		t.Fatalf("invalid mode err = %v", err)
	}
}

// A read that began before a save cannot put the old choice back for a later
// failed read to return.
func TestClaudeInChromeModeIgnoresAReadOlderThanASave(t *testing.T) {
	ctx := context.Background()
	read, release := make(chan struct{}), make(chan struct{})
	store := &claudeInChromeStore{mode: domain.ClaudeInChromeOn, stall: func() {
		close(read)
		<-release
	}}
	svc := New(store, nil, Offering{}, nil)
	done := make(chan domain.ClaudeInChromeMode)
	go func() { done <- svc.ClaudeInChromeMode(ctx) }()
	<-read
	if _, err := svc.SetClaudeInChrome(ctx, domain.ClaudeInChromeOff); err != nil {
		t.Fatal(err)
	}
	close(release)
	if got := <-done; got != domain.ClaudeInChromeOn {
		t.Fatalf("stalled read = %q, want the on it read", got)
	}
	store.mu.Lock()
	store.readErr = errors.New("database is locked")
	store.mu.Unlock()
	if got := svc.ClaudeInChromeMode(ctx); got != domain.ClaudeInChromeOff {
		t.Fatalf("mode after failed read = %q, want the saved off", got)
	}
}

func TestSetArchiveOnMergeTellsTheObserverOnlyWhenTurnedOn(t *testing.T) {
	ctx := context.Background()
	svc := New(&hibernationSettingsStore{}, nil, Offering{}, nil)
	turnedOn := 0
	svc.SetArchiveOnMergeObserver(func() { turnedOn++ })
	if _, err := svc.SetArchiveOnMerge(ctx, false); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.SetArchiveOnMerge(ctx, true); err != nil {
		t.Fatal(err)
	}
	if turnedOn != 1 {
		t.Fatalf("observer calls = %d, want 1 (on only)", turnedOn)
	}
}

type cloudOffloadStore struct {
	hibernationSettingsStore
	value  CloudOffload
	writes int
}

func (s *cloudOffloadStore) GetAppSettings(context.Context) (Snapshot, error) {
	return Snapshot{CloudOffload: s.value}, nil
}

func (s *cloudOffloadStore) SetCloudOffload(_ context.Context, enabled bool, maxWorkers int, _ time.Time) error {
	s.value = CloudOffload{Enabled: enabled, MaxWorkers: maxWorkers}
	s.writes++
	return nil
}

// Turning offload on, or raising or removing the limit, spends the person's cloud plan, so
// only the person may do it; an agent may only turn it off or set a lower limit.
func TestCloudOffloadOnlyThePersonTurnsItOnOrRaisesTheLimit(t *testing.T) {
	ctx := context.Background()
	on, off := true, false
	one, three := 1, 3
	for _, tc := range []struct {
		name    string
		from    CloudOffload
		change  CloudOffloadChange
		want    CloudOffload
		refused bool
	}{
		{"agent turns it on", CloudOffload{MaxWorkers: 2}, CloudOffloadChange{Enabled: &on, FromAgent: true}, CloudOffload{MaxWorkers: 2}, true},
		{"agent raises the limit while off", CloudOffload{MaxWorkers: 2}, CloudOffloadChange{MaxWorkers: &three, FromAgent: true}, CloudOffload{MaxWorkers: 2}, true},
		{"agent raises the limit while on", CloudOffload{Enabled: true, MaxWorkers: 2}, CloudOffloadChange{Enabled: &on, MaxWorkers: &three, FromAgent: true}, CloudOffload{Enabled: true, MaxWorkers: 2}, true},
		{"agent turns it on and lowers the limit", CloudOffload{MaxWorkers: 2}, CloudOffloadChange{Enabled: &on, MaxWorkers: &one, FromAgent: true}, CloudOffload{MaxWorkers: 2}, true},
		{"agent removes the limit", CloudOffload{Enabled: true, MaxWorkers: 2}, CloudOffloadChange{ClearMaxWorkers: true, FromAgent: true}, CloudOffload{Enabled: true, MaxWorkers: 2}, true},
		{"agent sets a limit where there was none", CloudOffload{Enabled: true}, CloudOffloadChange{MaxWorkers: &three, FromAgent: true}, CloudOffload{Enabled: true, MaxWorkers: 3}, false},
		{"agent turns it off", CloudOffload{Enabled: true, MaxWorkers: 2}, CloudOffloadChange{Enabled: &off, FromAgent: true}, CloudOffload{MaxWorkers: 2}, false},
		{"agent lowers the limit", CloudOffload{Enabled: true, MaxWorkers: 2}, CloudOffloadChange{Enabled: &on, MaxWorkers: &one, FromAgent: true}, CloudOffload{Enabled: true, MaxWorkers: 1}, false},
		{"person turns it on", CloudOffload{MaxWorkers: 2}, CloudOffloadChange{Enabled: &on}, CloudOffload{Enabled: true, MaxWorkers: 2}, false},
		{"person raises the limit", CloudOffload{Enabled: true, MaxWorkers: 2}, CloudOffloadChange{MaxWorkers: &three}, CloudOffload{Enabled: true, MaxWorkers: 3}, false},
		{"person removes the limit", CloudOffload{Enabled: true, MaxWorkers: 2}, CloudOffloadChange{ClearMaxWorkers: true}, CloudOffload{Enabled: true}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			store := &cloudOffloadStore{value: tc.from}
			svc := New(store, nil, Offering{}, nil)
			var told []string
			svc.SetCloudOffloadObserver(func(_ context.Context, _ CloudOffload, source string) { told = append(told, source) })
			tc.change.Source = CloudOffloadSourceCLI
			snapshot, err := svc.SetCloudOffload(ctx, tc.change)
			if tc.refused {
				var apiErr *apierr.Error
				if !errors.As(err, &apiErr) || apiErr.Code != "CLOUD_OFFLOAD_REQUIRES_USER" || store.writes != 0 || len(told) != 0 {
					t.Fatalf("err=%v writes=%d told=%v, want a refusal that saves nothing", err, store.writes, told)
				}
			} else if err != nil || snapshot.CloudOffload != tc.want || len(told) != 1 || told[0] != CloudOffloadSourceCLI {
				t.Fatalf("snapshot=%+v err=%v told=%v, want %+v reported once from the CLI", snapshot.CloudOffload, err, told, tc.want)
			}
			if store.value != tc.want {
				t.Fatalf("stored %+v, want %+v", store.value, tc.want)
			}
		})
	}
}

func TestCloudOffloadRejectsALimitOutOfRangeAndAnEmptyChange(t *testing.T) {
	ctx := context.Background()
	store := &cloudOffloadStore{}
	svc := New(store, nil, Offering{}, nil)
	zero, tooMany := 0, MaxCloudOffloadWorkers+1
	for _, change := range []CloudOffloadChange{{}, {MaxWorkers: &zero}, {MaxWorkers: &tooMany}} {
		var apiErr *apierr.Error
		if _, err := svc.SetCloudOffload(ctx, change); !errors.As(err, &apiErr) || apiErr.Kind != apierr.KindInvalid {
			t.Fatalf("change %+v: err = %v, want a validation error", change, err)
		}
	}
	if store.writes != 0 {
		t.Fatalf("writes = %d, want none", store.writes)
	}
	on := true
	svc.SetCloudOffloadObserver(func(context.Context, CloudOffload, string) { t.Fatal("an unchanged setting was reported") })
	store.value.Enabled = true
	if _, err := svc.SetCloudOffload(ctx, CloudOffloadChange{Enabled: &on, FromAgent: true}); err != nil || store.writes != 0 {
		t.Fatalf("turning on what is already on: err=%v writes=%d", err, store.writes)
	}
}
