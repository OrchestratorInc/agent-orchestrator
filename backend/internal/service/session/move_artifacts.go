package session

import (
	"cmp"
	"context"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/sessionartifacts"
)

// MoveImportArtifact is one artifact file that moved here with its session.
type MoveImportArtifact struct {
	// Path is slash-separated, relative to the session's artifact directory.
	Path string
	// Registered says the agent registered it, or a bundle that holds it.
	Registered bool
}

// moveArtifactsDir is where the app puts the files of the move moveID before
// it asks for the import: <dataDir>/move-artifacts/<moveID>.
func moveArtifactsDir(dataDir, moveID string) string {
	if dataDir == "" || moveID == "." || moveID == ".." || !filepath.IsLocal(moveID) || strings.ContainsAny(moveID, `/\`) {
		return ""
	}
	return filepath.Join(dataDir, "move-artifacts", moveID)
}

// MoveArtifacts lists every artifact file of a session, with the registered
// ones marked, for the app to copy them where the session moves.
func (s *Service) MoveArtifacts(ctx context.Context, id domain.SessionID) ([]domain.SessionArtifactFile, error) {
	rec, err := s.GetRecord(ctx, id)
	if err != nil {
		return nil, err
	}
	return s.moveArtifactFiles(ctx, rec)
}

func (s *Service) moveArtifactFiles(ctx context.Context, rec domain.SessionRecord) ([]domain.SessionArtifactFile, error) {
	rows, err := s.store.ListSessionArtifactsForSessions(ctx, []domain.SessionID{rec.ID})
	if err != nil {
		return nil, err
	}
	var registered []string
	for _, row := range rows[rec.ID] {
		if row.RegisteredAt != nil {
			registered = append(registered, row.Path)
		}
	}
	return sessionartifacts.ListAllRegistered(ctx, s.artifactDirOf(rec), registered)
}

func (s *Service) artifactDirOf(rec domain.SessionRecord) string {
	return cmp.Or(rec.Metadata.ArtifactDir, sessionartifacts.Dir(s.dataDir, rec.ID))
}

// artifactTotals counts a session's artifact files; nil when they cannot be read.
func (s *Service) artifactTotals(ctx context.Context, rec domain.SessionRecord) *domain.ArtifactTotals {
	files, err := s.moveArtifactFiles(ctx, rec)
	if err != nil {
		s.moveLog().WarnContext(ctx, "move: count the session's artifacts", "session", rec.ID, "err", err)
		return nil
	}
	totals := &domain.ArtifactTotals{Files: len(files)}
	for _, file := range files {
		totals.Bytes += file.Size
	}
	return totals
}

// placeMovedArtifacts moves the files the app downloaded for the move into the
// new session's artifact directory, registers the ones that were registered,
// and returns the paths the session does not have afterwards. It never
// replaces a file the session already has, so a replayed import is safe.
func (s *Service) placeMovedArtifacts(ctx context.Context, rec domain.SessionRecord, in MoveImportInput) []string {
	if len(in.Artifacts) == 0 {
		return nil
	}
	from, to := moveArtifactsDir(s.dataDir, in.MoveID), s.artifactDirOf(rec)
	if from == "" || to == "" {
		return artifactPaths(in.Artifacts)
	}
	var missing []string
	var registrations []domain.SessionArtifactRegistration
	registered := map[string]bool{}
	for _, file := range in.Artifacts {
		if err := placeMovedArtifact(from, to, file.Path); err != nil {
			s.moveLog().WarnContext(ctx, "move: place an artifact file", "session", rec.ID, "err", err)
			missing = append(missing, file.Path)
			continue
		}
		name := registeredName(file.Path)
		if !file.Registered || registered[name] {
			continue
		}
		registration, err := sessionartifacts.Registrable(to, name)
		if err != nil {
			s.moveLog().WarnContext(ctx, "move: register an artifact file", "session", rec.ID, "err", err)
			continue
		}
		registered[name] = true
		registrations = append(registrations, registration)
	}
	if len(registrations) > 0 {
		if _, _, err := s.store.AddSessionArtifacts(ctx, rec.ID, registrations, s.clock()); err != nil {
			s.moveLog().WarnContext(ctx, "move: register the artifact files", "session", rec.ID, "err", err)
		}
	}
	// Left in place when a file could not be moved out, for another try.
	if len(missing) == 0 {
		if err := os.RemoveAll(from); err != nil {
			s.moveLog().WarnContext(ctx, "move: remove the downloaded artifacts folder", "err", err)
		}
	}
	return missing
}

// placeMovedArtifact moves the file at rel from one directory to another, both
// on the daemon's data volume. A file already there counts as placed.
func placeMovedArtifact(from, to, rel string) error {
	name := filepath.FromSlash(rel)
	if rel == "" || rel != path.Clean(rel) || !filepath.IsLocal(name) || sessionartifacts.Skips(rel) {
		return errors.New("not an artifact path")
	}
	target := filepath.Join(to, name)
	if info, err := os.Lstat(target); err == nil {
		if !info.Mode().IsRegular() {
			return errors.New("something else has the file's name")
		}
		return nil
	} else if !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	source := filepath.Join(from, name)
	info, err := os.Lstat(source)
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() {
		return errors.New("the downloaded copy is not a file")
	}
	if err := os.MkdirAll(filepath.Dir(target), 0o750); err != nil {
		return err
	}
	return os.Rename(source, target)
}

// registeredName is the path the agent registered to have the file at rel
// marked: the bundle directory around it, or the file itself.
func registeredName(rel string) string {
	for i, r := range rel {
		if r == '/' && sessionartifacts.IsBundleDir(path.Base(rel[:i])) {
			return rel[:i]
		}
	}
	return rel
}

func artifactPaths(files []MoveImportArtifact) []string {
	paths := make([]string, 0, len(files))
	for _, file := range files {
		paths = append(paths, file.Path)
	}
	return paths
}
