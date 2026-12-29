package sessionartifacts

import (
	"context"
	"crypto/sha256"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// MaxPreviousPaths bounds how many earlier paths an artifact remembers.
const MaxPreviousPaths = 20

// Observation is what one scan saw in a session's artifact directory: its
// files as List returns them, with Registered added for registered paths the
// walk did not reach, and the identity of each file and bundle directory.
type Observation struct {
	Files []domain.SessionArtifactFile
	// quick holds what the walk's stat reported for each observed path. On
	// Linux it lacks the birth time, which only fullIdentity reads.
	quick map[string]domain.FileIdentity
	dir   string
}

// Observe lists dir as ListRegistered does and records each path's identity.
func Observe(ctx context.Context, dir string, registered []string) (Observation, error) {
	quick := make(map[string]domain.FileIdentity)
	files, err := listRegistered(ctx, dir, registered, quick, MaxFiles, MaxVisited, false)
	if err != nil {
		return Observation{}, err
	}
	observeBundles(dir, files, quick)
	return Observation{Files: files, quick: quick, dir: dir}, nil
}

// observeBundles adds the identity of each bundle directory that holds an
// observed file: a registered bundle is one artifact, renamed as one.
func observeBundles(dir string, files []domain.SessionArtifactFile, quick map[string]domain.FileIdentity) {
	for _, file := range files {
		for i := 0; i < len(file.Path); i++ {
			if file.Path[i] != '/' {
				continue
			}
			parent := file.Path[:i]
			if _, seen := quick[parent]; seen || !IsBundleDir(parent) {
				continue
			}
			if info, err := os.Lstat(filepath.Join(dir, filepath.FromSlash(parent))); err == nil && info.IsDir() {
				quick[parent] = quickIdentity(filepath.Join(dir, filepath.FromSlash(parent)), info)
			}
		}
	}
}

// Changes plans what the observation changes in rows, the session's artifact
// rows. Every observed path ends up with a row. A path whose file is not the
// one its row last saw, or that has no row, is matched against the rows whose
// file has left their path: a row whose file turns up at another path is a
// renamed artifact and moves there with its version history. Anything else at
// a path is a new artifact, or the same one written again in place.
//
// A rename never takes a path from an artifact that is kept there: one whose
// file is still there, or whose file is gone but which is registered or has
// version history. A file moved over another replaces its content, so the
// artifact at that path keeps its identity, its history and its share link,
// and the renamed artifact's own row goes as a gone file's does. Whether a
// scan ran while the path was empty must not change that: a script that
// removes report.html, writes report.tmp.html and moves it onto report.html
// keeps the report either way. Only a row with none of these, which nothing
// would miss, gives its path to the renamed artifact.
//
// A gone file's row stays, with no file, so the same artifact comes back if a
// file is written there again; a gone file that was never registered is
// forgotten instead, unless it has version history.
func (o Observation) Changes(rows []domain.SessionArtifactRecord, now time.Time, newID func() string) domain.SessionArtifactChanges {
	byPath := make(map[string]domain.SessionArtifactRecord, len(rows))
	for _, row := range rows {
		byPath[row.Path] = row
	}
	var candidates []string
	for path, quick := range o.quick {
		row, ok := byPath[path]
		if !ok || !sameQuick(row.File, quick) {
			candidates = append(candidates, path)
		}
	}
	var changes domain.SessionArtifactChanges
	gone := o.goneRows(rows)
	if len(candidates) == 0 {
		for _, row := range gone {
			forgetOrClear(&changes, row)
		}
		return changes
	}
	sort.Strings(candidates)
	full := make(map[string]domain.FileIdentity, len(candidates))
	for _, path := range candidates {
		full[path] = o.fullIdentity(path)
	}

	// A row is a rename source when its file left its path: the path is gone,
	// or holds another file now.
	sources := make(map[domain.FileIdentity][]domain.SessionArtifactRecord)
	for _, row := range gone {
		addSource(sources, row)
	}
	for _, path := range candidates {
		if row, ok := byPath[path]; ok {
			addSource(sources, row)
		}
	}
	// Hard links share one identity, so each row goes to one path at most, and
	// first to the path with its own file name.
	matches := make(map[string]domain.SessionArtifactRecord)
	matched := make(map[string]bool)
	for _, sameName := range []bool{true, false} {
		for _, path := range candidates {
			if _, ok := matches[path]; ok {
				continue
			}
			for _, source := range sources[full[path]] {
				if !matched[source.ID] && source.Path != path && (!sameName || filepath.Base(source.Path) == filepath.Base(path)) {
					matches[path], matched[source.ID] = source, true
					break
				}
			}
		}
	}
	// Drop matches into a path whose artifact stays, until only moves remain
	// whose destination is free, held by a gone file, or being vacated.
	for changed := true; changed; {
		changed = false
		moving := make(map[string]bool, len(matches))
		for _, source := range matches {
			moving[source.ID] = true
		}
		for path := range matches {
			if row, ok := byPath[path]; ok && keepsItsPath(row) && !moving[row.ID] {
				delete(matches, path)
				changed = true
			}
		}
	}

	moved := make(map[string]bool, len(matches))
	for _, source := range matches {
		moved[source.ID] = true
	}
	for _, path := range candidates {
		source, ok := matches[path]
		if !ok {
			continue
		}
		move := domain.SessionArtifactMove{
			ID: source.ID, From: source.Path, To: path, File: full[path],
			PreviousPaths: previousPaths(source.PreviousPaths, source.Path, path),
		}
		changes.Move = append(changes.Move, move)
	}
	for _, path := range candidates {
		row, hasRow := byPath[path]
		switch _, renamedHere := matches[path]; {
		case renamedHere && hasRow && !moved[row.ID]:
			changes.Drop = append(changes.Drop, domain.SessionArtifactFileUpdate{ID: row.ID, Path: path})
		case renamedHere:
		case hasRow && !moved[row.ID]:
			changes.SetFile = append(changes.SetFile, domain.SessionArtifactFileUpdate{ID: row.ID, Path: path, File: full[path]})
		default:
			changes.Insert = append(changes.Insert, domain.SessionArtifactRecord{
				ID: newID(), Path: path, File: full[path], CreatedAt: now,
			})
		}
	}
	for _, row := range gone {
		if !moved[row.ID] {
			forgetOrClear(&changes, row)
		}
	}
	return changes
}

// keepsItsPath reports whether the artifact at row's path stays there when
// another artifact's file is moved onto it: its file is there, or it is
// registered, or it has version history.
func keepsItsPath(row domain.SessionArtifactRecord) bool {
	return row.File.Ino != 0 || row.RegisteredAt != nil || row.HasVersions
}

// forgetOrClear records that row's file is gone: a registered row keeps its
// place with no file, anything else is forgotten unless it has history.
func forgetOrClear(changes *domain.SessionArtifactChanges, row domain.SessionArtifactRecord) {
	update := domain.SessionArtifactFileUpdate{ID: row.ID, Path: row.Path}
	if row.RegisteredAt != nil {
		changes.SetFile = append(changes.SetFile, update)
		return
	}
	changes.Forget = append(changes.Forget, update)
}

// goneRows returns the rows that last saw a file at a path that now holds
// nothing. The walk stops at MaxFiles, so a path it did not reach is checked
// on disk before it counts as gone.
func (o Observation) goneRows(rows []domain.SessionArtifactRecord) []domain.SessionArtifactRecord {
	var gone []domain.SessionArtifactRecord
	for _, row := range rows {
		if _, seen := o.quick[row.Path]; seen || row.File.Ino == 0 {
			continue
		}
		if _, err := os.Lstat(filepath.Join(o.dir, filepath.FromSlash(row.Path))); errors.Is(err, fs.ErrNotExist) {
			gone = append(gone, row)
		}
	}
	return gone
}

func (o Observation) fullIdentity(path string) domain.FileIdentity {
	full := filepath.Join(o.dir, filepath.FromSlash(path))
	info, err := os.Lstat(full)
	if err != nil {
		return o.quick[path]
	}
	return fullIdentity(full, info)
}

// StatIdentity reads both metadata and identity from the same open file.
func StatIdentity(ctx context.Context, file *os.File) (fs.FileInfo, domain.FileIdentity) {
	if ctx.Err() != nil {
		return nil, domain.FileIdentity{}
	}
	info, err := file.Stat()
	if err != nil {
		return nil, domain.FileIdentity{}
	}
	conn, err := file.SyscallConn()
	if err != nil {
		return info, domain.FileIdentity{}
	}
	var id domain.FileIdentity
	if err := conn.Control(func(fd uintptr) {
		id = handleIdentity(fd, info)
	}); err != nil {
		return info, domain.FileIdentity{}
	}
	return info, id
}

// Identity is the identity of the entry at path, a symlink itself rather than
// what it names, or the zero FileIdentity when it cannot be read.
func Identity(path string) domain.FileIdentity {
	info, err := os.Lstat(path)
	if err != nil {
		return domain.FileIdentity{}
	}
	return fullIdentity(path, info)
}

// addSource indexes row by its file, when that file is identified well enough
// to be recognized at another path.
func addSource(sources map[domain.FileIdentity][]domain.SessionArtifactRecord, row domain.SessionArtifactRecord) {
	if row.File.SameFile(row.File) {
		sources[row.File] = append(sources[row.File], row)
	}
}

// sameQuick reports whether quick, which may lack the birth time and
// generation, names the file stored. The modification time counts only where
// it is part of the stored identity.
func sameQuick(stored, quick domain.FileIdentity) bool {
	if stored.Dev != quick.Dev || stored.Ino != quick.Ino || (stored.ModTime != 0 && stored.ModTime != quick.ModTime) {
		return false
	}
	return stored.Birth == 0 || quick.Birth == 0 || stored.Birth == quick.Birth
}

// previousPaths is previous with from added as the latest, and to removed in
// case the artifact moves back to a path it had.
func previousPaths(previous []string, from, to string) []string {
	out := slices.DeleteFunc(slices.Clone(previous), func(path string) bool { return path == from || path == to })
	out = append(out, from)
	if len(out) > MaxPreviousPaths {
		out = out[len(out)-MaxPreviousPaths:]
	}
	return out
}

// Counted returns the archive reference for the file last seen by this row.
func Counted(row domain.SessionArtifactRecord) domain.CountedArtifact {
	if !row.File.SameFile(row.File) {
		return domain.CountedArtifact{ID: row.ID}
	}
	sum := sha256.Sum256([]byte(fmt.Sprintf("%s:%s:%v", row.ID, row.Path, row.File)))
	return domain.CountedArtifact{ID: row.ID, DeleteToken: fmt.Sprintf("%x", sum)}
}

// Apply sets ID, Registered and PreviousPaths on each observed file from rows,
// the session's artifact rows after its changes. A file inside a registered
// bundle directory is registered with it.
func (o Observation) Apply(rows []domain.SessionArtifactRecord) []domain.SessionArtifactFile {
	byPath := make(map[string]domain.SessionArtifactRecord, len(rows))
	registered := make(map[string]bool)
	for _, row := range rows {
		byPath[row.Path] = row
		if row.RegisteredAt != nil {
			registered[row.Path] = true
		}
	}
	files := slices.Clone(o.Files)
	for i := range files {
		row := byPath[files[i].Path]
		files[i].ID = row.ID
		files[i].DeleteToken = Counted(row).DeleteToken
		files[i].PreviousPaths = row.PreviousPaths
		files[i].Registered = namedBy(files[i].Path, registered)
	}
	return files
}

// RegisteredPaths returns the paths of the registered rows.
func RegisteredPaths(rows []domain.SessionArtifactRecord) []string {
	var paths []string
	for _, row := range rows {
		if row.RegisteredAt != nil {
			paths = append(paths, row.Path)
		}
	}
	return paths
}
