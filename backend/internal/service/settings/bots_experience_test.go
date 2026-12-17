package settings

import (
	"context"
	"errors"
	"testing"
	"time"
)

type botsExperienceStore struct {
	hibernationSettingsStore
	enabled bool
}

func (s *botsExperienceStore) GetAppSettings(ctx context.Context) (Snapshot, error) {
	snapshot, err := s.hibernationSettingsStore.GetAppSettings(ctx)
	snapshot.BotsExperience = s.enabled
	return snapshot, err
}

func (s *botsExperienceStore) SetBotsExperience(_ context.Context, enabled bool, _ time.Time) error {
	s.enabled = enabled
	return nil
}

func TestSetBotsExperience(t *testing.T) {
	ctx := context.Background()
	store := &botsExperienceStore{}
	svc := New(store, nil, Offering{}, nil)
	if _, err := svc.SetBotsExperience(ctx, true); !errors.Is(err, ErrBotsExperienceDeprecated) || store.enabled {
		t.Fatalf("enable when off: stored=%v err=%v; want ErrBotsExperienceDeprecated", store.enabled, err)
	}

	store.enabled = true
	snapshot, err := svc.SetBotsExperience(ctx, true)
	if err != nil || !snapshot.BotsExperience || !store.enabled {
		t.Fatalf("keep on when already on: snapshot=%+v stored=%v err=%v", snapshot, store.enabled, err)
	}

	snapshot, err = svc.SetBotsExperience(ctx, false)
	if err != nil || snapshot.BotsExperience || store.enabled {
		t.Fatalf("disable when on: snapshot=%+v stored=%v err=%v", snapshot, store.enabled, err)
	}

	if _, err := svc.SetBotsExperience(ctx, true); !errors.Is(err, ErrBotsExperienceDeprecated) || store.enabled {
		t.Fatalf("re-enable after disable: stored=%v err=%v; want ErrBotsExperienceDeprecated", store.enabled, err)
	}
}

func TestSetBotsExperienceUnsupportedStore(t *testing.T) {
	svc := New(&hibernationSettingsStore{}, nil, Offering{}, nil)
	if _, err := svc.SetBotsExperience(context.Background(), true); !errors.Is(err, ErrBotsExperienceUnsupported) {
		t.Fatalf("err = %v, want ErrBotsExperienceUnsupported", err)
	}
}
