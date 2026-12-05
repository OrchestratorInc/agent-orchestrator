package telemetry

import (
	"context"
	"encoding/json"
	"net/http"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/telemetrymeta"
)

func TestPostHogSinkSendsCLICloudEventsAsTheirOwnPerson(t *testing.T) {
	requests := make(chan map[string]any, 2)
	dir := t.TempDir()
	sink, err := NewPostHogSink(dir, "phc_test", "https://us.i.posthog.com", "0.16.0", "", roundTripClient(func(req *http.Request) (*http.Response, error) {
		defer req.Body.Close()
		var body map[string]any
		if err := json.NewDecoder(req.Body).Decode(&body); err != nil {
			return nil, err
		}
		requests <- body
		return &http.Response{StatusCode: http.StatusOK, Header: make(http.Header), Body: http.NoBody}, nil
	}), nil)
	if err != nil {
		t.Fatal(err)
	}
	// The install's own signed-in user must not be stamped on the CLI's event.
	if err := sink.Identity().SetCloudUserID(context.Background(), "user_DESKTOP"); err != nil {
		t.Fatal(err)
	}
	sink.Emit(context.Background(), ports.TelemetryEvent{
		Name: telemetrymeta.CLICloudCommandEvent, Source: "cli", OccurredAt: time.Now(), Level: ports.TelemetryLevelInfo,
		DistinctID: "svckey_0123456789abcdef", Groups: map[string]string{"organization": "11111111-1111-4111-8111-111111111111"},
		Payload: map[string]any{"command": "cloud session create", "outcome": "ok", "prompt": "secret"},
	})
	if err := sink.Close(context.Background()); err != nil {
		t.Fatal(err)
	}
	body := <-requests
	props := body["properties"].(map[string]any)
	groups := props["$groups"].(map[string]any)
	if body["distinct_id"] != "svckey_0123456789abcdef" || groups["organization"] != "11111111-1111-4111-8111-111111111111" {
		t.Fatalf("body = %v", body)
	}
	if props["command"] != "cloud session create" || props["client"] != "cli" || props["$process_person_profile"] != false {
		t.Fatalf("properties = %v", props)
	}
	for _, key := range []string{"prompt", "ao_cloud_user_id", "$set", "github_actor"} {
		if _, ok := props[key]; ok {
			t.Fatalf("properties carry %q: %v", key, props)
		}
	}
}

func TestRateLimitedSinkCLICloudEventsSkipTheMinuteCap(t *testing.T) {
	sink := NewRateLimitedSink(NoopSink{}, nil)
	sink.SkipMinuteWindow(telemetrymeta.CLICloudCommandEvent)
	sink.UseDailyLimit(12, telemetrymeta.CLICloudCommandEvent)
	now := time.Unix(1_700_000_000, 0)
	for i := 0; i < 12; i++ {
		if !sink.reserve(telemetrymeta.CLICloudCommandEvent, now) {
			t.Fatalf("refused event %d within the minute", i)
		}
	}
	if sink.reserve(telemetrymeta.CLICloudCommandEvent, now) {
		t.Fatal("past the daily limit")
	}
	for i := 0; i < eventsPerNamePerMinute; i++ {
		sink.reserve("ao.other", now)
	}
	if sink.reserve("ao.other", now) {
		t.Fatal("other events keep the minute cap")
	}
}
