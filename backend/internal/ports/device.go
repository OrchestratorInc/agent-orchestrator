package ports

import (
	"context"
	"strings"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
)

// DevicePlatform names the mobile OS a simulator or emulator runs.
type DevicePlatform string

// The platforms device providers serve.
const (
	DevicePlatformIOS     DevicePlatform = "ios"
	DevicePlatformAndroid DevicePlatform = "android"
)

// DeviceInfo is one iOS Simulator or Android Emulator a provider can serve.
// ID is the simulator UDID or the emulator serial (the AVD name while it is
// not running).
type DeviceInfo struct {
	ID       string
	Name     string
	Platform DevicePlatform
	Version  string
	Booted   bool
	// Tablet marks an iPad or tablet emulator, which a pick without a named
	// device passes over for a phone.
	Tablet bool
	// BootID changes each time the device boots (a simulator's simctl
	// lastUsedAt, an emulator's process id and start time); empty when the
	// provider cannot tell.
	BootID string
	// Physical marks a real phone or tablet connected to this machine, not a
	// simulator or emulator. AO never boots, shuts down or puts one to sleep,
	// and it holds none of this machine's memory.
	Physical bool
	// Problem is why a physical device cannot be used right now; empty when
	// it can.
	Problem DeviceProblem
	// Wireless marks a physical device connected over Wireless debugging rather
	// than a cable.
	Wireless bool
}

// DeviceProblem is why a connected phone cannot be used right now.
type DeviceProblem string

const (
	// DeviceProblemUnauthorized means the phone has not allowed USB debugging from
	// this machine yet (the prompt on its screen).
	DeviceProblemUnauthorized DeviceProblem = "unauthorized"
	// DeviceProblemOffline means adb sees the phone but cannot talk to it (a loose
	// cable, a phone still starting).
	DeviceProblemOffline DeviceProblem = "offline"
	// DeviceProblemDisconnected means a held phone is no longer connected.
	DeviceProblemDisconnected DeviceProblem = "disconnected"
	// DeviceProblemNoPermission means Linux does not let this user open the
	// phone's USB device (no udev rule for it).
	DeviceProblemNoPermission DeviceProblem = "no_permission"
)

// DeviceUseChecker is implemented by providers that can tell whether a tool
// outside AO is working on a device right now: a build, a test run, an install
// or a log stream started against its id. The device service does not put
// such a device to sleep or shut it down to make room.
type DeviceUseChecker interface {
	DeviceInUse(ctx context.Context, device DeviceInfo) bool
}

// DeviceBootWatcher is implemented by providers whose stream helpers can
// outlive a device's reboot. The device service tells it, on each look at a
// leased device, which boot that device is on.
type DeviceBootWatcher interface {
	NoteBooted(device DeviceInfo)
}

// DevicePlatformAvailability reports whether a provider can run a platform,
// with a user-facing reason when it cannot.
type DevicePlatformAvailability struct {
	Platform  DevicePlatform
	Available bool
	Reason    string
	// Phones is set when only connected phones can be used: adb is there but
	// the emulator tools are not, so a named phone opens while no emulator
	// boots (Reason says what is missing for those).
	Phones bool
	// CanCreate is set by the device service when it can also make a new
	// simulator or emulator of the platform for a session.
	CanCreate bool
}

// DeviceHubEndpoint is where the stream server that fronts a provider's
// devices answers, and the headers its requests must carry (a bearer token
// for the local hub, a vendor credential for a hosted one). The daemon proxies
// an allowlist of its routes and adds the headers; clients never hold them.
type DeviceHubEndpoint struct {
	Origin  string
	Headers map[string]string
}

// DeviceAgentControl is the agent-device command bound to one device and
// session: the agent runs it with a subcommand and nothing else, and
// concurrent sessions never drive each other's device. Args are extra flags
// for a provider whose command cannot carry its own binding; the local
// provider's wrapper needs none.
type DeviceAgentControl struct {
	Command string
	Args    []string
}

// DeviceProvider is the contract every device source implements: local
// simulators today, remote hosts and hosted device clouds later. Callers never
// learn where the device physically runs.
type DeviceProvider interface {
	// Name is the stable provider id shown to users, e.g. "local".
	Name() string
	// Platforms reports which platforms this provider can run right now.
	Platforms(ctx context.Context) []DevicePlatformAvailability
	// EnsureReady installs pinned tools and starts helper processes. It is
	// idempotent and must only run after the user opted in.
	EnsureReady(ctx context.Context) error
	List(ctx context.Context) ([]DeviceInfo, error)
	// Boot starts the device (a no-op when already booted) and its stream,
	// returning the authoritative device: an AVD's id becomes its serial.
	Boot(ctx context.Context, device DeviceInfo) (DeviceInfo, error)
	Shutdown(ctx context.Context, device DeviceInfo) error
	Install(ctx context.Context, device DeviceInfo, artifactPath string) error
	Launch(ctx context.Context, device DeviceInfo, appID string) error
	Screenshot(ctx context.Context, device DeviceInfo) ([]byte, error)
	Hub(ctx context.Context) (DeviceHubEndpoint, error)
	// AgentControl binds the agent's command for the session's device of
	// device.Platform: a session holds at most one device per platform, each
	// with its own command.
	AgentControl(device DeviceInfo, sessionID string) (DeviceAgentControl, error)
	// ReleaseControl drops the agent driver's hold on a device for every AO
	// session except keepSessionID's lease of that device's platform (empty
	// releases all), so a device AO hands to a new session is not still
	// claimed by an ended one.
	ReleaseControl(ctx context.Context, device DeviceInfo, keepSessionID string) error
	Close() error
}

// DeviceStreamQuality is how much a device's stream may cost the link. Over a
// home network "high" is right; a phone on mobile data asks for less.
type DeviceStreamQuality string

// The stream qualities, from most to least bandwidth.
const (
	DeviceQualityHigh     DeviceStreamQuality = "high"
	DeviceQualityBalanced DeviceStreamQuality = "balanced"
	DeviceQualityLow      DeviceStreamQuality = "low"
)

// Valid reports whether q is one of the known qualities.
func (q DeviceStreamQuality) Valid() bool {
	return q == DeviceQualityHigh || q == DeviceQualityBalanced || q == DeviceQualityLow
}

// DeviceStreamTuner is implemented by a provider whose stream encoder can be
// retuned: resolution, frame rate and bitrate or JPEG quality. The setting
// belongs to the device's stream, so it applies to every viewer of it.
type DeviceStreamTuner interface {
	SetStreamQuality(ctx context.Context, device DeviceInfo, quality DeviceStreamQuality) error
}

// DeviceABILister is implemented by a provider that can tell which processors
// a device runs native code for ("arm64-v8a"), best first.
type DeviceABILister interface {
	ABIs(ctx context.Context, device DeviceInfo) ([]string, error)
}

// DeviceDevServer is implemented by a provider that can point an installed
// debug app at a dev server on this machine. SetDevServer stops the app if it
// runs, as the address is read when it starts. ClearDevServer undoes it, and
// succeeds for an app that is gone.
type DeviceDevServer interface {
	SetDevServer(ctx context.Context, device DeviceInfo, appID string, port int) error
	ClearDevServer(ctx context.Context, device DeviceInfo, appID string, port int) error
}

// DeviceWirelessPairer is implemented by a provider that can pair an Android
// phone for Wireless debugging the way Android Studio does: the phone scans a
// QR code naming a pairing service and its code, then offers that service on
// the network, and the provider pairs with it.
type DeviceWirelessPairer interface {
	// PairingServices returns each phone offering to pair, by the service name
	// its QR code gave it, with the address to pair at.
	PairingServices(ctx context.Context) (map[string]string, error)
	// Pair pairs with the phone offering a pairing service at addr, and returns
	// the phone's adb id (adb-<serial>-<suffix>); the phone's serial once it
	// connects starts with it.
	Pair(ctx context.Context, addr, code string) (string, error)
}

// ErrLocalNetworkBlocked is a pairing failure where adb could not reach the
// phone because the system blocks adb from the local network (macOS's Local
// Network privacy, for an adb server started without that permission).
var ErrLocalNetworkBlocked = errors.New("adb is blocked from the local network")

// DevicePairingWitness is implemented by a provider that can look for a
// pairing service through the system's own service discovery rather than
// adb's. The phone offering to pair there while adb cannot see it means adb
// is cut off from the local network.
type DevicePairingWitness interface {
	SystemSeesPairing(ctx context.Context, name string) bool
}

// DevicePlatformLister is implemented by a provider whose List can succeed
// while one platform failed to list (simctl erroring while emulators still
// list). ListPlatform fails unless that platform listed cleanly, so a device
// missing from its answer is really gone.
type DevicePlatformLister interface {
	ListPlatform(ctx context.Context, platform DevicePlatform) ([]DeviceInfo, error)
}

// DeviceListReporter is implemented by a provider whose one listing can say
// which platforms failed to list in it, and why: a device missing from it is
// gone only when its platform is not among them.
type DeviceListReporter interface {
	ListReport(ctx context.Context) ([]DeviceInfo, map[DevicePlatform]string, error)
}

// DeviceControlRevoker is implemented by a provider whose agent command
// outlives the lease it was bound for: a session that no longer holds a device
// must not keep driving it, so RevokeControl turns the command for the
// session's device of that platform off.
type DeviceControlRevoker interface {
	RevokeControl(sessionID string, platform DevicePlatform) error
}

// DeviceSessionCommand is implemented by a provider whose agent commands live
// on disk: besides one command per platform, it keeps a session-wide command
// that runs the session's only device's command, and refuses (naming each
// platform's command) while the session holds two, or none.
type DeviceSessionCommand interface {
	BindSessionCommand(sessionID string, commands map[DevicePlatform]string) error
}

// DeviceAgentActivity is implemented by a provider whose agent command drives
// the device without going through the daemon. The device service reads when
// the agent last used it, to leave a device in use running, and marks the
// command asleep while the device is shut down for being idle, so the agent's
// next command starts it again first.
type DeviceAgentActivity interface {
	// AgentLastUsed is when the session's agent last ran the command of its
	// device of that platform, or the zero time when it never did.
	AgentLastUsed(sessionID string, platform DevicePlatform) time.Time
	// SetAgentAsleep marks the session's device of that platform asleep (shut
	// down while its lease holds) or awake again.
	SetAgentAsleep(sessionID string, platform DevicePlatform, asleep bool) error
}

// DeviceStreamRestorer is implemented by a provider whose stream comes back
// from a boot at its helper's default quality. The device service sets it
// again after each boot, beside the viewer's first connection rather than
// before the boot returns: on an emulator the hub takes over a second to
// answer, which every wake would wait out.
type DeviceStreamRestorer interface {
	RestoreStreamQuality(ctx context.Context, device DeviceInfo)
}

// DeviceButtonPresser is implemented by a provider whose hardware buttons
// need more than the stream socket's button message. The hub's app switcher
// presses a Home button that a Face ID iPhone does not have, so it does
// nothing there; the provider's own driver opens the switcher properly.
type DeviceButtonPresser interface {
	// PressButton presses "home", "back" or "recents" on the device, or
	// returns ErrDeviceButtonUnsupported when the stream socket should carry it.
	PressButton(ctx context.Context, device DeviceInfo, sessionID, button string) error
}

// ErrDeviceButtonUnsupported means the provider leaves this button to the
// stream socket.
var ErrDeviceButtonUnsupported = errors.New("device button is not handled by the provider")

// DeviceSpec is a simulator or emulator a DeviceMaker can make here: the
// model, and the installed OS image to run on it.
type DeviceSpec struct {
	Platform DevicePlatform
	// Model is its name ("iPhone 17 Pro"), ModelID the tool's own id for it.
	Model   string
	ModelID string
	Image   string
	Version string
}

// DeviceModelPlatform is the platform a model runs, told by its name.
func DeviceModelPlatform(model string) DevicePlatform {
	model = strings.ToLower(strings.TrimSpace(model))
	for _, apple := range []string{"iphone", "ipad", "ipod"} {
		if strings.HasPrefix(model, apple) {
			return DevicePlatformIOS
		}
	}
	return DevicePlatformAndroid
}

// MadeDevice is a simulator or emulator a DeviceMaker made, as recorded to
// recognise it later. ID is the simulator UDID or the AVD name.
type MadeDevice struct {
	Platform DevicePlatform `json:"platform"`
	ID       string         `json:"id"`
	Name     string         `json:"name"`
	Model    string         `json:"model"`
	ModelID  string         `json:"modelId,omitempty"`
	Version  string         `json:"version,omitempty"`
	// Token is also written into an emulator's folder: unlike a UDID, an AVD
	// name can be used again for a device someone else makes.
	Token string `json:"token,omitempty"`
}

// MadeDeviceState is how a made device stands now.
type MadeDeviceState struct {
	Present bool
	// Ours is false when the device under that id is not the one made: another
	// emulator with its name, or one its user renamed to keep.
	Ours   bool
	Booted bool
	UsedAt time.Time
}

// The codes of a DeviceMakeError.
const (
	DeviceModelUnknown   = "DEVICE_MODEL_UNKNOWN"
	DeviceRuntimeMissing = "DEVICE_RUNTIME_MISSING"
)

// DeviceMakeError is why a device cannot be made here, in words for its user.
type DeviceMakeError struct {
	Code    string
	Message string
}

func (e *DeviceMakeError) Error() string { return e.Message }

// DeviceMaker is implemented by a provider that can make simulators and
// emulators, and delete the ones it made.
type DeviceMaker interface {
	// ResolveModel finds the model by name, or a regular recent phone when
	// model is empty. It fails with a DeviceMakeError when this machine cannot
	// run one.
	ResolveModel(ctx context.Context, platform DevicePlatform, model string) (DeviceSpec, error)
	// DeviceStorageDir is the folder a made device's data goes in. It may not
	// exist yet.
	DeviceStorageDir(platform DevicePlatform) string
	// MakeDevice makes a device named for owner, switched off.
	MakeDevice(ctx context.Context, spec DeviceSpec, owner string) (MadeDevice, error)
	// InspectMade fails when it cannot tell; Present false means it is gone.
	InspectMade(ctx context.Context, made MadeDevice) (MadeDeviceState, error)
	// DeleteMade deletes the device and its data. It checks for itself that the
	// device is there, is the one made and is off, and refuses otherwise.
	DeleteMade(ctx context.Context, made MadeDevice) error
}

var (
	// ErrStoredDeviceGone means no device with that id is on this machine.
	ErrStoredDeviceGone = errors.New("the device is not there")
	// ErrStoredDeviceRunning means the device is on and so not deleted.
	ErrStoredDeviceRunning = errors.New("the device is running")
)

// StoredDevice is a simulator or emulator on this machine's disk, whoever
// made it. ID is the simulator UDID or the AVD name.
type StoredDevice struct {
	Platform DevicePlatform
	ID       string
	Name     string
	Version  string
	Bytes    int64
	Booted   bool
	UsedAt   time.Time
}

// DeviceStore is implemented by a provider that can say what the simulators
// and emulators here take on disk, and delete any of them.
type DeviceStore interface {
	// StoredDevices lists them all, with why a platform could not be read.
	StoredDevices(ctx context.Context) ([]StoredDevice, map[DevicePlatform]string)
	// DeleteStored deletes one that is off. It looks for itself, and fails with
	// ErrStoredDeviceGone or ErrStoredDeviceRunning.
	DeleteStored(ctx context.Context, platform DevicePlatform, id string) error
}
