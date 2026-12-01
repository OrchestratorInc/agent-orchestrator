package botrepos

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
)

// ownedFile records, in a session folder, what Orchestrator put there, so a
// non-forced Destroy removes only that and keeps anything the agent made.
const ownedFile = ".ao-owned.json"

// SetupMarkerPrefix starts the name of the file that marks a repo whose setup
// is still owed. Destroy treats these files as Orchestrator's.
const SetupMarkerPrefix = ".setup-pending-"

type owned struct {
	// Repos are the worktrees Ensure placed, by name.
	Repos map[string]bool `json:"repos"`
	// Files are the other entries Orchestrator made while preparing the
	// folder for its agent, such as hook and skill folders.
	Files map[string]bool `json:"files"`
}

func readOwned(folder string) (owned, error) {
	o := owned{Repos: map[string]bool{}, Files: map[string]bool{}}
	data, err := os.ReadFile(filepath.Join(folder, ownedFile))
	if errors.Is(err, os.ErrNotExist) {
		return o, nil
	}
	if err != nil {
		return o, fmt.Errorf("read %s: %w", ownedFile, err)
	}
	var stored struct {
		Repos []string `json:"repos"`
		Files []string `json:"files"`
	}
	if err := json.Unmarshal(data, &stored); err != nil {
		return o, fmt.Errorf("read %s: %w", ownedFile, err)
	}
	for _, name := range stored.Repos {
		o.Repos[name] = true
	}
	for _, name := range stored.Files {
		o.Files[name] = true
	}
	return o, nil
}

func updateOwned(folder string, change func(*owned)) error {
	o, err := readOwned(folder)
	if err != nil {
		return err
	}
	change(&o)
	stored := struct {
		Repos []string `json:"repos"`
		Files []string `json:"files"`
	}{Repos: sortedNames(o.Repos), Files: sortedNames(o.Files)}
	data, err := json.Marshal(stored)
	if err != nil {
		return err
	}
	if err := os.WriteFile(filepath.Join(folder, ownedFile), data, 0o600); err != nil {
		return fmt.Errorf("write %s: %w", ownedFile, err)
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
// folder (the agent's hooks, settings and skills), and records every entry it
// added to the folder's top level, so Destroy can remove them later. Entries
// that were already there are not claimed. They are recorded even when
// prepare fails partway.
func (w *Workspace) Track(folder string, prepare func() error) error {
	if err := w.inside(folder); err != nil {
		return err
	}
	before, err := topLevelNames(folder)
	if err != nil {
		return err
	}
	prepareErr := prepare()
	after, err := topLevelNames(folder)
	if err != nil {
		return errors.Join(prepareErr, err)
	}
	var added []string
	for name := range after {
		if !before[name] && name != ownedFile {
			added = append(added, name)
		}
	}
	if len(added) == 0 {
		return prepareErr
	}
	if err := updateOwned(folder, func(o *owned) {
		for _, name := range added {
			o.Files[name] = true
		}
	}); err != nil {
		return errors.Join(prepareErr, err)
	}
	return prepareErr
}

func topLevelNames(folder string) (map[string]bool, error) {
	entries, err := os.ReadDir(folder)
	if err != nil {
		return nil, err
	}
	names := make(map[string]bool, len(entries))
	for _, entry := range entries {
		names[entry.Name()] = true
	}
	return names, nil
}
