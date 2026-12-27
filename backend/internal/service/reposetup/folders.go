package reposetup

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/gitdefault"
	aoprocess "github.com/aoagents/agent-orchestrator/backend/internal/process"
)

// Package reposetup turns a folder the user picks into a repo Orchestrator
// can add to a project: an empty folder, or one with files, becomes a repo
// with `main` as its default branch and one initial commit, and can get a new
// GitHub repository as its origin.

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

// NestedReposError is ErrFolderNestedRepos with the repos inside the folder,
// as absolute paths, so a picker can offer adding those instead.
type NestedReposError struct {
	Repos []string
	rel   []string
}

func newNestedReposError(folder string, rel []string) *NestedReposError {
	repos := make([]string, len(rel))
	for i, r := range rel {
		repos[i] = filepath.Join(folder, filepath.FromSlash(r))
	}
	return &NestedReposError{Repos: repos, rel: rel}
}

func (e *NestedReposError) Error() string {
	return ErrFolderNestedRepos.Error() + ": " + strings.Join(e.rel, ", ")
}

// Unwrap lets errors.Is match ErrFolderNestedRepos.
func (e *NestedReposError) Unwrap() error { return ErrFolderNestedRepos }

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
	// index, when set, receives an unborn repo's new index instead of it
	// replacing the user's, so the caller keeps or discards it.
	index *pendingIndex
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
	ErrFolderNotReadable    = errors.New("can't read this folder; on macOS, allow Orchestrator in System Settings > Privacy & Security, or pick another folder")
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
	// ErrStagingChanged is a first commit made while the user changed their
	// staging: their staging is kept, so it no longer matches HEAD.
	ErrStagingChanged = errors.New("your staged changes changed while Orchestrator set up this folder, so it kept them as you left them. They do not match the first commit: check git status before you commit")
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

// Service turns a picked folder into a repo Orchestrator can add: it says what
// the folder needs (CheckRepo), previews a fix (PlanRepoSetup) and runs it
// (ApplyRepoSetup), and offers the lower-level folder steps those use.
type Service struct {
	git folderGit
	// onRemoteSet hears each folder that got a new origin remote, so callers
	// that hold that folder can re-read it.
	onRemoteSet func(ctx context.Context, path string)
	mu          sync.Mutex
	// setting counts the setups running per folder, by its resolved path; their
	// pending index is not finished by anyone else.
	setting map[string]int
}

// Deps configures a Service.
type Deps struct {
	// GH runs the gh CLI in a folder when a GitHub remote is created. Nil
	// runs the real gh.
	GH func(ctx context.Context, dir string, args ...string) (string, error)
	// OnRemoteSet, when set, is called after SetRemote gives a folder an
	// origin.
	OnRemoteSet func(ctx context.Context, path string)
}

// New returns a Service.
func New(deps Deps) *Service {
	gh := deps.GH
	if gh == nil {
		gh = ghOutput
	}
	return &Service{git: folderGit{gh: gh}, onRemoteSet: deps.OnRemoteSet, setting: map[string]int{}}
}

// beginSetup finishes what an earlier setup of the folder left pending, then
// marks it as being set up until done is called.
func (s *Service) beginSetup(ctx context.Context, raw string) (done func(), err error) {
	path, err := cleanFolderPath(raw)
	if err != nil {
		return func() {}, nil
	}
	key := resolvePath(path)
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.setting[key] == 0 {
		if err := finishPendingIndex(ctx, path); err != nil {
			return nil, errors.Errorf("%w: finish the first commit: %w", errFolderInitGitFailure, err)
		}
	}
	s.setting[key]++
	return func() {
		s.mu.Lock()
		defer s.mu.Unlock()
		s.setting[key]--
		if s.setting[key] <= 0 {
			delete(s.setting, key)
		}
	}, nil
}

// finishPending finishes what an earlier setup of a folder left pending,
// unless a setup of it is running.
func (s *Service) finishPending(ctx context.Context, raw string) error {
	done, err := s.beginSetup(ctx, raw)
	if err != nil {
		return err
	}
	done()
	return nil
}

// InspectFolder says what a picked folder is and what making it a repo
// would take. It never changes the folder.
func (s *Service) InspectFolder(ctx context.Context, path string) (FolderFacts, error) {
	return s.git.inspectFolder(ctx, path)
}

// InitFolder makes a picked folder a repo: `git init` with `main` as its
// default branch, then one initial commit. An empty folder gets an empty
// commit. A folder with files needs Confirm, commits every file in it, and
// gets a .gitignore only when the request carries one. A failure removes what
// it made, so the folder is as it was.
func (s *Service) InitFolder(ctx context.Context, in InitFolderInput) (FolderFacts, error) {
	done, err := s.beginSetup(ctx, in.Path)
	if err != nil {
		return FolderFacts{}, err
	}
	defer done()
	return s.git.initFolder(ctx, in, false)
}

// SetRemote gives a repo an origin remote, by URL or by creating a GitHub
// repository.
func (s *Service) SetRemote(ctx context.Context, in RemoteInput) (FolderFacts, error) {
	facts, err := s.git.setRemote(ctx, in)
	if err != nil {
		return FolderFacts{}, err
	}
	if s.onRemoteSet != nil {
		s.onRemoteSet(ctx, facts.Path)
	}
	return facts, nil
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
	top, topErr := gitPathOutput(ctx, path, "rev-parse", "--show-toplevel")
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
		return FolderFacts{}, folderReadError(path, err)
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
	scan, err := scanFolder(ctx, path)
	if err != nil {
		return FolderFacts{}, folderReadError(path, err)
	}
	facts.NestedRepos = scan.nested
	if !facts.HasGitignore {
		facts.SuggestedGitignore = suggestGitignore(present, scan.secrets)
	}
	return facts, nil
}

// folderReadError explains a folder that could not be read or walked. A
// folder too broad to make a repo (home, Documents, Desktop, /) is refused as
// that, whatever stopped the read: macOS privacy blocks some of them, and the
// rest are too big to walk. Any other folder the OS won't let AO read gets a
// clear refusal instead of a server error.
func folderReadError(path string, err error) error {
	if errors.Is(err, ErrFolderTooLarge) || errors.Is(err, fs.ErrPermission) {
		if unsafe := checkFolderSafe(path); unsafe != nil {
			return unsafe
		}
	}
	if errors.Is(err, fs.ErrPermission) {
		return errors.Errorf("%w: %w", ErrFolderNotReadable, err)
	}
	return err
}

// suggestGitignore lists the hinted entries present at the folder's top
// level. Nothing present gives no suggestion.
func suggestGitignore(present map[string]bool, secrets []string) string {
	var lines []string
	for _, hint := range gitignoreHints {
		if present[hint.name] {
			lines = append(lines, hint.line)
		}
	}
	// Secret-looking files found at any depth, by the pattern that matches
	// them anywhere, then the env templates a .env.* line would also hide.
	lines = append(lines, secrets...)
	if len(lines) == 0 {
		return ""
	}
	return strings.Join(lines, "\n") + "\n"
}

// secretLine is the .gitignore line that leaves out a file whose name says it
// likely holds keys (env files, private keys, credential files), or "" for
// any other name. The lines match at every depth.
func secretLine(name string) string {
	lower := strings.ToLower(name)
	switch {
	case lower == ".env":
		return ".env"
	case strings.HasPrefix(lower, ".env."):
		if envTemplate(lower) {
			return ""
		}
		return ".env.*"
	case strings.HasSuffix(lower, ".pem"):
		return "*.pem"
	case strings.HasSuffix(lower, ".key"):
		return "*.key"
	case strings.HasSuffix(lower, ".p12"), strings.HasSuffix(lower, ".pfx"):
		return "*" + filepath.Ext(lower)
	case strings.HasSuffix(lower, ".keystore"), strings.HasSuffix(lower, ".jks"):
		return "*" + filepath.Ext(lower)
	case lower == "id_rsa", lower == "id_dsa", lower == "id_ecdsa", lower == "id_ed25519":
		return lower
	case lower == "credentials.json", lower == ".npmrc", lower == ".pypirc", lower == ".netrc":
		return lower
	}
	return ""
}

// envTemplate is an env file meant to be committed (.env.example and the
// like): it holds names, not values.
func envTemplate(lower string) bool {
	for _, suffix := range []string{".example", ".sample", ".template", ".dist"} {
		if strings.HasSuffix(lower, suffix) {
			return true
		}
	}
	return false
}

// secretFile reports a file whose name says it likely holds keys.
func secretFile(name string) bool { return secretLine(name) != "" }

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
		return facts, errors.Errorf("%w: it is %s", ErrFolderNotInitable, facts.Kind)
	}
	if len(facts.NestedRepos) > 0 {
		return facts, newNestedReposError(facts.Path, facts.NestedRepos)
	}
	if in.Gitignore != nil && facts.HasGitignore {
		return facts, ErrFolderHasGitignore
	}

	gitignorePath := filepath.Join(path, ".gitignore")
	wroteGitignore := false
	madeGit := facts.Kind != FolderUnborn
	keepCommit := false
	defer func() {
		if retErr == nil || keepCommit {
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
			return facts, errors.Errorf("%w: init: %w", errFolderInitGitFailure, err)
		}
	}
	if err := gitdefault.New("git", nil).RecordInitialBranch(ctx, path); err != nil {
		return facts, errors.Errorf("%w: %w", errFolderInitGitFailure, err)
	}
	if in.Gitignore != nil && strings.TrimSpace(*in.Gitignore) != "" {
		step("gitignore")
		content := *in.Gitignore
		if !strings.HasSuffix(content, "\n") {
			content += "\n"
		}
		if err := os.WriteFile(gitignorePath, []byte(content), 0o644); err != nil { //nolint:gosec // a .gitignore is meant to be readable
			return facts, errors.Errorf("write .gitignore: %w", err)
		}
		wroteGitignore = true
	}
	step("first_commit")
	index := pendingIndex{repo: path}
	if !madeGit {
		if index, err = newPendingIndex(ctx, path); err != nil {
			return facts, errors.Errorf("%w: copy the index: %w", errFolderInitGitFailure, err)
		}
		defer func() {
			if retErr != nil && !keepCommit {
				index.discard()
			}
		}()
	}
	if facts.Kind != FolderEmpty {
		if _, err := index.git(ctx, "add", "-A"); err != nil {
			return facts, errors.Errorf("%w: stage files: %w", errFolderInitGitFailure, err)
		}
	}
	commit := append(g.commitIdentity(ctx, path), "commit", "--quiet", "--allow-empty", "--no-verify", "-m", "Initial commit")
	if _, err := index.git(ctx, commit...); err != nil {
		return facts, errors.Errorf("%w: initial commit: %w", errFolderInitGitFailure, err)
	}
	if in.index != nil {
		*in.index = index
		return g.inspectFolder(ctx, path)
	}
	if err := index.keep(ctx); err != nil {
		keepCommit = true
		if errors.Is(err, ErrStagingChanged) {
			return facts, err
		}
		return facts, errors.Errorf("%w: %w", errFolderInitGitFailure, err)
	}
	return g.inspectFolder(ctx, path)
}

// pendingIndex is a copy of an unborn repo's index that its first commit is
// staged in, so the user's own staging is untouched until setup succeeds.
// Its name records the user's staging when it was made (base).
type pendingIndex struct {
	root                        *os.Root
	repo, dir, temp, real, base string
}

const pendingIndexPrefix = "ao-setup-index-"

func newPendingIndex(ctx context.Context, repo string) (pendingIndex, error) {
	dir, name, err := indexLocation(ctx, repo)
	if err != nil {
		return pendingIndex{}, err
	}
	base, err := stagingHash(ctx, repo)
	if err != nil {
		return pendingIndex{}, err
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		return pendingIndex{}, err
	}
	p := pendingIndex{root: root, repo: repo, dir: dir, temp: pendingIndexPrefix + base + "-" + rand.Text(), real: name, base: base}
	data, err := root.ReadFile(name)
	if errors.Is(err, os.ErrNotExist) {
		return p, nil
	}
	if err == nil {
		err = p.write(data)
	}
	if err != nil {
		p.discard()
		return pendingIndex{}, err
	}
	return p, nil
}

func indexLocation(ctx context.Context, repo string) (dir, name string, err error) {
	index, err := gitPathOutput(ctx, repo, "rev-parse", "--git-path", "index")
	if err != nil {
		return "", "", err
	}
	if !filepath.IsAbs(index) {
		index = filepath.Join(repo, index)
	}
	dir, name = filepath.Split(filepath.Clean(index))
	return dir, name, nil
}

// stagingHash names what a repo's index stages. Its file changes on every
// stat refresh (an editor's git status), so it is not hashed itself.
func stagingHash(ctx context.Context, repo string) (string, error) {
	out, err := gitRaw(ctx, repo, "ls-files", "--stage", "-z")
	if err != nil {
		return "", err
	}
	sum := sha256.Sum256([]byte(out))
	return hex.EncodeToString(sum[:8]), nil
}

func (p pendingIndex) write(data []byte) error {
	f, err := p.root.OpenFile(p.temp, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return err
	}
	_, err = f.Write(data)
	return errors.Join(err, f.Close())
}

func (p pendingIndex) git(ctx context.Context, args ...string) (string, error) {
	base := []string{"-C", p.repo}
	if p.root != nil {
		// A split index's shared file is also the user's index's: the copy must not expire it.
		base = append(base, "-c", "splitIndex.sharedIndexExpire=never")
	}
	cmd := aoprocess.CommandContext(ctx, "git", append(base, args...)...)
	if p.root != nil {
		cmd.Env = append(os.Environ(), "GIT_INDEX_FILE="+filepath.Join(p.dir, p.temp))
	}
	out, err := cmd.Output()
	return strings.TrimSpace(string(out)), err
}

// keep puts the pending index in place of the user's. When that fails it is
// left in place for the next setup or check to finish.
func (p pendingIndex) keep(ctx context.Context) error {
	if p.root == nil {
		return nil
	}
	defer func() { _ = p.root.Close() }()
	return p.install(ctx)
}

// install swaps the pending index in under git's own index lock, held only
// for the check and the rename. A user whose staging changed since the
// pending index was made keeps theirs.
func (p pendingIndex) install(ctx context.Context) error {
	lockName := p.real + ".lock"
	lock, err := p.root.OpenFile(lockName, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return errors.Errorf("lock the git index: %w", err)
	}
	_ = lock.Close()
	defer func() { _ = p.root.Remove(lockName) }()
	staged, err := stagingHash(ctx, p.repo)
	if err != nil {
		return err
	}
	if staged != p.base {
		_ = p.root.Remove(p.temp)
		return ErrStagingChanged
	}
	if err := p.root.Rename(p.temp, p.real); errors.Is(err, os.ErrNotExist) {
		return errPendingIndexGone
	} else if err != nil {
		return err
	}
	return nil
}

var errPendingIndexGone = errors.New("the index staged for the first commit is gone, so your staged changes were kept as you left them. They do not match the first commit: check git status before you commit")

func (p pendingIndex) discard() {
	if p.root != nil {
		_ = p.root.Remove(p.temp)
		_ = p.root.Close()
	}
}

// finishPendingIndex installs an index a setup committed but could not put
// in place, so the folder is not reported ready over the user's old staging.
// One that is not the first commit's is left over from a stopped setup.
func finishPendingIndex(ctx context.Context, repo string) error {
	top, err := gitPathOutput(ctx, repo, "rev-parse", "--show-toplevel")
	if err != nil || resolvePath(top) != resolvePath(repo) {
		return nil
	}
	dir, name, err := indexLocation(ctx, repo)
	if err != nil {
		return nil
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		return nil
	}
	defer func() { _ = root.Close() }()
	entries, err := fs.ReadDir(root.FS(), ".")
	if err != nil {
		return err
	}
	head, headErr := gitOutput(ctx, repo, "rev-parse", "--verify", "--quiet", "HEAD^{tree}")
	for _, entry := range entries {
		rest, ok := strings.CutPrefix(entry.Name(), pendingIndexPrefix)
		base, _, named := strings.Cut(rest, "-")
		if !ok || !named || !entry.Type().IsRegular() {
			continue
		}
		p := pendingIndex{root: root, repo: repo, dir: dir, temp: entry.Name(), real: name, base: base}
		if tree, err := p.git(ctx, "write-tree"); err != nil || headErr != nil || tree != head {
			_ = root.Remove(entry.Name())
			continue
		}
		if err := p.install(ctx); err != nil && !errors.Is(err, ErrStagingChanged) {
			return err
		}
	}
	return nil
}

// commitIdentity is the user's own git identity when they have one. Without
// one it is their GitHub noreply address, as GitHub's own web commits use, so
// a pushed first commit is still theirs; Orchestrator's placeholder is left
// only for a folder set up with neither, so the commit never fails.
func (g folderGit) commitIdentity(ctx context.Context, path string) []string {
	name, nameErr := gitOutput(ctx, path, "config", "user.name")
	email, emailErr := gitOutput(ctx, path, "config", "user.email")
	if nameErr == nil && emailErr == nil && name != "" && email != "" {
		return nil
	}
	if out, err := g.gh(ctx, "", "api", "user", "--jq", ".id,.login"); err == nil {
		id, login, ok := strings.Cut(strings.TrimSpace(out), "\n")
		login = strings.TrimSpace(login)
		if ok && id != "" && githubNamePart(login) {
			return []string{"-c", "user.name=" + login, "-c", "user.email=" + id + "+" + login + "@users.noreply.github.com"}
		}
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
			return facts, errors.Errorf("add origin remote: %w", err)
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
	// gh creates the repository, adds it as origin and pushes in one go, by
	// the protocol and credentials the user set up gh with (SSH or HTTPS).
	if _, err := g.gh(ctx, path, "repo", "create", repository, visibility, "--source", path, "--remote", "origin", "--push"); err != nil {
		// gh adds origin only once the repository exists, so an origin now
		// means the push failed. Take it off again: a repo whose origin got
		// nothing must not look set up to a retry.
		if origin, _ := gitOutput(ctx, path, "remote", "get-url", "origin"); strings.TrimSpace(origin) != "" {
			_, _ = gitOutput(ctx, path, "remote", "remove", "origin")
			return facts, errors.Errorf("%w: %s was created on GitHub but nothing was pushed to it; delete it there or pick another name: %w", ErrRemotePushFailed, repository, err)
		}
		return facts, errors.Errorf("%w: %w", ErrRemoteCreateFailed, err)
	}
	if in.onStep != nil {
		in.onStep("pushed")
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
	// Keep a path naming an existing entry as given: a folder name may start
	// or end with whitespace. Trim only one that does not exist.
	path := raw
	if _, err := os.Lstat(raw); err != nil {
		path = strings.TrimSpace(raw)
	}
	if path == "" || !filepath.IsAbs(path) {
		return "", ErrFolderPath
	}
	return filepath.Clean(path), nil
}

// checkFolderSafe refuses folders too broad to commit wholesale: the
// filesystem root, /Users, /Volumes and each disk in it, /Applications, the
// home folder and its standard folders (Desktop, Documents, Downloads,
// Pictures, Movies, Music, Public, Applications), anything under ~/Library
// (which holds iCloud Drive), and anything under AO's own ~/.ao.
func checkFolderSafe(path string) error {
	resolved := resolvePath(path)
	if filepath.Dir(resolved) == resolved {
		return ErrFolderUnsafe
	}
	sep := string(filepath.Separator)
	for _, broad := range []string{"/Users", "/Volumes", "/Applications"} {
		if resolved == resolvePath(broad) {
			return ErrFolderUnsafe
		}
	}
	if volumes := resolvePath("/Volumes"); filepath.Dir(resolved) == volumes {
		return ErrFolderUnsafe
	}
	home, _ := os.UserHomeDir()
	if strings.TrimSpace(home) == "" {
		// No home folder to compare with: only the checks above apply.
		return nil
	}
	home = resolvePath(home)
	if resolved == home {
		return ErrFolderUnsafe
	}
	for _, name := range []string{"Desktop", "Documents", "Downloads", "Pictures", "Movies", "Music", "Public", "Applications"} {
		if resolved == resolvePath(filepath.Join(home, name)) {
			return ErrFolderUnsafe
		}
	}
	for _, tree := range []string{".ao", "Library"} {
		root := resolvePath(filepath.Join(home, tree))
		if resolved == root || strings.HasPrefix(resolved, root+sep) {
			return ErrFolderUnsafe
		}
	}
	return nil
}

// resolvePath follows symlinks in path. A path that does not exist yet is its
// nearest existing parent, resolved, with the rest joined back on.
func resolvePath(path string) string {
	path = filepath.Clean(path)
	if resolved, err := filepath.EvalSymlinks(path); err == nil {
		return filepath.Clean(resolved)
	}
	parent := filepath.Dir(path)
	if parent == path {
		return path
	}
	return filepath.Join(resolvePath(parent), filepath.Base(path))
}

// maxScanEntries bounds the walk of a picked folder; a bigger one is refused
// rather than half checked.
const maxScanEntries = 200_000

// ErrFolderTooLarge refuses a folder too big to check for nested repos and
// secrets in time.
var ErrFolderTooLarge = errors.New("this folder is too large to check; pick the project folder itself")

// folderScan is what a walk of a picked folder found.
type folderScan struct {
	// nested are git repos inside it, relative to it.
	nested []string
	// secrets are the .gitignore lines for the secret-looking files found at
	// any depth, in a fixed order, without repeats.
	secrets []string
}

// scanFolder walks root once for nested repos and secret-looking files. It
// does not descend into nested repos or node_modules, and stops with
// ErrFolderTooLarge past maxScanEntries entries or when ctx ends.
func scanFolder(ctx context.Context, root string) (folderScan, error) {
	var scan folderScan
	seen := map[string]bool{}
	entries := 0
	err := filepath.WalkDir(root, func(path string, entry fs.DirEntry, walkErr error) error {
		entries++
		if entries > maxScanEntries {
			return ErrFolderTooLarge
		}
		if entries%1024 == 0 && ctx.Err() != nil {
			return ErrFolderTooLarge
		}
		if walkErr == nil && !entry.IsDir() {
			if line := secretLine(entry.Name()); line != "" && !seen[line] {
				seen[line] = true
				scan.secrets = append(scan.secrets, line)
			}
		}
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
		scan.nested = append(scan.nested, filepath.ToSlash(rel))
		if entry.IsDir() {
			return filepath.SkipDir
		}
		return nil
	})
	sort.Strings(scan.nested)
	sort.Strings(scan.secrets)
	return scan, err
}
