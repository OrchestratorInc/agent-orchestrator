package settings

import (
	"context"
	"errors"
	"fmt"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
)

type harnessSettingsStore struct {
	hibernationSettingsStore
	defaults map[string]domain.HarnessDefault
}

func (s *harnessSettingsStore) GetAppSettings(context.Context) (Snapshot, error) {
	return Snapshot{HarnessDefaults: s.defaults, AgentOrder: s.agentOrder}, s.err
}
func (s *harnessSettingsStore) SetHarnessDefault(_ context.Context, agent domain.AgentHarness, value domain.HarnessDefault, _ time.Time) error {
	if s.err != nil {
		return s.err
	}
	if value.IsZero() {
		delete(s.defaults, string(agent))
	} else {
		s.defaults[string(agent)] = value
	}
	return nil
}

func disabledPatch(ids []string) HarnessDefaultPatch {
	return HarnessDefaultPatch{DisabledModels: &ids}
}

func harnessDefault(t *testing.T, svc *Service, agent domain.AgentHarness) domain.HarnessDefault {
	t.Helper()
	snapshot, err := svc.Get(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	return snapshot.HarnessDefaults[string(agent)]
}

func ptr[T any](value T) *T { return &value }

func TestHarnessDefaultPermissionsAndModelsKeepEachOther(t *testing.T) {
	ctx := context.Background()
	store := &harnessSettingsStore{defaults: make(map[string]domain.HarnessDefault)}
	svc := New(store, nil, Offering{}, nil)
	if got := svc.DefaultPermissions(ctx, domain.HarnessClaudeCode); got != "" {
		t.Fatalf("unset permissions = %q", got)
	}
	if _, err := svc.SetHarnessDefault(ctx, domain.HarnessClaudeCode, HarnessDefaultPatch{Permissions: ptr(domain.PermissionModeBypassPermissions)}); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.SetHarnessDefault(ctx, domain.HarnessClaudeCode, HarnessDefaultPatch{DisabledModels: ptr([]string{"haiku"})}); err != nil {
		t.Fatal(err)
	}
	want := domain.HarnessDefault{DisabledModels: []string{"haiku"}, Permissions: domain.PermissionModeBypassPermissions}
	if got := harnessDefault(t, svc, domain.HarnessClaudeCode); !reflect.DeepEqual(got, want) {
		t.Fatalf("saved = %+v, want %+v", got, want)
	}
	if got := svc.DefaultPermissions(ctx, domain.HarnessClaudeCode); got != domain.PermissionModeBypassPermissions {
		t.Fatalf("permissions = %q", got)
	}
	if _, err := svc.SetHarnessDefault(ctx, domain.HarnessClaudeCode, HarnessDefaultPatch{Permissions: ptr(domain.PermissionMode(""))}); err != nil {
		t.Fatal(err)
	}
	if got := harnessDefault(t, svc, domain.HarnessClaudeCode); !reflect.DeepEqual(got, domain.HarnessDefault{DisabledModels: []string{"haiku"}}) {
		t.Fatalf("after clearing permissions = %+v", got)
	}
	for agent, mode := range map[domain.AgentHarness]domain.PermissionMode{
		domain.HarnessClaudeCode: "yolo", domain.HarnessCodex: domain.PermissionModeAuto,
	} {
		if _, err := svc.SetHarnessDefault(ctx, agent, HarnessDefaultPatch{Permissions: &mode}); !errors.Is(err, ErrInvalidHarnessDefault) {
			t.Fatalf("%s %q: %v", agent, mode, err)
		}
	}
}

func TestHarnessDefaultsValidateAndSurviveServiceRestart(t *testing.T) {
	ctx := context.Background()
	store := &harnessSettingsStore{defaults: make(map[string]domain.HarnessDefault)}
	svc := New(store, nil, Offering{}, nil)
	if _, err := svc.SetHarnessDefault(ctx, "not-an-agent", disabledPatch([]string{"m"})); !errors.Is(err, ErrUnknownHarness) {
		t.Fatalf("unknown harness: %v", err)
	}
	if _, err := svc.SetHarnessDefault(ctx, domain.HarnessCodex, disabledPatch([]string{"m"})); err != nil {
		t.Fatal(err)
	}
	restarted := New(store, nil, Offering{}, nil)
	if got := harnessDefault(t, restarted, domain.HarnessCodex); !reflect.DeepEqual(got, domain.HarnessDefault{DisabledModels: []string{"m"}}) {
		t.Fatalf("restart = %+v", got)
	}
	store.err = errors.New("write failed")
	if _, err := svc.SetHarnessDefault(ctx, domain.HarnessCodex, disabledPatch([]string{})); err == nil {
		t.Fatal("write failure ignored")
	}
	store.err = nil
	if _, err := svc.SetHarnessDefault(ctx, domain.HarnessCodex, disabledPatch([]string{})); err != nil {
		t.Fatal(err)
	}
	if got := harnessDefault(t, svc, domain.HarnessCodex); !got.IsZero() {
		t.Fatalf("reset = %+v", got)
	}
}

func TestAgentOrderIsNormalizedValidatedAndCleared(t *testing.T) {
	ctx := context.Background()
	store := &harnessSettingsStore{defaults: make(map[string]domain.HarnessDefault)}
	svc := New(store, nil, Offering{}, nil)
	snapshot, err := svc.SetAgentOrder(ctx, []string{"opencode-v2", "codex", "opencode-v2", " claude-code "})
	if err != nil {
		t.Fatal(err)
	}
	want := []string{"opencode-v2", "codex", "claude-code"}
	if !reflect.DeepEqual(snapshot.AgentOrder, want) {
		t.Fatalf("saved order = %v, want %v", snapshot.AgentOrder, want)
	}
	for _, order := range [][]string{{"not-an-agent"}, {""}, make([]string, len(domain.AllHarnesses)+1)} {
		var apiErr *apierr.Error
		if _, err := svc.SetAgentOrder(ctx, order); !errors.As(err, &apiErr) || apiErr.Code != "AGENT_ORDER_INVALID" {
			t.Fatalf("order %q: err=%v, want AGENT_ORDER_INVALID", order, err)
		}
	}
	if got := store.agentOrder; !reflect.DeepEqual(got, want) {
		t.Fatalf("stored order after refused saves = %v, want %v", got, want)
	}
	restarted := New(store, nil, Offering{}, nil)
	if snapshot, err := restarted.Get(ctx); err != nil || !reflect.DeepEqual(snapshot.AgentOrder, want) {
		t.Fatalf("restart = %+v err=%v", snapshot.AgentOrder, err)
	}
	if snapshot, err := svc.SetAgentOrder(ctx, nil); err != nil || len(snapshot.AgentOrder) != 0 {
		t.Fatalf("clear = %+v err=%v", snapshot.AgentOrder, err)
	}
}

func TestHarnessDisabledModelsAreNormalizedAndBounded(t *testing.T) {
	ctx := context.Background()
	store := &harnessSettingsStore{defaults: make(map[string]domain.HarnessDefault)}
	svc := New(store, nil, Offering{}, nil)
	for _, ids := range [][]string{{" "}, {strings.Repeat("m", 257)}, {"a\nb"}, make([]string, maxDisabledModels+1)} {
		if _, err := svc.SetHarnessDefault(ctx, domain.HarnessAider, disabledPatch(ids)); !errors.Is(err, ErrInvalidHarnessDefault) {
			t.Fatalf("disabled models %q: %v", ids, err)
		}
	}
	if _, err := svc.SetHarnessDefault(ctx, domain.HarnessAider, disabledPatch([]string{" gpt-5 ", "claude", "gpt-5"})); err != nil {
		t.Fatal(err)
	}
	if got := harnessDefault(t, svc, domain.HarnessAider); !reflect.DeepEqual(got.DisabledModels, []string{"gpt-5", "claude"}) {
		t.Fatalf("disabled models = %+v", got)
	}
	if _, err := svc.SetHarnessDefault(ctx, domain.HarnessAider, disabledPatch([]string{})); err != nil {
		t.Fatal(err)
	}
	if _, saved := store.defaults[string(domain.HarnessAider)]; saved {
		t.Fatal("empty disabled models should remove the entry")
	}
}

func TestHarnessDefaultModelPatchKeepsOtherFieldsAndValidates(t *testing.T) {
	ctx := context.Background()
	store := &harnessSettingsStore{defaults: make(map[string]domain.HarnessDefault)}
	svc := New(store, nil, Offering{}, nil)
	if _, err := svc.SetHarnessDefault(ctx, domain.HarnessCodex, disabledPatch([]string{"old"})); err != nil {
		t.Fatal(err)
	}
	model, effort := " gpt-5 ", "high"
	if _, err := svc.SetHarnessDefault(ctx, domain.HarnessCodex, HarnessDefaultPatch{DefaultModel: &model, DefaultEffort: &effort}); err != nil {
		t.Fatal(err)
	}
	want := domain.HarnessDefault{DisabledModels: []string{"old"}, DefaultModel: "gpt-5", DefaultEffort: "high"}
	if got := harnessDefault(t, svc, domain.HarnessCodex); !reflect.DeepEqual(got, want) {
		t.Fatalf("got %+v, want %+v", got, want)
	}
	if got := svc.HarnessDefault(ctx, domain.HarnessCodex); !reflect.DeepEqual(got, want) {
		t.Fatalf("HarnessDefault = %+v", got)
	}
	for _, bad := range []string{strings.Repeat("m", 257), "a\nb"} {
		if _, err := svc.SetHarnessDefault(ctx, domain.HarnessCodex, HarnessDefaultPatch{DefaultModel: &bad}); !errors.Is(err, ErrInvalidHarnessDefault) {
			t.Fatalf("model %q: %v", bad, err)
		}
	}
	empty := ""
	if _, err := svc.SetHarnessDefault(ctx, domain.HarnessCodex, HarnessDefaultPatch{DefaultModel: &empty, DefaultEffort: &empty, DisabledModels: &[]string{}}); err != nil {
		t.Fatal(err)
	}
	if _, saved := store.defaults[string(domain.HarnessCodex)]; saved {
		t.Fatal("clearing every field should remove the entry")
	}
}

type standaloneSettingsStore struct {
	hibernationSettingsStore
	value domain.StandaloneDefault
}

func (s *standaloneSettingsStore) GetAppSettings(context.Context) (Snapshot, error) {
	return Snapshot{StandaloneDefault: s.value}, nil
}

func (s *standaloneSettingsStore) SetStandaloneDefault(_ context.Context, value domain.StandaloneDefault, _ time.Time) error {
	s.value = value
	return nil
}

func TestStandaloneDefaultValidates(t *testing.T) {
	ctx := context.Background()
	store := &standaloneSettingsStore{}
	svc := New(store, nil, Offering{}, nil)
	if _, err := svc.SetStandaloneDefault(ctx, domain.StandaloneDefault{Agent: "not-an-agent"}); !errors.Is(err, ErrUnknownHarness) {
		t.Fatalf("unknown agent: %v", err)
	}
	if _, err := svc.SetStandaloneDefault(ctx, domain.StandaloneDefault{Model: "gpt-5"}); !errors.Is(err, ErrInvalidStandaloneDefault) {
		t.Fatalf("model without agent: %v", err)
	}
	if _, err := svc.SetStandaloneDefault(ctx, domain.StandaloneDefault{Agent: domain.HarnessCodex, Model: " gpt-5 ", Effort: "low"}); err != nil {
		t.Fatal(err)
	}
	want := domain.StandaloneDefault{Agent: domain.HarnessCodex, Model: "gpt-5", Effort: "low"}
	if got := svc.StandaloneDefault(ctx); got != want {
		t.Fatalf("got %+v", got)
	}
	if _, err := svc.SetStandaloneDefault(ctx, domain.StandaloneDefault{}); err != nil {
		t.Fatal(err)
	}
	if got := svc.StandaloneDefault(ctx); got != (domain.StandaloneDefault{}) {
		t.Fatalf("clear = %+v", got)
	}
}

// Concurrent patches to different fields of one harness keep both changes.
func TestHarnessDefaultConcurrentPatchesKeepEachOther(t *testing.T) {
	ctx := context.Background()
	store := &lockedHarnessStore{harnessSettingsStore: harnessSettingsStore{defaults: make(map[string]domain.HarnessDefault)}}
	svc := New(store, nil, Offering{}, nil)
	var wg sync.WaitGroup
	for i := range 20 {
		wg.Add(2)
		model := fmt.Sprintf("model-%d", i)
		go func() {
			defer wg.Done()
			_, _ = svc.SetHarnessDefault(ctx, domain.HarnessCodex, HarnessDefaultPatch{DefaultModel: &model})
		}()
		go func() {
			defer wg.Done()
			_, _ = svc.SetHarnessDefault(ctx, domain.HarnessCodex, disabledPatch([]string{"off"}))
		}()
	}
	wg.Wait()
	got := harnessDefault(t, svc, domain.HarnessCodex)
	if got.DefaultModel == "" || !reflect.DeepEqual(got.DisabledModels, []string{"off"}) {
		t.Fatalf("a concurrent patch lost a field: %+v", got)
	}
}

// lockedHarnessStore is harnessSettingsStore safe for concurrent use, slow
// enough between read and write to expose a lost update.
type lockedHarnessStore struct {
	harnessSettingsStore
	mu sync.Mutex
}

func (s *lockedHarnessStore) GetAppSettings(ctx context.Context) (Snapshot, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	copied := make(map[string]domain.HarnessDefault, len(s.defaults))
	for k, v := range s.defaults {
		copied[k] = v
	}
	time.Sleep(time.Millisecond)
	return Snapshot{HarnessDefaults: copied}, nil
}

func (s *lockedHarnessStore) SetHarnessDefault(ctx context.Context, agent domain.AgentHarness, value domain.HarnessDefault, now time.Time) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.harnessSettingsStore.SetHarnessDefault(ctx, agent, value, now)
}
