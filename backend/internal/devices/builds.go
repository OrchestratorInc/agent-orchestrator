package devices

import (
	"archive/zip"
	"context"
	"encoding/json"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

// A debug app loads its JavaScript from a dev server, so sessions of one
// project whose native code is the same can all run one build of it. Installing
// a build saves a copy, and an install that names none looks for a saved one.
// Expo's fingerprint of the native code says whether two folders match.

const (
	codeNoSavedBuild = "NO_SAVED_BUILD"
	// savedBuildsPercent is the share of the disk saved builds may fill.
	savedBuildsPercent = 2
	unusedBuildsAfter  = 14 * 24 * time.Hour
	// savingLeftAfter is how old a half-written copy must be to count as left
	// by a crash.
	savingLeftAfter = time.Hour
	savingPrefix    = ".saving-"
	savedBuildFile  = "build.json"
	// deletedBuildFile is what savedBuildFile is called once deleting it began.
	deletedBuildFile = "deleting.json"
)

var (
	fingerprintPattern = regexp.MustCompile(`^[0-9a-f]{16,128}$`)
	toolchainPattern   = regexp.MustCompile(`^[0-9A-Za-z.]{0,32}$`)
)

// InstallRequest is an app to install. With no Path it is the build saved for
// the native code Fingerprint names.
type InstallRequest struct {
	Path        string
	Fingerprint string
	// Toolchain is the Xcode build that makes the session's iOS apps.
	Toolchain string
	// Private keeps the build from being saved for other sessions.
	Private bool
}

// namesNativeCode reports whether the request says which native code the app
// has: its fingerprint and, for iOS, the Xcode that builds it.
func (r InstallRequest) namesNativeCode(platform ports.DevicePlatform) bool {
	return fingerprintPattern.MatchString(r.Fingerprint) && toolchainPattern.MatchString(r.Toolchain) &&
		(platform != ports.DevicePlatformIOS || r.Toolchain != "")
}

// Installed is what an install did.
type Installed struct {
	Lease Lease
	// Reused is a saved build, saved at SavedAt.
	Reused  bool
	SavedAt time.Time
	// Shared is a build saved for other sessions; NotShared is why one that
	// could have been was not.
	Shared    bool
	NotShared string
}

// buildLookup is the native code a session looked for a saved build of, and
// when it first did: a build made since, from the same native code, is safe to
// share.
type buildLookup struct {
	fingerprint, toolchain string
	at                     time.Time
}

type buildKey struct {
	Project     domain.ProjectID     `json:"project"`
	Platform    ports.DevicePlatform `json:"platform"`
	Fingerprint string               `json:"fingerprint"`
	Toolchain   string               `json:"toolchain,omitempty"`
}

type savedBuild struct {
	buildKey
	// ABIs are the processors an Android app has native code for; empty is any.
	ABIs    []string  `json:"abis,omitempty"`
	File    string    `json:"file"`
	Bytes   int64     `json:"bytes"`
	SavedAt time.Time `json:"savedAt"`
	UsedAt  time.Time `json:"usedAt"`
	dir     string
}

func (b savedBuild) replaces(old savedBuild) bool {
	return b.dir != old.dir && b.buildKey == old.buildKey && slices.Equal(b.ABIs, old.ABIs) && b.SavedAt.After(old.SavedAt)
}

func (b savedBuild) runsOn(abis []string) bool {
	return len(b.ABIs) == 0 || slices.ContainsFunc(b.ABIs, func(abi string) bool { return slices.Contains(abis, abi) })
}

func (s *Service) buildsDir() string { return filepath.Join(s.cfg.DataDir, "devices", "builds") }

func (s *Service) installSaved(ctx context.Context, l Lease, req InstallRequest) (Installed, error) {
	if !req.namesNativeCode(l.Device.Platform) {
		return Installed{}, apierr.Invalid("FINGERPRINT_INVALID", "Finding a saved build needs the fingerprint of the app's native code. Name a .app or .apk to install instead.", nil)
	}
	s.noteLookup(slotOf(l), req)
	var abis []string
	if lister, ok := s.cfg.Provider.(ports.DeviceABILister); ok && l.Device.Platform == ports.DevicePlatformAndroid {
		var err error
		if abis, err = lister.ABIs(ctx, l.Device); err != nil {
			return Installed{}, apierr.Unavailable("DEVICE_INSTALL_FAILED", err.Error())
		}
	}
	project, _ := s.buildOwner(ctx, l.SessionID)
	build, done, ok := s.takeBuild(buildKey{Project: project, Platform: l.Device.Platform, Fingerprint: req.Fingerprint, Toolchain: req.Toolchain}, abis)
	if !ok {
		return Installed{}, apierr.NotFound(codeNoSavedBuild, "No saved build matches this native code. Build a debug app, then run `ao device install <path>`. Other sessions can then use it.")
	}
	defer done()
	if err := s.cfg.Provider.Install(ctx, l.Device, filepath.Join(build.dir, build.File)); err != nil {
		return Installed{}, apierr.Unavailable("DEVICE_INSTALL_FAILED", "The saved build did not install: "+err.Error()+". Build a debug app and run `ao device install <path>` to replace it.")
	}
	return Installed{Lease: l, Reused: true, SavedAt: build.SavedAt}, nil
}

// noteLookup remembers what the session looked for. Looking again for the same
// native code keeps the first time, so a build made in between still counts.
func (s *Service) noteLookup(sl slot, req InstallRequest) {
	now := s.cfg.Now()
	s.mu.Lock()
	defer s.mu.Unlock()
	for other, seen := range s.lookups {
		if now.Sub(seen.at) > unusedBuildsAfter {
			delete(s.lookups, other)
		}
	}
	if seen, ok := s.lookups[sl]; ok && seen.fingerprint == req.Fingerprint && seen.toolchain == req.Toolchain {
		return
	}
	if s.lookups == nil {
		s.lookups = map[slot]buildLookup{}
	}
	s.lookups[sl] = buildLookup{fingerprint: req.Fingerprint, toolchain: req.Toolchain, at: now}
}

// dropLookup forgets what the session looked for, so a build refused now is not
// saved by installing it again. A newer lookup stays.
func (s *Service) dropLookup(sl slot, seen buildLookup) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.lookups[sl] == seen {
		delete(s.lookups, sl)
	}
}

// buildOwner is the project a session's builds belong to, and its folder.
func (s *Service) buildOwner(ctx context.Context, id domain.SessionID) (domain.ProjectID, string) {
	if s.cfg.Sessions == nil {
		return "", ""
	}
	info, err := s.cfg.Sessions(ctx, id)
	if err != nil {
		return "", ""
	}
	return info.ProjectID, info.WorkspacePath
}

// shareBuild saves an installed build for the project's other sessions. It
// returns why not when it could not.
func (s *Service) shareBuild(ctx context.Context, l Lease, req InstallRequest) (shared bool, why string) {
	s.mu.Lock()
	seen, looked := s.lookups[slotOf(l)]
	s.mu.Unlock()
	if req.Private || !req.namesNativeCode(l.Device.Platform) {
		s.dropLookup(slotOf(l), seen)
		return false, ""
	}
	project, workspace := s.buildOwner(ctx, l.SessionID)
	if project == "" {
		return false, ""
	}
	app, ours := s.builtIn(ctx, workspace, req.Path)
	switch {
	case !looked:
		return false, "run `ao device install` without a path before building, so Orchestrator can tell the native code did not change meanwhile"
	case seen.fingerprint != req.Fingerprint || seen.toolchain != req.Toolchain:
		s.dropLookup(slotOf(l), seen)
		return false, "the native code or Xcode changed since `ao device install` last looked for a saved build"
	case !ours:
		return false, "it was not built from this session's folder"
	// Cut short, the walk would report an old app as just written.
	case !writtenSince(context.WithoutCancel(ctx), app, seen.at):
		return false, "it was built before `ao device install` first looked for a saved build"
	}
	abis, why := inspectBuild(l.Device.Platform, app)
	if why != "" {
		return false, why
	}
	build := savedBuild{
		buildKey: buildKey{Project: project, Platform: l.Device.Platform, Fingerprint: req.Fingerprint, Toolchain: req.Toolchain},
		ABIs:     abis,
		File:     filepath.Base(app),
	}
	if why, err := s.saveBuild(build, app); err != nil {
		s.log.Warn("save an app build", "session", l.SessionID, "err", err)
		return false, "copying it failed: " + err.Error()
	} else if why != "" {
		return false, why
	}
	return true, ""
}

// builtIn returns where an app really is when it was built from the worktree:
// inside it, or in the DerivedData folder Xcode keeps for it. A link in the
// worktree to an app elsewhere does not count.
func (s *Service) builtIn(ctx context.Context, worktree, app string) (string, bool) {
	resolved, err := filepath.EvalSymlinks(app)
	if worktree == "" || err != nil {
		return "", false
	}
	worktrees := identities(worktree)
	for _, root := range worktrees {
		if rel, ok := relInside(root, resolved); ok {
			return filepath.Join(root, rel), true
		}
	}
	derived := s.derivedDataDir()
	if derived == "" {
		return "", false
	}
	for _, root := range identities(derived) {
		rel, ok := relInside(root, resolved)
		if !ok {
			continue
		}
		folder, _, _ := strings.Cut(filepath.ToSlash(rel), "/")
		from, err := readWorkspacePath(ctx, filepath.Join(root, folder, "info.plist"))
		if err != nil || !filepath.IsAbs(from) || !insideAny(worktrees, identities(from)) {
			return "", false
		}
		return filepath.Join(root, rel), true
	}
	return "", false
}

func relInside(root, target string) (string, bool) {
	rel, err := filepath.Rel(root, target)
	if err != nil || rel == "." || !filepath.IsLocal(rel) {
		return "", false
	}
	return rel, true
}

// inspectBuild reads an app's processors (Android) and says why it cannot be
// shared: a build with its JavaScript inside would show old code, and a test
// runner is not the app.
func inspectBuild(platform ports.DevicePlatform, app string) (abis []string, why string) {
	const ownCode = "it carries its own JavaScript, so it is not a debug build"
	const testApp = "it is a test app"
	name := filepath.Base(app)
	if platform == ports.DevicePlatformIOS {
		if strings.HasSuffix(name, "-Runner.app") {
			return nil, testApp
		}
		entries, err := os.ReadDir(app)
		if err != nil {
			return nil, "it could not be read: " + err.Error()
		}
		if slices.ContainsFunc(entries, func(e os.DirEntry) bool { return filepath.Ext(e.Name()) == ".jsbundle" }) {
			return nil, ownCode
		}
		return nil, ""
	}
	if strings.Contains(name, "androidTest") {
		return nil, testApp
	}
	apk, err := zip.OpenReader(app)
	if err != nil {
		return nil, "it could not be read: " + err.Error()
	}
	defer func() { _ = apk.Close() }()
	for _, entry := range apk.File {
		if ok, _ := path.Match("assets/*.bundle", entry.Name); ok {
			return nil, ownCode
		}
		if parts := strings.Split(entry.Name, "/"); len(parts) == 3 && parts[0] == "lib" && parts[1] != "" && !slices.Contains(abis, parts[1]) {
			abis = append(abis, parts[1])
		}
	}
	slices.Sort(abis)
	return abis, ""
}

// saveBuild copies an app beside the saved ones and puts it in place in one
// step, so another session never finds half of it.
func (s *Service) saveBuild(build savedBuild, app string) (why string, err error) {
	root := s.buildsDir()
	limit, err := s.buildsLimit()
	if err != nil {
		return "", err
	}
	if limit.free < limit.bytes {
		return "the disk is nearly full", nil
	}
	if build.Bytes = dirSize(app); build.Bytes > limit.bytes {
		return "it is larger than all saved builds may be together", nil
	}
	if err := os.MkdirAll(root, 0o700); err != nil {
		return "", err
	}
	saving, err := os.MkdirTemp(root, savingPrefix)
	if err != nil {
		return "", err
	}
	defer func() { _ = os.RemoveAll(saving) }()
	if err := s.copyApp(app, filepath.Join(saving, build.File)); err != nil {
		return "", err
	}
	build.SavedAt = s.cfg.Now().UTC()
	build.UsedAt = build.SavedAt
	if err := writeFileAtomic(filepath.Join(saving, savedBuildFile), build); err != nil {
		return "", err
	}
	s.buildsMu.Lock()
	defer s.buildsMu.Unlock()
	build.dir = filepath.Join(root, strings.TrimPrefix(filepath.Base(saving), savingPrefix))
	if err := os.Rename(saving, build.dir); err != nil {
		return "", err
	}
	s.trimBuildsLocked(limit.bytes, build.dir, nil)
	return "", nil
}

// copyApp clones an app where the disk can, which takes no room while the
// build it came from exists, and copies it elsewhere.
func (s *Service) copyApp(from, to string) error {
	if s.cfg.CloneTree != nil {
		if err := s.cfg.CloneTree(from, to); err == nil {
			return nil
		}
		if err := os.RemoveAll(to); err != nil {
			return err
		}
	}
	if info, err := os.Stat(from); err != nil {
		return err
	} else if info.IsDir() {
		return os.CopyFS(to, os.DirFS(from))
	}
	in, err := os.Open(from) //nolint:gosec // an app the session just installed
	if err != nil {
		return err
	}
	defer func() { _ = in.Close() }()
	out, err := os.OpenFile(to, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600) //nolint:gosec // inside AO's own builds folder
	if err != nil {
		return err
	}
	_, err = io.Copy(out, in)
	return errors.Join(err, out.Close())
}

type buildsLimit struct{ bytes, free int64 }

func (s *Service) buildsLimit() (buildsLimit, error) {
	free, total, err := s.cfg.DiskSpace(s.buildsDir())
	if err != nil {
		return buildsLimit{}, errors.Errorf("read the disk's size: %w", err)
	}
	return buildsLimit{bytes: total / 100 * savedBuildsPercent, free: free}, nil
}

// takeBuild finds the newest saved build of key that runs on the device, and
// keeps it from being deleted until done is called.
func (s *Service) takeBuild(key buildKey, abis []string) (found savedBuild, done func(), ok bool) {
	if key.Project == "" {
		return savedBuild{}, nil, false
	}
	s.buildsMu.Lock()
	defer s.buildsMu.Unlock()
	for _, build := range s.savedBuildsLocked() {
		if build.buildKey == key && build.runsOn(abis) && (!ok || build.SavedAt.After(found.SavedAt)) {
			found, ok = build, true
		}
	}
	if !ok {
		return savedBuild{}, nil, false
	}
	found.UsedAt = s.cfg.Now().UTC()
	if err := writeFileAtomic(filepath.Join(found.dir, savedBuildFile), found); err != nil {
		s.log.Warn("note that a saved app build was used", "err", err)
	}
	if s.buildsInUse == nil {
		s.buildsInUse = map[string]int{}
	}
	s.buildsInUse[found.dir]++
	return found, func() {
		s.buildsMu.Lock()
		defer s.buildsMu.Unlock()
		s.buildsInUse[found.dir]--
		if s.buildsInUse[found.dir] <= 0 {
			delete(s.buildsInUse, found.dir)
		}
	}, true
}

// savedBuildsLocked reads every complete saved build. A half deleted one has the
// size of what is left and no fingerprint, so no session finds it. Callers hold
// s.buildsMu.
func (s *Service) savedBuildsLocked() []savedBuild {
	entries, _ := os.ReadDir(s.buildsDir())
	var builds []savedBuild
	for _, entry := range entries {
		if !entry.IsDir() || strings.HasPrefix(entry.Name(), savingPrefix) {
			continue
		}
		dir := filepath.Join(s.buildsDir(), entry.Name())
		raw, err := os.ReadFile(filepath.Join(dir, savedBuildFile)) //nolint:gosec // AO's own builds folder
		deleting := errors.Is(err, fs.ErrNotExist)
		if deleting {
			raw, err = os.ReadFile(filepath.Join(dir, deletedBuildFile)) //nolint:gosec // AO's own builds folder
		}
		build := savedBuild{}
		if err != nil || json.Unmarshal(raw, &build) != nil || !filepath.IsLocal(build.File) || build.File != filepath.Base(build.File) {
			continue
		}
		build.dir = dir
		if deleting {
			build.Fingerprint = ""
			build.Bytes = dirSize(filepath.Join(dir, build.File))
		}
		builds = append(builds, build)
	}
	return builds
}

// buildItems are the saved builds as the Storage page lists them.
func (s *Service) buildItems() []StorageItem {
	s.buildsMu.Lock()
	defer s.buildsMu.Unlock()
	builds := s.savedBuildsLocked()
	items := make([]StorageItem, 0, len(builds))
	for _, b := range builds {
		item := StorageItem{Kind: StorageBuild, ID: filepath.Base(b.dir), Name: "iOS", Detail: string(b.Project), Bytes: b.Bytes, UsedAt: b.UsedAt, State: StorageFree}
		if b.Platform == ports.DevicePlatformAndroid {
			item.Name = "Android"
		}
		if s.buildsInUse[b.dir] > 0 {
			item.State = StorageInUse
		}
		items = append(items, item)
	}
	return items
}

// deleteBuild deletes the saved build in the folder named id. One that is
// already gone counts as deleted.
func (s *Service) deleteBuild(id string) error {
	s.buildsMu.Lock()
	defer s.buildsMu.Unlock()
	for _, b := range s.savedBuildsLocked() {
		if filepath.Base(b.dir) != id {
			continue
		}
		if s.buildsInUse[b.dir] > 0 {
			return apierr.Conflict(codeStorageInUse, "A session is installing this app. Try again in a moment.", nil)
		}
		if err := removeBuild(b); err != nil {
			return apierr.Unavailable(codeStorageFailed, "This app could not be deleted: "+err.Error())
		}
	}
	return nil
}

// removeBuild deletes a build's app before its record, so what could not be
// deleted stays listed. It writes nothing, since the disk may be full.
func removeBuild(b savedBuild) error {
	err := os.Rename(filepath.Join(b.dir, savedBuildFile), filepath.Join(b.dir, deletedBuildFile))
	if err != nil && !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	if err := os.RemoveAll(filepath.Join(b.dir, b.File)); err != nil {
		return err
	}
	return os.RemoveAll(b.dir)
}

// trimBuildsLocked deletes saved builds that a newer one replaced, that nobody
// used for unusedBuildsAfter, that are half deleted or whose project is gone
// (projects nil is unknown), then the least recently used until the rest fit
// limit. The build in keep and those being installed stay. Callers hold
// s.buildsMu.
func (s *Service) trimBuildsLocked(limit int64, keep string, projects []domain.ProjectID) {
	builds := s.savedBuildsLocked()
	now := s.cfg.Now()
	var held int64
	drop := func(b savedBuild) bool {
		if b.dir == keep || s.buildsInUse[b.dir] > 0 {
			return false
		}
		if err := removeBuild(b); err != nil {
			s.log.Warn("delete a saved app build", "dir", b.dir, "err", err)
			return false
		}
		return true
	}
	kept := slices.DeleteFunc(slices.Clone(builds), func(b savedBuild) bool {
		stale := b.Fingerprint == "" || now.Sub(b.UsedAt) >= unusedBuildsAfter ||
			(projects != nil && !slices.Contains(projects, b.Project)) ||
			slices.ContainsFunc(builds, func(newer savedBuild) bool { return newer.replaces(b) })
		if stale && drop(b) {
			return true
		}
		held += b.Bytes
		return false
	})
	slices.SortFunc(kept, func(a, b savedBuild) int { return a.UsedAt.Compare(b.UsedAt) })
	for _, b := range kept {
		if held <= limit {
			return
		}
		if drop(b) {
			held -= b.Bytes
		}
	}
}

// sweepBuilds is the daily clean-up of saved builds. It runs with device
// support off too: what was saved before still takes room.
func (s *Service) sweepBuilds(ctx context.Context) {
	entries, err := os.ReadDir(s.buildsDir())
	if err != nil {
		return
	}
	var projects []domain.ProjectID
	if s.cfg.Projects != nil {
		if projects, err = s.cfg.Projects(ctx); err != nil {
			s.log.Warn("saved app builds: list projects", "err", err)
			projects = nil
		} else if projects == nil {
			projects = []domain.ProjectID{}
		}
	}
	limit, err := s.buildsLimit()
	if err != nil {
		s.log.Warn("saved app builds", "err", err)
		return
	}
	s.buildsMu.Lock()
	defer s.buildsMu.Unlock()
	for _, entry := range entries {
		dir := filepath.Join(s.buildsDir(), entry.Name())
		recorded := slices.ContainsFunc([]string{savedBuildFile, deletedBuildFile}, func(name string) bool {
			_, err := os.Lstat(filepath.Join(dir, name))
			return err == nil
		})
		if recorded && !strings.HasPrefix(entry.Name(), savingPrefix) {
			continue
		}
		if info, err := entry.Info(); err == nil && s.cfg.Now().Sub(info.ModTime()) > savingLeftAfter {
			_ = os.RemoveAll(dir)
		}
	}
	s.trimBuildsLocked(limit.bytes, "", projects)
}
