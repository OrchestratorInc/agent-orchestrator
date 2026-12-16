package daemon

import (
	"context"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	settingssvc "github.com/aoagents/agent-orchestrator/backend/internal/service/settings"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/sqlitetest"
)

// Turning account handoff on or off wakes the usage-limit loop, which rests
// while handoff is off and nothing is armed.
func TestSettingsStoreSignalsAccountHandoffChange(t *testing.T) {
	changed := make(chan struct{}, 1)
	store := settingsStore{store: sqlitetest.MustOpen(t), accountHandoffChanged: changed}
	for _, enabled := range []bool{true, false} {
		if err := store.SetAccountHandoff(context.Background(), enabled, time.Now().UTC()); err != nil {
			t.Fatal(err)
		}
		select {
		case <-changed:
		default:
			t.Fatalf("setting account handoff to %v did not signal", enabled)
		}
	}
}

type offloadEventSink struct{ events []ports.TelemetryEvent }

func (s *offloadEventSink) Emit(_ context.Context, ev ports.TelemetryEvent) {
	s.events = append(s.events, ev)
}
func (*offloadEventSink) Close(context.Context) error { return nil }

// A saved cloud offload change reaches the stored settings and is reported
// with where it was made; a refused one is neither saved nor reported.
func TestCloudOffloadChangeIsSavedAndReported(t *testing.T) {
	ctx := context.Background()
	sink := &offloadEventSink{}
	svc := settingssvc.New(settingsStore{store: sqlitetest.MustOpen(t)}, nil, settingssvc.Offering{}, nil)
	svc.SetCloudOffloadObserver(func(_ context.Context, value settingssvc.CloudOffload, source string) {
		emitCloudOffloadChanged(sink, value, source)
	})
	on, three := true, 3
	if _, err := svc.SetCloudOffload(ctx, settingssvc.CloudOffloadChange{Enabled: &on, FromAgent: true, Source: settingssvc.CloudOffloadSourceCLI}); err == nil {
		t.Fatal("an agent turned cloud offload on")
	}
	snapshot, err := svc.SetCloudOffload(ctx, settingssvc.CloudOffloadChange{Enabled: &on, MaxWorkers: &three, Source: settingssvc.CloudOffloadSourceApp})
	if err != nil || snapshot.CloudOffload != (settingssvc.CloudOffload{Enabled: true, MaxWorkers: 3}) || !svc.CloudOffloadEnabled(ctx) {
		t.Fatalf("snapshot=%+v err=%v", snapshot.CloudOffload, err)
	}
	if len(sink.events) != 1 || sink.events[0].Name != "ao.orchestrators.cloud_offload_changed" {
		t.Fatalf("events = %+v, want one change", sink.events)
	}
	want := map[string]any{"enabled": true, "max_cloud_workers": 3, "source": "app"}
	for key, value := range want {
		if sink.events[0].Payload[key] != value {
			t.Fatalf("payload %s = %#v, want %#v", key, sink.events[0].Payload[key], value)
		}
	}
	if len(sink.events[0].Payload) != len(want) {
		t.Fatalf("payload = %+v, want only %v", sink.events[0].Payload, want)
	}
}
