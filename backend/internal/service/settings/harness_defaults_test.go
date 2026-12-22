package settings

import (
	"context"
	"errors"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

type harnessSettingsStore struct {
	hibernationSettingsStore
	defaults map[string]domain.HarnessDefault
}

func (s *harnessSettingsStore) GetAppSettings(context.Context) (Snapshot, error) {
	return Snapshot{HarnessDefaults: s.defaults}, s.err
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
	if _, err := svc.UpdateHarnessDefault(ctx, domain.HarnessClaudeCode, nil, ptr(domain.PermissionModeAutoReview)); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.UpdateHarnessDefault(ctx, domain.HarnessClaudeCode, ptr([]string{"haiku"}), nil); err != nil {
		t.Fatal(err)
	}
	want := domain.HarnessDefault{DisabledModels: []string{"haiku"}, Permissions: domain.PermissionModeAutoReview}
	if got := harnessDefault(t, svc, domain.HarnessClaudeCode); !reflect.DeepEqual(got, want) {
		t.Fatalf("saved = %+v, want %+v", got, want)
	}
	if got := svc.DefaultPermissions(ctx, domain.HarnessClaudeCode); got != domain.PermissionModeAutoReview {
		t.Fatalf("permissions = %q", got)
	}
	if _, err := svc.UpdateHarnessDefault(ctx, domain.HarnessClaudeCode, nil, ptr(domain.PermissionMode(""))); err != nil {
		t.Fatal(err)
	}
	if got := harnessDefault(t, svc, domain.HarnessClaudeCode); !reflect.DeepEqual(got, domain.HarnessDefault{DisabledModels: []string{"haiku"}}) {
		t.Fatalf("after clearing permissions = %+v", got)
	}
	for agent, mode := range map[domain.AgentHarness]domain.PermissionMode{
		domain.HarnessClaudeCode: "yolo", domain.HarnessCodex: domain.PermissionModeAuto,
		domain.HarnessOpenCode: domain.PermissionModeAutoReview, domain.HarnessCopilot: domain.PermissionModeBypassPermissions,
	} {
		if _, err := svc.UpdateHarnessDefault(ctx, agent, nil, &mode); !errors.Is(err, ErrInvalidHarnessDefault) {
			t.Fatalf("%s %q: %v", agent, mode, err)
		}
	}
}

func TestHarnessDefaultsValidateAndSurviveServiceRestart(t *testing.T) {
	ctx := context.Background()
	store := &harnessSettingsStore{defaults: make(map[string]domain.HarnessDefault)}
	svc := New(store, nil, Offering{}, nil)
	if _, err := svc.UpdateHarnessDefault(ctx, "not-an-agent", ptr([]string{"m"}), nil); !errors.Is(err, ErrUnknownHarness) {
		t.Fatalf("unknown harness: %v", err)
	}
	if _, err := svc.UpdateHarnessDefault(ctx, domain.HarnessCodex, ptr([]string{"m"}), nil); err != nil {
		t.Fatal(err)
	}
	restarted := New(store, nil, Offering{}, nil)
	if got := harnessDefault(t, restarted, domain.HarnessCodex); !reflect.DeepEqual(got, domain.HarnessDefault{DisabledModels: []string{"m"}}) {
		t.Fatalf("restart = %+v", got)
	}
	store.err = errors.New("write failed")
	if _, err := svc.UpdateHarnessDefault(ctx, domain.HarnessCodex, ptr([]string(nil)), nil); err == nil {
		t.Fatal("write failure ignored")
	}
	store.err = nil
	if _, err := svc.UpdateHarnessDefault(ctx, domain.HarnessCodex, ptr([]string(nil)), nil); err != nil {
		t.Fatal(err)
	}
	if got := harnessDefault(t, svc, domain.HarnessCodex); !got.IsZero() {
		t.Fatalf("reset = %+v", got)
	}
}

func TestHarnessDisabledModelsAreNormalizedAndBounded(t *testing.T) {
	ctx := context.Background()
	store := &harnessSettingsStore{defaults: make(map[string]domain.HarnessDefault)}
	svc := New(store, nil, Offering{}, nil)
	for _, ids := range [][]string{{" "}, {strings.Repeat("m", 257)}, {"a\nb"}, make([]string, maxDisabledModels+1)} {
		if _, err := svc.UpdateHarnessDefault(ctx, domain.HarnessAider, ptr(ids), nil); !errors.Is(err, ErrInvalidHarnessDefault) {
			t.Fatalf("disabled models %q: %v", ids, err)
		}
	}
	if _, err := svc.UpdateHarnessDefault(ctx, domain.HarnessAider, ptr([]string{" gpt-5 ", "claude", "gpt-5"}), nil); err != nil {
		t.Fatal(err)
	}
	if got := harnessDefault(t, svc, domain.HarnessAider); !reflect.DeepEqual(got.DisabledModels, []string{"gpt-5", "claude"}) {
		t.Fatalf("disabled models = %+v", got)
	}
	if _, err := svc.UpdateHarnessDefault(ctx, domain.HarnessAider, ptr([]string{}), nil); err != nil {
		t.Fatal(err)
	}
	if _, saved := store.defaults[string(domain.HarnessAider)]; saved {
		t.Fatal("empty disabled models should remove the entry")
	}
}
