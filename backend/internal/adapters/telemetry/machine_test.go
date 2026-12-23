package telemetry

import (
	"context"
	"net/http"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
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
	// No real lookup: its background store could overwrite the values below.
	orig := readMachineID
	readMachineID = func() string { return "" }
	t.Cleanup(func() { readMachineID = orig })
	sink, err := NewPostHogSink(t.TempDir(), "phc_test", "https://us.i.posthog.com", "0.20.0", "", roundTripClient(func(*http.Request) (*http.Response, error) {
		return &http.Response{StatusCode: http.StatusOK, Body: http.NoBody}, nil
	}), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = sink.Close(context.Background()) }()
	h := "0123456789abcdef"
	sink.machine.hash.Store(&h)
	props := sink.properties(ports.TelemetryEvent{Name: "ao.daemon.started", Source: "daemon"})
	if props["machine_id_hash"] != h {
		t.Fatalf("machine_id_hash = %#v", props["machine_id_hash"])
	}
	sink.machine.hash.Store(nil)
	if _, ok := sink.properties(ports.TelemetryEvent{Name: "ao.daemon.started", Source: "daemon"})["machine_id_hash"]; ok {
		t.Fatal("no hash must leave the property out")
	}
}

func TestMachineKeyLoadsInBackgroundAndSkipsContainers(t *testing.T) {
	var k machineKey
	k.load(false, func() string { return "abc" })
	deadline := time.Now().Add(2 * time.Second)
	for k.hash.Load() == nil && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	if got := k.hash.Load(); got == nil || *got != hashMachineID("abc") {
		t.Fatalf("hash = %v", got)
	}

	var c machineKey
	c.load(true, func() string {
		t.Error("a container must not read the machine ID")
		return "abc"
	})
	props := map[string]any{}
	c.stamp(props)
	if _, ok := props["machine_id_hash"]; ok {
		t.Fatal("a container must not send machine_id_hash")
	}
}
