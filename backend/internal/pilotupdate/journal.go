package pilotupdate

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

// Swap is one replaced path. Old is where the previous copy went.
type Swap struct {
	Target string `json:"target"`
	Old    string `json:"old,omitempty"` // empty when Target did not exist before
	Staged string `json:"staged"`
}

// Journal records the last apply, so rollback knows what to undo.
type Journal struct {
	SHA      string    `json:"sha"`
	Previous string    `json:"previous,omitempty"`
	Status   string    `json:"status"` // swapping, installed, rolledBack
	At       time.Time `json:"at"`
	Swaps    []Swap    `json:"swaps"`
}

func journalPath(root string) string { return filepath.Join(root, "applied.json") }

func readJournal(root string) (Journal, error) {
	data, err := os.ReadFile(journalPath(root))
	if err != nil {
		return Journal{}, err
	}
	var j Journal
	if err := json.Unmarshal(data, &j); err != nil {
		return Journal{}, errorf("applied.json is not valid: %w", err)
	}
	return j, nil
}

func writeJournal(root string, j Journal) error {
	data, err := json.MarshalIndent(j, "", "  ")
	if err != nil {
		return err
	}
	tmp := journalPath(root) + ".tmp"
	if err := os.WriteFile(tmp, append(data, '\n'), 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, journalPath(root))
}

// swapIn moves each staged path into place and keeps the old copy next to it.
// If one step fails, it undoes the steps that it did and returns the error.
// rename is os.Rename; tests replace it.
func swapIn(rename func(a, b string) error, swaps []Swap) (done []Swap, err error) {
	for _, s := range swaps {
		if s.Old != "" {
			if err := rename(s.Target, s.Old); err != nil {
				undoSwaps(rename, done)
				return nil, errorf("cannot move %s aside: %w. A program may still use it", s.Target, err)
			}
		}
		if err := rename(s.Staged, s.Target); err != nil {
			if s.Old != "" {
				_ = rename(s.Old, s.Target)
			}
			undoSwaps(rename, done)
			return nil, errorf("cannot put %s in place: %w", s.Target, err)
		}
		done = append(done, s)
	}
	return done, nil
}

// undoSwaps puts the old copies back, last swap first. The new copy goes back
// to its staging path, so the build stays available. It reports the first
// failure but keeps going.
func undoSwaps(rename func(a, b string) error, swaps []Swap) error {
	var first error
	for i := len(swaps) - 1; i >= 0; i-- {
		s := swaps[i]
		if err := rename(s.Target, s.Staged); err != nil && first == nil {
			first = errorf("cannot move %s back to staging: %w", s.Target, err)
		}
		if s.Old != "" {
			if err := rename(s.Old, s.Target); err != nil && first == nil {
				first = errorf("cannot restore %s: %w", s.Target, err)
			}
		}
	}
	return first
}

// pruneOld deletes old copies of target beyond the newest keep. A copy that a
// running program still uses cannot be deleted. It stays for the next time.
func pruneOld(target string, keep int) {
	matches, _ := filepath.Glob(target + ".*.old")
	if len(matches) <= keep {
		return
	}
	type item struct {
		path string
		mod  time.Time
	}
	var items []item
	for _, m := range matches {
		if info, err := os.Stat(m); err == nil {
			items = append(items, item{m, info.ModTime()})
		}
	}
	sort.Slice(items, func(i, j int) bool { return items[i].mod.After(items[j].mod) })
	for _, it := range items[min(keep, len(items)):] {
		_ = os.RemoveAll(it.path)
	}
}

func oldName(target, previous string, now time.Time) string {
	tag := short(previous)
	if tag == "" {
		tag = "unknown" + now.UTC().Format("20060102T150405")
	}
	return target + "." + strings.ReplaceAll(tag, string(filepath.Separator), "_") + ".old"
}

var errNoJournal = errors.New("no apply to roll back")
