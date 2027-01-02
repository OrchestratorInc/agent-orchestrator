package devices

import (
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

// A simulator's frame routes are open to its session; an emulator's are not.
func TestHubRouteAllowedFrameRoutes(t *testing.T) {
	sim := ports.DeviceInfo{ID: "UDID-1", Platform: ports.DevicePlatformIOS}
	emu := ports.DeviceInfo{ID: "emulator-5556", Platform: ports.DevicePlatformAndroid}
	for _, tail := range []string{HubCatalogRoute, HubChromeImageRoute} {
		if !HubRouteAllowed(sim, tail, "") {
			t.Errorf("simulator %s refused", tail)
		}
		if HubRouteAllowed(emu, tail, "") {
			t.Errorf("emulator reached %s", tail)
		}
	}
	for _, tail := range []string{"vendor/serve-sim/grid/api/devicekit-model", "vendor/serve-sim/grid/api/memory", "vendor/serve-sim/grid"} {
		if HubRouteAllowed(sim, tail, "") {
			t.Errorf("simulator reached %s", tail)
		}
	}
}

// The catalog keeps only the asked-for simulator, as it came.
func TestHubCatalogFor(t *testing.T) {
	got, err := HubCatalogFor([]byte(`{"devices":[{"device":"A","chrome":null},{"device":"B","chrome":{"identifier":"phone15","frame":{"width":532}}}],"total":2}`), "B")
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != `{"devices":[{"device":"B","chrome":{"identifier":"phone15","frame":{"width":532}}}]}` {
		t.Fatalf("catalog = %s", got)
	}
	if got, err := HubCatalogFor([]byte(`{"devices":[{"device":"A"}]}`), "B"); err != nil || string(got) != `{"devices":[]}` {
		t.Fatalf("catalog without the device = %s, %v; want an empty list", got, err)
	}
	if _, err := HubCatalogFor([]byte(`<html>`), "B"); err == nil {
		t.Fatal("a body that is not a catalog was passed on")
	}
}
