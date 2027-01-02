package awake

import (
	"context"
	"encoding/json"
	"path/filepath"
	"runtime"
	"sync/atomic"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/mobilebridge"
	aoprocess "github.com/OrchestratorInc/agent-orchestrator/backend/internal/process"
)

// HostAdapter uses a distinct lease from mobile. Ending desktop wake cannot
// withdraw mobile's lease, or another daemon's native ownership.
type HostAdapter struct {
	control        *mobilebridge.KeepAwake
	binary         string
	native         *mobilebridge.LidAwake
	nativeGuard    bool
	nativeDegraded atomic.Bool // registered helper needs an upgrade; idle wake uses caffeinate
}

// NewHost creates a desktop adapter with ownership separate from mobile.
func NewHost(pid int, binary, dataDir string) *HostAdapter {
	control := mobilebridge.NewKeepAwake(pid)
	native := mobilebridge.NewLidAwake(pid, binary, dataDir)
	control.SetLidController(native)
	supported, _, _ := native.Status()
	return &HostAdapter{control: control, binary: binary, native: native, nativeGuard: supported}
}

// Supported reports desktop wake availability.
func (h *HostAdapter) Supported() bool { return runtime.GOOS == "darwin" }

// Active reports current native wake ownership.
func (h *HostAdapter) Active() bool {
	if h.useNative() {
		return h.native.WakeActive()
	}
	return h.control.Active()
}

// Start starts a wake request.
func (h *HostAdapter) Start() error {
	if h.useNative() {
		return h.native.Start(false)
	}
	return h.control.Start()
}

// Stop releases this adapter's wake ownership.
func (h *HostAdapter) Stop() { h.control.Stop() }

// ConfigureLid updates this owner's closed-lid policy.
func (h *HostAdapter) ConfigureLid(on, setup bool) error {
	if h.useNative() {
		return h.native.ConfigurePolicy(on)
	}
	return h.control.ConfigureLid(on, setup)
}

// useNative reports whether wake requests go through the native coordinator.
func (h *HostAdapter) useNative() bool { return h.nativeGuard && !h.nativeDegraded.Load() }

// ErrLidHelperUpgrade marks a registered wake helper that must be upgraded
// before the native coordinator can be used.
var ErrLidHelperUpgrade = errors.New("registered wake helper needs an upgrade")

// SetupLid registers the supported native coordinator. When an older helper is
// registered, idle-only requests fall back to the unprivileged assertion path
// until setup succeeds again; the returned error wraps ErrLidHelperUpgrade.
func (h *HostAdapter) SetupLid() error {
	err := h.control.SetupLid()
	if mobilebridge.IsLidHelperUpgrade(err) {
		h.nativeDegraded.Store(true)
		return errors.Join(ErrLidHelperUpgrade, err)
	}
	if err == nil {
		h.nativeDegraded.Store(false)
	}
	return err
}

// LidStatus reports lid support, ownership, and failure reason.
func (h *HostAdapter) LidStatus() (bool, bool, string) { return h.control.LidStatus() }

// Capabilities reports host operation availability.
func (h *HostAdapter) Capabilities() []domain.AwakeCapability {
	return []domain.AwakeCapability{
		{ID: "native_guard", Available: h.nativeGuard, Reason: "Independent safety monitoring requires the desktop native helper and the default data directory."},
		{ID: "idle", Available: h.Supported(), Reason: "Stay Awake requires macOS."},
	}
}

// Observe reads fresh host conditions.
func (h *HostAdapter) Observe(ctx context.Context) (domain.AwakeObservation, error) {
	var result domain.AwakeObservation
	if runtime.GOOS != "darwin" || !filepath.IsAbs(h.binary) {
		return result, errors.New("desktop observation helper unavailable")
	}
	ctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	out, err := aoprocess.CommandContext(ctx, h.binary, "observe").Output()
	if err != nil {
		return result, err
	}
	if len(out) > 1048576 {
		return result, errors.New("oversized observation")
	}
	if err := json.Unmarshal(out, &result); err != nil {
		return result, err
	}
	return result, nil
}

// SetProtection sets the minimum battery level for native policy.
func (h *HostAdapter) SetProtection(percent int) error { return h.native.SetProtection(percent) }
