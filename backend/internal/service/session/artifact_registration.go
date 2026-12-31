package session

import (
	"cmp"
	"context"
	"io/fs"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"syscall"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/mediadetect"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/sessionartifacts"
)

// ArtifactRegistration is the outcome of RegisterArtifacts. OtherFiles counts
// the session's files that are not registered; OtherRootFiles names those at
// the root of the artifact directory, the ones most likely to be a deliverable
// the agent has not registered yet.
type ArtifactRegistration struct {
	Registered     []string
	OtherFiles     int
	OtherRootFiles []string
}

// RegisterArtifacts registers the files or bundle directories at references as
// the session's deliverables. Each is an absolute path in the session's
// artifact directory or a path relative to it. workingDir, when set, is the
// folder the agent's shell ran ao artifact add in: a relative reference is
// read from there when that folder is inside the artifact directory (see
// sessionartifacts.FromWorkingDir). Nothing is registered unless every
// reference is valid. Registering a path again changes nothing.
func (s *Service) RegisterArtifacts(ctx context.Context, id domain.SessionID, workingDir string, references []string) (ArtifactRegistration, error) {
	rec, err := s.GetRecord(ctx, id)
	if err != nil {
		return ArtifactRegistration{}, err
	}
	dir := cmp.Or(rec.Metadata.ArtifactDir, sessionartifacts.Dir(s.dataDir, id))
	source := domain.ArtifactSource(rec.Kind, rec.RequestedOutput)
	paths := make([]string, 0, len(references))
	bundles := map[string]bool{}
	registrations := make([]domain.SessionArtifactRegistration, 0, len(references))
	for _, reference := range references {
		registration, err := sessionartifacts.Registrable(dir, sessionartifacts.FromWorkingDir(dir, workingDir, reference))
		if err != nil {
			s.emitArtifactRegisterFailed(source, artifactRegisterFailure(err))
			return ArtifactRegistration{}, registrationError(dir, reference, err)
		}
		paths = append(paths, registration.Path)
		if registration.Bundle {
			bundles[registration.Path] = true
		}
		registrations = append(registrations, registration)
	}
	// A file renamed since the last scan must move its row first: registering
	// its new path would start a new artifact there.
	if err := s.scanArtifacts(ctx, rec); err != nil {
		s.emitArtifactRegisterFailed(source, domain.ArtifactRegisterInternal)
		return ArtifactRegistration{}, errors.Errorf("scan artifacts of %s: %w", id, err)
	}
	known, knownOK := s.registeredArtifactPaths(ctx, id)
	registered, found, err := s.store.AddSessionArtifacts(ctx, id, registrations, s.clock())
	if err != nil {
		s.emitArtifactRegisterFailed(source, domain.ArtifactRegisterInternal)
		return ArtifactRegistration{}, err
	}
	if !found {
		// Deleted since its record was read above.
		s.emitArtifactRegisterFailed(source, domain.ArtifactRegisterSessionNotFound)
		return ArtifactRegistration{}, apierr.NotFound("SESSION_NOT_FOUND", "Unknown session")
	}
	files, err := sessionartifacts.ListRegistered(ctx, dir, registered)
	// Sent before a failed listing returns: the registration itself went through.
	if knownOK {
		s.reportArtifactsRegistered(dir, source, paths, bundles, known, files)
	}
	if err != nil {
		return ArtifactRegistration{}, errors.Errorf("list artifacts of %s: %w", id, err)
	}
	result := ArtifactRegistration{Registered: paths, OtherRootFiles: []string{}}
	for _, file := range files {
		if file.Registered {
			continue
		}
		result.OtherFiles++
		if !strings.Contains(file.Path, "/") {
			result.OtherRootFiles = append(result.OtherRootFiles, file.Path)
		}
	}
	return result, nil
}

// KeepSavedArtifact keeps a file the user saved from chat listed once the agent registers others.
func (s *Service) KeepSavedArtifact(ctx context.Context, id domain.SessionID, path string) error {
	rec, err := s.GetRecord(ctx, id)
	if err != nil {
		return err
	}
	saved, err := sessionartifacts.Registrable(s.artifactDirOf(rec), path)
	if err != nil {
		return errors.Errorf("saved artifact of %s: %w", id, err)
	}
	if err := s.scanArtifacts(ctx, rec); err != nil {
		return errors.Errorf("scan artifacts of %s: %w", id, err)
	}
	return s.store.MarkSessionArtifactSaved(ctx, id, saved, s.clock())
}

func (s *Service) scanArtifacts(ctx context.Context, rec domain.SessionRecord) error {
	if s.artifactTracker == nil {
		return nil
	}
	return s.artifactTracker.Scan(ctx, rec)
}

// MissingSharedFiles returns the share record keys, of those given for the
// session, whose file is confirmed gone from its artifact folder. Each is
// checked on disk: a listing stops at a limit, so a file it lacks may exist.
func (s *Service) MissingSharedFiles(ctx context.Context, id domain.SessionID, keys []string) ([]string, error) {
	rec, err := s.GetRecord(ctx, id)
	if isNotFound(err) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if err := s.scanArtifacts(ctx, rec); err != nil {
		return nil, errors.Errorf("scan artifacts of %s: %w", id, err)
	}
	rows, err := s.store.ListSessionArtifactsForSessions(ctx, []domain.SessionID{id})
	if err != nil {
		return nil, err
	}
	dir := s.artifactDirOf(rec)
	exists := func(path string) (bool, error) {
		_, err := os.Lstat(filepath.Join(dir, filepath.FromSlash(path)))
		if errors.Is(err, fs.ErrNotExist) || errors.Is(err, syscall.ENOTDIR) {
			return false, nil
		}
		return err == nil, err
	}
	var missing []string
	for _, key := range keys {
		artifactID, path, ok := sessionartifacts.RecordFile(key)
		if !ok {
			continue
		}
		var paths []string
		if path != "" {
			paths = append(paths, path)
		}
		for _, row := range rows[id] {
			if (artifactID != "" && row.ID == artifactID) || (path != "" && slices.Contains(row.PreviousPaths, path)) {
				paths = append(paths, row.Path)
			}
		}
		found := false
		for _, path := range paths {
			there, err := exists(path)
			if err != nil {
				return nil, errors.Errorf("check shared file of %s: %w", id, err)
			}
			found = found || there
		}
		if !found {
			missing = append(missing, key)
		}
	}
	if len(missing) > 0 {
		// A file moved into a folder the scan could not read looks gone.
		if err := sessionartifacts.CheckReadable(ctx, dir); err != nil {
			return nil, errors.Errorf("check artifact folders of %s: %w", id, err)
		}
	}
	slices.Sort(missing)
	return missing, nil
}

// registeredArtifactPaths is the session's registered paths before this
// registration, so registering a path again is not counted as a new artifact.
// It reports false when telemetry is off or the read fails.
func (s *Service) registeredArtifactPaths(ctx context.Context, id domain.SessionID) (map[string]bool, bool) {
	if s.telemetry == nil {
		return nil, false
	}
	rows, err := s.store.ListSessionArtifactsForSessions(ctx, []domain.SessionID{id})
	if err != nil {
		return nil, false
	}
	known := map[string]bool{}
	for _, row := range rows[id] {
		if row.RegisteredAt != nil {
			known[row.Path] = true
		}
	}
	return known, true
}

// reportArtifactsRegistered sends ao.artifacts.registered for the newly
// registered paths. With a video among them it does so in the background:
// reading a video's headers must not hold up the registration.
func (s *Service) reportArtifactsRegistered(dir, source string, paths []string, bundles, known map[string]bool, files []domain.SessionArtifactFile) {
	isVideo := func(path string) bool {
		return !known[path] && !bundles[path] && domain.ArtifactContentCategory(path) == "video"
	}
	if !slices.ContainsFunc(paths, isVideo) {
		s.emitArtifactsRegistered(source, paths, bundles, known, files, nil)
		return
	}
	go func() {
		videos := map[string]domain.ArtifactVideoBands{}
		for _, path := range paths {
			if _, done := videos[path]; !done && isVideo(path) {
				videos[path] = artifactVideoBands(dir, path)
			}
		}
		s.emitArtifactsRegistered(source, paths, bundles, known, files, videos)
	}()
}

// artifactVideoBands reads the headers of the video at path in dir, never its
// frames. What cannot be read is unknown.
func artifactVideoBands(dir, path string) (bands domain.ArtifactVideoBands) {
	var size int64
	defer func() {
		if recover() != nil {
			bands = domain.NewArtifactVideoBands(path, size, domain.ArtifactVideoFacts{})
		}
	}()
	root, err := os.OpenRoot(dir)
	if err != nil {
		return domain.NewArtifactVideoBands(path, 0, domain.ArtifactVideoFacts{})
	}
	defer func() { _ = root.Close() }()
	// O_NONBLOCK: opening a FIFO would otherwise block until a writer appears.
	file, err := root.OpenFile(filepath.FromSlash(path), os.O_RDONLY|syscall.O_NONBLOCK, 0)
	if err != nil {
		return domain.NewArtifactVideoBands(path, 0, domain.ArtifactVideoFacts{})
	}
	defer func() { _ = file.Close() }()
	stat, err := file.Stat()
	if err != nil || !stat.Mode().IsRegular() {
		return domain.NewArtifactVideoBands(path, 0, domain.ArtifactVideoFacts{})
	}
	size = stat.Size()
	info, ok := mediadetect.InspectVideo(file, size)
	if !ok {
		return domain.NewArtifactVideoBands(path, size, domain.ArtifactVideoFacts{})
	}
	facts := domain.ArtifactVideoFacts{
		Seconds: info.Seconds, LongerSide: max(info.Width, info.Height), Codec: info.Codec, KeyframeGap: info.KeyframeGap, Index: "start",
	}
	switch {
	case info.NoIndex:
		facts.Index = "none"
	case info.IndexAtEnd:
		facts.Index = "end"
	case info.Matroska:
		// Where a WebM or MKV file keeps its cues is not reported.
		facts.Index = ""
	}
	if !info.Matroska {
		facts.Range = mediadetect.VideoRange(file, size)
	}
	return domain.NewArtifactVideoBands(path, size, facts)
}

// emitArtifactsRegistered sends one ao.artifacts.registered per content
// category and size band among the newly registered paths, with how many
// there were and where they came from; videos, by path, are split further by
// their bands. bundles holds the paths registration found to be bundle
// directories, so an empty one, or one the listing missed, still counts as a
// bundle. A path's size is read from files, the listing this registration
// already made; the band is left out when the listing does not have it. Never
// a path, name or session.
func (s *Service) emitArtifactsRegistered(source string, paths []string, bundles, known map[string]bool, files []domain.SessionArtifactFile, videos map[string]domain.ArtifactVideoBands) {
	type group struct {
		category, size string
		video          domain.ArtifactVideoBands
	}
	counts := map[group]int{}
	for _, path := range paths {
		if known[path] {
			continue
		}
		known[path] = true
		size, listed := registeredSize(path, files)
		g := group{category: domain.ArtifactContentCategory(path), video: videos[path]}
		if bundles[path] {
			g.category = domain.ArtifactBundleCategory
		}
		if listed {
			g.size = domain.ArtifactSizeBucket(size)
		}
		counts[g]++
	}
	groups := slices.SortedFunc(maps.Keys(counts), func(a, b group) int {
		return cmp.Or(cmp.Compare(a.category, b.category), cmp.Compare(a.size, b.size))
	})
	for _, g := range groups {
		payload := map[string]any{"source": source, "content_category": g.category, "count": counts[g]}
		if g.size != "" {
			payload["size_bucket"] = g.size
		}
		if s.daemonLauncher != "" {
			payload["launcher"] = s.daemonLauncher
		}
		if g.video != (domain.ArtifactVideoBands{}) {
			for key, band := range g.video.Properties() {
				payload[key] = band
			}
		}
		s.telemetry.Emit(context.Background(), ports.TelemetryEvent{
			Name:       "ao.artifacts.registered",
			Source:     "session_service",
			OccurredAt: s.now(),
			Level:      ports.TelemetryLevelInfo,
			Payload:    payload,
		})
	}
}

// registeredSize is the size of the file at path, or of every file in the
// bundle directory at path, as files lists them, and whether any was listed.
func registeredSize(path string, files []domain.SessionArtifactFile) (size int64, listed bool) {
	for _, file := range files {
		if file.Path == path || strings.HasPrefix(file.Path, path+"/") {
			size += file.Size
			listed = true
		}
	}
	return size, listed
}

// artifactRegisterFailure is the reason category of a path the daemon
// refused to register.
func artifactRegisterFailure(err error) string {
	switch {
	case errors.Is(err, sessionartifacts.ErrOutsideDir):
		return domain.ArtifactRegisterOutsideDir
	case errors.Is(err, sessionartifacts.ErrNotFound):
		return domain.ArtifactRegisterNotFound
	case errors.Is(err, sessionartifacts.ErrNotRegistrable):
		return domain.ArtifactRegisterNotRegistrable
	}
	return domain.ArtifactRegisterInternal
}

// emitArtifactRegisterFailed sends ao.artifacts.register_failed with why the
// daemon refused a registration: the reason category, never the path.
func (s *Service) emitArtifactRegisterFailed(source, reason string) {
	if s.telemetry == nil {
		return
	}
	s.telemetry.Emit(context.Background(), ports.TelemetryEvent{
		Name:       "ao.artifacts.register_failed",
		Source:     "session_service",
		OccurredAt: s.now(),
		Level:      ports.TelemetryLevelInfo,
		Payload:    map[string]any{"source": source, "reason": reason},
	})
}

// UnregisterArtifact forgets one registered path, after the user deleted it.
func (s *Service) UnregisterArtifact(ctx context.Context, id domain.SessionID, path string) error {
	return s.store.RemoveSessionArtifact(ctx, id, path)
}

// registrationError tells the agent why reference was refused and names the
// artifact directory, so its next try can put the file there or point at it.
func registrationError(dir, reference string, err error) error {
	where := "the session's artifact directory, " + filepath.ToSlash(dir)
	switch {
	case errors.Is(err, sessionartifacts.ErrOutsideDir):
		message := reference + " is not in " + where + ". Copy or move the file there, then run ao artifact add again."
		if sessionartifacts.SplitAtSpace(dir, reference) {
			message += " The path looks cut off at a space: put quotes around a path that contains spaces."
		}
		return apierr.Invalid("ARTIFACT_PATH_OUTSIDE_DIR", message, nil)
	case errors.Is(err, sessionartifacts.ErrNotFound):
		return apierr.NotFound("ARTIFACT_FILE_NOT_FOUND", reference+" does not exist in "+where+
			". A relative path is read from that directory, or from the current folder when that folder is inside it.")
	case errors.Is(err, sessionartifacts.ErrNotRegistrable):
		return apierr.Invalid("ARTIFACT_NOT_REGISTRABLE", reference+" is not a file or a bundle directory.", nil)
	}
	return err
}
