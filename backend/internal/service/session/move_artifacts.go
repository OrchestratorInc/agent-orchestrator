package session

import (
	"bytes"
	"cmp"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"strings"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/fspath"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/sessionartifacts"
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

// placeMovedArtifacts puts the files the app downloaded for the move into the
// new session's artifact directory and registers the ones that were registered.
// It returns the paths the session does not have afterwards, and what to tell
// the person about the rest. It never replaces a file the session already has,
// and it keeps the downloads (see clearMovedArtifacts), so another try of the
// start or of the import finds them.
func (s *Service) placeMovedArtifacts(ctx context.Context, rec domain.SessionRecord, in MoveImportInput) (missing, warnings []string) {
	if len(in.Artifacts) == 0 {
		return nil, nil
	}
	from, to, err := openMovedArtifacts(moveArtifactsDir(s.dataDir, in.MoveID), s.artifactDirOf(rec))
	if err != nil {
		s.moveLog().WarnContext(ctx, "move: open the artifact folders", "session", rec.ID, "err", err)
		return artifactPaths(in.Artifacts), nil
	}
	defer func() { _, _ = from.Close(), to.Close() }()
	// Cloud says which files were registered, not whether a bundle was: it was
	// when all its files were.
	partly := map[string]bool{}
	for _, file := range in.Artifacts {
		if bundle := bundleOf(file.Path); bundle != "" && !file.Registered {
			partly[bundle] = true
		}
	}
	registered := map[string]bool{}
	var registrations []domain.SessionArtifactRegistration
	unregistered := 0
	for _, file := range in.Artifacts {
		if err := placeMovedArtifact(ctx, from, to, file.Path); err != nil {
			s.moveLog().WarnContext(ctx, "move: place an artifact file", "session", rec.ID, "err", err)
			missing = append(missing, file.Path)
			continue
		}
		name := file.Path
		if bundle := bundleOf(name); bundle != "" && !partly[bundle] {
			name = bundle
		}
		if !file.Registered || registered[name] {
			continue
		}
		registered[name] = true
		registration, err := sessionartifacts.Registrable(to.Name(), name)
		if err != nil {
			s.moveLog().WarnContext(ctx, "move: register an artifact file", "session", rec.ID, "err", err)
			unregistered++
			continue
		}
		registrations = append(registrations, registration)
	}
	if len(registrations) > 0 {
		if _, _, err := s.store.AddSessionArtifacts(ctx, rec.ID, registrations, s.clock()); err != nil {
			s.moveLog().WarnContext(ctx, "move: register the artifact files", "session", rec.ID, "err", err)
			unregistered += len(registrations)
		}
	}
	if unregistered > 0 {
		warnings = append(warnings, fmt.Sprintf("The artifact files are here, but %d could not be registered, so the Artifacts tab may not list them as finished work.", unregistered))
	}
	return missing, warnings
}

// clearMovedArtifacts removes the move's downloads once the session has them
// all. They stay when one could not be placed, for another try.
func (s *Service) clearMovedArtifacts(ctx context.Context, in MoveImportInput, missing []string) {
	dir := moveArtifactsDir(s.dataDir, in.MoveID)
	if len(in.Artifacts) == 0 || len(missing) > 0 || dir == "" {
		return
	}
	if err := os.RemoveAll(dir); err != nil {
		s.moveLog().WarnContext(ctx, "move: remove the downloaded artifacts folder", "err", err)
	}
}

// openMovedArtifacts opens the two folders a placement stays inside. A download
// folder that is gone, as after an import that finished, reads as an empty one.
func openMovedArtifacts(fromDir, toDir string) (from, to *os.Root, err error) {
	if fromDir == "" || toDir == "" {
		return nil, nil, errors.New("no artifact folder")
	}
	for _, dir := range []string{fromDir, toDir} {
		if err := os.MkdirAll(dir, 0o750); err != nil {
			return nil, nil, err
		}
	}
	if from, err = os.OpenRoot(fromDir); err != nil {
		return nil, nil, err
	}
	if to, err = os.OpenRoot(toDir); err != nil {
		_ = from.Close()
		return nil, nil, err
	}
	return from, to, nil
}

// placeMovedArtifact gives the session the downloaded file at rel without ever
// replacing one it has. The same file already there counts as placed, and so
// does any file once the download is gone: an earlier import placed it.
func placeMovedArtifact(ctx context.Context, from, to *os.Root, rel string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	name := filepath.FromSlash(rel)
	if rel == "" || rel != path.Clean(rel) || !filepath.IsLocal(name) || sessionartifacts.Skips(rel) {
		return errors.New("not an artifact path")
	}
	for _, root := range []*os.Root{from, to} {
		if err := onlyFoldersAbove(root, name); err != nil {
			return err
		}
	}
	source, sourceErr := from.Lstat(name)
	if sourceErr == nil && !source.Mode().IsRegular() {
		return errors.New("the downloaded copy is not a file")
	}
	target, err := to.Lstat(name)
	switch {
	case err == nil && !target.Mode().IsRegular():
		return errors.New("something else has the file's name")
	case err == nil && errors.Is(sourceErr, fs.ErrNotExist):
		return nil
	case err == nil && sourceErr == nil:
		if os.SameFile(source, target) {
			return nil
		}
		return sameContent(ctx, from, to, name)
	case err != nil && !errors.Is(err, fs.ErrNotExist):
		return err
	case sourceErr != nil:
		return sourceErr
	}
	if err := to.MkdirAll(filepath.Dir(name), 0o750); err != nil {
		return err
	}
	// A link is made whole and never replaces a file, and the download stays.
	// It goes by path, as the rename in copyMovedArtifact does, so a folder swapped
	// for a symlink since the check above would be followed. Only a replay runs
	// beside the agent, which is the same user, and neither call replaces a file.
	err = os.Link(filepath.Join(from.Name(), name), filepath.Join(to.Name(), name))
	if err == nil || errors.Is(err, fs.ErrExist) {
		return err
	}
	return copyMovedArtifact(ctx, from, to, name)
}

// onlyFoldersAbove refuses a path that goes through a symlink, which could lead
// out of the folder, or to files the artifact list leaves out.
func onlyFoldersAbove(root *os.Root, name string) error {
	for dir := filepath.Dir(name); dir != "."; dir = filepath.Dir(dir) {
		info, err := root.Lstat(dir)
		if errors.Is(err, fs.ErrNotExist) {
			continue
		}
		if err != nil {
			return err
		}
		if !info.IsDir() {
			return errors.New("the file's folder is not a folder")
		}
	}
	return nil
}

// sameContent returns an error unless both folders hold the same bytes at name.
func sameContent(ctx context.Context, from, to *os.Root, name string) error {
	var sums [2][]byte
	for i, root := range []*os.Root{from, to} {
		file, err := root.Open(name)
		if err != nil {
			return err
		}
		hash := sha256.New()
		_, err = io.Copy(hash, contextReader{ctx, file})
		_ = file.Close()
		if err != nil {
			return err
		}
		sums[i] = hash.Sum(nil)
	}
	if !bytes.Equal(sums[0], sums[1]) {
		return errors.New("the session has another file of this name")
	}
	return nil
}

// copyMovedArtifact is for a disk without hard links. The copy is made under a
// private name that no artifact list shows, and takes its own once it is whole,
// never from a file the agent made meanwhile.
func copyMovedArtifact(ctx context.Context, from, to *os.Root, name string) error {
	source, err := from.Open(name)
	if err != nil {
		return err
	}
	defer func() { _ = source.Close() }()
	part := filepath.Join(filepath.Dir(name), "._ao-part-"+rand.Text())
	output, err := to.OpenFile(part, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	_, err = io.Copy(output, contextReader{ctx, source})
	err = errors.Join(err, output.Close())
	if err == nil {
		if info, statErr := source.Stat(); statErr == nil {
			_ = to.Chtimes(part, info.ModTime(), info.ModTime())
		}
		err = fspath.RenameNoReplace(filepath.Join(to.Name(), part), filepath.Join(to.Name(), name))
	}
	if err != nil {
		_ = to.Remove(part)
	}
	return err
}

// contextReader stops a copy once its context is done.
type contextReader struct {
	ctx context.Context
	r   io.Reader
}

func (c contextReader) Read(p []byte) (int, error) {
	if err := c.ctx.Err(); err != nil {
		return 0, err
	}
	return c.r.Read(p)
}

// bundleOf is the bundle directory around the file at rel, or "".
func bundleOf(rel string) string {
	for i, r := range rel {
		if r == '/' && sessionartifacts.IsBundleDir(path.Base(rel[:i])) {
			return rel[:i]
		}
	}
	return ""
}

func artifactPaths(files []MoveImportArtifact) []string {
	paths := make([]string, 0, len(files))
	for _, file := range files {
		paths = append(paths, file.Path)
	}
	return paths
}
