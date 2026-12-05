package telemetry

import (
	"context"
	"net/http"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

func TestHashMachineID(t *testing.T) {
	// Pinned: frontend/src/main/machine-id.test.ts expects the same value, so
	// the renderer and daemon on one computer agree.
	if got := hashMachineID("  4C4C4544-0042-3510-8048-B4C04F4E4B32\n"); got != "e6aef40c812c9ed8" {
		t.Fatalf("hashMachineID = %q", got)
	}
	if hashMachineID("ABC") != hashMachineID("abc") {
		t.Fatal("case must not change the hash")
	}
	if hashMachineID("   ") != "" {
		t.Fatal("no machine ID must give no hash")
	}
}

func TestParseIOPlatformUUID(t *testing.T) {
	out := "+-o J316sAP  <class IOPlatformExpertDevice>\n    {\n      \"IOPlatformSerialNumber\" = \"XYZ\"\n      \"IOPlatformUUID\" = \"4C4C4544-0042-3510-8048-B4C04F4E4B32\"\n    }\n"
	if got := parseIOPlatformUUID(out); got != "4C4C4544-0042-3510-8048-B4C04F4E4B32" {
		t.Fatalf("parseIOPlatformUUID = %q", got)
	}
	if parseIOPlatformUUID("nothing here") != "" {
		t.Fatal("missing key must give empty")
	}
}

func TestMachineIDHashRidesEveryEvent(t *testing.T) {
	sink, err := NewPostHogSink(t.TempDir(), "phc_test", "https://us.i.posthog.com", "0.20.0", "", roundTripClient(func(*http.Request) (*http.Response, error) {
		return &http.Response{StatusCode: http.StatusOK, Body: http.NoBody}, nil
	}), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = sink.Close(context.Background()) }()
	sink.env.machineIDHash = "0123456789abcdef"
	props := sink.properties(ports.TelemetryEvent{Name: "ao.daemon.started", Source: "daemon"})
	if props["machine_id_hash"] != "0123456789abcdef" {
		t.Fatalf("machine_id_hash = %#v", props["machine_id_hash"])
	}
	sink.env.machineIDHash = ""
	if _, ok := sink.properties(ports.TelemetryEvent{Name: "ao.daemon.started", Source: "daemon"})["machine_id_hash"]; ok {
		t.Fatal("no hash must leave the property out")
	}
}
