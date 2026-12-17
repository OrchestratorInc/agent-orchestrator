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
