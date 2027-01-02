// Package skillassets embeds the using-ao skill (the ao CLI catalog), the
// bug-triage skill and the test-suite-setup skill of the Test suite preview, and
// installs them into the AO data dir at daemon boot. Worker sessions run in a
// worktree of whatever project they were spawned in, so a repo-relative
// skills/ path only resolves when that project happens to be the AO repo
// itself. Installing under the data dir gives every session, in any project, a
// stable absolute path to read.
//
// The embedded copy is the single source of truth. Install clobbers the
// on-disk copy on every boot, so a new daemon build always refreshes it and the
// two can never drift; there is no version marker or hash to keep in sync
// because the daemon binary already is the version.
//
// Materialize writes that same embedded tree into an arbitrary destination
// directory (used by the opencode adapter to place the skill where opencode's
// skill tool discovers it under .opencode/skills/).
package skillassets

import (
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"

	"embed"
)

//go:embed using-ao bug-triage test-suite-setup
var files embed.FS

// testSuite is whether installed guides cover the Test suite preview.
var testSuite atomic.Bool

// SetTestSuite sets what the guides installed from now on cover.
func SetTestSuite(on bool) { testSuite.Store(on) }

// SwitchTestSuite also brings the guides that Install wrote in line, without removing them from agents that read them now.
func SwitchTestSuite(dataDir string, on bool) error {
	SetTestSuite(on)
	return errors.Join(write(SkillName, Dir(dataDir)), writeTestSuiteSetup(dataDir))
}

const testSuiteSetupSkill = "test-suite-setup"

// TestSuiteSetupFile is the skill that sets up what a test lacks. It is there only while the preview is on.
func TestSuiteSetupFile(dataDir string) string {
	return filepath.Join(dataDir, "skills", testSuiteSetupSkill, "SKILL.md")
}

func writeTestSuiteSetup(dataDir string) error {
	dir := filepath.Dir(TestSuiteSetupFile(dataDir))
	if testSuite.Load() {
		return materialize(testSuiteSetupSkill, dir)
	}
	return os.RemoveAll(dir)
}

const testSuiteGuide = "using-ao/commands/verify.md"

// forTestSuite leaves out the lines of a guide that are for the other state of the preview.
func forTestSuite(guide []byte, on bool) []byte {
	var kept strings.Builder
	keep := true
	for line := range strings.Lines(string(guide)) {
		switch strings.TrimSpace(line) {
		case "<!-- test suite: on -->":
			keep = on
		case "<!-- test suite: off -->":
			keep = !on
		case "<!-- test suite: end -->":
			keep = true
		default:
			if keep {
				kept.WriteString(line)
			}
		}
	}
	return []byte(kept.String())
}

// SkillName is the installed skill's directory name under <dataDir>/skills.
const SkillName = "using-ao"

// Dir returns the absolute directory the skill installs into for a given data
// dir. Callers building prompts use this so the path they cite always matches
// where Install writes.
func Dir(dataDir string) string {
	return filepath.Join(dataDir, "skills", SkillName)
}

// Install writes the embedded skills into <dataDir>/skills, replacing any
// existing copies. It runs once at daemon boot, before any session
// spawns, so a plain clobber-and-write needs no locking: there are no
// concurrent readers yet. A failure is returned but is non-fatal to boot (the
// skill enhances `ao --help`, it is not load-bearing).
func Install(dataDir string) error {
	if err := Materialize(Dir(dataDir)); err != nil {
		return err
	}
	return errors.Join(MaterializeBugTriage(BugTriageDir(dataDir)), writeTestSuiteSetup(dataDir))
}

// Materialize writes the embedded using-ao skill into destDir (the skill root
// itself, e.g. <dataDir>/skills/using-ao or <workspace>/.opencode/skills/using-ao),
// replacing any existing copy. Callers that need AO-ownership guards must apply
// them before calling Materialize.
func Materialize(destDir string) error {
	return materialize(SkillName, destDir)
}

const (
	managedMarkerFile = ".ao-managed"
	managedSentinel   = "agent-orchestrator: managed using-ao skill"
)

// InstallManaged writes the using-ao skill into skillsDir, an agent's skills
// folder, and returns the skill's path. It replaces only a copy that an earlier
// InstallManaged wrote there.
func InstallManaged(skillsDir string) (string, error) {
	skillDir := filepath.Join(skillsDir, SkillName)
	marker := filepath.Join(skillDir, managedMarkerFile)
	if info, err := os.Lstat(skillDir); err == nil {
		owned, _ := os.ReadFile(marker)
		if !info.IsDir() || !strings.Contains(string(owned), managedSentinel) {
			return "", errors.Errorf("%s exists and Orchestrator did not install it; move it, then run this again", skillDir)
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return "", errors.Errorf("stat skill dir: %w", err)
	}
	if err := Materialize(skillDir); err != nil {
		return "", err
	}
	if err := os.WriteFile(marker, []byte(managedSentinel+"\n"), 0o600); err != nil {
		return "", errors.Errorf("write skill marker: %w", err)
	}
	return skillDir, nil
}

func materialize(name, destDir string) error {
	if strings.TrimSpace(destDir) == "" {
		return errors.Errorf("skillassets.Materialize: destDir is required")
	}
	if err := os.RemoveAll(destDir); err != nil {
		return errors.Errorf("clear skill dir %q: %w", destDir, err)
	}
	return write(name, destDir)
}

func write(name, destDir string) error {
	on := testSuite.Load()
	// embed.FS always uses forward-slash paths rooted at the skill name; strip
	// that prefix and map each entry onto destDir with the platform separator.
	return fs.WalkDir(files, name, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel := strings.TrimPrefix(p, name)
		rel = strings.TrimPrefix(rel, "/")
		target := destDir
		if rel != "" {
			target = filepath.Join(destDir, filepath.FromSlash(rel))
		}
		if d.IsDir() {
			return os.MkdirAll(target, 0o750)
		}
		if p == testSuiteGuide && !on {
			return os.RemoveAll(target)
		}
		b, err := files.ReadFile(p)
		if err != nil {
			return errors.Errorf("read embedded %q: %w", p, err)
		}
		if err := os.WriteFile(target, forTestSuite(b, on), 0o600); err != nil {
			return errors.Errorf("write %q: %w", target, err)
		}
		return nil
	})
}
