package botrepos

import (
	"encoding/json"
	"os"
	"path/filepath"
	"sort"
	"strings"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/attachmentstore"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
)

// ownedFile records, in a session folder, what Orchestrator put there, so a
// non-forced Destroy removes only that and keeps anything the agent made.
const ownedFile = ".ao-owned.json"

// SetupMarkerPrefix starts the name of the file that marks a repo whose setup
// is still owed. Destroy treats these files as Orchestrator's.
const SetupMarkerPrefix = ".setup-pending-"

// ReposFile is the list of a bot's repos Orchestrator writes into its home
// session's folder. Where Orchestrator wrote it (the folder's record says
// so) it is Orchestrator's: Destroy removes it, and an edit the agent made to
// it is replaced on the next write. Anywhere else, such as a file a worker
// wrote in its own folder, it is the agent's work. reposFileTemp starts the
// name of the temporary file it is written through.
const (
	ReposFile     = "REPOS.md"
	reposFileTemp = ".REPOS.md.tmp-"
)

// isReposFile reports the repos file, or a temporary file left by a write of
// it that did not finish.
func isReposFile(name string) bool {
	return name == ReposFile || strings.HasPrefix(name, reposFileTemp)
}

// ObjectiveFile is the bot's objective Orchestrator writes into its home
// session's folder, owned the same way as ReposFile: Orchestrator's where the
// folder's record says it wrote it, and replaced on each write.
// objectiveFileTemp starts the name of the temporary file it is written
// through.
const (
	ObjectiveFile     = "OBJECTIVE.md"
	objectiveFileTemp = ".OBJECTIVE.md.tmp-"
)

// isObjectiveFile reports the objective file, or a temporary file left by a
// write of it that did not finish.
func isObjectiveFile(name string) bool {
	return name == ObjectiveFile || strings.HasPrefix(name, objectiveFileTemp)
}

// attachmentsDir is where Orchestrator stages a session's attachments. They
// are Orchestrator's even though Track does not record them: they arrive at
// any time (with the spawn, and with each chat message), and the session
// manager copies them to durable storage before it removes a folder.
const attachmentsDir = attachmentstore.WorkspaceDir

// attachmentsTop is the top-level entry attachments are staged under.
var attachmentsTop = strings.SplitN(attachmentsDir, "/", 2)[0]

// isAttachmentPath reports whether rel, relative to a session folder with
// forward slashes, is the attachments folder, inside it, or one of its
// parents.
func isAttachmentPath(rel string) bool {
	return rel == attachmentsDir || strings.HasPrefix(rel, attachmentsDir+"/") ||
		strings.HasPrefix(attachmentsDir, rel+"/")
}

type owned struct {
	// Repos are the worktrees Ensure placed, by name.
	Repos map[string]bool `json:"repos"`
	// Files are the other paths Orchestrator made while preparing the folder
	// for its agent, such as hook and skill folders and every file in them,
	// relative to the folder with forward slashes.
	Files map[string]bool `json:"files"`
	// ReposFile is set once WriteReposFile has written the folder's REPOS.md:
	// only then is a REPOS.md there Orchestrator's.
	ReposFile bool `json:"reposFile,omitempty"`
	// ObjectiveFile is set once WriteObjectiveFile has written the folder's
	// OBJECTIVE.md, as ReposFile is for REPOS.md.
	ObjectiveFile bool `json:"objectiveFile,omitempty"`
}

// isBookkeeping reports a top-level entry that is Orchestrator's own record
// of the folder rather than something prepared for the agent: the folder's
// record, setup markers, and REPOS.md and OBJECTIVE.md with their temporary
// files where the record says Orchestrator wrote them. Only a regular file qualifies:
// Orchestrator writes nothing else under these names, so a folder or symlink
// that takes one is the agent's and is never removed as bookkeeping.
func (o owned) isBookkeeping(entry os.DirEntry) bool {
	if !entry.Type().IsRegular() {
		return false
	}
	name := entry.Name()
	if isReposFile(name) {
		return o.ReposFile
	}
	if isObjectiveFile(name) {
		return o.ObjectiveFile
	}
	return name == ownedFile || strings.HasPrefix(name, SetupMarkerPrefix)
}

// stray returns the first path under the top-level entry name that
// Orchestrator did not record, or "" when it made all of it. Staged
// attachments count as Orchestrator's. Symlinks are not followed.
func (o owned) stray(folder, name string) (string, error) {
	var found string
	err := filepath.WalkDir(filepath.Join(folder, name), func(path string, _ os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, err := filepath.Rel(folder, path)
		if err != nil {
			return err
		}
		if rel = filepath.ToSlash(rel); !o.Files[rel] && !isAttachmentPath(rel) {
			found = rel
			return filepath.SkipAll
		}
		return nil
	})
	return found, err
}

func readOwned(folder string) (owned, error) {
	o := owned{Repos: map[string]bool{}, Files: map[string]bool{}}
	data, err := os.ReadFile(filepath.Join(folder, ownedFile))
	if errors.Is(err, os.ErrNotExist) {
		return o, nil
	}
	if err != nil {
		return o, errors.Errorf("read %s: %w", ownedFile, err)
	}
	var stored struct {
		Repos         []string `json:"repos"`
		Files         []string `json:"files"`
		ReposFile     bool     `json:"reposFile,omitempty"`
		ObjectiveFile bool     `json:"objectiveFile,omitempty"`
	}
	if err := json.Unmarshal(data, &stored); err != nil {
		return o, errors.Errorf("read %s: %w", ownedFile, err)
	}
	for _, name := range stored.Repos {
		o.Repos[name] = true
	}
	for _, name := range stored.Files {
		o.Files[name] = true
	}
	o.ReposFile = stored.ReposFile
	o.ObjectiveFile = stored.ObjectiveFile
	return o, nil
}

func updateOwned(folder string, change func(*owned)) error {
	o, err := readOwned(folder)
	if err != nil {
		return err
	}
	change(&o)
	stored := struct {
		Repos         []string `json:"repos"`
		Files         []string `json:"files"`
		ReposFile     bool     `json:"reposFile,omitempty"`
		ObjectiveFile bool     `json:"objectiveFile,omitempty"`
	}{Repos: sortedNames(o.Repos), Files: sortedNames(o.Files), ReposFile: o.ReposFile, ObjectiveFile: o.ObjectiveFile}
	data, err := json.Marshal(stored)
	if err != nil {
		return err
	}
	if err := os.WriteFile(filepath.Join(folder, ownedFile), data, 0o600); err != nil {
		return errors.Errorf("write %s: %w", ownedFile, err)
	}
	return nil
}

func sortedNames(set map[string]bool) []string {
	names := make([]string, 0, len(set))
	for name, ok := range set {
		if ok {
			names = append(names, name)
		}
	}
	sort.Strings(names)
	return names
}

// Track runs prepare, which writes Orchestrator's own files into a session
// folder (the agent's hooks, settings and skills), and records every path it
// added, at any depth, so Destroy can remove them later and keep anything the
// agent added beside or inside them. Paths that were already there are not
// claimed. They are recorded even when prepare fails partway.
func (w *Workspace) Track(folder string, prepare func() error) error {
	if err := w.inside(folder); err != nil {
		return err
	}
	before, err := preparedPaths(folder)
	if err != nil {
		return err
	}
	prepareErr := prepare()
	after, err := preparedPaths(folder)
	if err != nil {
		return errors.Join(prepareErr, err)
	}
	var added []string
	for path := range after {
		if !before[path] {
			added = append(added, path)
		}
	}
	if len(added) == 0 {
		return prepareErr
	}
	if err := updateOwned(folder, func(o *owned) {
		for _, path := range added {
			o.Files[path] = true
		}
	}); err != nil {
		return errors.Join(prepareErr, err)
	}
	return prepareErr
}

// preparedPaths lists every path in folder that preparing an agent could have
// made, relative and with forward slashes. Repos (any top-level folder with a
// .git) and Orchestrator's own bookkeeping (including REPOS.md) are skipped. Symlinks are listed,
// not followed.
func preparedPaths(folder string) (map[string]bool, error) {
	entries, err := os.ReadDir(folder)
	if err != nil {
		return nil, err
	}
	ledger, err := readOwned(folder)
	if err != nil {
		return nil, err
	}
	paths := map[string]bool{}
	for _, entry := range entries {
		name := entry.Name()
		if ledger.isBookkeeping(entry) {
			continue
		}
		top := filepath.Join(folder, name)
		if entry.IsDir() {
			if _, err := os.Lstat(filepath.Join(top, ".git")); err == nil {
				continue
			}
		}
		err := filepath.WalkDir(top, func(path string, _ os.DirEntry, err error) error {
			if err != nil {
				return err
			}
			rel, err := filepath.Rel(folder, path)
			if err != nil {
				return err
			}
			paths[filepath.ToSlash(rel)] = true
			return nil
		})
		if err != nil {
			return nil, err
		}
	}
	return paths, nil
}

// ReleaseOwned removes, from a session folder that holds no repos, every
// top-level entry Track recorded Orchestrator made, and then the record
// itself, so a scratch teardown that follows sees only the agent's own files.
// An entry the agent wrote inside of is kept whole, and so is the record while
// anything it lists is still there.
func (w *Workspace) ReleaseOwned(folder string) error {
	if err := w.inside(folder); err != nil {
		return err
	}
	o, err := readOwned(folder)
	if err != nil {
		return err
	}
	entries, err := os.ReadDir(folder)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	kept := false
	for _, entry := range entries {
		name := entry.Name()
		if !o.Files[name] {
			continue
		}
		stray, err := o.stray(folder, name)
		if err != nil {
			return err
		}
		if stray != "" {
			kept = true
			continue
		}
		if err := os.RemoveAll(filepath.Join(folder, name)); err != nil {
			return err
		}
	}
	if kept {
		return nil
	}
	if err := os.Remove(filepath.Join(folder, ownedFile)); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return nil
}
