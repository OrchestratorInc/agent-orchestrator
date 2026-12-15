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
	for _, enabled := range []bool{true, false} {
		snapshot, err := svc.SetBotsExperience(ctx, enabled)
		if err != nil || snapshot.BotsExperience != enabled || store.enabled != enabled {
			t.Fatalf("set %v: snapshot=%+v stored=%v err=%v", enabled, snapshot, store.enabled, err)
		}
	}
}

func TestSetBotsExperienceUnsupportedStore(t *testing.T) {
	svc := New(&hibernationSettingsStore{}, nil, Offering{}, nil)
	if _, err := svc.SetBotsExperience(context.Background(), true); !errors.Is(err, ErrBotsExperienceUnsupported) {
		t.Fatalf("err = %v, want ErrBotsExperienceUnsupported", err)
	}
}
