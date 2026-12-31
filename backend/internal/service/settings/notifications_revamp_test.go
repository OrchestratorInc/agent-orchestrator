package settings

import (
	"context"
	"errors"
	"testing"
	"time"
)

type notificationsRevampStore struct {
	hibernationSettingsStore
	enabled bool
}

func (s *notificationsRevampStore) GetAppSettings(ctx context.Context) (Snapshot, error) {
	snapshot, err := s.hibernationSettingsStore.GetAppSettings(ctx)
	snapshot.NotificationsRevamp = s.enabled
	return snapshot, err
}

func (s *notificationsRevampStore) SetNotificationsRevamp(_ context.Context, enabled bool, _ time.Time) error {
	s.enabled = enabled
	return nil
}

func TestSetNotificationsRevamp(t *testing.T) {
	ctx := context.Background()
	store := &notificationsRevampStore{}
	svc := New(store, nil, Offering{}, nil)
	for _, enabled := range []bool{true, false} {
		snapshot, err := svc.SetNotificationsRevamp(ctx, enabled)
		if err != nil || snapshot.NotificationsRevamp != enabled || store.enabled != enabled || svc.NotificationsRevampEnabled(ctx) != enabled {
			t.Fatalf("set %v: snapshot=%+v stored=%v err=%v", enabled, snapshot, store.enabled, err)
		}
	}
}

func TestSetNotificationsRevampUnsupportedStore(t *testing.T) {
	svc := New(&hibernationSettingsStore{}, nil, Offering{}, nil)
	if _, err := svc.SetNotificationsRevamp(context.Background(), true); !errors.Is(err, ErrNotificationsRevampUnsupported) {
		t.Fatalf("err = %v, want ErrNotificationsRevampUnsupported", err)
	}
}
