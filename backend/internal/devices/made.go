package devices

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

// Orchestrator makes devices for sessions that need their own, and deletes
// them some days after the session ended. It deletes only what this record
// says it made: Service.owned means "booted by this service" and holds the
// user's own simulators too.

// keepMadeFor is how long a made device outlives its session and its last use.
const keepMadeFor = 72 * time.Hour

// forgetDeletedAfter is how long the entry of a deleted device is kept to make
// the same model again.
const forgetDeletedAfter = 30 * 24 * time.Hour

// minFreeDiskPercent is how much of the disk must be free to make a device.
const minFreeDiskPercent = 2

const (
	codeNoFreeDevice = "NO_FREE_DEVICE"
	codeDeviceInUse  = "DEVICE_IN_USE"
	// codeDeviceGone is a held device its user deleted.
	codeDeviceGone = "DEVICE_GONE"
	codeDiskLow    = "DEVICE_DISK_LOW"
)

// madeRecord is one device made for a session. It stays after the device is
// deleted, so the session gets the same model again if it comes back.
type madeRecord struct {
	ports.MadeDevice
	Session  domain.SessionID `json:"sessionId"`
	MadeAt   time.Time        `json:"madeAt"`
	OpenedAt time.Time        `json:"openedAt"`
	// EndedAt is when the session was first seen ended; nil while it is open.
	EndedAt   *time.Time `json:"endedAt,omitempty"`
	DeletedAt *time.Time `json:"deletedAt,omitempty"`
}

func (r madeRecord) key() string {
	return deviceKey(ports.DeviceInfo{ID: r.ID, Name: r.ID, Platform: r.Platform})
}

type madeFile struct {
	Devices []madeRecord `json:"devices"`
}

// madePath is its own file: an older daemon rewrites leases.json without the
// fields it does not know.
func madePath(dataDir string) string { return filepath.Join(dataDir, "devices", "made.json") }

// loadMade reads the record. One that cannot be read counts as empty, so its
// devices are nobody's to delete, and is set aside rather than written over.
func loadMade(dataDir string, now time.Time, log *slog.Logger) []madeRecord {
	path := madePath(dataDir)
	raw, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	var file madeFile
	if err == nil {
		err = json.Unmarshal(raw, &file)
	}
	if err != nil {
		aside := path + ".damaged-" + strconv.FormatInt(now.Unix(), 10)
		log.Warn("the record of devices made is unreadable", "err", err, "kept_as", aside)
		if err := os.Rename(path, aside); err != nil {
			log.Warn("set the record of devices made aside", "err", err)
		}
		return nil
	}
	return slices.DeleteFunc(file.Devices, func(r madeRecord) bool { return r.ID == "" || r.Session == "" || r.Platform == "" })
}

// saveMadeLocked writes the record. Callers hold s.mu.
func (s *Service) saveMadeLocked() error {
	return writeFileAtomic(madePath(s.cfg.DataDir), madeFile{Devices: s.made})
}

// updateMade changes the entries of made devices and saves them when change
// says it did. A failed save is only logged: memory is right for this daemon's
// life, and a stale file keeps a device longer, never shorter.
func (s *Service) updateMade(change func() bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !change() {
		return
	}
	if err := s.saveMadeLocked(); err != nil {
		s.log.Warn("save the record of devices made", "err", err)
	}
}

// setMadeDeletedLocked records that a made device is gone. Callers hold s.mu
// and save.
func (s *Service) setMadeDeletedLocked(key string) bool {
	for i := range s.made {
		if s.made[i].key() == key && s.made[i].DeletedAt == nil {
			at := s.cfg.Now().UTC()
			s.made[i].DeletedAt = &at
			s.forgetDevServersLocked(key, func(devServer) bool { return true })
			return true
		}
	}
	return false
}

// madeForLocked returns the session's entry for a device that is (or, with
// deleted, was) there, of that platform and, if named, model: the one opened
// last. Callers hold s.mu.
func (s *Service) madeForLocked(id domain.SessionID, platform ports.DevicePlatform, model string, deleted bool, skip map[string]bool) (madeRecord, bool) {
	var found madeRecord
	ok := false
	for _, r := range s.made {
		if r.Session != id || r.Platform != platform || (r.DeletedAt != nil) != deleted || skip[r.key()] ||
			(model != "" && !strings.EqualFold(r.Model, model) && !strings.EqualFold(r.ModelID, model)) {
			continue
		}
		if !ok || r.OpenedAt.After(found.OpenedAt) {
			found, ok = r, true
		}
	}
	return found, ok
}

// keptLocked holds the devices made for other sessions than id, which a pick
// without a named device leaves for them. Callers hold s.mu.
func (s *Service) keptLocked(id domain.SessionID) map[string]bool {
	kept := map[string]bool{}
	for _, r := range s.made {
		if r.Session != id && r.DeletedAt == nil {
			kept[r.key()] = true
		}
	}
	return kept
}

// Open leases a device to a session, booting it when needed. A session holds
// one device per platform: opening the other platform adds a lease, and
// reopening returns the existing lease of that platform unless the request
// names a different device. With no platform named, it reopens the session's
// only device; with two it asks which.
//
// A session with no device gets the one made for it earlier, else a free one,
// else a new one. With Own or Model set it never gets a free one.
func (s *Service) Open(ctx context.Context, id domain.SessionID, req OpenRequest) (Lease, error) {
	lease, err := s.openAny(ctx, id, req)
	if lease.SessionID != "" {
		key := deviceKey(lease.Device)
		s.updateMade(func() bool {
			for i := range s.made {
				if s.made[i].Session == id && s.made[i].key() == key {
					s.made[i].OpenedAt = s.cfg.Now().UTC()
					return true
				}
			}
			return false
		})
	}
	return lease, err
}

func (s *Service) openAny(ctx context.Context, id domain.SessionID, req OpenRequest) (Lease, error) {
	own := req.Own || req.Model != ""
	if req.DeviceID != "" {
		if own {
			return Lease{}, apierr.Invalid("DEVICE_OPEN_INVALID", "Name a device, or ask for one of the session's own, not both.", nil)
		}
		return s.open(ctx, id, req, nil)
	}
	maker, ok := s.cfg.Provider.(ports.DeviceMaker)
	if !ok {
		if own {
			return Lease{}, apierr.Conflict("DEVICE_MAKE_UNSUPPORTED", "Orchestrator cannot make devices here.", nil)
		}
		return s.open(ctx, id, req, nil)
	}
	if err := s.awaitReady(ctx); err != nil {
		return Lease{}, err
	}
	// The session is open again, whatever the last check saw.
	s.updateMade(func() bool { return s.setSessionEndLocked(id, false) })

	var note string
	if !own {
		s.mu.Lock()
		held := s.leasesOfLocked(id)
		holds := slices.ContainsFunc(held, func(l Lease) bool { return req.Platform == "" || l.Device.Platform == req.Platform })
		made := slices.ContainsFunc(s.made, func(r madeRecord) bool { return r.Session == id })
		s.mu.Unlock()
		if holds || !made {
			lease, err := s.open(ctx, id, req, nil)
			if code := errorCode(err); code != codeNoFreeDevice && code != codeDeviceGone {
				return lease, err
			}
		}
	}
	platform, local, err := s.openPlatform(ctx, id, req)
	if err != nil {
		return Lease{}, err
	}
	if !local.Available {
		if own {
			return Lease{}, apierr.Conflict("DEVICE_MAKE_UNSUPPORTED", "Orchestrator cannot make an "+platformLabel(platform)+" device here. "+local.Reason, nil)
		}
		return s.open(ctx, id, OpenRequest{Platform: platform}, nil)
	}
	skip := map[string]bool{}
	for {
		got, err := s.ownDevice(ctx, maker, id, platform, req.Model, own, skip)
		if err != nil {
			if own {
				return Lease{}, err
			}
			if got.before != "" {
				note = "This session's earlier " + got.before + " was deleted, and another could not be made, so this is a different device. Install the app again"
			}
			break
		}
		if got.device.ID == "" {
			break
		}
		lease, err := s.open(ctx, id, OpenRequest{Platform: platform, DeviceID: got.device.ID}, nil)
		heldByOther := s.heldByOther(got.device.key(), id)
		if errorCode(err) == codeDeviceInUse && !heldByOther && s.awaitFree(ctx, got.device.key()) {
			continue
		}
		if errorCode(err) == codeDeviceInUse && heldByOther {
			note = "This session's " + got.device.Model + " is in use by another session, so this is a different device"
			skip[got.device.key()] = true
			if own {
				continue
			}
			break
		}
		switch {
		case lease.SessionID == "":
		case got.before != "":
			lease.Reason = "This session's earlier " + got.before + " was deleted, so this is a new one. Install the app again"
		case note != "":
			lease.Reason = note
		default:
			lease.Reason = "Made for this session"
		}
		return lease, err
	}
	lease, err := s.open(ctx, id, OpenRequest{Platform: platform}, nil)
	if errorCode(err) != codeNoFreeDevice {
		if note != "" && lease.SessionID != "" {
			lease.Reason = note
		}
		return lease, err
	}
	got, makeErr := s.ownDevice(ctx, maker, id, platform, "", true, skip)
	if makeErr != nil {
		var none, why *apierr.Error
		errors.As(err, &none)
		errors.As(makeErr, &why)
		message := "No free " + platformLabel(platform) + " device, and Orchestrator could not make one: " + why.Message
		if phone, _ := none.Details["connectedPhone"].(string); phone != "" {
			message += " " + phone
		}
		code := codeNoFreeDevice
		if why.Code == codeDiskLow || why.Code == ports.DeviceRuntimeMissing {
			code = why.Code
		}
		return Lease{}, apierr.Conflict(code, message, nil)
	}
	lease, err = s.open(ctx, id, OpenRequest{Platform: platform, DeviceID: got.device.ID}, nil)
	if note == "" {
		note = "No device was free, so Orchestrator made this one for the session"
	}
	if lease.SessionID != "" {
		lease.Reason = note
	}
	return lease, err
}

// openPlatform is the platform an open without a named device means, and
// whether this machine can run its simulators or emulators.
func (s *Service) openPlatform(ctx context.Context, id domain.SessionID, req OpenRequest) (ports.DevicePlatform, ports.DevicePlatformAvailability, error) {
	in := ResolveInput{Requested: req.Platform, Local: s.cfg.Provider.Platforms(ctx)}
	if in.Requested == "" && req.Model != "" {
		in.Requested = ports.DeviceModelPlatform(req.Model)
	}
	if in.Requested == "" {
		s.mu.Lock()
		held := s.leasesOfLocked(id)
		s.mu.Unlock()
		if len(held) > 1 {
			return "", ports.DevicePlatformAvailability{}, errPlatformRequired(held)
		}
		if len(held) == 1 {
			in.Requested = held[0].Device.Platform
		} else if s.cfg.Sessions != nil {
			if info, err := s.cfg.Sessions(ctx, id); err == nil {
				in.ProjectPlatforms = DetectPlatforms(info.WorkspacePath)
			}
		}
	}
	platform := pickPlatform(in)
	return platform, availability(in.Local, platform), nil
}

func (s *Service) heldByOther(key string, id domain.SessionID) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	owner, held := s.ownerOfLocked(key)
	if !held {
		var r reservation
		if r, held = s.reserved[key]; held {
			owner = r.slot
		}
	}
	return held && owner.session != id
}

// awaitFree waits for a device that is starting or switching off, as a
// session's own is when the session comes back right after it ended, and
// reports whether that finished.
func (s *Service) awaitFree(ctx context.Context, key string) bool {
	ctx, cancel := context.WithTimeout(ctx, time.Minute)
	defer cancel()
	for {
		s.mu.Lock()
		busy := s.releasing[key] > 0 || s.booting[key]
		s.mu.Unlock()
		if !busy {
			return true
		}
		select {
		case <-ctx.Done():
			return false
		case <-time.After(100 * time.Millisecond):
		}
	}
}

// ownedDevice is what ownDevice found or made; before is the model of a
// deleted device it stands in for.
type ownedDevice struct {
	device madeRecord
	before string
}

// ownDevice finds the device made for the session, leaving out those whose
// keys are in skip. With none there it makes one when the session had one that
// was deleted, or when create is set; otherwise the answer is empty. One at a
// time, and never beside a delete: two opens must not make two devices.
func (s *Service) ownDevice(ctx context.Context, maker ports.DeviceMaker, id domain.SessionID, platform ports.DevicePlatform, model string, create bool, skip map[string]bool) (ownedDevice, error) {
	s.makeMu.Lock()
	defer s.makeMu.Unlock()
	// Once begun, a device is made and recorded even if the caller is gone.
	ctx = context.WithoutCancel(ctx)
	for {
		s.mu.Lock()
		r, ok := s.madeForLocked(id, platform, model, false, skip)
		s.mu.Unlock()
		if !ok {
			break
		}
		state, err := maker.InspectMade(ctx, r.MadeDevice)
		if err != nil || (state.Present && state.Ours) {
			return ownedDevice{device: r}, nil // the open says what is wrong, if anything
		}
		s.updateMade(func() bool {
			if !state.Present {
				return s.setMadeDeletedLocked(r.key())
			}
			s.forgetMadeLocked(r.key())
			return true
		})
	}
	var out ownedDevice
	s.mu.Lock()
	deleted, had := s.madeForLocked(id, platform, model, true, skip)
	s.mu.Unlock()
	if had {
		out.before = deleted.Model
	} else if !create {
		return out, nil
	}
	want := model
	if want == "" {
		want = deleted.Model
	}
	spec, err := maker.ResolveModel(ctx, platform, want)
	if err != nil && create && model == "" && had {
		spec, err = maker.ResolveModel(ctx, platform, "")
	}
	if err != nil {
		return out, makeFailed(err)
	}
	if err := s.checkDisk(maker.DeviceStorageDir(platform)); err != nil {
		return out, err
	}
	made, err := maker.MakeDevice(ctx, spec, string(id))
	if err != nil {
		return out, makeFailed(err)
	}
	now := s.cfg.Now().UTC()
	out.device = madeRecord{MadeDevice: made, Session: id, MadeAt: now, OpenedAt: now}
	s.mu.Lock()
	before := s.made
	s.made = append(slices.DeleteFunc(slices.Clone(before), func(r madeRecord) bool {
		return r.Session == id && r.Platform == platform && r.DeletedAt != nil
	}), out.device)
	if err = s.saveMadeLocked(); err != nil {
		s.made = before
	}
	s.dropListLocked()
	s.mu.Unlock()
	if err != nil {
		if undo := maker.DeleteMade(ctx, made); undo != nil {
			s.log.Warn("remove a device that could not be recorded", "device", made.ID, "err", undo)
		}
		return ownedDevice{before: out.before}, makeFailed(err)
	}
	s.log.Info("made a device for a session", "session", id, "device", made.ID, "model", made.Model)
	return out, nil
}

func makeFailed(err error) error {
	var known *ports.DeviceMakeError
	if errors.As(err, &known) {
		return apierr.Conflict(known.Code, known.Message, nil)
	}
	return apierr.Unavailable("DEVICE_MAKE_FAILED", "The device could not be made: "+err.Error())
}

func errorCode(err error) string {
	var e *apierr.Error
	if errors.As(err, &e) {
		return e.Code
	}
	return ""
}

// checkDisk refuses to make a device on a disk that is nearly full. The limit
// is a share of the disk, so it suits a small one and a big one.
func (s *Service) checkDisk(path string) error {
	free, total, err := s.cfg.DiskSpace(path)
	if err != nil || total <= 0 {
		s.log.Debug("make a device without knowing the free disk space", "err", err)
		return nil
	}
	need := total / 100 * minFreeDiskPercent
	if free >= need {
		return nil
	}
	gb := func(bytes int64) string { return fmt.Sprintf("%.1f GB", float64(bytes)/1e9) }
	return apierr.Conflict(codeDiskLow, "Making a device needs "+gb(need)+" of free disk space on this machine, and "+gb(free)+" is free. Free up some space and try again.", nil)
}

// diskSpace reads the disk path is on, or will be once it exists.
func diskSpace(path string) (free, total int64, err error) {
	if path == "" {
		return 0, 0, errors.New("no folder to read the disk of")
	}
	for {
		free, total, err = volumeSpace(path)
		if parent := filepath.Dir(path); errors.Is(err, os.ErrNotExist) && parent != path {
			path = parent
			continue
		}
		return free, total, err
	}
}

// setSessionEndLocked starts the countdown of the session's devices, or clears
// it, and reports whether anything changed. Callers hold s.mu.
func (s *Service) setSessionEndLocked(id domain.SessionID, ended bool) bool {
	changed := false
	for i := range s.made {
		if s.made[i].Session != id || (s.made[i].EndedAt != nil) == ended {
			continue
		}
		s.made[i].EndedAt = nil
		if ended {
			at := s.cfg.Now().UTC()
			s.made[i].EndedAt = &at
		}
		changed = true
	}
	return changed
}

// madeForSessions names the session each of these devices was made for, by
// device id.
func (s *Service) madeForSessions(devices []ports.DeviceInfo) map[string]domain.SessionID {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := map[string]domain.SessionID{}
	for _, r := range s.made {
		for _, d := range devices {
			if r.DeletedAt == nil && deviceKey(d) == r.key() {
				out[d.ID] = r.Session
			}
		}
	}
	return out
}

// noteMadeSessions starts the countdown of devices whose session ended and
// clears it for a session that came back. A lookup that fails changes nothing.
// A deleted device's entry goes once its session can no longer come back, or
// after forgetDeletedAfter.
func (s *Service) noteMadeSessions(ctx context.Context) {
	if s.cfg.Sessions == nil {
		return
	}
	s.updateMade(func() bool {
		before := len(s.made)
		s.made = slices.DeleteFunc(s.made, func(r madeRecord) bool {
			return r.DeletedAt != nil && s.cfg.Now().Sub(*r.DeletedAt) >= forgetDeletedAfter
		})
		return len(s.made) != before
	})
	s.mu.Lock()
	var sessions []domain.SessionID
	for _, r := range s.made {
		if !slices.Contains(sessions, r.Session) {
			sessions = append(sessions, r.Session)
		}
	}
	s.mu.Unlock()
	for _, id := range sessions {
		info, err := s.cfg.Sessions(ctx, id)
		ended := sessionGone(info, err)
		if err != nil && !ended {
			s.log.Debug("leave the countdown of a session's devices: lookup failed", "session", id, "err", err)
			continue
		}
		s.updateMade(func() bool {
			changed := s.setSessionEndLocked(id, ended)
			before := len(s.made)
			if err != nil {
				s.made = slices.DeleteFunc(s.made, func(r madeRecord) bool { return r.Session == id && r.DeletedAt != nil })
			}
			return changed || len(s.made) != before
		})
	}
}

// sweepMade deletes the devices made for sessions that ended, keepMadeFor
// after both that end and the device's last use, and returns how many. It runs
// with device support off too, or turning it off would leave them for good.
func (s *Service) sweepMade(ctx context.Context) int {
	maker, ok := s.cfg.Provider.(ports.DeviceMaker)
	if !ok || s.cfg.Sessions == nil {
		return 0
	}
	s.mu.Lock()
	records := slices.Clone(s.made)
	s.mu.Unlock()
	swept := 0
	for _, r := range records {
		if ctx.Err() != nil {
			break
		}
		if r.DeletedAt == nil && s.deleteMadeIfDue(ctx, maker, r.key()) {
			swept++
		}
	}
	return swept
}

// deleteMadeIfDue deletes the made device under key when nothing speaks
// against it. Whatever cannot be told keeps the device.
func (s *Service) deleteMadeIfDue(ctx context.Context, maker ports.DeviceMaker, key string) bool {
	s.makeMu.Lock()
	defer s.makeMu.Unlock()
	s.mu.Lock()
	i := slices.IndexFunc(s.made, func(r madeRecord) bool { return r.key() == key && r.DeletedAt == nil })
	if i < 0 || s.made[i].EndedAt == nil || s.cfg.Now().Sub(*s.made[i].EndedAt) < keepMadeFor ||
		!s.idleLocked(key) || s.suspending[key] != nil {
		s.mu.Unlock()
		return false
	}
	r := s.made[i]
	s.holdReleaseLocked(key)
	s.mu.Unlock()
	defer func() {
		s.mu.Lock()
		s.dropReleaseLocked(key)
		s.mu.Unlock()
	}()
	state, err := maker.InspectMade(ctx, r.MadeDevice)
	if err != nil {
		s.log.Debug("keep a device made for an ended session: could not check it", "device", r.ID, "err", err)
		return false
	}
	if !state.Present {
		s.updateMade(func() bool { return s.setMadeDeletedLocked(key) })
		return false
	}
	if !state.Ours {
		s.log.Info("leave a device to its user, who changed it", "device", r.ID)
		s.updateMade(func() bool { s.forgetMadeLocked(key); return true })
		return false
	}
	device := ports.DeviceInfo{ID: r.ID, Name: r.Name, Platform: r.Platform}
	if state.Booted || s.cfg.Now().Sub(state.UsedAt) < keepMadeFor || s.usedOutside(ctx, device) {
		return false
	}
	// Last, as the checks above take a moment and the session may be back.
	if info, err := s.cfg.Sessions(ctx, r.Session); !sessionGone(info, err) {
		return false
	}
	if err := maker.DeleteMade(ctx, r.MadeDevice); err != nil {
		s.log.Warn("delete a device made for an ended session", "session", r.Session, "device", r.ID, "err", err)
		return false
	}
	s.updateMade(func() bool {
		s.dropListLocked()
		return s.setMadeDeletedLocked(key)
	})
	s.log.Info("deleted a device made for an ended session", "session", r.Session, "device", r.ID, "model", r.Model)
	return true
}

// forgetMadeLocked drops the entry of a device that is its user's now. Callers
// hold s.mu and save.
func (s *Service) forgetMadeLocked(key string) {
	s.made = slices.DeleteFunc(s.made, func(r madeRecord) bool { return r.key() == key && r.DeletedAt == nil })
}
