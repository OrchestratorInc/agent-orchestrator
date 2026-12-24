// Package devices gives AO sessions iOS Simulators and Android Emulators. It
// owns the user's opt-in, picks a provider and device for a session, and keeps
// one lease per session so parallel agents never share a device.
package devices

import (
	"context"
	"log/slog"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// SetupState is where the user's opt-in stands.
type SetupState string

// Setup states, in the order a first opt-in passes through them.
const (
	SetupOff        SetupState = "off"
	SetupInstalling SetupState = "installing"
	SetupReady      SetupState = "ready"
	SetupError      SetupState = "error"
)

// slot is where a lease lives: a session holds at most one device per
// platform, so it may run an iOS Simulator and an Android Emulator at once.
type slot struct {
	session  domain.SessionID
	platform ports.DevicePlatform
}

func slotOf(l Lease) slot { return slot{session: l.SessionID, platform: l.Device.Platform} }

// Lease is one of a session's devices (at most one per platform).
type Lease struct {
	SessionID    domain.SessionID
	Provider     string
	Device       ports.DeviceInfo
	Reason       string
	AgentControl ports.DeviceAgentControl
	OpenedAt     time.Time
	// Suspended is set while the device is shut down for going unused: the
	// lease still holds it, and the next use starts it again.
	Suspended bool
	// Starting is set, in a live lease, while AO boots the device.
	Starting bool
}

// Status is the device picture shown in the Device tab.
type Status struct {
	// Available is false until the desktop app's Developer mode turns devices
	// on; see SetAvailable.
	Available bool
	Enabled   bool
	State     SetupState
	Error     string
	Platforms []ports.DevicePlatformAvailability
	Devices   []ports.DeviceInfo
	// MadeFor names the session a device was made for, by device id.
	MadeFor map[string]domain.SessionID
	Leases  []Lease
}

// OpenRequest narrows what a session wants; every field is optional.
type OpenRequest struct {
	Platform ports.DevicePlatform
	DeviceID string
	// Own asks for a device made for this session, Model for one of that model.
	Own   bool
	Model string
}

// SessionInfo is what the service needs to know about a session.
type SessionInfo struct {
	WorkspacePath string
	// ProjectID is empty for a session outside any project.
	ProjectID  domain.ProjectID
	Terminated bool
}

// SessionLookup reads a session. It returns an error when the session does
// not exist.
type SessionLookup func(ctx context.Context, id domain.SessionID) (SessionInfo, error)

// Config wires the service.
type Config struct {
	DataDir  string
	Provider ports.DeviceProvider
	// Sessions detects project platforms and frees the leases of sessions
	// that ended. Nil skips both.
	Sessions SessionLookup
	Log      *slog.Logger
	// MemoryBudget is how much memory running devices may hold together, in
	// bytes; zero is half the machine's memory.
	MemoryBudget int64
	// IdleSuspendAfter is how long a leased device may go unused before it is
	// shut down; zero is defaultIdleSuspendAfter. Memory pressure shortens it.
	IdleSuspendAfter time.Duration
	// MemoryPressure reads the machine's memory pressure; nil reads the OS.
	MemoryPressure func() MemoryPressure
	// Workspaces lists the sessions' worktrees for the daily storage sweep
	// (storage.go). Nil skips the sweep.
	Workspaces WorkspaceLister
	// Projects lists the projects that exist, so a removed one's saved app
	// builds are deleted (builds.go). Nil keeps them until they go unused.
	Projects func(ctx context.Context) ([]domain.ProjectID, error)
	// DerivedDataDir is Xcode's DerivedData folder; empty is Xcode's default,
	// on macOS only.
	DerivedDataDir string
	ReapStartDelay time.Duration
	// DiskSpace reads the free and total bytes of the disk a path is on; nil
	// reads the OS.
	DiskSpace func(path string) (free, total int64, err error)
	// CloneTree copies a file or folder without using more disk, where the
	// disk can. Nil, or an error, falls back to a plain copy.
	CloneTree func(from, to string) error
	Now       func() time.Time
}

// Service is the device service.
type Service struct {
	cfg Config
	log *slog.Logger

	mu       sync.Mutex
	state    SetupState
	setupErr string
	ready    chan struct{}
	leases   map[slot]Lease
	// owned holds the devices this service booted (by deviceKey), which a
	// later session may reuse. A device someone else booted is not assumed
	// free to take.
	owned map[string]bool
	// ownedBoot holds, for an owned device, the boot AO started it on (its
	// BootID). A device someone shut down and started again outside AO is on
	// another boot: it is theirs now, and AO no longer sleeps, parks, evicts or
	// powers it off (forgetRebootedLocked).
	ownedBoot map[string]string
	// parked holds the owned devices (by deviceKey) whose lease ended with the
	// device still running, and the session that last held each. A parked
	// device waits for another session to take it; once its session has ended
	// and nobody did, retireParked powers it off, so a simulator AO started
	// does not run on for nobody.
	parked map[string]parkedDevice
	// made is the record of devices made for sessions (made.go), and makeMu
	// keeps finding, making and deleting them one at a time. makeMu is taken
	// before mu.
	made   []madeRecord
	makeMu sync.Mutex
	// lookups holds what each session last looked for a saved build of
	// (builds.go).
	lookups map[slot]buildLookup
	// buildsMu guards the saved builds folder and buildsInUse, the ones being
	// installed now (by folder). Never held together with mu.
	buildsMu    sync.Mutex
	buildsInUse map[string]int
	// devServers holds the dev server addresses set on each device (by
	// deviceKey), and settingServer the session setting one now
	// (devservers.go).
	devServers    map[string][]devServer
	settingServer map[string]domain.SessionID
	// listed caches the provider's device list for LiveLease, which viewers
	// poll every couple of seconds.
	listed   []ports.DeviceInfo
	listedAt time.Time
	// listEpoch moves each time the list is stored or dropped (keepListLocked,
	// dropListLocked): a list read that began before it moved is older than
	// what is there now, or than a boot or shutdown that dropped it.
	listEpoch uint64
	// relisting is set while an aged list is being refreshed behind a read.
	relisting bool
	// listFailed is, for the platforms whose own listing failed in the
	// listing behind listed, why: a device of one missing from listed may
	// still be there.
	listFailed map[ports.DevicePlatform]string
	// booting holds the devices (by deviceKey) an Open is booting. The
	// simulator reports booted as soon as it starts, but its stream is only
	// ready when the boot returns; a viewer that connected in between got a
	// black picture.
	booting map[string]bool
	// bootGen counts finished boots of devices that were off. Open compares it
	// across its device listing: a boot in between makes that listing's "off"
	// stale, so it must not drop ownership on it.
	bootGen uint64
	// reserved holds the devices (by deviceKey) an Open picked and is booting
	// for a session that has no lease on it yet. Each counts against the cap
	// and keeps other opens off the device until the lease is written or the
	// open fails.
	reserved map[string]reservation
	// releasing holds the devices (by deviceKey) whose lease just ended while their driver
	// claims are released (and the device shut down, when asked). Until that
	// finishes no other session may take them, or the cleanup would hit the
	// new holder's device.
	releasing map[string]int
	// suspending holds the devices (by deviceKey) being put to sleep: shut down
	// by finishSuspend, not yet off; each channel closes when that ends. A lease
	// ended meanwhile parks its device rather than forgetting it, so a failed
	// shutdown is still powered off later, and a wake waits for it (Open).
	suspending map[string]chan struct{}
	// onSleepWait, when set (tests), runs as an open starts waiting for a
	// sleep under way.
	onSleepWait func()
	// watches ends the hub connections opened under a lease when it is
	// released or replaced, so a viewer cannot keep driving a device another
	// session now holds.
	watches map[slot]leaseWatch
	// stopReaper ends the loop that frees ended sessions' devices.
	stopReaper context.CancelFunc
	// reaperDone closes when that loop has returned, so Shutdown can wait for
	// a pass in flight to stop writing the lease file.
	reaperDone chan struct{}
	// available is the Developer mode gate, off on every daemon boot until the
	// desktop app turns it on.
	available atomic.Bool
	// used is when each session last worked on its device through the daemon
	// (an agent's open, install, launch or screenshot), seen when a person
	// last looked at it (a stream, a touch socket, the Device tab opening or
	// framing it), and viewers how many stream and touch connections watch it
	// now. With the agent's own command they tell an unused device
	// (suspendIdle); only work keeps another open from taking its room
	// (planRoomLocked), so a device someone looked at and left gives way.
	used    map[slot]time.Time
	seen    map[slot]time.Time
	viewers map[slot]int
	// bootDone holds, per deviceKey, a channel closed when the boot under way
	// ends (see boot).
	bootDone map[string]chan struct{}
	// background counts work started for a boot that outlives it
	// (restoreStream), and a wireless pairing under way; Shutdown waits for it.
	background sync.WaitGroup
	// pairing is the wireless pairing under way or last done, if any.
	pairing *pairingRun
}

// errUnavailable refuses device work while the desktop app's Developer mode is off.
var errUnavailable = apierr.Conflict("DEVICES_UNAVAILABLE", "Devices are a Developer mode preview. Turn on Developer mode in Orchestrator's Settings > General to use them.", nil)

// reapEvery is how often leases of ended sessions are freed when nothing else
// asks about them. A variable for tests.
var reapEvery = 30 * time.Second

type leaseWatch struct {
	deviceID string
	ctx      context.Context
	cancel   context.CancelFunc
}

// parkedDevice is an owned device no session holds, and the session that
// last held it.
type parkedDevice struct {
	session domain.SessionID
	device  ports.DeviceInfo
	// at is when it was parked (or, after a daemon restart, when the daemon
	// started): a parked device unused for the idle timeout is powered off.
	at time.Time
}

// retireTimeout bounds one reaper pass of powering off parked devices: a
// simulator can take a while to shut down.
const retireTimeout = 2 * time.Minute

// Enabled reports whether the user opted into device support. Session prompts
// read it to decide whether to describe the device tools.
func Enabled(dataDir string) bool {
	_, err := os.Stat(markerPath(dataDir))
	return err == nil
}

func markerPath(dataDir string) string { return filepath.Join(dataDir, "devices", "enabled") }

// sessionGone reports whether a session lookup proves the session ended: it
// terminated or it does not exist. Any other lookup error (a cancelled
// request, a store hiccup) proves nothing, and the lease is kept.
func sessionGone(info SessionInfo, err error) bool {
	if err == nil {
		return info.Terminated
	}
	var apiErr *apierr.Error
	if errors.As(err, &apiErr) && apiErr.Code == "SESSION_NOT_FOUND" {
		return true
	}
	return errors.Is(err, ports.ErrSessionNotFound)
}

// endLeaseLocked removes the lease in sl, closes the hub connections opened
// under it, and holds the device until finishRelease runs. Callers hold s.mu
// and must call finishRelease with the returned lease when ok.
func (s *Service) endLeaseLocked(sl slot) (Lease, bool) {
	l, ok := s.leases[sl]
	if !ok {
		return Lease{}, false
	}
	id := sl.session
	delete(s.leases, sl)
	s.stopWatchLocked(sl)
	// The agent's command was bound to this lease; left as is, it would open a
	// new driver session on a device another session may take next. Under s.mu,
	// like every bind, so it cannot undo a newer lease's command.
	if revoker, ok := s.cfg.Provider.(ports.DeviceControlRevoker); ok {
		if err := revoker.RevokeControl(string(id), sl.platform); err != nil {
			s.log.Warn("revoke device agent command", "session", id, "err", err)
		}
	}
	s.bindSessionCommandLocked(id)
	s.holdReleaseLocked(deviceKey(l.Device))
	if l.Suspended && s.suspending[deviceKey(l.Device)] == nil {
		// Shut down already: nothing to park or power off, and whoever boots
		// it next owns it. One still being put to sleep is parked below:
		// finishSuspend forgets it once it is off.
		s.disownLocked(deviceKey(l.Device))
	} else {
		// In the same save as the lease removal: a daemon that stops before
		// finishRelease must still power the device off once the session ends.
		s.parkLocked(id, l.Device)
	}
	s.saveLocked()
	return l, true
}

// parkLocked records an owned device whose lease by session id ended, for
// retireParked. A device this service did not boot is never parked. Callers
// hold s.mu and save.
func (s *Service) parkLocked(id domain.SessionID, device ports.DeviceInfo) {
	key := deviceKey(device)
	if !s.owned[key] {
		return
	}
	if s.parked == nil {
		s.parked = map[string]parkedDevice{}
	}
	s.parked[key] = parkedDevice{session: id, device: device, at: s.cfg.Now()}
}

// disownLocked forgets that this service booted the device under key.
// Callers hold s.mu and save.
func (s *Service) disownLocked(key string) {
	delete(s.owned, key)
	delete(s.ownedBoot, key)
}

// noteOwnBootLocked records the boot this service just started the owned
// device under key on. Callers hold s.mu and save.
func (s *Service) noteOwnBootLocked(key string, booted ports.DeviceInfo) {
	if booted.BootID == "" {
		return
	}
	if s.ownedBoot == nil {
		s.ownedBoot = map[string]string{}
	}
	s.ownedBoot[key] = booted.BootID
}

// forgetRebootedLocked disowns each listed device that runs on another boot
// than the one this service started it on: shut down and started again
// outside AO (by its user in Xcode or Android Studio, or by another tool), it is not AO's to
// put to sleep or power off any more. A lease on it stays, as on any device
// AO did not boot. Devices an open or release is busy with are skipped: their
// boot is AO's own and is recorded when it ends. Callers hold s.mu.
func (s *Service) forgetRebootedLocked(devices []ports.DeviceInfo, listGen uint64) {
	// A list taken before a boot ended can show the boot before it: AO's own
	// new boot would read as one outside AO.
	if s.bootGen != listGen {
		return
	}
	changed := false
	for _, d := range devices {
		key := deviceKey(d)
		own, recorded := s.ownedBoot[key]
		if !recorded || !d.Booted || d.BootID == "" || d.BootID == own || s.busyLocked(key) {
			continue
		}
		s.log.Info("leave a device restarted outside AO running", "device", d.ID)
		s.disownLocked(key)
		delete(s.parked, key)
		changed = true
	}
	if changed {
		s.saveLocked()
	}
}

// forgetOrphansLocked disowns devices that no lease or parked record holds,
// which nothing would ever release: an older daemon saved them so. Left
// owned, a session later handed one that someone else started meanwhile
// would put it to sleep. Callers hold s.mu.
func (s *Service) forgetOrphansLocked() {
	held := map[string]bool{}
	for _, l := range s.leases {
		held[deviceKey(l.Device)] = true
	}
	for key := range s.parked {
		held[key] = true
	}
	changed := false
	for key := range s.owned {
		if !held[key] {
			s.disownLocked(key)
			changed = true
		}
	}
	if changed {
		s.saveLocked()
	}
}

// holdReleaseLocked keeps opens off the device under key until the matching
// dropReleaseLocked. Counted: a release and a suspend can hold the same
// device at once, and the first to finish must not free it for the other.
// Callers hold s.mu.
func (s *Service) holdReleaseLocked(key string) {
	if s.releasing == nil {
		s.releasing = map[string]int{}
	}
	s.releasing[key]++
}

// dropReleaseLocked gives back one holdReleaseLocked. Callers hold s.mu.
func (s *Service) dropReleaseLocked(key string) {
	if s.releasing[key] <= 1 {
		delete(s.releasing, key)
		return
	}
	s.releasing[key]--
}

// lockFreshList takes s.mu with a device list no boot has ended since: a list
// taken before another open's boot ended shows that device off, and a plan
// made from it would not count it (usageLocked counts a running device only),
// so two devices could start in one slot. It lists again (a few times at most)
// while the boot generation moves. On success s.mu is held; on error it is not.
func (s *Service) lockFreshList(ctx context.Context, devices []ports.DeviceInfo, listGen uint64) ([]ports.DeviceInfo, uint64, error) {
	for attempt := 0; ; attempt++ {
		s.mu.Lock()
		if s.bootGen == listGen || attempt >= 3 {
			return devices, listGen, nil
		}
		listGen = s.bootGen
		s.mu.Unlock()
		listed, err := s.cfg.Provider.List(ctx)
		if err != nil {
			return nil, 0, err
		}
		devices = listed
	}
}

// stopUnheld shuts down a device a wake started when no lease holds it any
// more, and forgets it as this service's.
func (s *Service) stopUnheld(ctx context.Context, device ports.DeviceInfo) {
	key := deviceKey(device)
	s.mu.Lock()
	_, held := s.ownerOfLocked(key)
	if !held {
		s.disownLocked(key)
		delete(s.parked, key)
		s.saveLocked()
	}
	s.mu.Unlock()
	if held {
		return
	}
	stopCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 2*time.Minute)
	defer cancel()
	if err := s.cfg.Provider.Shutdown(stopCtx, device); err != nil {
		s.log.Warn("shut down a device whose wake lost its lease", "device", device.ID, "err", err)
	}
}

// stopWatchLocked closes the hub connections opened under the lease in sl.
func (s *Service) stopWatchLocked(sl slot) {
	if w, ok := s.watches[sl]; ok {
		w.cancel()
		delete(s.watches, sl)
	}
}

// bindSessionCommandLocked rewrites the session's session-wide agent command
// for the devices it holds now (see ports.DeviceSessionCommand). Under s.mu,
// like every bind. A failure leaves the per-platform commands working.
func (s *Service) bindSessionCommandLocked(id domain.SessionID) {
	binder, ok := s.cfg.Provider.(ports.DeviceSessionCommand)
	if !ok {
		return
	}
	commands := map[ports.DevicePlatform]string{}
	for sl, l := range s.leases {
		if sl.session == id && l.AgentControl.Command != "" {
			commands[sl.platform] = l.AgentControl.Command
		}
	}
	if err := binder.BindSessionCommand(string(id), commands); err != nil {
		s.log.Warn("bind the session's device command", "session", id, "err", err)
	}
}

// leasesOfLocked returns the session's leases, most recently opened first.
// Callers hold s.mu.
func (s *Service) leasesOfLocked(id domain.SessionID) []Lease {
	var out []Lease
	for sl, l := range s.leases {
		if sl.session == id {
			out = append(out, l)
		}
	}
	// Newest first; two opened in the same instant in a fixed order, so every
	// reader picks the same one.
	sort.Slice(out, func(i, j int) bool {
		if !out[i].OpenedAt.Equal(out[j].OpenedAt) {
			return out[i].OpenedAt.After(out[j].OpenedAt)
		}
		return out[i].Device.Platform > out[j].Device.Platform
	})
	return out
}

// errPlatformRequired refuses device work that names no platform while the
// session holds a device of each: which one is meant is the caller's to say.
func errPlatformRequired(held []Lease) error {
	names := make([]string, 0, len(held))
	for _, l := range held {
		names = append(names, l.Device.Name+" ("+platformLabel(l.Device.Platform)+")")
	}
	sort.Strings(names)
	return apierr.Conflict("DEVICE_PLATFORM_REQUIRED", "This session has two devices, "+strings.Join(names, " and ")+". Name one with --platform ios or --platform android.", nil)
}

// slotLocked resolves which of the session's leases a request means. A named
// platform is that slot, held or not. With none named, the session's only
// lease; with two, strict requests (device work an agent asks for) are
// refused, and lenient ones (viewers that predate two devices) get the most
// recently opened. A session with no lease gets an empty slot. Callers hold
// s.mu.
func (s *Service) slotLocked(id domain.SessionID, platform ports.DevicePlatform, strict bool) (slot, error) {
	if platform != "" {
		return slot{session: id, platform: platform}, nil
	}
	held := s.leasesOfLocked(id)
	switch {
	case len(held) == 0:
		return slot{session: id}, nil
	case len(held) > 1 && strict:
		return slot{}, errPlatformRequired(held)
	}
	return slotOf(held[0]), nil
}

// finishRelease frees the driver's claims on a device whose lease (held by
// session id) ended, shuts it down when asked, and only then lets another
// session take it. A device this service booted that is still running is
// parked under the session, for retireParked to power off once that session
// ends.
func (s *Service) finishRelease(ctx context.Context, id domain.SessionID, device ports.DeviceInfo, shutdown bool) error {
	key := deviceKey(device)
	defer func() {
		s.mu.Lock()
		s.dropReleaseLocked(key)
		s.mu.Unlock()
	}()
	s.releaseControl(ctx, device, "")
	var err error
	// A connected phone stays on: released, it is simply free again.
	shutdown = shutdown && !device.Physical
	if shutdown {
		err = s.cfg.Provider.Shutdown(ctx, device)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	switch {
	case shutdown && err == nil:
		// Off now: whoever boots it next owns it, not this service.
		s.disownLocked(key)
		delete(s.parked, key)
	case s.owned[key]:
		s.parkLocked(id, device)
	default:
		return err
	}
	s.saveLocked()
	return err
}

// New builds the service. Nothing starts until SetAvailable turns devices on.
func New(cfg Config) *Service {
	if cfg.Log == nil {
		cfg.Log = slog.Default()
	}
	if cfg.MemoryBudget <= 0 {
		cfg.MemoryBudget = defaultMemoryBudget()
	}
	if cfg.IdleSuspendAfter <= 0 {
		cfg.IdleSuspendAfter = defaultIdleSuspendAfter
	}
	if cfg.MemoryPressure == nil {
		cfg.MemoryPressure = readMemoryPressure
	}
	if cfg.Now == nil {
		cfg.Now = time.Now
	}
	if cfg.DiskSpace == nil {
		cfg.DiskSpace = diskSpace
	}
	leases, owned, ownedBoot, parked := loadLeases(cfg.DataDir, cfg.Now())
	s := &Service{cfg: cfg, log: cfg.Log, state: SetupOff, leases: leases, owned: owned, ownedBoot: ownedBoot, parked: parked, made: loadMade(cfg.DataDir, cfg.Now(), cfg.Log), devServers: loadDevServers(cfg.DataDir)}
	s.forgetOrphansLocked()
	// When each device was last used is not saved: a restart (an app update)
	// counts as a look, so it does not put every device in use to sleep. Not
	// as work: that would keep every device from giving way to another for
	// evictIdleAfter after each update. An agent working on one is still told
	// by its command's activity, which outlives the restart.
	for sl := range leases {
		s.seeLocked(sl)
	}
	if cfg.Sessions != nil {
		// A killed or archived session frees its device within half a minute
		// even when nobody opens the Device tab or another device.
		ctx, stop := context.WithCancel(context.Background())
		s.stopReaper = stop
		s.reaperDone = make(chan struct{})
		every := reapEvery
		startDelay := cfg.ReapStartDelay
		go func() {
			defer close(s.reaperDone)
			s.reap(ctx, every, startDelay)
		}()
		if cfg.Workspaces != nil {
			s.background.Add(1)
			go s.sweepStorageLoop(ctx)
		}
	}
	return s
}

func (s *Service) reap(ctx context.Context, every, startDelay time.Duration) {
	firstWait := every
	if startDelay > 0 {
		firstWait += startDelay
	}
	timer := time.NewTimer(firstWait)
	defer timer.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-timer.C:
			timer.Reset(every)
			pass, cancel := context.WithTimeout(ctx, every)
			s.pruneEnded(pass)
			s.noteMadeSessions(pass)
			cancel()
			suspend, cancel := context.WithTimeout(ctx, retireTimeout)
			s.suspendIdle(suspend)
			cancel()
			// Here, not in pruneEnded: shutting a simulator down takes seconds,
			// and Status and Open must not wait for it.
			retire, cancel := context.WithTimeout(ctx, retireTimeout)
			s.retireParked(retire)
			cancel()
		}
	}
}

// retireParked powers off the parked devices whose session ended, or that
// stayed parked for the idle timeout, and that no other session took since.
// A device that is already off is only forgotten.
// It needs the provider up to list and shut devices down, so until setup is
// ready the devices wait. A failed shutdown is retried on the next pass.
func (s *Service) retireParked(ctx context.Context) {
	if s.cfg.Sessions == nil {
		return
	}
	s.mu.Lock()
	if s.state != SetupReady {
		s.mu.Unlock()
		return
	}
	candidates := make([]parkedDevice, 0, len(s.parked))
	for key, p := range s.parked {
		if s.idleLocked(key) {
			candidates = append(candidates, p)
		}
	}
	s.mu.Unlock()
	var ended []parkedDevice
	now := s.cfg.Now()
	after := s.idleAfter(s.cfg.MemoryPressure())
	for _, p := range candidates {
		// Parked past the idle timeout, nobody took it back: it is only
		// holding memory, whether or not its session lives on.
		if now.Sub(p.at) >= after {
			ended = append(ended, p)
			continue
		}
		if info, err := s.cfg.Sessions(ctx, p.session); sessionGone(info, err) {
			ended = append(ended, p)
		}
	}
	if len(ended) == 0 {
		return
	}
	// Per platform: a list that succeeded while one platform failed lacks that
	// platform's devices, and a running device it misses must not read as off.
	lists := map[ports.DevicePlatform][]ports.DeviceInfo{}
	gens := map[ports.DevicePlatform]uint64{}
	failed := map[ports.DevicePlatform]bool{}
	for _, p := range ended {
		key, platform := deviceKey(p.device), p.device.Platform
		if _, done := lists[platform]; !done && !failed[platform] {
			s.mu.Lock()
			listGen := s.bootGen
			s.mu.Unlock()
			devices, err := s.listPlatform(ctx, platform)
			if err != nil {
				s.log.Debug("keep parked devices: list failed", "platform", platform, "err", err)
				failed[platform] = true
			} else {
				lists[platform], gens[platform] = devices, listGen
				s.mu.Lock()
				s.forgetRebootedLocked(devices, listGen)
				s.mu.Unlock()
			}
		}
		if failed[platform] {
			continue
		}
		// As listed now: an emulator runs under a new serial after a restart,
		// and the old one may belong to another emulator.
		var listed ports.DeviceInfo
		running := false
		for _, d := range lists[platform] {
			if deviceKey(d) == key {
				listed, running = d, d.Booted
				break
			}
		}
		// A build or test still running against it outside AO keeps it on.
		inUse := running && s.usedOutside(ctx, listed)
		s.mu.Lock()
		if cur, still := s.parked[key]; !still || cur.session != p.session || !cur.at.Equal(p.at) || !s.idleLocked(key) {
			s.mu.Unlock()
			continue
		}
		if s.bootGen != gens[platform] {
			// A boot ended since the list: it may show the device on a boot
			// that is not AO's (left unchecked by forgetRebootedLocked). The
			// next pass lists again.
			s.mu.Unlock()
			continue
		}
		if inUse {
			cur := s.parked[key]
			cur.at = s.cfg.Now() // its idle time starts over
			s.parked[key] = cur
			s.mu.Unlock()
			continue
		}
		if !running {
			// Already off (or deleted): nothing to power off, only forget.
			delete(s.parked, key)
			s.disownLocked(key)
			s.dropListLocked()
			s.saveLocked()
			s.mu.Unlock()
			continue
		}
		// The records stay saved until the shutdown succeeds, so a daemon that
		// stops meanwhile retries it; releasing keeps every open off the device.
		s.holdReleaseLocked(key)
		s.mu.Unlock()
		err := s.cfg.Provider.Shutdown(ctx, listed)
		s.mu.Lock()
		s.dropReleaseLocked(key)
		if err == nil {
			delete(s.parked, key)
			s.disownLocked(key)
			s.dropListLocked()
			s.saveLocked()
		}
		s.mu.Unlock()
		if err != nil {
			s.log.Warn("power off a parked device", "session", p.session, "device", listed.ID, "err", err)
			continue
		}
		s.log.Info("powered off a parked device", "session", p.session, "device", listed.ID)
	}
}

// listPlatform lists one platform's devices, failing when that platform's own
// listing failed (see ports.DevicePlatformLister).
func (s *Service) listPlatform(ctx context.Context, platform ports.DevicePlatform) ([]ports.DeviceInfo, error) {
	if lister, ok := s.cfg.Provider.(ports.DevicePlatformLister); ok {
		return lister.ListPlatform(ctx, platform)
	}
	all, err := s.cfg.Provider.List(ctx)
	if err != nil {
		return nil, err
	}
	out := make([]ports.DeviceInfo, 0, len(all))
	for _, d := range all {
		if d.Platform == platform {
			out = append(out, d)
		}
	}
	return out, nil
}

// idleLocked reports whether no session holds, reserves, boots or releases
// the device with this deviceKey. Callers hold s.mu.
func (s *Service) idleLocked(key string) bool {
	if _, held := s.ownerOfLocked(key); held {
		return false
	}
	_, reserved := s.reserved[key]
	return !reserved && !s.booting[key] && s.releasing[key] == 0
}

// SetAvailable turns device support on or off for every client: the desktop
// app sends its Developer mode here whenever it connects to the daemon. While
// off, everything but reading status and releasing a device is refused, and
// live streams end. Leases are kept, so turning it back on resumes them. When
// the user already opted in, turning it on starts the provider in the
// background so the first open does not pay for it.
func (s *Service) SetAvailable(available bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.available.Store(available)
	if !available {
		for sl := range s.watches {
			s.stopWatchLocked(sl)
		}
		return
	}
	if Enabled(s.cfg.DataDir) && s.state == SetupOff {
		s.startLocked()
	}
}

// Available reports whether device support is on (Developer mode).
func (s *Service) Available() bool { return s.available.Load() }

// Offered reports whether sessions should be told about the device tools:
// devices are available and the user opted in.
func (s *Service) Offered() bool { return s.Available() && Enabled(s.cfg.DataDir) }

// Setup records the opt-in and starts the provider. It returns at once; the
// Device tab polls Status while tools install.
func (s *Service) Setup(ctx context.Context) (Status, error) {
	if !s.Available() {
		return Status{}, errUnavailable
	}
	if err := nothingRuns(s.cfg.Provider.Platforms(ctx)); err != nil {
		return Status{}, err
	}
	if err := os.MkdirAll(filepath.Dir(markerPath(s.cfg.DataDir)), 0o750); err != nil {
		return Status{}, errors.Errorf("record device opt-in: %w", err)
	}
	if err := os.WriteFile(markerPath(s.cfg.DataDir), []byte(s.cfg.Now().UTC().Format(time.RFC3339)+"\n"), 0o600); err != nil {
		return Status{}, errors.Errorf("record device opt-in: %w", err)
	}
	s.mu.Lock()
	if s.state == SetupOff || s.state == SetupError {
		s.startLocked()
	}
	s.mu.Unlock()
	return s.Status(ctx), nil
}

// newerVersion reports whether OS version a ("iOS 26.5", "Android 15.0") is
// newer than b, comparing their numbers part by part. Unparseable sorts last.
func newerVersion(a, b string) bool {
	x, y := versionParts(a), versionParts(b)
	for i := 0; i < len(x) && i < len(y); i++ {
		if x[i] != y[i] {
			return x[i] > y[i]
		}
	}
	return len(x) > len(y)
}

func versionParts(v string) []int {
	var parts []int
	for _, field := range strings.FieldsFunc(v, func(r rune) bool { return r < '0' || r > '9' }) {
		n, err := strconv.Atoi(field)
		if err != nil {
			break
		}
		parts = append(parts, n)
	}
	return parts
}

// nothingRuns refuses setup on a machine where no platform can run: without
// Xcode or the Android SDK there is nothing to install the device tools for,
// so say what to install instead of downloading them.
func nothingRuns(platforms []ports.DevicePlatformAvailability) error {
	reasons := make([]string, 0, len(platforms))
	details := make([]map[string]any, 0, len(platforms))
	for _, p := range platforms {
		// A machine with only adb still opens connected phones.
		if p.Available || p.Phones {
			return nil
		}
		reasons = append(reasons, platformLabel(p.Platform)+": "+p.Reason)
		details = append(details, map[string]any{"platform": string(p.Platform), "available": false, "reason": p.Reason})
	}
	return apierr.Conflict("NO_DEVICE_PLATFORM",
		"This machine can't run a simulator or emulator yet. "+strings.Join(reasons, " "),
		map[string]any{"platforms": details})
}

// startLocked runs EnsureReady in the background. Callers hold s.mu, except
// New, which runs before the service is shared.
func (s *Service) startLocked() {
	s.state, s.setupErr = SetupInstalling, ""
	ready := make(chan struct{})
	s.ready = ready
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Minute)
		defer cancel()
		err := s.cfg.Provider.EnsureReady(ctx)
		if err == nil {
			// Before anyone sees setup ready: an open waiting for it must find
			// each lease on its own platform's command, not the old one.
			s.rebindControls(ctx)
		}
		s.mu.Lock()
		if err != nil {
			s.state, s.setupErr = SetupError, err.Error()
			s.log.Warn("device support setup failed", "err", err)
		} else {
			s.state = SetupReady
		}
		s.mu.Unlock()
		close(ready)
	}()
}

// rebindControls binds every lease's agent command again once the provider is
// up: leases saved by a daemon from before a session could hold a device per
// platform carry a session-wide command and driver session, which now run
// through each platform's own (the session-wide command dispatches to them).
// A sleeping lease's command keeps its asleep marker, and driver claims made
// under the old name are freed.
func (s *Service) rebindControls(ctx context.Context) {
	s.mu.Lock()
	var moved []Lease
	sessions := map[domain.SessionID]bool{}
	for sl, l := range s.leases {
		sessions[sl.session] = true
		control, err := s.cfg.Provider.AgentControl(l.Device, string(sl.session))
		if err != nil {
			s.log.Warn("rebind a device agent command", "session", sl.session, "platform", sl.platform, "err", err)
			continue
		}
		_ = s.setAgentAsleep(sl, l.Suspended)
		if control.Command != l.AgentControl.Command {
			l.AgentControl = control
			s.leases[sl] = l
			moved = append(moved, l)
		}
	}
	for id := range sessions {
		s.bindSessionCommandLocked(id)
	}
	if len(moved) > 0 {
		s.saveLocked()
	}
	// Held while the old claims are freed: a session that took the device
	// meanwhile would have its own driver claim closed with them.
	var freeing []Lease
	for _, l := range moved {
		if !l.Suspended {
			s.holdReleaseLocked(deviceKey(l.Device))
			freeing = append(freeing, l)
		}
	}
	s.mu.Unlock()
	for _, l := range freeing {
		s.releaseControl(ctx, l.Device, l.SessionID)
		s.mu.Lock()
		s.dropReleaseLocked(deviceKey(l.Device))
		s.mu.Unlock()
	}
}

// Status reports opt-in, platforms, devices and leases.
func (s *Service) Status(ctx context.Context) Status {
	s.pruneEnded(ctx)
	s.mu.Lock()
	out := Status{Available: s.Available(), Enabled: Enabled(s.cfg.DataDir), State: s.state, Error: s.setupErr, Leases: s.sortedLeasesLocked()}
	s.mu.Unlock()
	_, makes := s.cfg.Provider.(ports.DeviceMaker)
	out.Platforms = slices.Clone(s.cfg.Provider.Platforms(ctx))
	for i := range out.Platforms {
		out.Platforms[i].CanCreate = makes && out.Platforms[i].Available
	}
	if out.State == SetupReady {
		if devices, err := s.cfg.Provider.List(ctx); err == nil {
			out.Devices = onePerPhone(devices, out.Leases)
			out.MadeFor = s.madeForSessions(out.Devices)
		} else {
			out.Error = err.Error()
		}
	}
	return out
}

// Support is Status without platform availability or the device list: what
// a viewer checks before polling a session's devices. Listing asks simctl,
// adb and the hub (about 0.7 s); this answers from memory.
// Ended sessions' leases are left out but not released here: freeing a
// device runs the driver, which the reaper and Status do.
func (s *Service) Support(ctx context.Context) Status {
	s.mu.Lock()
	out := Status{Available: s.Available(), Enabled: Enabled(s.cfg.DataDir), State: s.state, Error: s.setupErr, Leases: s.sortedLeasesLocked()}
	s.mu.Unlock()
	if s.cfg.Sessions == nil || len(out.Leases) == 0 {
		return out
	}
	gone := map[domain.SessionID]bool{}
	live := out.Leases[:0]
	for _, l := range out.Leases {
		ended, seen := gone[l.SessionID]
		if !seen {
			info, err := s.cfg.Sessions(ctx, l.SessionID)
			ended = sessionGone(info, err)
			gone[l.SessionID] = ended
		}
		if !ended {
			live = append(live, l)
		}
	}
	out.Leases = live
	return out
}

// pruneEnded frees the leases of sessions that terminated or no longer
// exist, so a killed session's device is free for the next one. The device
// keeps running here; one this service booted is parked, and the reaper
// powers it off (retireParked).
func (s *Service) pruneEnded(ctx context.Context) {
	if s.cfg.Sessions == nil {
		return
	}
	s.mu.Lock()
	seen := map[domain.SessionID]bool{}
	owners := make([]domain.SessionID, 0, len(s.leases))
	for sl := range s.leases {
		if !seen[sl.session] {
			seen[sl.session] = true
			owners = append(owners, sl.session)
		}
	}
	s.mu.Unlock()
	for _, id := range owners {
		info, err := s.cfg.Sessions(ctx, id)
		if !sessionGone(info, err) {
			if err != nil {
				s.log.Debug("keep device lease: session lookup failed", "session", id, "err", err)
			}
			continue
		}
		s.endSession(ctx, id)
	}
}

// endSession releases every device of a session that ended, leaving them
// running (parked) for retireParked.
func (s *Service) endSession(ctx context.Context, id domain.SessionID) {
	s.mu.Lock()
	var ended []Lease
	for _, l := range s.leasesOfLocked(id) {
		if lease, ok := s.endLeaseLocked(slotOf(l)); ok {
			ended = append(ended, lease)
		}
	}
	s.mu.Unlock()
	for _, lease := range ended {
		_ = s.finishRelease(ctx, id, lease.Device, false)
	}
}

// releaseControl frees the agent driver's claims on a device. A failure only
// costs the next holder a DEVICE_IN_USE retry, so it is logged, not returned.
func (s *Service) releaseControl(ctx context.Context, device ports.DeviceInfo, keep domain.SessionID) {
	if err := s.cfg.Provider.ReleaseControl(ctx, device, string(keep)); err != nil {
		s.log.Warn("release device control", "device", device.ID, "err", err)
	}
	s.clearDevServers(ctx, device, keep)
	// A device handed back is full quality again, whatever a phone on a slow
	// link asked of it. Best effort: the next phone asks for its own.
	if keep == "" {
		if tuner, ok := s.cfg.Provider.(ports.DeviceStreamTuner); ok {
			if err := tuner.SetStreamQuality(ctx, device, ports.DeviceQualityHigh); err != nil {
				s.log.Debug("reset device stream quality", "device", device.ID, "err", err)
			}
		}
	}
}

func (s *Service) sortedLeasesLocked() []Lease {
	out := make([]Lease, 0, len(s.leases))
	for _, l := range s.leases {
		out = append(out, l)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].OpenedAt.Before(out[j].OpenedAt) })
	return out
}

// awaitReady waits for an in-flight setup and reports its outcome.
func (s *Service) awaitReady(ctx context.Context) error {
	if !s.Available() {
		return errUnavailable
	}
	if !Enabled(s.cfg.DataDir) {
		return apierr.Conflict("DEVICES_DISABLED", "Device support is off. Turn it on in the Device tab or run `ao device setup`.", nil)
	}
	s.mu.Lock()
	if s.state == SetupOff || (s.state == SetupError && s.ready == nil) {
		s.startLocked()
	}
	ready := s.ready
	s.mu.Unlock()
	select {
	case <-ready:
	case <-ctx.Done():
		return apierr.Unavailable("DEVICES_NOT_READY", "Device support is still starting. Try again in a moment.")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.state != SetupReady {
		// A failed setup retries on the next request.
		msg := s.setupErr
		s.ready = nil
		return apierr.Unavailable("DEVICES_SETUP_FAILED", "Device support could not start: "+msg)
	}
	return nil
}

// open is Open for the devices there are: it makes none. When expect is set,
// it is a wake of that lease only: if the session no longer holds it (released
// meanwhile), it fails rather than open another device the caller did not ask
// for.
func (s *Service) open(ctx context.Context, id domain.SessionID, req OpenRequest, expect *Lease) (Lease, error) {
	if err := s.awaitReady(ctx); err != nil {
		return Lease{}, err
	}
	s.pruneEnded(ctx)
	s.mu.Lock()
	sl := slot{session: id, platform: req.Platform}
	if expect != nil {
		sl = slotOf(*expect)
	}
	if sl.platform == "" {
		held := s.leasesOfLocked(id)
		if req.DeviceID != "" {
			// A held device named by id is that one; by name, only if one
			// held device has it (an iOS simulator and an Android AVD may share
			// a name).
			var byName []Lease
			for _, l := range held {
				if l.Device.ID == req.DeviceID {
					sl, byName = slotOf(l), nil
					break
				}
				if l.Device.Name == req.DeviceID {
					byName = append(byName, l)
				}
			}
			switch {
			case len(byName) > 1:
				s.mu.Unlock()
				return Lease{}, errPlatformRequired(held)
			case len(byName) == 1:
				sl = slotOf(byName[0])
			}
		}
		if sl.platform == "" && req.DeviceID == "" {
			if len(held) > 1 {
				s.mu.Unlock()
				return Lease{}, errPlatformRequired(held)
			}
			if len(held) == 1 {
				sl = slotOf(held[0])
			}
		}
	}
	var existing Lease
	var has bool
	if sl.platform != "" {
		existing, has = s.leases[sl]
	}
	if expect != nil && (!has || !existing.OpenedAt.Equal(expect.OpenedAt) || deviceKey(existing.Device) != deviceKey(expect.Device)) {
		s.mu.Unlock()
		return Lease{}, apierr.NotFound("NO_DEVICE_LEASE", "This session's "+platformLabel(sl.platform)+" device was released. Run `ao device open` for a new one.")
	}
	if has {
		// Touched under the same lock as the check below: no sleep begins after it.
		s.useLocked(ctx, sl)
	}
	var sleeping chan struct{}
	if has {
		sleeping = s.suspending[deviceKey(existing.Device)]
	}
	onWait := s.onSleepWait
	s.mu.Unlock()
	if sleeping != nil {
		// Still being put to sleep: its shutdown is under way, so a boot now would
		// find it running and do nothing, leaving the lease awake on a device
		// that then goes off. Wait for the sleep to end, then wake it properly.
		if onWait != nil {
			onWait()
		}
		select {
		case <-sleeping:
		case <-ctx.Done():
			return Lease{}, ctx.Err()
		}
		return s.open(ctx, id, req, expect)
	}
	if has && (req.DeviceID == "" || req.DeviceID == existing.Device.ID || req.DeviceID == existing.Device.Name) && existing.Device.Physical {
		// A connected phone is never booted: usable as it is, or the lease
		// waits for its user to plug it back in or allow debugging.
		current, ok := s.listedDevice(ctx, existing.Device)
		if !ok {
			// Missing from the list: unplugged only if Android listed cleanly
			// without it. A failed listing says nothing, and the lease stays.
			listed, err := s.listPlatform(ctx, ports.DevicePlatformAndroid)
			if err != nil {
				return Lease{}, apierr.Unavailable("DEVICE_LIST_FAILED", err.Error())
			}
			current = existing.Device
			current.Booted, current.Problem = false, ports.DeviceProblemDisconnected
			for _, d := range listed {
				if d.ID == existing.Device.ID {
					current = d
				}
			}
		}
		if current.Problem != "" || !current.Booted {
			return Lease{}, phoneNotReady(current)
		}
		return s.confirmReopen(ctx, sl, existing, current)
	}
	if has && (req.DeviceID == "" || req.DeviceID == existing.Device.ID || req.DeviceID == existing.Device.Name) {
		current := existing.Device
		// As listed now: a stopped emulator goes by its AVD name, not the
		// serial it ran under, and boots by that name.
		var fresh []ports.DeviceInfo
		var freshGen uint64
		if existing.Suspended {
			// Asleep, so off, unless its user started it outside AO since: a
			// fresh list (not the cache, which may predate the sleep's
			// shutdown) tells. One running already needs no room and no boot.
			// The same list plans the room below: a wake lists once.
			s.mu.Lock()
			freshGen = s.bootGen
			s.mu.Unlock()
			if devices, err := s.cfg.Provider.List(ctx); err == nil {
				fresh = devices
				current.Booted = false
				for _, d := range devices {
					if deviceKey(d) == deviceKey(existing.Device) {
						current = d
						break
					}
				}
			} else {
				if listed, ok := s.listedDevice(ctx, existing.Device); ok {
					current = listed
				}
				current.Booted = false
			}
		} else if listed, ok := s.listedDevice(ctx, existing.Device); ok {
			current = listed
		}
		if !current.Booted {
			// Asleep, or shut down outside AO: starting it again takes memory
			// like any other boot.
			listed, listGen := fresh, freshGen
			if listed == nil {
				s.mu.Lock()
				listGen = s.bootGen
				s.mu.Unlock()
				var err error
				if listed, err = s.cfg.Provider.List(ctx); err != nil {
					return Lease{}, apierr.Unavailable("DEVICE_LIST_FAILED", err.Error())
				}
			}
			key := deviceKey(current)
			listed, listGen, err := s.lockFreshList(ctx, listed, listGen)
			if err != nil {
				return Lease{}, apierr.Unavailable("DEVICE_LIST_FAILED", err.Error())
			}
			s.forgetRebootedLocked(listed, listGen)
			plan, err := s.planRoomLocked(sl, current, nil, listed)
			if err == nil {
				s.markRoomLocked(&plan)
				// Reserved under the same lock as the plan, as a first open's
				// device is: counted while room is made, so another open or a
				// second wake of this device does not plan room for it again.
				if s.reserved == nil {
					s.reserved = map[string]reservation{}
				}
				s.reserved[key] = reservation{slot: sl, physical: current.Physical}
			}
			s.mu.Unlock()
			if err != nil {
				return Lease{}, err
			}
			defer func() {
				s.mu.Lock()
				if s.reserved[key].slot == sl {
					delete(s.reserved, key)
				}
				s.mu.Unlock()
			}()
			// Committed to starting it: a caller that stops waiting (the phone
			// gives up on a request after a while) must not cancel the boot half
			// way, which would shut the device down again and leave the session
			// with nothing. The provider bounds each boot itself.
			ctx = context.WithoutCancel(ctx)
			if err := s.prepareRoom(ctx, plan, current); err != nil {
				return Lease{}, err
			}
		}
		device, err := s.boot(ctx, current)
		if err == nil {
			lease, err := s.confirmReopen(ctx, sl, existing, device)
			if lease.SessionID == "" && !current.Booted {
				// Released (or taken) while this wake booted it: a device this
				// wake started that no lease holds would run on for nobody.
				s.stopUnheld(ctx, device)
			}
			if err == nil && !current.Booted {
				// Started again (woken, or off since an outside shutdown): claims
				// from before the restart are stale, and freeing them here starts
				// the agent's driver from the daemon. Left to the agent's own first
				// command, the driver starts inside the agent's shell, where it
				// could not reach the simulators.
				s.releaseControl(ctx, lease.Device, id)
			}
			return lease, err
		}
		// A device deleted since it was leased never boots again: let the lease
		// go and open another, rather than fail every open until a close.
		if !s.releaseIfGone(ctx, sl, existing) {
			return Lease{}, apierr.Unavailable("DEVICE_BOOT_FAILED", err.Error())
		}
		s.mu.Lock()
		made := slices.ContainsFunc(s.made, func(r madeRecord) bool { return r.Session == id && r.key() == deviceKey(existing.Device) })
		s.mu.Unlock()
		if made {
			return Lease{}, apierr.NotFound(codeDeviceGone, "This session's "+existing.Device.Name+" was deleted. Run `ao device open` for a new one.")
		}
	}
	var workspace string
	if s.cfg.Sessions != nil {
		if info, err := s.cfg.Sessions(ctx, id); err == nil {
			workspace = info.WorkspacePath
		}
	}
	in := ResolveInput{
		Requested:        req.Platform,
		ProjectPlatforms: DetectPlatforms(workspace),
		Local:            s.cfg.Provider.Platforms(ctx),
	}
	// Whether the device it would pick fits the memory budget, or can once
	// idle devices are shut down: a running one costs nothing more, a new
	// boot its platform's weight. A pick that fails (the named device is
	// taken) says why below, so it does not count as a full machine.
	platform := pickPlatform(in)
	in.LocalSlotFree = true
	var roomErr error
	var devices []ports.DeviceInfo
	var listGen uint64
	hasNamedWithoutPlatform := req.DeviceID != "" && req.Platform == ""
	projectPlatformAvailable := availability(in.Local, platform).Available
	shouldList := projectPlatformAvailable
	if !shouldList && req.DeviceID != "" {
		shouldList = slices.ContainsFunc(in.Local, func(a ports.DevicePlatformAvailability) bool {
			return (a.Available || a.Phones) && (req.Platform == "" || a.Platform == req.Platform)
		})
	}
	if shouldList {
		s.mu.Lock()
		listGen = s.bootGen
		s.mu.Unlock()
		listed, err := s.cfg.Provider.List(ctx)
		if err != nil {
			return Lease{}, apierr.Unavailable("DEVICE_LIST_FAILED", err.Error())
		}
		devices = listed
		s.mu.Lock()
		s.forgetStoppedLocked(devices, listGen)
		s.forgetRebootedLocked(devices, listGen)
		candidate, err := s.pickLocked(devices, platform, req.Platform, req.DeviceID, id)
		if err != nil {
			if !projectPlatformAvailable {
				apiErr := (*apierr.Error)(nil)
				errors.As(err, &apiErr)
				if hasNamedWithoutPlatform {
					s.mu.Unlock()
					if apiErr != nil && apiErr.Code == "DEVICE_NOT_FOUND" {
						if reason := availability(in.Local, platform).Reason; reason != "" {
							return Lease{}, apierr.NotFound(apiErr.Code, apiErr.Message+" "+platformLabel(platform)+": "+reason)
						}
					}
					return Lease{}, err
				}
				if req.DeviceID != "" && (apiErr == nil || apiErr.Code != "DEVICE_NOT_FOUND") {
					s.mu.Unlock()
					return Lease{}, err
				}
			}
		} else {
			if hasNamedWithoutPlatform && candidate.Platform != "" {
				platform = candidate.Platform
				in.Requested = candidate.Platform
			}
			if candidate.Physical && !availability(in.Local, candidate.Platform).Available {
				in.Local = phonesUsable(in.Local, candidate.Platform)
			}
			candidateSlot := slot{session: id, platform: candidate.Platform}
			_, roomErr = s.planRoomLocked(candidateSlot, candidate, s.leasePtrLocked(candidateSlot), devices)
			if apiErr := (*apierr.Error)(nil); errors.As(roomErr, &apiErr) {
				in.LocalSlotFree, in.LocalFull = false, apiErr.Message
			}
		}
		s.mu.Unlock()
	}
	decision := Resolve(in)
	if !decision.OK() {
		if roomErr != nil && decision.Fallback == in.LocalFull {
			return Lease{}, roomErr // no room right now: keep its code, which says so
		}
		return Lease{}, apierr.Conflict("NO_DEVICE_AVAILABLE", decision.Fallback, map[string]any{"platform": string(decision.Platform)})
	}
	if devices == nil || decision.Platform != platform {
		s.mu.Lock()
		listGen = s.bootGen
		s.mu.Unlock()
		listed, err := s.cfg.Provider.List(ctx)
		if err != nil {
			return Lease{}, apierr.Unavailable("DEVICE_LIST_FAILED", err.Error())
		}
		devices = listed
	}
	// Pick, check the budget and reserve under one lock, before booting: two
	// opens racing for the last room or the same device must not both boot one.
	var listErr error
	devices, listGen, listErr = s.lockFreshList(ctx, devices, listGen)
	if listErr != nil {
		return Lease{}, apierr.Unavailable("DEVICE_LIST_FAILED", listErr.Error())
	}
	s.forgetStoppedLocked(devices, listGen)
	s.forgetRebootedLocked(devices, listGen)
	device, err := s.pickLocked(devices, decision.Platform, req.Platform, req.DeviceID, id)
	var plan roomPlan
	if err == nil {
		// The slot of the device picked: a device named by id may be of either
		// platform, whatever the project would have picked.
		sl = slot{session: id, platform: device.Platform}
		plan, err = s.planRoomLocked(sl, device, s.leasePtrLocked(sl), devices)
	}
	if err != nil {
		s.mu.Unlock()
		return Lease{}, err
	}
	s.markRoomLocked(&plan)
	key := deviceKey(device)
	if s.reserved == nil {
		s.reserved = map[string]reservation{}
	}
	s.reserved[key] = reservation{slot: sl, physical: device.Physical}
	s.mu.Unlock()
	// Committed, like a reopen above: the boot finishes and the lease is
	// written even if the caller goes away meanwhile.
	ctx = context.WithoutCancel(ctx)
	wasBooted := device.Booted
	// Until the lease is written, a failure gives back the reservation and
	// shuts down a device this open started, unless a lease now holds it.
	committed := false
	var started ports.DeviceInfo
	defer func() {
		if committed {
			return
		}
		s.mu.Lock()
		if s.reserved[key].slot == sl {
			delete(s.reserved, key)
		}
		_, held := s.ownerOfLocked(key)
		stop := started.ID != "" && !wasBooted && !held
		if stop {
			s.disownLocked(key)
			delete(s.parked, key)
		}
		s.mu.Unlock()
		if stop {
			stopCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 2*time.Minute)
			defer cancel()
			if err := s.cfg.Provider.Shutdown(stopCtx, started); err != nil {
				s.log.Warn("shut down a device whose open failed", "device", started.ID, "err", err)
			}
		}
	}()
	if err := s.prepareRoom(ctx, plan, device); err != nil {
		return Lease{}, err
	}
	booted, err := s.boot(ctx, device)
	if err != nil {
		return Lease{}, apierr.Unavailable("DEVICE_BOOT_FAILED", err.Error())
	}
	started = booted
	lease := Lease{
		SessionID: id,
		Provider:  decision.Provider,
		Device:    booted,
		Reason:    decision.Reason,
		OpenedAt:  s.cfg.Now().UTC(),
	}
	s.mu.Lock()
	if owner, clash := s.ownerOfLocked(key); clash && owner != sl {
		s.mu.Unlock()
		return Lease{}, apierr.Conflict(codeDeviceInUse, booted.Name+" was just taken by session "+string(owner.session)+".", nil)
	}
	if setting := s.settingServer[key]; s.releasing[key] > 0 || (setting != "" && setting != id) {
		s.mu.Unlock()
		return Lease{}, apierr.Conflict(codeDeviceInUse, booted.Name+" is being released by another session. Try again in a moment.", nil)
	}
	previous, hadPrevious := s.leases[sl]
	// Bound under s.mu, after the checks, like a reopen's rebind: the two
	// write the same command file and must not interleave.
	control, err := s.cfg.Provider.AgentControl(booted, string(id))
	if err != nil {
		s.mu.Unlock()
		return Lease{}, agentControlFailed(booted, err)
	}
	lease.AgentControl = control
	replaced := hadPrevious && deviceKey(previous.Device) != key
	if replaced || (hadPrevious && previous.Device.ID != booted.ID) {
		// Another device (even under the serial the last one ran under), or
		// the same phone over another connection (USB to Wi-Fi): streams
		// opened under the old lease must close.
		s.stopWatchLocked(sl)
	}
	if replaced {
		s.holdReleaseLocked(deviceKey(previous.Device))
		if previous.Suspended && s.suspending[deviceKey(previous.Device)] == nil {
			// Asleep, so off already: nothing to park.
			s.disownLocked(deviceKey(previous.Device))
		} else {
			// Running, or still being put to sleep (making room for this
			// boot): parked, so a shutdown that fails leaves it for
			// retireParked. finishSuspend forgets it once it is off.
			s.parkLocked(id, previous.Device)
		}
	}
	if !wasBooted {
		s.owned[key] = true
		s.noteOwnBootLocked(key, booted)
	}
	// Held again: its last session ending no longer powers it off.
	delete(s.parked, key)
	delete(s.reserved, key)
	committed = true
	s.leases[sl] = lease
	s.useLocked(ctx, sl)
	s.bindSessionCommandLocked(id)
	s.saveLocked()
	// Under the lock that commits the lease: a sleep that began after the
	// unlock must keep its marker.
	markerErr := s.setAgentAsleep(sl, false)
	s.mu.Unlock()
	if replaced {
		// One the budget needed is asleep already (makeRoom), so off.
		_ = s.finishRelease(ctx, id, previous.Device, false)
	}
	// No other AO session holds this device now, so any other claim on it is
	// stale: an ended session, or one whose lease a daemon restart dropped.
	s.releaseControl(ctx, booted, id)
	if markerErr != nil {
		// The agent's command would still read the device as asleep; the next
		// open clears the marker again.
		return lease, apierr.Unavailable("DEVICE_CONTROL_FAILED", "Opened "+booted.Name+", but the agent's device command could not be updated: "+markerErr.Error())
	}
	return lease, nil
}

// deviceKey is a device's identity across boots, for ownership and busy
// checks: an emulator's serial (emulator-5554) changes every time it starts
// and another emulator can take it next, while its AVD name does not. A
// simulator's UDID never changes. The serial is only for addressing commands.
// A connected phone keeps its serial, and its name ("Google Pixel 10a") may be
// another phone's too.
func deviceKey(d ports.DeviceInfo) string {
	if d.Physical {
		// By the phone's own serial: over USB and over Wi-Fi it is one phone,
		// held by one session.
		return string(d.Platform) + ":device:" + phoneSerial(d.ID)
	}
	if d.Platform == ports.DevicePlatformAndroid && d.Name != "" {
		return "android:" + d.Name
	}
	return string(d.Platform) + ":" + d.ID
}

// forgetStoppedLocked drops this service's claim on idle devices it booted
// that are off now: whoever boots one next owns it. Kept, a simulator the user
// later boots themselves would read as AO's, to take over and power off.
// listGen is bootGen from before the listing began: when a boot finished
// since, "off" may be stale and nothing is dropped this time. Callers hold
// s.mu.
func (s *Service) forgetStoppedLocked(devices []ports.DeviceInfo, listGen uint64) {
	if s.bootGen != listGen {
		return
	}
	changed := false
	for _, d := range devices {
		key := deviceKey(d)
		if d.Booted || !s.owned[key] || !s.idleLocked(key) {
			continue
		}
		s.disownLocked(key)
		delete(s.parked, key)
		changed = true
	}
	if changed {
		s.saveLocked()
	}
}

// pickLocked picks a device for session id that no other session holds,
// reserved, is booting or is releasing. Callers hold s.mu.
func (s *Service) pickLocked(devices []ports.DeviceInfo, platform, requested ports.DevicePlatform, wantID string, id domain.SessionID) (ports.DeviceInfo, error) {
	if wantID != "" && requested != "" {
		// A device named with its platform given is that platform's: an iOS
		// simulator and an Android AVD may share a name. Unnamed, a named
		// device overrides the project's platform.
		only := make([]ports.DeviceInfo, 0, len(devices))
		for _, d := range devices {
			if d.Platform == requested {
				only = append(only, d)
			}
		}
		devices = only
	}
	taken := map[string]domain.SessionID{}
	for owner, l := range s.leases {
		if owner.session != id {
			taken[deviceKey(l.Device)] = owner.session
		}
	}
	for key, owner := range s.reserved {
		if owner.session != id {
			taken[key] = owner.session
		}
	}
	for key, owner := range s.settingServer {
		if owner != id {
			taken[key] = owner
		}
	}
	// Busy: being released, or being booted (its listed state is stale, and
	// booting it again would reset it).
	busy := make(map[string]bool, len(s.releasing)+len(s.booting))
	for key := range s.releasing {
		busy[key] = true
	}
	for key := range s.booting {
		busy[key] = true
	}
	if wantID == "" {
		kept := s.keptLocked(id)
		devices = slices.DeleteFunc(slices.Clone(devices), func(d ports.DeviceInfo) bool { return kept[deviceKey(d)] })
	}
	return pickDevice(devices, platform, wantID, taken, s.owned, busy)
}

// confirmReopen records a reopened lease once its device is up, unless the
// lease was released or its device taken while the boot ran.
func (s *Service) confirmReopen(ctx context.Context, sl slot, existing Lease, device ports.DeviceInfo) (Lease, error) {
	id := sl.session
	updated := existing
	updated.Device = device
	s.mu.Lock()
	defer s.mu.Unlock()
	// The boot took a while: the lease may have been released (and the
	// device taken by another session) meanwhile. Never bring it back.
	cur, still := s.leases[sl]
	if !still || !cur.OpenedAt.Equal(existing.OpenedAt) || cur.Device.ID != existing.Device.ID {
		return Lease{}, apierr.Conflict("DEVICE_LEASE_CHANGED", "This session's device was released while it was starting. Open it again.", nil)
	}
	if owner, clash := s.ownerOfLocked(deviceKey(device)); (clash && owner != sl) || s.releasing[deviceKey(device)] > 0 {
		return Lease{}, apierr.Conflict(codeDeviceInUse, device.Name+" is in use by another session.", nil)
	}
	if device.ID != existing.Device.ID {
		// A restarted emulator runs under a new serial: the agent's command is
		// bound to the old one, so bind it again. Only now, with the lease
		// confirmed and s.mu held: the command file is shared by every lease
		// this slot holds, and a stale reopen must not rewrite a newer one.
		control, err := s.cfg.Provider.AgentControl(device, string(id))
		if err != nil {
			return Lease{}, agentControlFailed(device, err)
		}
		updated.AgentControl = control
		s.stopWatchLocked(sl)
	}
	updated.Suspended = false
	s.leases[sl] = updated
	s.useLocked(ctx, sl)
	s.bindSessionCommandLocked(id)
	s.saveLocked()
	// Cleared on every confirmed open, not only on a wake: one that failed to
	// clear before is retried here, and the agent's command keeps reporting
	// the device asleep until it is.
	if err := s.setAgentAsleep(sl, false); err != nil {
		return updated, apierr.Unavailable("DEVICE_CONTROL_FAILED", "Started "+device.Name+", but the agent's device command could not be updated: "+err.Error())
	}
	return updated, nil
}

func agentControlFailed(device ports.DeviceInfo, err error) error {
	return apierr.Unavailable("DEVICE_CONTROL_FAILED", "Could not set up the agent's command for "+device.Name+": "+err.Error())
}

// phoneNotReady says what to do so a connected phone can be used.
func phoneNotReady(d ports.DeviceInfo) error {
	why := d.Name + " is not ready."
	switch d.Problem {
	case ports.DeviceProblemUnauthorized:
		why = "Allow USB debugging on " + d.Name + ": unlock it and accept the prompt on its screen."
	case ports.DeviceProblemOffline:
		why = d.Name + " is connected but not answering. Unplug it and plug it back in."
	case ports.DeviceProblemDisconnected:
		why = d.Name + " is not connected. Plug it in, or turn Wireless debugging back on. Or run `ao device close` to use an emulator instead."
	case ports.DeviceProblemNoPermission:
		why = "Linux does not let this user open " + d.Name + ". Add a udev rule for it (see developer.android.com/studio/run/device), then unplug it and plug it back in."
	}
	return apierr.Conflict("DEVICE_NOT_READY", why, map[string]any{"problem": string(d.Problem)})
}

// releaseIfGone ends the session's lease when its device no longer exists (a
// simulator deleted in Xcode, an AVD removed) and reports whether it did.
// Only a clean list of the device's platform that lacks it counts as gone.
func (s *Service) releaseIfGone(ctx context.Context, sl slot, held Lease) bool {
	id := sl.session
	var devices []ports.DeviceInfo
	var err error
	// A list where the device's own platform failed (simctl erroring while
	// emulators still list) says nothing about whether the device exists.
	if lister, ok := s.cfg.Provider.(ports.DevicePlatformLister); ok {
		devices, err = lister.ListPlatform(ctx, held.Device.Platform)
	} else {
		devices, err = s.cfg.Provider.List(ctx)
	}
	if err != nil {
		return false
	}
	for _, d := range devices {
		if sameDevice(d, held.Device) {
			return false
		}
	}
	s.mu.Lock()
	cur, ok := s.leases[sl]
	if !ok || !cur.OpenedAt.Equal(held.OpenedAt) || cur.Device.ID != held.Device.ID {
		s.mu.Unlock()
		return false
	}
	s.disownLocked(deviceKey(held.Device))
	ended, _ := s.endLeaseLocked(sl)
	s.dropListLocked()
	s.mu.Unlock()
	_ = s.finishRelease(ctx, id, ended.Device, false)
	s.log.Info("released the lease of a device that no longer exists", "session", id, "device", held.Device.ID)
	return true
}

// sameDevice says whether a listed device is the leased one: the same
// deviceKey, so an emulator matches by its AVD name, whatever serial it runs
// under now or another emulator took since.
func sameDevice(listed, leased ports.DeviceInfo) bool {
	return deviceKey(listed) == deviceKey(leased)
}

// ownerOfLocked returns the lease slot holding the device with this deviceKey.
func (s *Service) ownerOfLocked(key string) (slot, bool) {
	for owner, l := range s.leases {
		if deviceKey(l.Device) == key {
			return owner, true
		}
	}
	return slot{}, false
}

// phonesUsable is platforms with platform available, for opening a phone on a
// machine whose emulator tools are missing.
func phonesUsable(platforms []ports.DevicePlatformAvailability, platform ports.DevicePlatform) []ports.DevicePlatformAvailability {
	out := append([]ports.DevicePlatformAvailability(nil), platforms...)
	for i := range out {
		if out[i].Platform == platform {
			out[i].Available, out[i].Reason = true, ""
		}
	}
	return out
}

// pickDevice takes the named device. taken, owned and busy are by deviceKey.
// Otherwise it prefers a device this service already booted (cheap to reuse),
// then one that is shut down (booting it makes it ours), and only last one
// somebody else has running: other
// sessions and the user's own work share these machines, and a running
// simulator may be mid-use. Within each, a phone beats a tablet and the newest
// OS wins: what an app is mostly built for and tested on.
func pickDevice(devices []ports.DeviceInfo, platform ports.DevicePlatform, wantID string, taken map[string]domain.SessionID, owned, busy map[string]bool) (ports.DeviceInfo, error) {
	if wantID != "" {
		for _, d := range devices {
			if d.ID != wantID && d.Name != wantID {
				continue
			}
			if owner, ok := taken[deviceKey(d)]; ok {
				return ports.DeviceInfo{}, apierr.Conflict(codeDeviceInUse, d.Name+" is in use by session "+string(owner)+".", nil)
			}
			if busy[deviceKey(d)] {
				return ports.DeviceInfo{}, apierr.Conflict(codeDeviceInUse, d.Name+" is busy with another session (starting or being released). Try again in a moment.", nil)
			}
			if d.Physical && (d.Problem != "" || !d.Booted) {
				return ports.DeviceInfo{}, phoneNotReady(d)
			}
			return d, nil
		}
		return ports.DeviceInfo{}, apierr.NotFound("DEVICE_NOT_FOUND", "No simulator, emulator or connected phone matches "+wantID+".")
	}
	var free []ports.DeviceInfo
	for _, d := range devices {
		// A connected phone is its owner's: used only when picked by name.
		if d.Platform != platform || d.Physical {
			continue
		}
		if _, ok := taken[deviceKey(d)]; ok || busy[deviceKey(d)] {
			continue
		}
		free = append(free, d)
	}
	sort.SliceStable(free, func(i, j int) bool {
		if free[i].Tablet != free[j].Tablet {
			return !free[i].Tablet
		}
		return newerVersion(free[i].Version, free[j].Version)
	})
	for _, want := range []func(ports.DeviceInfo) bool{
		func(d ports.DeviceInfo) bool { return d.Booted && owned[deviceKey(d)] },
		func(d ports.DeviceInfo) bool { return !d.Booted },
		func(ports.DeviceInfo) bool { return true },
	} {
		for _, d := range free {
			if want(d) {
				return d, nil
			}
		}
	}
	var details map[string]any
	hint := "Create an iOS Simulator in Xcode (Window → Devices and Simulators)."
	if platform == ports.DevicePlatformAndroid {
		hint = "Create a virtual device in Android Studio's Device Manager."
		// A connected phone is never picked unnamed: say how to name one.
		for _, d := range devices {
			if d.Platform == platform && d.Physical && d.Problem == "" && d.Booted {
				if _, ok := taken[deviceKey(d)]; !ok {
					phone := "Or use the connected " + d.Name + ": `ao device open --device " + d.ID + "`."
					details = map[string]any{"connectedPhone": phone}
					hint = phone + " " + hint
					break
				}
			}
		}
	}
	return ports.DeviceInfo{}, apierr.Conflict(codeNoFreeDevice, "No free "+platformLabel(platform)+" device. "+hint, details)
}

// Lease returns the session's lease of platform; with none named, its only
// lease, or the most recently opened of two.
func (s *Service) Lease(id domain.SessionID, platform ports.DevicePlatform) (Lease, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	sl, _ := s.slotLocked(id, platform, false)
	l, ok := s.leases[sl]
	return l, ok
}

// Leases returns all of the session's leases, oldest first.
func (s *Service) Leases(id domain.SessionID) []Lease {
	s.mu.Lock()
	defer s.mu.Unlock()
	held := s.leasesOfLocked(id)
	slices.Reverse(held)
	return held
}

// boot boots a device. One that was off reads as still starting until the
// boot returns; a running one (an agent reopening its device) is not touched,
// or its viewers would drop and reconnect.
func (s *Service) boot(ctx context.Context, device ports.DeviceInfo) (ports.DeviceInfo, error) {
	if device.Booted {
		booted, err := s.cfg.Provider.Boot(ctx, device)
		if err == nil {
			s.restoreStream(booted)
		}
		return booted, err
	}
	s.mu.Lock()
	if s.booting == nil {
		s.booting = map[string]bool{}
		s.bootDone = map[string]chan struct{}{}
	}
	// By deviceKey: a stopped emulator boots by its AVD name while its lease
	// still holds the serial it last ran under.
	key := deviceKey(device)
	if done, underWay := s.bootDone[key]; underWay {
		// Another open is booting it (the Device tab and the phone waking the
		// same sleeping device at once). Booting it again would reset the
		// helper of the simulator that boot just started, which shuts it down:
		// wait, then take it as it is now.
		s.mu.Unlock()
		select {
		case <-done:
		case <-ctx.Done():
			return device, ctx.Err()
		}
		if listed, ok := s.listedDevice(ctx, device); ok {
			device = listed
		}
		return s.boot(ctx, device)
	}
	done := make(chan struct{})
	s.booting[key] = true
	s.bootDone[key] = done
	s.mu.Unlock()
	booted, err := s.cfg.Provider.Boot(ctx, device)
	s.mu.Lock()
	delete(s.booting, key)
	delete(s.bootDone, key)
	close(done)
	s.bootGen++
	s.dropListLocked() // the next LiveLease reads the device as it is now
	if err == nil && s.owned[key] {
		// Woken: AO's own new boot, recorded before anyone can list it as
		// a boot outside AO.
		s.noteOwnBootLocked(key, booted)
		s.saveLocked()
	}
	s.mu.Unlock()
	if err == nil {
		s.restoreStream(booted)
	}
	return booted, err
}

// restoreStreamTimeout bounds setting a booted device's stream quality.
const restoreStreamTimeout = 30 * time.Second

// restoreStream sets the stream quality of a device just booted in the
// background (ports.DeviceStreamRestorer), so the boot, and the open waiting
// on it, does not wait for the hub to answer. Shutdown waits for it.
func (s *Service) restoreStream(device ports.DeviceInfo) {
	restorer, ok := s.cfg.Provider.(ports.DeviceStreamRestorer)
	if !ok {
		return
	}
	s.background.Add(1)
	go func() {
		defer s.background.Done()
		ctx, cancel := context.WithTimeout(context.Background(), restoreStreamTimeout)
		defer cancel()
		restorer.RestoreStreamQuality(ctx, device)
	}()
}

// liveListTTL is how long LiveLease trusts the last device list. Past it, a
// read answers from that list and refreshes it behind (see listedDevice).
const liveListTTL = 3 * time.Second

// relistTimeout bounds a refresh of the device list behind a read.
const relistTimeout = 30 * time.Second

// LiveLease is the session's lease with the device's running state as it is
// now, not as it was when the lease opened: a simulator shut down outside AO
// shows as off, so viewers can say so instead of holding the last frame.
//
// A session that ended has no device: its lease is released here too, so a
// phone still showing it drops the stream instead of driving a device another
// session may now take.
func (s *Service) LiveLease(ctx context.Context, id domain.SessionID, platform ports.DevicePlatform) (Lease, bool) {
	l, ok := s.Lease(id, platform)
	if !ok {
		return l, false
	}
	if s.cfg.Sessions != nil {
		if info, err := s.cfg.Sessions(ctx, id); sessionGone(info, err) {
			s.endSession(ctx, id)
			return Lease{}, false
		} else if err != nil {
			s.log.Debug("keep device lease: session lookup failed", "session", id, "err", err)
		}
	}
	return s.liveLease(ctx, l), true
}

// LiveLeases is LiveLease for every device the session holds, oldest first.
func (s *Service) LiveLeases(ctx context.Context, id domain.SessionID) []Lease {
	held := s.Leases(id)
	if len(held) == 0 {
		return nil
	}
	if s.cfg.Sessions != nil {
		if info, err := s.cfg.Sessions(ctx, id); sessionGone(info, err) {
			s.endSession(ctx, id)
			return nil
		}
	}
	for i := range held {
		held[i] = s.liveLease(ctx, held[i])
	}
	return held
}

// liveLease sets a lease's running and starting state from the device as it
// is now.
func (s *Service) liveLease(ctx context.Context, l Lease) Lease {
	seen := s.viewedDevice(ctx, l.Device)
	listed, found, aged := seen.device, seen.found, seen.aged
	if l.Device.Physical {
		// Unplugged, or debugging no longer allowed: viewers say so instead of
		// a frozen stream. Missing with no list to look in says nothing.
		l.Device.Problem = listed.Problem
		if !found && seen.haveList {
			// Off the list: unplugged when its platform listed cleanly in that
			// same listing; otherwise unseen, and it reads as connecting.
			l.Device.Booted = false
			if seen.complete {
				l.Device.Problem = ports.DeviceProblemDisconnected
			}
		}
	}
	if found {
		l.Device.Booted = listed.Booted
		// Viewers poll this while they watch: a reboot outside AO is noticed
		// within seconds, before anyone taps into a dead touch input. An aged
		// list's boot was noted when it was fresh.
		if watcher, ok := s.cfg.Provider.(ports.DeviceBootWatcher); ok && listed.Booted && !aged {
			watcher.NoteBooted(listed)
		}
	}
	s.mu.Lock()
	l.Starting = s.booting[deviceKey(l.Device)]
	if l.Starting || l.Suspended {
		l.Device.Booted = false
	}
	s.mu.Unlock()
	return l
}

// listedDevice finds a leased device in the provider's (briefly cached) list.
// A running emulator is listed by its serial and a stopped one by its AVD
// name, so Android matches on the name (see deviceKey).
func (s *Service) listedDevice(ctx context.Context, device ports.DeviceInfo) (ports.DeviceInfo, bool) {
	seen := s.lookUpListed(ctx, device, false)
	return seen.device, seen.found
}

// lookup is a device as a listing showed it.
type lookup struct {
	device ports.DeviceInfo
	found  bool
	// aged: the listing had aged and is being refreshed behind this read.
	aged bool
	// haveList: there was a listing to look in (not found means gone only then).
	haveList bool
	// complete: the device's platform listed cleanly in that listing, so one
	// missing from it is really not there.
	complete bool
}

// viewedDevice is listedDevice for viewers, which poll every few seconds: an
// aged list (not one a boot, wake or release dropped) answers at once and is
// refreshed behind, so a poll never waits on the device tools (most of a
// second); the next poll sees the device as it is now. It also says whether
// the list had aged, and whether there was a list to look in at all (not
// found means gone only then). Decisions (open, sleep) keep listedDevice.
func (s *Service) viewedDevice(ctx context.Context, device ports.DeviceInfo) lookup {
	return s.lookUpListed(ctx, device, true)
}

func (s *Service) lookUpListed(ctx context.Context, device ports.DeviceInfo, agedOK bool) lookup {
	s.mu.Lock()
	devices, fresh := s.listed, s.cfg.Now().Sub(s.listedAt) < liveListTTL && s.listed != nil
	failed := s.listFailed
	ready := s.state == SetupReady
	s.mu.Unlock()
	aged := agedOK && !fresh && ready && devices != nil
	if aged {
		s.relistBehind()
	} else if !fresh && ready {
		s.mu.Lock()
		listGen, epoch := s.bootGen, s.listEpoch
		s.mu.Unlock()
		if listed, why, err := s.listReport(ctx); err == nil {
			devices, failed = listed, why
			s.mu.Lock()
			// A list stored meanwhile (a refresh behind) is newer than this one,
			// and one dropped meanwhile (a boot or shutdown) means this one may
			// show a device mid-change: this read answers from it but does not
			// keep it.
			if s.listEpoch == epoch && s.bootGen == listGen {
				s.keepListLocked(listed, why)
				s.forgetRebootedLocked(listed, listGen)
			}
			s.mu.Unlock()
		}
	}
	// By deviceKey: an emulator is its AVD, not the serial it last ran under,
	// which another emulator may hold now (woken from sleep, the leased AVD
	// must not be taken for that one).
	// A phone is looked up by the connection it was leased over: its device
	// calls go there, so with that one gone it is not connected, whatever
	// other connection it has.
	key := deviceKey(device)
	seen := lookup{aged: aged, haveList: devices != nil, complete: devices != nil && failed[device.Platform] == ""}
	for _, d := range devices {
		if deviceKey(d) == key && (!device.Physical || d.ID == device.ID) {
			seen.device, seen.found = d, true
			return seen
		}
	}
	return seen
}

// listReport lists every device and the platforms whose own listing failed.
// A provider that cannot tell lists them all or fails.
func (s *Service) listReport(ctx context.Context) ([]ports.DeviceInfo, map[ports.DevicePlatform]string, error) {
	if reporter, ok := s.cfg.Provider.(ports.DeviceListReporter); ok {
		return reporter.ListReport(ctx)
	}
	listed, err := s.cfg.Provider.List(ctx)
	return listed, nil, err
}

// relistBehind refreshes the aged device list in the background, one refresh
// at a time. A list dropped or replaced meanwhile is newer than this one, so
// this one is not kept.
func (s *Service) relistBehind() {
	s.mu.Lock()
	if s.relisting {
		s.mu.Unlock()
		return
	}
	s.relisting = true
	epoch, listGen := s.listEpoch, s.bootGen
	s.mu.Unlock()
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), relistTimeout)
		defer cancel()
		listed, failed, err := s.listReport(ctx)
		s.mu.Lock()
		defer s.mu.Unlock()
		s.relisting = false
		if err != nil || s.listed == nil || s.listEpoch != epoch || s.bootGen != listGen {
			return
		}
		s.keepListLocked(listed, failed)
		s.forgetRebootedLocked(listed, listGen)
	}()
}

// requireLease returns the session's lease of platform for viewer work
// (lenient: see slotLocked), which needs devices available.
func (s *Service) requireLease(id domain.SessionID, platform ports.DevicePlatform) (Lease, error) {
	if !s.Available() {
		return Lease{}, errUnavailable
	}
	l, ok := s.Lease(id, platform)
	if !ok {
		return Lease{}, errNoLease(platform)
	}
	return l, nil
}

// errNoLease says the session holds no device (of platform, when named).
func errNoLease(platform ports.DevicePlatform) error {
	if platform != "" {
		return apierr.NotFound("NO_DEVICE_LEASE", "This session has no "+platformLabel(platform)+" device. Run `ao device open --platform "+string(platform)+"` first.")
	}
	return apierr.NotFound("NO_DEVICE_LEASE", "This session has no device. Run `ao device open` first.")
}

// leasePtrLocked is the lease in sl, or nil. Callers hold s.mu.
func (s *Service) leasePtrLocked(sl slot) *Lease {
	if l, ok := s.leases[sl]; ok {
		return &l
	}
	return nil
}

// errAsleep refuses stream work on a sleeping device: only opening it, or
// device work (install, launch, screenshot, the agent's command), starts it.
func errAsleep(l Lease) error {
	return apierr.Conflict("DEVICE_ASLEEP", l.Device.Name+" was shut down while unused. Open it to start it again.", nil)
}

// awake returns the session's lease for device work with its device running:
// one put to sleep for going unused starts again first.
func (s *Service) awake(ctx context.Context, id domain.SessionID, platform ports.DevicePlatform) (Lease, error) {
	if !s.Available() {
		return Lease{}, errUnavailable
	}
	// Read and touched under one lock: no sleep begins after the touch, and one
	// already under way is waited out by Open.
	s.mu.Lock()
	sl, err := s.slotLocked(id, platform, true)
	if err != nil {
		s.mu.Unlock()
		return Lease{}, err
	}
	l, ok := s.leases[sl]
	if ok {
		s.useLocked(ctx, sl)
	}
	sleeping := ok && (l.Suspended || s.suspending[deviceKey(l.Device)] != nil)
	s.mu.Unlock()
	if !ok {
		return Lease{}, errNoLease(platform)
	}
	if !sleeping {
		return l, nil
	}
	// This lease only: released meanwhile, the work fails rather than open
	// another device the session no longer asked for.
	return s.open(ctx, id, OpenRequest{}, &l)
}

// Close releases the session's device of platform (its only one when none is
// named), optionally shutting it down. With two held and none named, an agent
// must say which; a viewer (AsViewer) releases the most recently opened one,
// the device a viewer from before two devices shows. One this service booted that is left
// running is powered off when the session ends, unless another session took
// it meanwhile.
func (s *Service) Close(ctx context.Context, id domain.SessionID, platform ports.DevicePlatform, shutdown bool) error {
	s.mu.Lock()
	sl, err := s.slotLocked(id, platform, !IsViewer(ctx))
	if err != nil {
		s.mu.Unlock()
		return err
	}
	l, ok := s.endLeaseLocked(sl)
	s.mu.Unlock()
	if !ok {
		return nil
	}
	// Asleep, it is off already: shutting it down again would only fail.
	if err := s.finishRelease(ctx, id, l.Device, shutdown && !l.Suspended); err != nil {
		return apierr.Unavailable("DEVICE_SHUTDOWN_FAILED", "Released "+l.Device.Name+", but it did not shut down: "+err.Error())
	}
	return nil
}

// Install installs an app on the session's device: the build at req.Path,
// which it then saves for the project's other sessions, or with no path one
// saved before (builds.go).
func (s *Service) Install(ctx context.Context, id domain.SessionID, platform ports.DevicePlatform, req InstallRequest) (Installed, error) {
	l, err := s.awake(ctx, id, platform)
	if err != nil {
		return Installed{}, err
	}
	if strings.TrimSpace(req.Path) == "" {
		return s.installSaved(ctx, l, req)
	}
	if !filepath.IsAbs(req.Path) {
		return Installed{}, apierr.Invalid("ARTIFACT_PATH_INVALID", "path must be an absolute path to a .app or .apk", nil)
	}
	info, statErr := os.Stat(req.Path)
	if statErr != nil {
		return Installed{}, apierr.Invalid("ARTIFACT_NOT_FOUND", "No build at "+req.Path, nil)
	}
	if msg := artifactMismatch(l.Device, req.Path, info.IsDir()); msg != "" {
		return Installed{}, apierr.Invalid("ARTIFACT_WRONG_PLATFORM", msg, nil)
	}
	if err := s.cfg.Provider.Install(ctx, l.Device, req.Path); err != nil {
		return Installed{}, apierr.Unavailable("DEVICE_INSTALL_FAILED", err.Error())
	}
	out := Installed{Lease: l}
	out.Shared, out.NotShared = s.shareBuild(ctx, l, req)
	return out, nil
}

// artifactMismatch says why a build cannot go on this device, or "" when it
// can: a simulator takes the .app folder a simulator build makes, an emulator
// an .apk. Caught here, the agent gets the fix instead of a simctl or adb error.
func artifactMismatch(device ports.DeviceInfo, path string, isDir bool) string {
	name := filepath.Base(path)
	ext := strings.ToLower(filepath.Ext(path))
	switch device.Platform {
	case ports.DevicePlatformIOS:
		switch {
		case ext == ".app" && isDir:
			return ""
		case ext == ".ipa":
			return name + " is built for physical iPhones. Build for the simulator (-sdk iphonesimulator) and install the .app it makes on " + device.Name + "."
		case ext == ".apk" || ext == ".aab":
			return name + " is an Android build, and this session's device is " + device.Name + " (iOS). Install the simulator .app instead."
		default:
			return name + " is not an iOS Simulator app. Install the .app folder a simulator build makes on " + device.Name + "."
		}
	case ports.DevicePlatformAndroid:
		switch {
		case ext == ".apk" && !isDir:
			return ""
		case ext == ".aab":
			return name + " is an app bundle; build an .apk (for example ./gradlew assembleDebug) to install it on " + device.Name + "."
		case ext == ".app" || ext == ".ipa":
			return name + " is an iOS build, and this session's device is " + device.Name + " (Android). Install an .apk instead."
		default:
			return name + " is not an Android .apk. Install the .apk a Gradle build makes on " + device.Name + "."
		}
	}
	return ""
}

// Screenshot returns a PNG of the session's device.
func (s *Service) Screenshot(ctx context.Context, id domain.SessionID, platform ports.DevicePlatform) ([]byte, error) {
	l, err := s.awake(ctx, id, platform)
	if err != nil {
		return nil, err
	}
	png, err := s.cfg.Provider.Screenshot(ctx, l.Device)
	if err != nil {
		return nil, apierr.Unavailable("DEVICE_SCREENSHOT_FAILED", err.Error())
	}
	return png, nil
}

// SetQuality retunes how much the session's device stream costs the link
// (high, balanced or low). It reports DEVICE_QUALITY_UNSUPPORTED when the
// provider cannot, and the setting resets when the lease ends.
func (s *Service) SetQuality(ctx context.Context, id domain.SessionID, platform ports.DevicePlatform, quality ports.DeviceStreamQuality) error {
	if !quality.Valid() {
		return apierr.Invalid("DEVICE_QUALITY_INVALID", "quality must be high, balanced or low", nil)
	}
	l, err := s.requireLease(id, platform)
	if err != nil {
		return err
	}
	if l.Suspended {
		return errAsleep(l)
	}
	tuner, ok := s.cfg.Provider.(ports.DeviceStreamTuner)
	if !ok {
		return apierr.Conflict("DEVICE_QUALITY_UNSUPPORTED", "This provider's stream has no quality setting.", nil)
	}
	if err := tuner.SetStreamQuality(ctx, l.Device, quality); err != nil {
		return apierr.Unavailable("DEVICE_QUALITY_FAILED", err.Error())
	}
	return nil
}

// PressButton presses a hardware button through the provider when it has a
// better way than the stream socket, and reports DEVICE_BUTTON_UNSUPPORTED
// when it does not so the caller sends it down the socket.
func (s *Service) PressButton(ctx context.Context, id domain.SessionID, platform ports.DevicePlatform, button string) error {
	switch button {
	case "home", "back", "recents":
	default:
		return apierr.Invalid("DEVICE_BUTTON_INVALID", "button must be home, back or recents", nil)
	}
	l, err := s.requireLease(id, platform)
	if err != nil {
		return err
	}
	if l.Suspended {
		return errAsleep(l)
	}
	presser, ok := s.cfg.Provider.(ports.DeviceButtonPresser)
	if !ok {
		return apierr.Conflict("DEVICE_BUTTON_UNSUPPORTED", "Send this button on the device's input socket.", nil)
	}
	// A phone that gives up waiting must not kill a driver that is mid-start:
	// the press finishes (the provider bounds it) whether or not anyone waits.
	if err := presser.PressButton(context.WithoutCancel(ctx), l.Device, string(id), button); err != nil {
		if errors.Is(err, ports.ErrDeviceButtonUnsupported) {
			return apierr.Conflict("DEVICE_BUTTON_UNSUPPORTED", "Send this button on the device's input socket.", nil)
		}
		return apierr.Unavailable("DEVICE_BUTTON_FAILED", err.Error())
	}
	return nil
}

// HubTarget returns the stream endpoint, the lease it may serve, and a
// context that ends when that lease is released or replaced: a hub connection
// must close with it.
func (s *Service) HubTarget(ctx context.Context, id domain.SessionID, platform ports.DevicePlatform) (ports.DeviceHubEndpoint, Lease, context.Context, error) {
	l, err := s.requireLease(id, platform)
	if err != nil {
		return ports.DeviceHubEndpoint{}, Lease{}, nil, err
	}
	if l.Suspended {
		return ports.DeviceHubEndpoint{}, Lease{}, nil, errAsleep(l)
	}
	// A killed session's viewer must not keep driving the device: the stream
	// and touch socket are where it would.
	if s.cfg.Sessions != nil {
		if info, err := s.cfg.Sessions(ctx, id); sessionGone(info, err) {
			s.endSession(ctx, id)
			return ports.DeviceHubEndpoint{}, Lease{}, nil, apierr.NotFound("NO_DEVICE_LEASE", "This session has ended and no longer holds a device.")
		}
	}
	endpoint, err := s.cfg.Provider.Hub(ctx)
	if err != nil {
		return ports.DeviceHubEndpoint{}, Lease{}, nil, apierr.Unavailable("DEVICE_HUB_UNAVAILABLE", err.Error())
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	sl := slotOf(l)
	current, ok := s.leases[sl]
	if !ok || current.Device.ID != l.Device.ID {
		return ports.DeviceHubEndpoint{}, Lease{}, nil, errNoLease(platform)
	}
	w, ok := s.watches[sl]
	if !ok || w.deviceID != current.Device.ID {
		if ok {
			w.cancel()
		}
		watchCtx, cancel := context.WithCancel(context.Background())
		w = leaseWatch{deviceID: current.Device.ID, ctx: watchCtx, cancel: cancel}
		if s.watches == nil {
			s.watches = map[slot]leaseWatch{}
		}
		s.watches[sl] = w
	}
	return endpoint, current, w.ctx, nil
}

// Shutdown stops the provider's helpers when the daemon exits.
func (s *Service) Shutdown() error {
	if s.stopReaper != nil {
		s.stopReaper()
		<-s.reaperDone
	}
	s.mu.Lock()
	if s.pairing != nil {
		s.pairing.cancel()
	}
	s.mu.Unlock()
	s.background.Wait()
	return s.cfg.Provider.Close()
}

// keepListLocked stores a fresh device list and the platforms that failed to
// list in it. Callers hold s.mu.
func (s *Service) keepListLocked(listed []ports.DeviceInfo, failed map[ports.DevicePlatform]string) {
	s.listed, s.listedAt, s.listFailed = listed, s.cfg.Now(), failed
	s.listEpoch++
}

// dropListLocked forgets the device list, so the next read lists again.
// Callers hold s.mu.
func (s *Service) dropListLocked() {
	s.listed, s.listFailed = nil, nil
	s.listEpoch++
}
