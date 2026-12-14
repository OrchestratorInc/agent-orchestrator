package devices

import (
	"context"
	"fmt"
	"math"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

// Devices are limited by the memory they hold, not by how many sessions hold
// one: a simulator holds about 2.2 GB and an emulator 3.5 to 4.9 GB (measured
// on Apple silicon, Nov 2026), and a session that switched devices can keep
// its last one running. Each running device counts at its platform's weight
// against a budget of half the machine's memory.
const (
	iosDeviceMemory     int64 = 2560 << 20
	androidDeviceMemory int64 = 4608 << 20
	// fallbackMemory stands in for the machine's memory when it cannot be read.
	fallbackMemory int64 = 16 << 30
)

// defaultIdleSuspendAfter is how long a leased device may go unused (no
// viewer, no command) before it is shut down to free its memory. Its lease
// stays, and the next use starts it again.
const defaultIdleSuspendAfter = 15 * time.Minute

// evictIdleAfter is how long a device nobody watches must have gone without
// work (its agent's command, or an agent's call through the daemon) before an
// open may shut it down early to make room. Long enough that a session working
// on its device with its own tools between AO calls (a build, a test run) is
// not cut off; a tool still running against it is checked for before the
// shutdown too (usedOutside). A person only looking at a device does not hold
// it once they look away: someone switching between a session's devices, or
// skimming sessions, is not kept waiting for a device they just left.
const evictIdleAfter = 10 * time.Minute

// MemoryPressure is how hard the machine is pressed for memory, as its OS
// reports it. Half the machine's memory is the budget at most; under pressure
// devices give memory back sooner, whatever their share of it.
type MemoryPressure int

// The pressure levels.
const (
	PressureNormal MemoryPressure = iota
	// PressureWarning: unused devices sleep after warningIdleSuspendAfter, and
	// a new device only starts in place of an idle one.
	PressureWarning
	// PressureCritical: devices unused for criticalIdleSuspendAfter sleep at
	// once, and no new device starts.
	PressureCritical
)

const (
	warningIdleSuspendAfter  = 5 * time.Minute
	criticalIdleSuspendAfter = time.Minute
)

// idleAfter is how long a device may go unused before it sleeps, shorter
// under memory pressure.
func (s *Service) idleAfter(pressure MemoryPressure) time.Duration {
	after := s.cfg.IdleSuspendAfter
	switch pressure {
	case PressureCritical:
		after = min(after, criticalIdleSuspendAfter)
	case PressureWarning:
		after = min(after, warningIdleSuspendAfter)
	}
	return after
}

// codeNoRoom refuses a device because the devices running now fill the
// machine's room for them: the refusal clears by itself once one of them goes
// idle, sleeps or is released, so a view may wait for it rather than ask the
// user to try again. Anything else that stops a start is not worth waiting out.
const codeNoRoom = "NO_DEVICE_ROOM"

// deviceMemory is what a running device of this platform counts as.
func deviceMemory(platform ports.DevicePlatform) int64 {
	if platform == ports.DevicePlatformAndroid {
		return androidDeviceMemory
	}
	return iosDeviceMemory
}

// defaultMemoryBudget is half the machine's memory.
func defaultMemoryBudget() int64 {
	total := physicalMemory()
	if total <= 0 {
		total = fallbackMemory
	}
	return total / 2
}

// platformOfKey reads the platform back from a deviceKey.
func platformOfKey(key string) ports.DevicePlatform {
	platform, _, _ := strings.Cut(key, ":")
	return ports.DevicePlatform(platform)
}

// reservation is an open's claim on a device before its lease is written.
type reservation struct {
	slot
	// physical is a connected phone: held exclusively, but it runs on its own
	// memory, not this machine's.
	physical bool
}

// runningDevice is one device counted against the budget.
type runningDevice struct {
	key     string
	name    string
	session domain.SessionID
	leased  bool
}

// usageLocked sums the memory of the devices AO keeps running: leased ones
// that are not suspended, parked ones, and ones an open reserved or is
// booting. A leased or parked device the listing (when given) shows off holds
// nothing: shut down outside AO, or left from an earlier run. Callers hold
// s.mu.
func (s *Service) usageLocked(listed []ports.DeviceInfo) (int64, []runningDevice) {
	on := func(ports.DeviceInfo) bool { return true }
	if listed != nil {
		booted := map[string]bool{}
		for _, d := range listed {
			if d.Booted {
				booted[deviceKey(d)] = true
			}
		}
		on = func(d ports.DeviceInfo) bool { return booted[deviceKey(d)] }
	}
	seen := map[string]bool{}
	var running []runningDevice
	var total int64
	add := func(key, name string, session domain.SessionID, leased bool) {
		if seen[key] {
			return
		}
		seen[key] = true
		total += deviceMemory(platformOfKey(key))
		running = append(running, runningDevice{key: key, name: name, session: session, leased: leased})
	}
	for _, l := range s.sortedLeasesLocked() {
		// One being put to sleep still runs until its shutdown ends: counted
		// until then (it is not evictable, being marked asleep already).
		// A connected phone runs on its own memory, not this machine's.
		if (!l.Suspended || s.suspending[deviceKey(l.Device)] != nil) && on(l.Device) && !l.Device.Physical {
			add(deviceKey(l.Device), l.Device.Name, l.SessionID, true)
		}
	}
	for key, p := range s.parked {
		if on(p.device) {
			add(key, p.device.Name, p.session, false)
		}
	}
	for key, owner := range s.reserved {
		// A phone being opened runs on its own memory, like a leased one.
		if !owner.physical {
			add(key, "", owner.session, false)
		}
	}
	for key := range s.booting {
		add(key, "", "", false)
	}
	return total, running
}

// roomPlan is what an open shuts down to fit its device in the budget.
type roomPlan struct {
	// previous is the session's own last device, which this open replaces,
	// when the budget needs its memory: put to sleep before the new device
	// boots, so the two never run together. If the open fails, the session
	// keeps that lease asleep, and its next use wakes it.
	previous *Lease
	parked   []parkedDevice
	// suspend holds other sessions' idle leases, marked suspended already.
	suspend []Lease
	// unfreed counts what the plan chose but markRoomLocked could not claim
	// (used again since, or no wake-capable command): the room is short by it.
	unfreed int
	// overlap lets the boot start while what the plan shuts down is still
	// shutting down (prepareRoom): the machine is not short on memory, and
	// the devices before and after fit in half again the budget together.
	overlap bool
}

// overlapShare is how far past the budget an open may run for the seconds the
// devices it replaces take to shut down: half again the budget, three
// quarters of the machine's memory by default.
func overlapShare(budget int64) int64 { return budget + budget/2 }

// planRoomLocked decides whether device fits in the memory budget for the
// lease in sl, given the provider's current listing, and what to shut down
// when it does not: the device in sl this open replaces (replacing, when
// set), then parked devices oldest first, then other leases' devices unused
// for evictIdleAfter, least recently used first (the session's own device of
// the other platform among them: one it is not using may sleep so the one it
// opens fits). Unused means unwatched and without work (lastWorkLocked): a
// device someone only looked at gives way as soon as they look away. A machine running nothing may always start one device. Nothing
// is marked; markRoomLocked does that. Callers hold s.mu.
func (s *Service) planRoomLocked(sl slot, device ports.DeviceInfo, replacing *Lease, listed []ports.DeviceInfo) (roomPlan, error) {
	key := deviceKey(device)
	used, running := s.usageLocked(listed)
	counted := make(map[string]bool, len(running))
	for _, r := range running {
		counted[r.key] = true
	}
	for _, r := range running {
		if r.key == key {
			return roomPlan{}, nil // running and counted already (parked, or this open's own)
		}
	}
	if device.Booted {
		return roomPlan{}, nil // running already: taking it adds nothing
	}
	pressure := s.cfg.MemoryPressure()
	if pressure == PressureCritical {
		return roomPlan{}, criticalMemoryError(device.Platform)
	}
	need, budget := deviceMemory(device.Platform), s.cfg.MemoryBudget
	usedBefore := used
	if pressure == PressureWarning && used > 0 {
		// Short on memory: a new device only starts in place of an idle one.
		budget = min(budget, used)
	}
	fits := func() bool { return used == 0 || used+need <= budget }
	var plan roomPlan
	if fits() {
		return plan, nil
	}
	if replacing != nil && !replacing.Suspended {
		prevKey := deviceKey(replacing.Device)
		if prevKey != key && counted[prevKey] && s.owned[prevKey] && !s.busyLocked(prevKey) {
			previous := *replacing
			plan.previous = &previous
			used -= deviceMemory(replacing.Device.Platform)
		}
	}
	if !fits() {
		parked := make([]parkedDevice, 0, len(s.parked))
		for k, p := range s.parked {
			if k != key && counted[k] && s.idleLocked(k) {
				parked = append(parked, p)
			}
		}
		sort.Slice(parked, func(i, j int) bool { return parked[i].at.Before(parked[j].at) })
		for _, p := range parked {
			if fits() {
				break
			}
			plan.parked = append(plan.parked, p)
			used -= deviceMemory(p.device.Platform)
		}
	}
	if !fits() {
		now := s.cfg.Now()
		var idle []Lease
		// Read once: the agent's activity comes from a file that can change
		// while the list is sorted.
		last := map[slot]time.Time{}
		for owner, l := range s.leases {
			k := deviceKey(l.Device)
			if owner == sl || !counted[k] || l.Suspended || !s.owned[k] || s.viewers[owner] > 0 || s.busyLocked(k) {
				continue
			}
			if now.Sub(s.lastWorkLocked(owner)) >= evictIdleAfter {
				// Shut down least recently used first, looking included.
				last[owner] = s.lastActivityLocked(owner, l)
				idle = append(idle, l)
			}
		}
		sort.Slice(idle, func(i, j int) bool { return last[slotOf(idle[i])].Before(last[slotOf(idle[j])]) })
		for _, l := range idle {
			if fits() {
				break
			}
			plan.suspend = append(plan.suspend, l)
			used -= deviceMemory(l.Device.Platform)
		}
	}
	if !fits() {
		if pressure == PressureWarning {
			return roomPlan{}, apierr.Conflict(codeNoRoom, "This machine is short on memory, so a new device only starts in place of an idle one, and none is idle: "+s.runningNames(running)+". Release one of them, or end its session, to open another.", map[string]any{"platform": string(device.Platform), "memoryPressure": "warning"})
		}
		return roomPlan{}, s.fullError(device.Platform, budget, running)
	}
	plan.overlap = pressure == PressureNormal && usedBefore+need <= overlapShare(s.cfg.MemoryBudget)
	return plan, nil
}

// prepareRoom frees what plan claimed for device's boot. By default the
// devices shut down first and the boot follows, so the two never run
// together. When plan.overlap allows it and the machine is still not short on
// memory, the boot starts at once and the shutdowns run beside it (an
// emulator takes seconds to save its snapshot and exit), finishing in the
// background (Shutdown waits for them). Their devices count against the
// budget until they are off. One that does not shut down is left running
// beside the new device, over the budget until one of them sleeps.
func (s *Service) prepareRoom(ctx context.Context, plan roomPlan, device ports.DeviceInfo) error {
	freeing := len(plan.parked)+len(plan.suspend) > 0 || plan.previous != nil
	if !plan.overlap || !freeing || s.cfg.MemoryPressure() != PressureNormal {
		if err := s.makeRoom(ctx, plan, device); err != nil {
			return err
		}
		return s.checkPressureBeforeBoot(device)
	}
	s.background.Add(1)
	go func() {
		defer s.background.Done()
		if err := s.makeRoom(context.WithoutCancel(ctx), plan, device); err != nil {
			s.log.Warn("a device meant to make room is still running beside the one opened", "device", device.Name, "err", err)
		}
	}()
	return nil
}

// criticalMemoryError refuses a new device while the machine is critically
// low on memory. A spike usually passes by itself, so it is a wait
// (codeNoRoom), like a full budget: views and the agent's command start the
// device once the pressure eases.
func criticalMemoryError(platform ports.DevicePlatform) error {
	return apierr.Conflict(codeNoRoom, "This machine is critically low on memory, so AO is not starting another device until it eases. Closing other apps, or releasing a device, helps.", map[string]any{"platform": string(platform), "memoryPressure": "critical"})
}

// checkPressureBeforeBoot refuses to start a stopped device once the machine
// is critically low on memory. Planning room checks too, but making room can
// take seconds of shutdowns, and pressure can rise meanwhile; a device that is
// running already is only reused.
func (s *Service) checkPressureBeforeBoot(device ports.DeviceInfo) error {
	if device.Booted {
		return nil
	}
	if s.cfg.MemoryPressure() == PressureCritical {
		return criticalMemoryError(device.Platform)
	}
	return nil
}

// fullError says what fills the budget and who to ask.
func (s *Service) fullError(platform ports.DevicePlatform, budget int64, running []runningDevice) error {
	return apierr.Conflict(codeNoRoom, s.fullReason(budget, running)+" Release one of them, or end its session, to open another.", map[string]any{"platform": string(platform)})
}

// runningNames lists the devices counted against the budget, and who holds
// each.
func (s *Service) runningNames(running []runningDevice) string {
	names := make([]string, 0, len(running))
	for _, r := range running {
		name := r.name
		if name == "" {
			name = "a device starting"
		}
		switch {
		case r.leased:
			name += " (session " + string(r.session) + ")"
		case r.session != "" && r.name != "":
			name += " (released by session " + string(r.session) + ")"
		}
		names = append(names, name)
	}
	return strings.Join(names, ", ")
}

// fullReason describes the devices filling the budget.
func (s *Service) fullReason(budget int64, running []runningDevice) string {
	var used int64
	for _, r := range running {
		used += deviceMemory(platformOfKey(r.key))
	}
	msg := fmt.Sprintf("Devices on this machine already use about %s of the %s AO lets them use", gigabytes(used), gigabytes(budget))
	if names := s.runningNames(running); names != "" {
		msg += ": " + names
	}
	return msg + "."
}

// gigabytes formats a byte count as "12 GB" or "2.5 GB".
func gigabytes(b int64) string {
	gb := math.Round(float64(b)/(1<<30)*10) / 10
	return strconv.FormatFloat(gb, 'f', -1, 64) + " GB"
}

// markRoomLocked claims what plan shuts down, so no other open takes or
// counts it: parked devices are held as releasing, and leases are marked
// suspended. A lease used since the plan read it, or one whose agent command
// cannot be made to wake it, is left awake and counted in plan.unfreed.
// Callers hold s.mu.
func (s *Service) markRoomLocked(plan *roomPlan) {
	for _, p := range plan.parked {
		s.holdReleaseLocked(deviceKey(p.device))
	}
	now := s.cfg.Now()
	claimed := plan.suspend[:0]
	for _, l := range plan.suspend {
		if s.viewers[slotOf(l)] > 0 || now.Sub(s.lastWorkLocked(slotOf(l))) < evictIdleAfter {
			plan.unfreed++
			continue
		}
		if l, ok := s.beginSuspendLocked(slotOf(l), l); ok {
			claimed = append(claimed, l)
		} else {
			plan.unfreed++
		}
	}
	plan.suspend = claimed
	if plan.previous != nil {
		// The session's own device, which this open replaces: no idle check.
		if l, ok := s.beginSuspendLocked(slotOf(*plan.previous), *plan.previous); ok {
			plan.suspend = append(plan.suspend, l)
		} else {
			plan.unfreed++
		}
		plan.previous = nil
	}
	if len(plan.suspend) > 0 {
		s.saveLocked()
	}
}

// makeRoom shuts down what plan claimed, and says whether that freed the
// room: an open does not boot over the budget. A device that did not shut
// down stays where it was (parked, or its lease awake) for a later try.
func (s *Service) makeRoom(ctx context.Context, plan roomPlan, device ports.DeviceInfo) error {
	short := plan.unfreed
	for _, p := range plan.parked {
		key := deviceKey(p.device)
		listed, found := s.listedDevice(ctx, p.device)
		var err error
		rebooted, inUse := false, false
		if !found || listed.Booted {
			target := p.device
			if found {
				target = listed
			}
			switch {
			case found && s.restartedOutside(key, listed):
				rebooted = true
			case s.usedOutside(ctx, target):
				inUse = true
			default:
				err = s.cfg.Provider.Shutdown(ctx, target)
			}
		}
		s.mu.Lock()
		s.dropReleaseLocked(key)
		if inUse {
			if cur, still := s.parked[key]; still {
				cur.at = s.cfg.Now() // its idle time starts over
				s.parked[key] = cur
			}
		} else if rebooted || err == nil {
			// Off now, or started again outside AO since it was parked (its
			// user's): either way nothing of AO's is left to power off.
			delete(s.parked, key)
			s.disownLocked(key)
			s.dropListLocked()
			s.saveLocked()
		}
		s.mu.Unlock()
		switch {
		case rebooted:
			short++
			s.log.Info("leave a device restarted outside AO running", "device", p.device.ID)
		case inUse:
			short++
			s.log.Info("keep a device a tool outside AO is using", "device", p.device.ID)
		case err != nil:
			short++
			s.log.Warn("power off a parked device to make room", "device", p.device.ID, "err", err)
		default:
			s.log.Info("powered off a parked device to make room", "device", p.device.ID)
		}
	}
	for _, l := range plan.suspend {
		if !s.finishSuspend(ctx, slotOf(l), l) {
			short++
		}
	}
	if short > 0 {
		return apierr.Conflict(codeNoRoom, "AO could not free enough memory for "+device.Name+" just now: a device it meant to shut down is still running. It starts once there is room.", map[string]any{"platform": string(device.Platform)})
	}
	return nil
}

// usedOutside reports whether a tool outside AO (a build, a test run, a log
// stream) is working on the device now, when the provider can tell.
func (s *Service) usedOutside(ctx context.Context, device ports.DeviceInfo) bool {
	checker, ok := s.cfg.Provider.(ports.DeviceUseChecker)
	return ok && checker.DeviceInUse(ctx, device)
}

// restartedOutside reports whether the listed device runs on another boot
// than the one this service started it on.
func (s *Service) restartedOutside(key string, listed ports.DeviceInfo) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	own, recorded := s.ownedBoot[key]
	return recorded && listed.Booted && listed.BootID != "" && listed.BootID != own
}

// busyLocked reports whether an open, boot or release is under way for the
// device with this deviceKey. Callers hold s.mu.
func (s *Service) busyLocked(key string) bool {
	_, reserved := s.reserved[key]
	return reserved || s.booting[key] || s.releasing[key] > 0
}

// viewerKey marks a context as a person looking at a device.
type viewerKey struct{}

// AsViewer marks ctx as a person looking at the device (the Device tab or the
// phone opening it, or fetching its frames) rather than work on it: what it
// does keeps the device from going idle, but not from giving its room to a
// device someone opens next (evictIdleAfter).
func AsViewer(ctx context.Context) context.Context {
	return context.WithValue(ctx, viewerKey{}, true)
}

// IsViewer reports whether ctx is marked AsViewer.
func IsViewer(ctx context.Context) bool {
	v, _ := ctx.Value(viewerKey{}).(bool)
	return v
}

// touchLocked records work on the lease in sl now. Callers hold s.mu.
func (s *Service) touchLocked(sl slot) {
	if s.used == nil {
		s.used = map[slot]time.Time{}
	}
	s.used[sl] = s.cfg.Now()
}

// seeLocked records that a person looked at the lease in sl now. Callers hold
// s.mu.
func (s *Service) seeLocked(sl slot) {
	if s.seen == nil {
		s.seen = map[slot]time.Time{}
	}
	s.seen[sl] = s.cfg.Now()
}

// useLocked records a call on the lease in sl as work, or as looking when ctx
// is a viewer's (AsViewer). Callers hold s.mu.
func (s *Service) useLocked(ctx context.Context, sl slot) {
	if IsViewer(ctx) {
		s.seeLocked(sl)
		return
	}
	s.touchLocked(sl)
}

// lastActivityLocked is when the lease in sl was last used: its opening, a
// call through the daemon, a viewer, or the agent's own command for it.
// Callers hold s.mu.
func (s *Service) lastActivityLocked(sl slot, l Lease) time.Time {
	last := l.OpenedAt
	if u := s.seen[sl]; u.After(last) {
		last = u
	}
	if w := s.lastWorkLocked(sl); w.After(last) {
		last = w
	}
	return last
}

// lastWorkLocked is when the lease in sl was last worked on: an agent's call
// through the daemon, or the agent's own command for it. Looking at it does
// not count, nor does its opening by itself (an open records its own kind).
// Callers hold s.mu.
func (s *Service) lastWorkLocked(sl slot) time.Time {
	last := s.used[sl]
	if agent, ok := s.cfg.Provider.(ports.DeviceAgentActivity); ok {
		if a := agent.AgentLastUsed(string(sl.session), sl.platform); a.After(last) {
			last = a
		}
	}
	return last
}

// Watch records a viewer (a stream or touch socket) on the session's device
// of platform until the returned func runs: a device someone watches is in
// use. The other platform's device is not: unwatched, it may go to sleep.
func (s *Service) Watch(id domain.SessionID, platform ports.DevicePlatform) func() {
	s.mu.Lock()
	sl, _ := s.slotLocked(id, platform, false)
	if s.viewers == nil {
		s.viewers = map[slot]int{}
	}
	s.viewers[sl]++
	s.seeLocked(sl)
	s.mu.Unlock()
	done := false
	return func() {
		s.mu.Lock()
		defer s.mu.Unlock()
		if done {
			return
		}
		done = true
		s.viewers[sl]--
		if s.viewers[sl] <= 0 {
			delete(s.viewers, sl)
		}
		s.seeLocked(sl)
	}
}

// beginSuspendLocked marks the lease suspended and holds its device until
// finishSuspend shuts it down. It refuses (false) when the agent's command
// cannot be made to wake the device: shut down then, the agent's next command
// would run against a device that is off. Callers hold s.mu and save.
func (s *Service) beginSuspendLocked(sl slot, l Lease) (Lease, bool) {
	id := sl.session
	// Bound again, so the agent's command is one that starts a sleeping
	// device: a lease from before this daemon may hold an older command.
	control, err := s.cfg.Provider.AgentControl(l.Device, string(id))
	if err != nil {
		s.log.Warn("keep a device awake: its agent command could not be rebound", "session", id, "err", err)
		return l, false
	}
	// The marker is written here, under the lock with the lease it belongs to,
	// not later beside the shutdown, when the slot may hold another lease.
	if err := s.setAgentAsleep(sl, true); err != nil {
		return l, false
	}
	l.AgentControl = control
	l.Suspended = true
	s.leases[sl] = l
	s.bindSessionCommandLocked(id)
	s.holdReleaseLocked(deviceKey(l.Device))
	if s.suspending == nil {
		s.suspending = map[string]chan struct{}{}
	}
	if s.suspending[deviceKey(l.Device)] == nil {
		s.suspending[deviceKey(l.Device)] = make(chan struct{})
	}
	s.stopWatchLocked(sl)
	return l, true
}

// finishSuspend shuts down a device whose lease beginSuspendLocked marked,
// and says whether it is off. A failed shutdown takes the suspension back; a
// device started again outside AO meanwhile is left running, as its user's.
func (s *Service) finishSuspend(ctx context.Context, sl slot, l Lease) bool {
	id := sl.session
	key := deviceKey(l.Device)
	listed, found := s.listedDevice(ctx, l.Device)
	var err error
	rebooted, inUse := false, false
	if !found || listed.Booted {
		target := l.Device
		if found {
			target = listed
		}
		switch {
		case found && s.restartedOutside(key, listed):
			rebooted = true
		case s.usedOutside(ctx, target):
			// The agent builds and runs with its own tools too (xcodebuild,
			// simctl, adb against the device id), which do not mark it used.
			inUse = true
		default:
			err = s.cfg.Provider.Shutdown(ctx, target)
		}
	}
	s.mu.Lock()
	s.dropReleaseLocked(key)
	if done := s.suspending[key]; done != nil {
		close(done)
		delete(s.suspending, key)
	}
	cur, held := s.leases[sl]
	held = held && deviceKey(cur.Device) == key
	switch {
	case (err != nil || rebooted || inUse) && held && cur.Suspended:
		// Still running: awake again. The marker is this lease's, cleared
		// under the same lock that checked it still holds.
		cur.Suspended = false
		s.leases[sl] = cur
		_ = s.setAgentAsleep(sl, false)
		if rebooted {
			s.disownLocked(key)
		}
		if inUse {
			s.touchLocked(sl) // in use: its idle time starts over
		}
		s.saveLocked()
	case rebooted:
		s.disownLocked(key)
		delete(s.parked, key)
		s.saveLocked()
	case inUse:
		// Released while it was being put to sleep, and parked for that, but a
		// tool still uses it: it stays parked, its idle time starting over.
		if cur, parked := s.parked[key]; parked {
			cur.at = s.cfg.Now()
			s.parked[key] = cur
		}
	case err == nil && !held:
		// Released while it was being put to sleep, and parked for that
		// (endLeaseLocked): off now, so nothing is left to power off. A failed
		// shutdown leaves it parked for retireParked.
		if _, parked := s.parked[key]; parked {
			delete(s.parked, key)
			s.disownLocked(key)
			s.saveLocked()
		}
	}
	s.dropListLocked()
	s.mu.Unlock()
	switch {
	case rebooted:
		s.log.Info("leave a device restarted outside AO running", "session", id, "device", l.Device.ID)
		return false
	case inUse:
		s.log.Info("keep a device a tool outside AO is using awake", "session", id, "device", l.Device.ID)
		return false
	case err != nil:
		s.log.Warn("put an unused device to sleep", "session", id, "device", l.Device.ID, "err", err)
		return false
	}
	s.log.Info("put an unused device to sleep", "session", id, "device", l.Device.ID)
	return true
}

func (s *Service) setAgentAsleep(sl slot, asleep bool) error {
	agent, ok := s.cfg.Provider.(ports.DeviceAgentActivity)
	if !ok {
		return nil
	}
	if err := agent.SetAgentAsleep(string(sl.session), sl.platform, asleep); err != nil {
		s.log.Warn("mark the agent's device command", "session", sl.session, "platform", sl.platform, "asleep", asleep, "err", err)
		return err
	}
	return nil
}

// idleLeaseLocked reports whether the lease in sl is one to put to sleep: on
// a device AO booted, awake, unwatched, not busy, and unused for after.
// Callers hold s.mu.
func (s *Service) idleLeaseLocked(sl slot, l Lease, after time.Duration, now time.Time) bool {
	key := deviceKey(l.Device)
	if l.Suspended || !s.owned[key] || s.viewers[sl] > 0 || s.busyLocked(key) {
		return false
	}
	return now.Sub(s.lastActivityLocked(sl, l)) >= after
}

// anyIdleLocked reports whether any lease is one to put to sleep. Callers
// hold s.mu.
func (s *Service) anyIdleLocked(after time.Duration) bool {
	now := s.cfg.Now()
	for sl, l := range s.leases {
		if s.idleLeaseLocked(sl, l, after, now) {
			return true
		}
	}
	return false
}

// suspendIdle shuts down the leased devices nobody used for the idle timeout
// (shorter under memory pressure). Only devices this service booted: one the
// user started is theirs to stop.
func (s *Service) suspendIdle(ctx context.Context) {
	after := s.idleAfter(s.cfg.MemoryPressure())
	s.mu.Lock()
	if s.state != SetupReady {
		s.mu.Unlock()
		return
	}
	if !s.anyIdleLocked(after) {
		s.mu.Unlock()
		return
	}
	listGen := s.bootGen
	s.mu.Unlock()
	// Only AO's own boot is put to sleep: a device started again outside AO
	// since is its user's. Without a list to tell, nothing sleeps this round.
	devices, err := s.cfg.Provider.List(ctx)
	if err != nil {
		s.log.Debug("keep devices awake: list failed", "err", err)
		return
	}
	s.mu.Lock()
	if s.state != SetupReady {
		s.mu.Unlock()
		return
	}
	s.forgetRebootedLocked(devices, listGen)
	now := s.cfg.Now()
	var idle []Lease
	for sl, l := range s.leases {
		if !s.idleLeaseLocked(sl, l, after, now) {
			continue
		}
		if l, ok := s.beginSuspendLocked(sl, l); ok {
			idle = append(idle, l)
		}
	}
	if len(idle) > 0 {
		s.saveLocked()
	}
	s.mu.Unlock()
	for _, l := range idle {
		s.finishSuspend(ctx, slotOf(l), l)
	}
}
