package devices

import (
	"cmp"
	"context"
	"slices"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

// StorageKind is what an item on the Storage page is.
type StorageKind string

// The kinds of item.
const (
	StorageSimulator StorageKind = "simulator"
	StorageEmulator  StorageKind = "emulator"
	// StorageSession is the packages and builds in a session's folder.
	StorageSession StorageKind = "session"
	// StorageBuild is an app saved for a project's sessions.
	StorageBuild StorageKind = "build"
)

var storagePlatforms = map[StorageKind]ports.DevicePlatform{
	StorageSimulator: ports.DevicePlatformIOS,
	StorageEmulator:  ports.DevicePlatformAndroid,
}

// StorageState says whether an item can be deleted now.
type StorageState string

// The states of an item.
const (
	StorageFree StorageState = "free"
	// StorageInUse is held by a session, or used by a process.
	StorageInUse StorageState = "in_use"
	// StorageRunning is a device that is on without a session.
	StorageRunning StorageState = "running"
)

// StorageItem is one thing on this machine's disk its user can delete.
type StorageItem struct {
	Kind StorageKind
	ID   string
	Name string
	// Detail is a device's OS version, or the project of a session or build.
	Detail string
	// Bytes is -1 until measured.
	Bytes  int64
	UsedAt time.Time
	State  StorageState
	// Session holds the device or, with none holding it, is the one it was made
	// for.
	Session      domain.SessionID
	SessionTitle string
	// Ended is set for the files of a session that ended.
	Ended bool
	// DeletesAt is when Orchestrator will delete a device it made, once its
	// session ended.
	DeletesAt *time.Time
}

// Storage is what devices and sessions take on disk.
type Storage struct {
	FreeBytes  int64
	TotalBytes int64
	// Measuring is set while session folders are still being measured.
	Measuring bool
	Items     []StorageItem
	// Errors says why the items of a kind could not be read.
	Errors map[StorageKind]string
}

// Storage lists the simulators, emulators, session files and saved app builds,
// the biggest first. It works with device support off.
func (s *Service) Storage(ctx context.Context) Storage {
	out := Storage{Errors: map[StorageKind]string{}}
	free, total, err := s.cfg.DiskSpace(s.cfg.DataDir)
	if err != nil {
		s.log.Debug("read the free disk space", "err", err)
	}
	out.FreeBytes, out.TotalBytes = free, total
	files, measuring, err := s.sessionFiles(ctx)
	if err != nil {
		out.Errors[StorageSession] = err.Error()
	}
	out.Measuring = measuring
	for _, f := range files {
		state := StorageFree
		if f.InUse {
			state = StorageInUse
		}
		out.Items = append(out.Items, StorageItem{
			Kind: StorageSession, ID: string(f.Session), Name: f.Title, Detail: f.Project, Bytes: f.Bytes,
			UsedAt: f.LastActive, State: state, Session: f.Session, SessionTitle: f.Title, Ended: f.Ended,
		})
	}
	out.Items = append(out.Items, s.buildItems()...)
	if store, ok := s.cfg.Provider.(ports.DeviceStore); ok {
		stored, failed := store.StoredDevices(ctx)
		for kind, platform := range storagePlatforms {
			if why, bad := failed[platform]; bad {
				out.Errors[kind] = why
			}
		}
		out.Items = append(out.Items, s.storedItems(stored, s.sessionTitles(ctx))...)
	}
	slices.SortFunc(out.Items, func(a, b StorageItem) int {
		return cmp.Or(cmp.Compare(b.Bytes, a.Bytes), cmp.Compare(a.Kind, b.Kind), cmp.Compare(a.ID, b.ID))
	})
	return out
}

func (s *Service) sessionTitles(ctx context.Context) map[domain.SessionID]string {
	titles := map[domain.SessionID]string{}
	if s.cfg.Workspaces == nil {
		return titles
	}
	workspaces, err := s.cfg.Workspaces(ctx)
	if err != nil {
		return titles
	}
	for _, ws := range workspaces {
		titles[ws.Session] = ws.Title
	}
	return titles
}

func (s *Service) storedItems(stored []ports.StoredDevice, titles map[domain.SessionID]string) []StorageItem {
	s.mu.Lock()
	defer s.mu.Unlock()
	items := make([]StorageItem, 0, len(stored))
	for _, d := range stored {
		key := storedKey(d.Platform, d.ID)
		item := StorageItem{Kind: StorageSimulator, ID: d.ID, Name: d.Name, Detail: d.Version, Bytes: d.Bytes, UsedAt: d.UsedAt, State: StorageFree}
		if d.Platform == ports.DevicePlatformAndroid {
			item.Kind = StorageEmulator
		}
		if i := slices.IndexFunc(s.made, func(r madeRecord) bool { return r.DeletedAt == nil && r.key() == key }); i >= 0 {
			made := s.made[i]
			item.Session = made.Session
			// One its user renamed is theirs, and stays.
			if made.EndedAt != nil && made.Name == d.Name {
				at := *made.EndedAt
				if d.UsedAt.After(at) {
					at = d.UsedAt
				}
				at = at.Add(keepMadeFor)
				item.DeletesAt = &at
			}
		}
		owner, held := s.ownerOfLocked(key)
		switch {
		case held:
			item.State, item.Session, item.DeletesAt = StorageInUse, owner.session, nil
		case !s.idleLocked(key):
			item.State = StorageInUse
		case d.Booted:
			item.State = StorageRunning
		}
		if item.Session != "" {
			item.SessionTitle = cmp.Or(titles[item.Session], string(item.Session))
		}
		items = append(items, item)
	}
	return items
}

func storedKey(platform ports.DevicePlatform, id string) string {
	return deviceKey(ports.DeviceInfo{ID: id, Name: id, Platform: platform})
}

// DeleteStorage deletes one item its user picked, whoever made it. It checks
// again that nothing uses it, and one that is already gone counts as deleted.
func (s *Service) DeleteStorage(ctx context.Context, kind StorageKind, id string) error {
	switch kind {
	case StorageSession:
		return s.deleteSessionFiles(ctx, domain.SessionID(id))
	case StorageBuild:
		return s.deleteBuild(id)
	}
	platform, known := storagePlatforms[kind]
	store, ok := s.cfg.Provider.(ports.DeviceStore)
	if !known || !ok {
		return apierr.Invalid("STORAGE_KIND_INVALID", "kind must be simulator, emulator, session or build", nil)
	}
	s.makeMu.Lock()
	defer s.makeMu.Unlock()
	key := storedKey(platform, id)
	s.mu.Lock()
	if owner, held := s.ownerOfLocked(key); held {
		s.mu.Unlock()
		return apierr.Conflict(codeStorageInUse, "In use by session "+string(owner.session)+".", nil)
	}
	if !s.idleLocked(key) || s.suspending[key] != nil {
		s.mu.Unlock()
		return apierr.Conflict(codeStorageInUse, "This device is starting or stopping. Try again in a moment.", nil)
	}
	// An open that comes now is told the device is busy.
	s.holdReleaseLocked(key)
	s.mu.Unlock()
	defer func() {
		s.mu.Lock()
		s.dropReleaseLocked(key)
		s.mu.Unlock()
	}()
	if s.usedOutside(ctx, ports.DeviceInfo{ID: id, Name: id, Platform: platform}) {
		return apierr.Conflict(codeStorageInUse, "A build or another tool is using this device.", nil)
	}
	err := store.DeleteStored(ctx, platform, id)
	switch {
	case errors.Is(err, ports.ErrStoredDeviceRunning):
		return apierr.Conflict(codeStorageInUse, "This device is running. Turn it off first.", nil)
	case err != nil && !errors.Is(err, ports.ErrStoredDeviceGone):
		return apierr.Unavailable(codeStorageFailed, "This device could not be deleted: "+err.Error())
	}
	s.updateMade(func() bool {
		s.dropListLocked()
		// An open that listed it just before lists again.
		s.bootGen++
		return s.setMadeDeletedLocked(key)
	})
	return nil
}
