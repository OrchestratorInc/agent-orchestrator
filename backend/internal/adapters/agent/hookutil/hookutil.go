// Package hookutil holds small filesystem helpers shared by the agent hook
// installers (claude-code, codex, opencode). It centralizes the atomic-write
// primitive so every adapter writes hook config the same crash-safe way.
package hookutil

import (
	"bytes"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/skillassets"
)

// GitignoreSentinel marks a workspace .gitignore as AO-managed so
// EnsureWorkspaceGitignore can rewrite its own file idempotently while never
// touching a user- or repo-provided .gitignore at the same path.
const GitignoreSentinel = "# managed by agent-orchestrator: AO hook files stay out of git status"

// bugTriageMarkerFile sits inside the skill folder because the skills folder's
// .gitignore belongs to the using-ao install, which rewrites it. The marker is
// written before the skill, and the folder is never cleared, so an install that
// fails partway still carries the marker and the next one repairs it.
const (
	bugTriageMarkerFile = ".ao-managed"
	bugTriageSentinel   = "agent-orchestrator: managed bug-triage skill"
)

// InstallBugTriageSkill writes AO's bug-triage skill into a harness's skills
// folder. Unlike using-ao, the name is generic: a project may have its own
// bug-triage, so a folder AO does not own stays and the session still starts.
// An empty folder (an install that stopped before its marker) is nobody's,
// even if that install left one of AtomicWriteFile's temp files, which the
// install then removes.
func InstallBugTriageSkill(skillsDir string) error {
	skillDir := filepath.Join(skillsDir, skillassets.BugTriageSkillName)
	if _, err := os.Lstat(skillDir); err == nil {
		managed, err := bugTriageManaged(skillDir)
		if err != nil {
			return err
		}
		if !managed {
			entries, err := os.ReadDir(skillDir)
			if err != nil {
				return errors.Errorf("read bug-triage skill: %w", err)
			}
			// A temp file left by a write killed before the marker landed does
			// not make the folder the project's.
			for _, entry := range entries {
				if !strings.HasPrefix(entry.Name(), ".ao-tmp-") {
					return nil
				}
			}
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return errors.Errorf("stat bug-triage skill: %w", err)
	}
	if err := os.MkdirAll(skillDir, 0o750); err != nil {
		return errors.Errorf("create bug-triage skill: %w", err)
	}
	// Temp files from an interrupted write would stay untracked in git status.
	// ReadDir, not Glob: the workspace path may hold pattern characters.
	entries, err := os.ReadDir(skillDir)
	if err != nil {
		return errors.Errorf("read bug-triage skill: %w", err)
	}
	for _, entry := range entries {
		if !strings.HasPrefix(entry.Name(), ".ao-tmp-") {
			continue
		}
		if err := os.Remove(filepath.Join(skillDir, entry.Name())); err != nil && !errors.Is(err, os.ErrNotExist) {
			return errors.Errorf("remove bug-triage temp file: %w", err)
		}
	}
	if err := AtomicWriteFile(filepath.Join(skillDir, bugTriageMarkerFile), []byte(bugTriageSentinel+"\n"), 0o600); err != nil {
		return errors.Errorf("write bug-triage marker: %w", err)
	}
	if err := AtomicWriteFile(filepath.Join(skillDir, "SKILL.md"), skillassets.BugTriageSkill(), 0o600); err != nil {
		return errors.Errorf("write bug-triage skill: %w", err)
	}
	if err := EnsureWorkspaceGitignore(skillDir, "SKILL.md", bugTriageMarkerFile); err != nil {
		return errors.Errorf("bug-triage gitignore: %w", err)
	}
	return nil
}

// UninstallBugTriageSkill removes the skill only when AO's marker owns it.
func UninstallBugTriageSkill(skillsDir string) error {
	skillDir := filepath.Join(skillsDir, skillassets.BugTriageSkillName)
	managed, err := bugTriageManaged(skillDir)
	if err != nil || !managed {
		return err
	}
	if err := os.RemoveAll(skillDir); err != nil {
		return errors.Errorf("remove bug-triage skill: %w", err)
	}
	return nil
}

func bugTriageManaged(skillDir string) (bool, error) {
	data, err := os.ReadFile(filepath.Join(skillDir, bugTriageMarkerFile)) //nolint:gosec // path is rooted in the caller-owned workspace
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, errors.Errorf("read bug-triage marker: %w", err)
	}
	return strings.Contains(string(data), bugTriageSentinel), nil
}

// CopilotAgentProfileSentinel marks a Copilot custom-agent profile as
// AO-managed so writers and scratch-workspace readers share one ownership
// marker.
const CopilotAgentProfileSentinel = "<!-- managed by agent-orchestrator: copilot agent profile -->"

// EnsureWorkspaceGitignore writes a self-ignoring .gitignore into dir covering
// the named AO-installed files. Hook files land in fresh session worktrees as
// untracked files, and `git worktree remove` (without --force) refuses on ANY
// untracked file — without this ignore, AO's own hook files would make every
// session workspace permanently undeletable. The patterns are anchored to dir
// and name only AO's files, so anything else an agent drops in the same
// directory still counts as dirt and keeps blocking teardown.
//
// A .gitignore at the same path that lacks the sentinel is the project's and
// is left untouched. The repository's info/exclude then takes the names only
// AO writes (aoOwnedPath), since it covers every worktree of the repository;
// any other name keeps the worktree dirty.
func EnsureWorkspaceGitignore(dir string, names ...string) error {
	path := filepath.Join(dir, ".gitignore")
	existing, err := os.ReadFile(path) //nolint:gosec // path built from caller-owned workspace dir
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return errors.Errorf("read %s: %w", path, err)
	}
	if err == nil && !strings.Contains(string(existing), GitignoreSentinel) {
		return excludeFromGit(dir, names)
	}
	var b strings.Builder
	b.WriteString(GitignoreSentinel)
	b.WriteString("\n/.gitignore\n")
	for _, name := range names {
		b.WriteString("/")
		b.WriteString(filepath.ToSlash(name))
		b.WriteString("\n")
	}
	if err := os.MkdirAll(dir, 0o750); err != nil {
		return errors.Errorf("create %s: %w", dir, err)
	}
	if err := AtomicWriteFile(path, []byte(b.String()), 0o600); err != nil {
		return errors.Errorf("write %s: %w", path, err)
	}
	return nil
}

// statRegularFile returns the FileInfo for path if it names an existing regular
// file (not a directory). Otherwise it returns nil, false.
func statRegularFile(path string) (os.FileInfo, bool) {
	info, err := os.Stat(path)
	if err != nil || info.IsDir() {
		return nil, false
	}
	return info, true
}

// FileExists reports whether path names an existing regular file (not a
// directory). It does not check the exec bit — callers that need to verify
// executability should use IsExecutableFile instead.
func FileExists(path string) bool {
	_, ok := statRegularFile(path)
	return ok
}

// IsExecutableFile reports whether path names an existing regular file (not a
// directory) whose owner exec bit is set on Unix. On Windows it behaves
// identically to FileExists because os.Stat does not expose a reliable execute
// permission; Windows candidates carry explicit .cmd/.exe extensions instead.
func IsExecutableFile(path string) bool {
	info, ok := statRegularFile(path)
	if !ok {
		return false
	}
	if runtime.GOOS != "windows" && info.Mode().Perm()&0o100 == 0 {
		return false
	}
	return true
}

// AtomicWriteFile writes data to path via a temp file in the same directory
// followed by a rename, so a crash or signal mid-write can't leave a truncated
// or empty file that the agent then fails to parse (silently disabling hooks).
func AtomicWriteFile(path string, data []byte, perm os.FileMode) error {
	tmp, err := os.CreateTemp(filepath.Dir(path), ".ao-tmp-*")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	defer func() { _ = os.Remove(tmpName) }() // no-op once renamed
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Chmod(perm); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	return renameWithRetry(tmpName, path)
}

// Windows refuses to replace a file that another process holds open without
// FILE_SHARE_DELETE (an agent, editor, indexer or antivirus reading the hook
// config), failing the rename with a sharing, lock or access-denied error
// until that handle closes. Retry only those errors, and only briefly: the
// temp file stays prepared, the target keeps its old contents until the one
// rename that succeeds, and every other error returns on the first attempt.
// Elsewhere nothing is retried. Vars so tests can drive the loop without
// holding real locks.
var (
	// 12 tries, 11 sleeps: 10+20+40+80+160+250×6 = 1810ms at most.
	renameAttempts   = 12
	renameBackoff    = 10 * time.Millisecond
	renameBackoffCap = 250 * time.Millisecond
	renameFile       = os.Rename
	renameRetryable  = isTransientRenameError
	renameSleep      = time.Sleep
)

func renameWithRetry(source, target string) error {
	delay := renameBackoff
	for attempt := 1; ; attempt++ {
		err := renameFile(source, target)
		if err == nil || attempt >= renameAttempts || !renameRetryable(err) {
			return err
		}
		renameSleep(delay)
		delay = min(delay*2, renameBackoffCap)
	}
}

// FinalAssistantTextJS is shared by the JavaScript extensions AO installs for
// agents whose run-end event carries the conversation.
const FinalAssistantTextJS = `// The run's final assistant text. The event shape is the agent's, so anything
// unexpected only means "no text".
function finalAssistantText(event) {
  try {
    for (const message of [...(event?.messages ?? [])].reverse()) {
      if (message?.role !== "assistant") continue;
      const parts = typeof message.content === "string" ? [{ type: "text", text: message.content }] : message.content;
      const text = (Array.isArray(parts) ? parts : []).filter((part) => part?.type === "text" && typeof part.text === "string").map((part) => part.text).join("\n");
      if (text.trim()) return text;
    }
  } catch {}
  return "";
}
`

// ReadJSONLTail returns the complete records in the last window bytes of a
// JSON Lines transcript: a record cut by the window's start, and one the
// harness has not finished writing, are dropped. A path that is not a regular
// file yields no records.
func ReadJSONLTail(path string, window int64) ([]byte, error) {
	file, err := os.Open(path) //nolint:gosec // a transcript path reported by the harness's own hook
	if err != nil {
		return nil, err
	}
	defer func() { _ = file.Close() }()
	info, err := file.Stat()
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() {
		return nil, nil
	}
	offset := info.Size() - window
	if offset < 0 {
		offset = 0
	}
	data, err := io.ReadAll(io.NewSectionReader(file, offset, info.Size()-offset))
	if err != nil {
		return nil, err
	}
	if offset > 0 {
		first := bytes.IndexByte(data, '\n')
		if first < 0 {
			return nil, nil
		}
		data = data[first+1:]
	}
	last := bytes.LastIndexByte(data, '\n')
	if last < 0 {
		return nil, nil
	}
	return data[:last+1], nil
}

var excludeLocks sync.Map

// LockExclude serialises edits to one repository's info/exclude within this
// process. It returns the unlock.
func LockExclude(excludePath string) func() {
	key := filepath.Clean(excludePath)
	if dir, err := filepath.EvalSymlinks(filepath.Dir(key)); err == nil {
		key = filepath.Join(dir, filepath.Base(key))
	} else if dir, err := filepath.EvalSymlinks(filepath.Dir(filepath.Dir(key))); err == nil {
		key = filepath.Join(dir, "info", filepath.Base(key))
	}
	lock, _ := excludeLocks.LoadOrStore(key, &sync.Mutex{})
	mu, _ := lock.(*sync.Mutex)
	mu.Lock()
	return mu.Unlock
}

// excludeFromGit adds dir's names to the info/exclude of the repository dir is
// in, anchored at its worktree root. Outside a repository it does nothing.
func excludeFromGit(dir string, names []string) error {
	root, commonDir, ok := gitRepository(dir)
	if !ok {
		return nil
	}
	rel, err := filepath.Rel(root, dir)
	if err != nil {
		return errors.Errorf("place %s in its repository: %w", dir, err)
	}
	if rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return nil
	}
	excludePath := filepath.Join(commonDir, "info", "exclude")
	defer LockExclude(excludePath)()
	existing, err := os.ReadFile(excludePath) //nolint:gosec // path derived from the workspace .git metadata
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return errors.Errorf("read %s: %w", excludePath, err)
	}
	present := map[string]bool{}
	for _, line := range strings.Split(string(existing), "\n") {
		present[strings.TrimSpace(line)] = true
	}
	var add []string
	for _, name := range names {
		if !aoOwnedPath(filepath.Join(rel, name)) {
			continue
		}
		pattern := "/" + filepath.ToSlash(filepath.Join(rel, name))
		if strings.HasSuffix(name, "/") {
			pattern += "/"
		}
		if !present[pattern] {
			present[pattern] = true
			add = append(add, pattern)
		}
	}
	if len(add) == 0 {
		return nil
	}
	body := string(existing)
	if body != "" && !strings.HasSuffix(body, "\n") {
		body += "\n"
	}
	if !present[GitignoreSentinel] {
		body += GitignoreSentinel + "\n"
	}
	body += strings.Join(add, "\n") + "\n"
	if err := os.MkdirAll(filepath.Dir(excludePath), 0o750); err != nil {
		return errors.Errorf("create %s: %w", filepath.Dir(excludePath), err)
	}
	return AtomicWriteFile(excludePath, []byte(body), 0o600)
}

// aoOwnedPath reports whether a workspace path can only be AO's: it passes
// through AO's using-ao skill or names an AO marker or AO-prefixed file.
func aoOwnedPath(rel string) bool {
	for _, part := range strings.Split(filepath.ToSlash(rel), "/") {
		lower := strings.ToLower(part)
		if lower == "using-ao" || strings.Contains(lower, "ao-managed") ||
			strings.HasPrefix(strings.TrimPrefix(lower, "."), "ao-") || strings.HasPrefix(strings.TrimPrefix(lower, "."), "ao_") {
			return true
		}
	}
	return false
}

// gitRepository finds the worktree root above dir and its repository's common git directory.
func gitRepository(dir string) (root, commonDir string, ok bool) {
	for current := filepath.Clean(dir); ; current = filepath.Dir(current) {
		gitPath := filepath.Join(current, ".git")
		if info, err := os.Lstat(gitPath); err == nil {
			gitDir := gitPath
			if !info.IsDir() {
				data, err := os.ReadFile(gitPath) //nolint:gosec // the workspace's own .git file
				text, found := strings.CutPrefix(strings.TrimSpace(string(data)), "gitdir:")
				if err != nil || !found || strings.TrimSpace(text) == "" {
					return "", "", false
				}
				gitDir = strings.TrimSpace(text)
				if !filepath.IsAbs(gitDir) {
					gitDir = filepath.Join(current, gitDir)
				}
			}
			commonDir = gitDir
			if data, err := os.ReadFile(filepath.Join(gitDir, "commondir")); err == nil { //nolint:gosec // the workspace's own git metadata
				if common := strings.TrimSpace(string(data)); common != "" {
					commonDir = common
					if !filepath.IsAbs(common) {
						commonDir = filepath.Join(gitDir, common)
					}
				}
			}
			return current, filepath.Clean(commonDir), true
		}
		if filepath.Dir(current) == current {
			return "", "", false
		}
	}
}
