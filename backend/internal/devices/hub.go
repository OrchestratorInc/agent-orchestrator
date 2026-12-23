package devices

import (
	"encoding/json"
	"regexp"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

// Hub routes for a simulator's Xcode frame: the catalog says which frame the
// device wears and where its screen sits; the image route renders Xcode's own
// frame art, which holds nothing of the device.
const (
	HubCatalogRoute     = "vendor/serve-sim/grid/api/catalog"
	HubChromeImageRoute = "vendor/serve-sim/grid/api/devicekit-chrome"
)

var deviceIDPattern = regexp.MustCompile(`^[A-Za-z0-9._:-]{1,128}$`)

// HubRouteAllowed reports whether a client may reach this hub path for the
// leased device. Only the stream, its input socket, screenshots and a
// simulator's frame are forwarded, and only for the session's own device: the
// hub's dashboard, shell-exec and device-management routes never leave the
// host. The catalog lists every simulator, so the proxy cuts it down to the
// leased one (HubCatalogFor).
func HubRouteAllowed(device ports.DeviceInfo, tail, queryDevice string) bool {
	if !deviceIDPattern.MatchString(device.ID) {
		return false
	}
	switch device.Platform {
	case ports.DevicePlatformIOS:
		helper := "vendor/serve-sim/helper/" + device.ID + "/"
		switch tail {
		case helper + "stream.mjpeg", helper + "stream.avcc", helper + "config", helper + "ws":
			return true
		case "vendor/serve-sim/helper/ws":
			return queryDevice == device.ID
		case HubCatalogRoute, HubChromeImageRoute:
			return true
		}
	case ports.DevicePlatformAndroid:
		switch tail {
		case "vendor/serve-emu/ws", "vendor/serve-emu/api/screenshot":
			return queryDevice == device.ID
		}
	}
	return false
}

// HubCatalogFor cuts the hub's simulator catalog down to one device, so a
// session learns its own simulator's frame and nothing of the others.
func HubCatalogFor(body []byte, deviceID string) ([]byte, error) {
	var catalog struct {
		Devices []json.RawMessage `json:"devices"`
	}
	if err := json.Unmarshal(body, &catalog); err != nil {
		return nil, err
	}
	kept := []json.RawMessage{}
	for _, raw := range catalog.Devices {
		var entry struct {
			Device string `json:"device"`
		}
		if json.Unmarshal(raw, &entry) == nil && entry.Device == deviceID {
			kept = append(kept, raw)
		}
	}
	return json.Marshal(map[string][]json.RawMessage{"devices": kept})
}
