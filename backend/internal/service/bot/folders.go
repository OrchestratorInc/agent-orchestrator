package bot

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/gitdefault"
	aoprocess "github.com/aoagents/agent-orchestrator/backend/internal/process"
)

// A folder the user picks for a bot is not always a git repo. These helpers
// turn an empty folder, or one with files, into a repo a bot can add, with
// `main` as its default branch and one initial commit, and optionally give it
// a remote. They are the bot's own copy: the project flow's repository setup
// is not called, so neither path depends on the other.

// FolderKind is what a picked folder is, for adding it to a bot.
type FolderKind string

const (
	// FolderRepo is the top of a git repo with at least one commit: it can be
	// added to a bot as it is.
	FolderRepo FolderKind = "repo"
	// FolderEmpty has nothing in it (operating-system clutter such as
	// .DS_Store aside). It is made a repo without asking.
	FolderEmpty FolderKind = "empty"
	// FolderFiles has files but no git. It is made a repo only after the user
	// confirms, since every file in it goes into the initial commit.
	FolderFiles FolderKind = "files"
	// FolderUnborn is a git repo with no commit yet. It gets its initial
	// commit after the user confirms, on the branch it already has.
	FolderUnborn FolderKind = "unborn"
	// FolderInsideRepo is a folder inside a git repo. RepoRoot names the top,
	// which is what should be added instead; it is never made a repo itself.
	FolderInsideRepo FolderKind = "inside_repo"
	// FolderUnsupported is a bare repo or git metadata git cannot read.
	FolderUnsupported FolderKind = "unsupported"
)

// FolderFacts describe a picked folder. Nothing is written to find them.
type FolderFacts struct {
	Path string     `json:"path"`
	Kind FolderKind `json:"kind"`
	// RepoRoot is the repo's top folder when Kind is inside_repo.
	RepoRoot string `json:"repoRoot,omitempty"`
	// NeedsConfirm is true when making the folder a repo commits files the
	// user already has (files, unborn).
	NeedsConfirm bool `json:"needsConfirm"`
	// HasGitignore is true when the folder already has a .gitignore; no
	// .gitignore is suggested then.
	HasGitignore bool `json:"hasGitignore"`
	// SuggestedGitignore is a .gitignore the user may accept or edit before
	// the initial commit. It is only a suggestion: InitFolder writes a
	// .gitignore only when the request carries one.
	SuggestedGitignore string `json:"suggestedGitignore,omitempty"`
	// NestedRepos are git repos inside the folder, relative to it. A folder
	// with any cannot be made a repo: they would be committed as bare links.
	NestedRepos []string `json:"nestedRepos,omitempty"`
	// OriginURL is set for a repo that already has an origin remote.
	OriginURL string `json:"originUrl,omitempty"`
}

// InitFolderInput makes a folder a repo.
type InitFolderInput struct {
	Path string `json:"path"`
	// Confirm is the user's yes for a folder whose files go into the initial
	// commit (kind files or unborn). An empty folder needs none.
	Confirm bool `json:"confirm"`
	// Gitignore, when set, is written as the folder's .gitignore before the
	// initial commit: the suggestion as the user accepted or edited it. It is
	// refused if the folder already has a .gitignore.
	Gitignore *string `json:"gitignore,omitempty"`
	// onStep, when set, hears each setup step (git_init, gitignore,
	// first_commit) as it starts.
	onStep func(step string)
}

// RemoteInput gives a bot-ready repo an origin remote. Exactly one of URL and
// GitHub is set.
type RemoteInput struct {
	Path   string        `json:"path"`
	URL    string        `json:"url,omitempty"`
	GitHub *GitHubRemote `json:"github,omitempty"`
	// onStep, when set, hears github_created and pushed as each starts.
	onStep func(step string)
}

// GitHubRemote creates a new GitHub repository with the gh CLI, makes it the
// origin and pushes the current branch to it.
type GitHubRemote struct {
	Owner string `json:"owner"`
	Name  string `json:"name"`
	// Private defaults to true.
	Private *bool `json:"private,omitempty"`
}

// Folder errors. The API maps each to a 4xx.
var (
	ErrFolderUnsafe         = errors.New("this folder is too broad to make a repo; pick a project folder")
	ErrFolderNeedsConfirm   = errors.New("this folder has files; confirm to commit them in a new repo")
	ErrFolderNotInitable    = errors.New("this folder cannot be made a repo")
	ErrFolderHasGitignore   = errors.New("this folder already has a .gitignore")
	ErrFolderNestedRepos    = errors.New("this folder has git repos inside it; add those repos instead")
	ErrRemoteInvalid        = errors.New("give either a remote URL or a GitHub owner and name")
	ErrRemoteExists         = errors.New("this repo already has an origin remote")
	ErrRemoteNeedsCommit    = errors.New("this folder is not a repo with a commit yet")
	ErrRemoteCreateFailed   = errors.New("could not create the remote repository")
	ErrRemotePushFailed     = errors.New("the remote was added, but the first push failed")
	errFolderInitGitFailure = errors.New("git could not make this folder a repo")
	// ErrFolderPath is a path that is not an absolute path to a folder.
	ErrFolderPath = errors.New("pick a folder by its absolute path")
)

// osClutter is what an otherwise empty folder may hold and still count as
// empty. It is never committed: an empty folder's initial commit is empty.
var osClutter = map[string]bool{".DS_Store": true, "Thumbs.db": true, "desktop.ini": true}

// gitignoreHints map a top-level entry to the .gitignore line suggested when
// it is present. Only the folder's top level is read, so a large folder is
// inspected quickly.
var gitignoreHints = []struct {
	name, line string
}{
	{".DS_Store", ".DS_Store"},
	{".env", ".env"},
	{".venv", ".venv/"},
	{"venv", "venv/"},
	{"__pycache__", "__pycache__/"},
	{"node_modules", "node_modules/"},
	{".next", ".next/"},
	{"dist", "dist/"},
	{"build", "build/"},
	{"target", "target/"},
	{".idea", ".idea/"},
	{"Thumbs.db", "Thumbs.db"},
}

// InspectFolder says what a picked folder is and what making it a bot repo
// would take. It never changes the folder.
func (s *Service) InspectFolder(ctx context.Context, path string) (FolderFacts, error) {
	return s.git.inspectFolder(ctx, path)
}

// InitFolder makes a picked folder a repo a bot can add: `git init` with
// `main` as its default branch, then one initial commit. An empty folder gets
// an empty commit. A folder with files needs Confirm, commits every file in
// it, and gets a .gitignore only when the request carries one. A failure
// removes what it made, so the folder is as it was.
func (s *Service) InitFolder(ctx context.Context, in InitFolderInput) (FolderFacts, error) {
	return s.git.initFolder(ctx, in, false)
}

// SetRemote gives a repo an origin remote, by URL or by creating a GitHub
// repository. A remote is optional: without one, a bot's sessions branch and
// commit locally. Bot repos at that path pick up the new origin.
func (s *Service) SetRemote(ctx context.Context, in RemoteInput) (FolderFacts, error) {
	facts, err := s.git.setRemote(ctx, in)
	if err != nil {
		return FolderFacts{}, err
	}
	s.refreshOrigins(ctx, facts.Path)
	return facts, nil
}

// refreshOrigins re-reads the repo at path for every bot that has it, so a
// remote added after the repo joined a bot is the repo's identity from then
// on. A failure is only logged: the next repo change reads it again.
func (s *Service) refreshOrigins(ctx context.Context, path string) {
	bots, err := s.List(ctx)
	if err != nil {
		s.logger.Warn("bot remote: list bots", "error", err)
		return
	}
	for _, bot := range bots {
		repos, err := s.store.ListBotRepos(ctx, bot.ID)
		if err != nil {
			s.logger.Warn("bot remote: list repos", "bot", bot.ID, "error", err)
			continue
		}
		changed := false
		inputs := make([]RepoInput, 0, len(repos))
		for _, repo := range repos {
			inputs = append(inputs, RepoInput{Name: repo.Name, Path: repo.Path, Setup: repo.Setup})
			if samePath(repo.Path, path) {
				changed = true
			}
		}
		if !changed {
			continue
		}
		if _, err := s.ReplaceRepos(ctx, bot.ID, inputs); err != nil {
			s.logger.Warn("bot remote: refresh repos", "bot", bot.ID, "error", err)
		}
	}
}

// folderGit runs the git and gh commands the folder helpers need. Tests swap
// gh out; git always runs for real.
type folderGit struct {
	gh func(ctx context.Context, dir string, args ...string) (string, error)
}

func (g folderGit) inspectFolder(ctx context.Context, raw string) (FolderFacts, error) {
	path, err := cleanFolderPath(raw)
	if err != nil {
		return FolderFacts{}, err
	}
	info, err := os.Stat(path)
	if err != nil {
		return FolderFacts{}, err
	}
	if !info.IsDir() {
		return FolderFacts{}, ErrFolderPath
	}
	ctx, cancel := context.WithTimeout(ctx, repoInspectTimeout)
	defer cancel()

	facts := FolderFacts{Path: path}
	_, gitErr := os.Lstat(filepath.Join(path, ".git"))
	hasGitMeta := gitErr == nil
	if bare, _ := gitOutput(ctx, path, "rev-parse", "--is-bare-repository"); bare == "true" {
		facts.Kind = FolderUnsupported
		return facts, nil
	}
	top, topErr := gitOutput(ctx, path, "rev-parse", "--show-toplevel")
	switch {
	case topErr == nil && !samePath(top, path):
		facts.Kind = FolderInsideRepo
		facts.RepoRoot = top
		return facts, nil
	case topErr == nil:
		if origin, err := gitOutput(ctx, path, "remote", "get-url", "origin"); err == nil {
			facts.OriginURL = origin
		}
		if _, err := gitOutput(ctx, path, "rev-parse", "--verify", "--quiet", "HEAD"); err == nil {
			facts.Kind = FolderRepo
			return facts, nil
		}
		facts.Kind = FolderUnborn
	case hasGitMeta:
		facts.Kind = FolderUnsupported
		return facts, nil
	}

	entries, err := os.ReadDir(path)
	if err != nil {
		return FolderFacts{}, err
	}
	content := false
	present := make(map[string]bool, len(entries))
	for _, entry := range entries {
		present[entry.Name()] = true
		if entry.Name() == ".git" || osClutter[entry.Name()] {
			continue
		}
		content = true
	}
	facts.HasGitignore = present[".gitignore"]
	if facts.Kind == "" {
		if !content {
			facts.Kind = FolderEmpty
			return facts, nil
		}
		facts.Kind = FolderFiles
	}
	facts.NeedsConfirm = true
	nested, err := nestedRepos(path)
	if err != nil {
		return FolderFacts{}, err
	}
	facts.NestedRepos = nested
	if !facts.HasGitignore {
		facts.SuggestedGitignore = suggestGitignore(present)
	}
	return facts, nil
}

// suggestGitignore lists the hinted entries present at the folder's top
// level. Nothing present gives no suggestion.
func suggestGitignore(present map[string]bool) string {
	var lines []string
	for _, hint := range gitignoreHints {
		if present[hint.name] {
			lines = append(lines, hint.line)
		}
	}
	// Local env files (.env.local, .env.production) usually hold keys too.
	for name := range present {
		if strings.HasPrefix(name, ".env.") {
			lines = append(lines, ".env.*")
			break
		}
	}
	if len(lines) == 0 {
		return ""
	}
	return strings.Join(lines, "\n") + "\n"
}

// initFolder makes path a repo. inBotData is set only for a bot's own scratch
// folder, which lives under AO's data folder that is otherwise refused.
func (g folderGit) initFolder(ctx context.Context, in InitFolderInput, inBotData bool) (_ FolderFacts, retErr error) {
	path, err := cleanFolderPath(in.Path)
	if err != nil {
		return FolderFacts{}, err
	}
	if !inBotData {
		if err := checkFolderSafe(path); err != nil {
			return FolderFacts{}, err
		}
	}
	facts, err := g.inspectFolder(ctx, path)
	if err != nil {
		return FolderFacts{}, err
	}
	switch facts.Kind {
	case FolderRepo:
		return facts, nil
	case FolderEmpty:
	case FolderFiles, FolderUnborn:
		if !in.Confirm {
			return facts, ErrFolderNeedsConfirm
		}
	default:
		return facts, fmt.Errorf("%w: it is %s", ErrFolderNotInitable, facts.Kind)
	}
	if len(facts.NestedRepos) > 0 {
		return facts, fmt.Errorf("%w: %s", ErrFolderNestedRepos, strings.Join(facts.NestedRepos, ", "))
	}
	if in.Gitignore != nil && facts.HasGitignore {
		return facts, ErrFolderHasGitignore
	}

	gitignorePath := filepath.Join(path, ".gitignore")
	wroteGitignore := false
	madeGit := facts.Kind != FolderUnborn
	defer func() {
		if retErr == nil {
			return
		}
		if wroteGitignore {
			_ = os.Remove(gitignorePath)
		}
		if madeGit {
			_ = os.RemoveAll(filepath.Join(path, ".git"))
		}
	}()

	step := func(id string) {
		if in.onStep != nil {
			in.onStep(id)
		}
	}
	if madeGit {
		step("git_init")
		if _, err := gitOutput(ctx, path, "init", "--quiet", "-b", domain.DefaultBranchName); err != nil {
			return facts, fmt.Errorf("%w: init: %w", errFolderInitGitFailure, err)
		}
	}
	if err := gitdefault.New("git", nil).RecordInitialBranch(ctx, path); err != nil {
		return facts, fmt.Errorf("%w: %w", errFolderInitGitFailure, err)
	}
	if in.Gitignore != nil && strings.TrimSpace(*in.Gitignore) != "" {
		step("gitignore")
		content := *in.Gitignore
		if !strings.HasSuffix(content, "\n") {
			content += "\n"
		}
		if err := os.WriteFile(gitignorePath, []byte(content), 0o644); err != nil { //nolint:gosec // a .gitignore is meant to be readable
			return facts, fmt.Errorf("write .gitignore: %w", err)
		}
		wroteGitignore = true
	}
	step("first_commit")
	if facts.Kind != FolderEmpty {
		if _, err := gitOutput(ctx, path, "add", "-A"); err != nil {
			return facts, fmt.Errorf("%w: stage files: %w", errFolderInitGitFailure, err)
		}
	}
	commit := append(commitIdentity(ctx, path), "commit", "--quiet", "--allow-empty", "--no-verify", "-m", "Initial commit")
	if _, err := gitOutput(ctx, path, commit...); err != nil {
		return facts, fmt.Errorf("%w: initial commit: %w", errFolderInitGitFailure, err)
	}
	return g.inspectFolder(ctx, path)
}

// commitIdentity is the user's own git identity when they have one, and
// Orchestrator's otherwise, so the initial commit never fails for want of one.
func commitIdentity(ctx context.Context, path string) []string {
	name, nameErr := gitOutput(ctx, path, "config", "user.name")
	email, emailErr := gitOutput(ctx, path, "config", "user.email")
	if nameErr == nil && emailErr == nil && name != "" && email != "" {
		return nil
	}
	return []string{"-c", "user.name=Agent Orchestrator", "-c", "user.email=ao@example.com"}
}

func (g folderGit) setRemote(ctx context.Context, in RemoteInput) (FolderFacts, error) {
	url := strings.TrimSpace(in.URL)
	if (url == "") == (in.GitHub == nil) {
		return FolderFacts{}, ErrRemoteInvalid
	}
	facts, err := g.inspectFolder(ctx, in.Path)
	if err != nil {
		return FolderFacts{}, err
	}
	if facts.Kind != FolderRepo {
		return facts, ErrRemoteNeedsCommit
	}
	if facts.OriginURL != "" {
		return facts, ErrRemoteExists
	}
	path := facts.Path
	if url != "" {
		if strings.HasPrefix(url, "-") {
			return facts, ErrRemoteInvalid
		}
		if _, err := gitOutput(ctx, path, "remote", "add", "origin", url); err != nil {
			return facts, fmt.Errorf("add origin remote: %w", err)
		}
		return g.inspectFolder(ctx, path)
	}

	owner := strings.TrimSpace(in.GitHub.Owner)
	name := strings.TrimSpace(in.GitHub.Name)
	if !githubNamePart(owner) || !githubNamePart(name) {
		return facts, ErrRemoteInvalid
	}
	visibility := "--private"
	if in.GitHub.Private != nil && !*in.GitHub.Private {
		visibility = "--public"
	}
	repository := owner + "/" + name
	if in.onStep != nil {
		in.onStep("github_created")
	}
	if _, err := g.gh(ctx, path, "repo", "create", repository, visibility); err != nil {
		return facts, fmt.Errorf("%w: %w", ErrRemoteCreateFailed, err)
	}
	if _, err := gitOutput(ctx, path, "remote", "add", "origin", "https://github.com/"+repository+".git"); err != nil {
		return facts, fmt.Errorf("add origin remote: %w", err)
	}
	if in.onStep != nil {
		in.onStep("pushed")
	}
	push := aoprocess.CommandContext(ctx, "git", "-C", path, "push", "--quiet", "-u", "origin", "HEAD")
	push.Env = append(os.Environ(), "GIT_TERMINAL_PROMPT=0")
	if out, err := push.CombinedOutput(); err != nil {
		err = fmt.Errorf("%w: %s", err, strings.TrimSpace(string(out)))
		return facts, fmt.Errorf("%w: %w", ErrRemotePushFailed, err)
	}
	return g.inspectFolder(ctx, path)
}

// githubNamePart accepts a GitHub owner or repository name.
func githubNamePart(s string) bool {
	if s == "" || len(s) > 100 || strings.HasPrefix(s, "-") || strings.HasPrefix(s, ".") {
		return false
	}
	for _, r := range s {
		ok := r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || r == '-' || r == '_' || r == '.'
		if !ok {
			return false
		}
	}
	return true
}

func cleanFolderPath(raw string) (string, error) {
	path := strings.TrimSpace(raw)
	if path == "" || !filepath.IsAbs(path) {
		return "", ErrFolderPath
	}
	return filepath.Clean(path), nil
}

// checkFolderSafe refuses folders too broad to commit wholesale: the
// filesystem root, the home folder, Desktop, Documents and Downloads, and
// anything under AO's own ~/.ao.
func checkFolderSafe(path string) error {
	resolved := resolvePath(path)
	if filepath.Dir(resolved) == resolved {
		return ErrFolderUnsafe
	}
	home, _ := os.UserHomeDir()
	if strings.TrimSpace(home) == "" {
		// No home folder to compare with: only the root check applies.
		return nil
	}
	home = resolvePath(home)
	for _, broad := range []string{home, filepath.Join(home, "Desktop"), filepath.Join(home, "Documents"), filepath.Join(home, "Downloads")} {
		if resolved == resolvePath(broad) {
			return ErrFolderUnsafe
		}
	}
	ao := resolvePath(filepath.Join(home, ".ao"))
	if resolved == ao || strings.HasPrefix(resolved, ao+string(filepath.Separator)) {
		return ErrFolderUnsafe
	}
	return nil
}

func resolvePath(path string) string {
	if resolved, err := filepath.EvalSymlinks(path); err == nil {
		return filepath.Clean(resolved)
	}
	return filepath.Clean(path)
}

// nestedRepos lists git repos inside root, relative to it. It does not
// descend into them, nor into the folders a .gitignore usually skips.
func nestedRepos(root string) ([]string, error) {
	var nested []string
	err := filepath.WalkDir(root, func(path string, entry fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			if path != root && errors.Is(walkErr, fs.ErrPermission) {
				return filepath.SkipDir
			}
			return walkErr
		}
		if path == root || !entry.IsDir() && entry.Name() != ".git" {
			return nil
		}
		if entry.Name() == "node_modules" && entry.IsDir() {
			return filepath.SkipDir
		}
		if entry.Name() != ".git" {
			return nil
		}
		parent := filepath.Dir(path)
		if parent == root {
			if entry.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		rel, err := filepath.Rel(root, parent)
		if err != nil {
			return err
		}
		nested = append(nested, filepath.ToSlash(rel))
		if entry.IsDir() {
			return filepath.SkipDir
		}
		return nil
	})
	sort.Strings(nested)
	return nested, err
}
