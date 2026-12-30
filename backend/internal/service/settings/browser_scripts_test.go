package settings

import (
	"context"
	"errors"
	"testing"
	"time"
)

type browserScriptsStore struct {
	hibernationSettingsStore
	enabled bool
}

func (s *browserScriptsStore) GetAppSettings(ctx context.Context) (Snapshot, error) {
	snapshot, err := s.hibernationSettingsStore.GetAppSettings(ctx)
	snapshot.BrowserScripts = s.enabled
	return snapshot, err
}

func (s *browserScriptsStore) SetBrowserScripts(_ context.Context, enabled bool, _ time.Time) error {
	s.enabled = enabled
	return nil
}

func TestBrowserScriptsStayOffWhenSettingsCannotBeRead(t *testing.T) {
	ctx := context.Background()
	store := &browserScriptsStore{enabled: true}
	svc := New(store, nil, Offering{}, nil)
	if !svc.BrowserScriptsEnabled(ctx) {
		t.Fatal("scripts are off while the setting is on")
	}
	if _, err := svc.SetBrowserScripts(ctx, false); err != nil {
		t.Fatal(err)
	}
	store.err = errors.New("read failed")
	if svc.BrowserScriptsEnabled(ctx) {
		t.Fatal("a failed read turned scripts back on")
	}
}
