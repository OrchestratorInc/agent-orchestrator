package reposetup

import (
	"context"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strings"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/gitdefault"
)

// A folder is added to a bot only when it is ready: a Git repo with
// an origin remote. CheckRepo says what a picked folder still needs (its
// gaps) and the ways to fix each one (options); PlanRepoSetup previews an
// option and ApplyRepoSetup runs it. The user drives all of it from setup
// cards; the bot never sees setup, and nothing about it is stored.

// RepoGapID is one thing a folder lacks before a bot can use it.
type RepoGapID string

const (
	// GapNotGit is a folder that is not a Git repo with a commit yet.
	GapNotGit RepoGapID = "not_git"
	// GapNoRemote is a Git repo with no origin remote: work could not be
	// pushed or reviewed in a PR.
	GapNoRemote RepoGapID = "no_remote"
)

// RepoOptionID is one way to fix a gap.
type RepoOptionID string

const (
	// OptionCreateGitHub sets up Git if needed, creates a GitHub repository
	// and pushes to it.
	OptionCreateGitHub RepoOptionID = "create_github"
	// OptionPickOther drops the folder for another one. The app handles it;
	// there is nothing to apply.
	OptionPickOther RepoOptionID = "pick_other"
)

// RepoInputField is one field an option asks for.
type RepoInputField struct {
	// ID is owner, name or visibility.
	ID string `json:"id"`
	// Kind tells the app how to draw it: owner (a pick from Owners, or text),
	// text, or choice (from Choices).
	Kind    string   `json:"kind" enum:"owner,text,choice"`
	Default string   `json:"default,omitempty"`
	Choices []string `json:"choices,omitempty"`
}

// RepoOption is a fix the user can pick.
type RepoOption struct {
	ID          RepoOptionID     `json:"id" enum:"create_github,pick_other"`
	Recommended bool             `json:"recommended,omitempty"`
	Inputs      []RepoInputField `json:"inputs,omitempty"`
}

// RepoGap is one missing thing with its fixes.
type RepoGap struct {
	ID      RepoGapID    `json:"id" enum:"not_git,no_remote"`
	Options []RepoOption `json:"options"`
}

// RepoCheck is what a picked folder needs before it can be added to a bot.
type RepoCheck struct {
	Path string `json:"path"`
	// Name is the name the repo gets in the bot, and the default GitHub name.
	Name                string    `json:"name"`
	Ready               bool      `json:"ready"`
	HasUncommittedFiles bool      `json:"hasUncommittedFiles,omitempty"`
	Gaps                []RepoGap `json:"gaps,omitempty"`
	// Owners are the GitHub accounts a new repository can go under (the
	// signed-in user first, then their organizations). Empty when GitHub could
	// not be asked; the app then asks for the owner as text.
	Owners []string `json:"owners,omitempty"`
}

// RepoSetupInput runs or previews one option for a folder.
type RepoSetupInput struct { //nolint:revive // the API schema takes this name
	Path   string       `json:"path"`
	Option RepoOptionID `json:"option"`
	Owner  string       `json:"owner,omitempty"`
	Name   string       `json:"name,omitempty"`
	// Private defaults to true.
	Private *bool `json:"private,omitempty"`
	// Gitignore adds the suggested .gitignore before the first commit
	// (default true). The review shows it, so it is never written unseen.
	Gitignore *bool `json:"gitignore,omitempty"`
	// PushSecrets is the user's yes to pushing the secret-looking files the
	// plan lists. Without it, Apply refuses while any would be pushed.
	PushSecrets bool `json:"pushSecrets,omitempty"`
}

// RepoFileGroup is one top-level entry of a folder in a commit preview.
type RepoFileGroup struct {
	Name  string `json:"name"`
	Dir   bool   `json:"dir"`
	Files int    `json:"files"`
	// Secret marks an entry that likely holds keys (.env and the like).
	Secret bool `json:"secret,omitempty"`
}

// RepoPlan previews an option: where the repository goes and what the first
// commit holds.
type RepoPlan struct {
	Repository string `json:"repository"`
	Private    bool   `json:"private"`
	// NewCommit is false when the folder is already a repo and only the
	// remote is added.
	NewCommit     bool            `json:"newCommit"`
	IncludedFiles int             `json:"includedFiles"`
	IncludedBytes int64           `json:"includedBytes"`
	Included      []RepoFileGroup `json:"included"`
	LeftOut       []RepoFileGroup `json:"leftOut"`
	// Gitignore is the .gitignore that will be added; empty when none.
	Gitignore string `json:"gitignore,omitempty"`
	// Secrets are the files, at any depth, whose names say they likely hold
	// keys (.env, *.pem, id_rsa, ...) and that would be pushed: in the first
	// commit, or already committed in a repo that only gets a remote. Apply
	// refuses while there are any, unless the input says PushSecrets.
	Secrets []string `json:"secrets"`
	// Steps are the setup steps Apply will run, in order (the ids of
	// RepoSetupStep), so the app can show them before and while they run.
	Steps []string `json:"steps"`
}

// RepoSetupProgress is one step of a running Apply starting or finishing.
type RepoSetupProgress struct { //nolint:revive // the API schema takes this name
	Step  string `json:"step" enum:"git_init,gitignore,first_commit,github_created,pushed"`
	State string `json:"state" enum:"running,done"`
}

// RepoSetupStep is one thing Apply did.
type RepoSetupStep struct { //nolint:revive // the API schema takes this name
	// ID is git_init, gitignore, first_commit, github_created or pushed.
	ID     string `json:"id" enum:"git_init,gitignore,first_commit,github_created,pushed"`
	Detail string `json:"detail,omitempty"`
}

// RepoSetupResult is what Apply did, and the folder's check afterwards.
type RepoSetupResult struct { //nolint:revive // the API schema takes this name
	Steps      []RepoSetupStep `json:"steps"`
	Repository string          `json:"repository,omitempty"`
	URL        string          `json:"url,omitempty"`
	Check      RepoCheck       `json:"check"`
}

// ErrRepoHasSecrets refuses pushing secret-looking files without the
// user's yes (RepoSetupInput.PushSecrets).
var ErrRepoHasSecrets = errors.New("these files look like secrets and would be pushed to GitHub")

// RepoSecretsError is ErrRepoHasSecrets with the files.
type RepoSecretsError struct {
	Files []string
}

func (e *RepoSecretsError) Error() string {
	return ErrRepoHasSecrets.Error() + ": " + strings.Join(e.Files, ", ")
}

// Unwrap lets errors.Is match ErrRepoHasSecrets.
func (e *RepoSecretsError) Unwrap() error { return ErrRepoHasSecrets }

// ErrRepoOptionInvalid is an option that does not fix any of the folder's gaps.
var ErrRepoOptionInvalid = errors.New("that option doesn't apply to this folder")

// CheckRepo says what a picked folder needs before it can be added to a bot.
// A folder that can never be one (inside another repo, holding repos, too
// broad) is refused with an error instead of offered a fix.
func (s *Service) CheckRepo(ctx context.Context, path string) (RepoCheck, error) {
	if err := s.finishPending(ctx, path); err != nil {
		return RepoCheck{}, err
	}
	check, _, err := s.git.checkRepo(ctx, path)
	if err != nil || check.Ready {
		return check, err
	}
	check.Owners = s.git.githubOwners(ctx)
	return check, nil
}

// PlanRepoSetup previews an option for a folder. It changes nothing.
func (s *Service) PlanRepoSetup(ctx context.Context, in RepoSetupInput) (RepoPlan, error) {
	check, facts, err := s.git.checkRepo(ctx, in.Path)
	if err != nil {
		return RepoPlan{}, err
	}
	repository, private, err := githubTarget(check, in)
	if err != nil {
		return RepoPlan{}, err
	}
	plan := RepoPlan{Repository: repository, Private: private, Included: []RepoFileGroup{}, LeftOut: []RepoFileGroup{}, Steps: []string{}, Secrets: []string{}}
	withRemote := func() RepoPlan {
		if facts.OriginURL == "" {
			plan.Steps = append(plan.Steps, "github_created", "pushed")
		}
		return plan
	}
	if facts.Kind == FolderRepo {
		secrets, err := committedSecrets(ctx, facts.Path)
		if err != nil {
			return RepoPlan{}, err
		}
		plan.Secrets = secrets
		return withRemote(), nil
	}
	plan.NewCommit = true
	if wantGitignore(in) && !facts.HasGitignore {
		plan.Gitignore = facts.SuggestedGitignore
	}
	if facts.Kind != FolderUnborn {
		plan.Steps = append(plan.Steps, "git_init")
	}
	if plan.Gitignore != "" {
		plan.Steps = append(plan.Steps, "gitignore")
	}
	plan.Steps = append(plan.Steps, "first_commit")
	if facts.Kind == FolderEmpty {
		return withRemote(), nil
	}
	if err := previewCommit(ctx, facts, plan.Gitignore, &plan); err != nil {
		return RepoPlan{}, err
	}
	return withRemote(), nil
}

// ApplyRepoSetup runs an option: Git with a first commit on main if the
// folder has none, then a new GitHub repository as its origin, pushed. A
// folder that is ready already is left as it is.
func (s *Service) ApplyRepoSetup(ctx context.Context, in RepoSetupInput) (RepoSetupResult, error) {
	return s.ApplyRepoSetupWithProgress(ctx, in, nil)
}

// ApplyRepoSetupWithProgress is ApplyRepoSetup reporting each step as it
// starts and finishes (onProgress may be nil).
func (s *Service) ApplyRepoSetupWithProgress(ctx context.Context, in RepoSetupInput, onProgress func(RepoSetupProgress)) (RepoSetupResult, error) {
	current := ""
	onStep := func(step string) {
		if onProgress == nil {
			return
		}
		if current != "" {
			onProgress(RepoSetupProgress{Step: current, State: "done"})
		}
		current = step
		if step != "" {
			onProgress(RepoSetupProgress{Step: step, State: "running"})
		}
	}
	done, err := s.beginSetup(ctx, in.Path)
	if err != nil {
		return RepoSetupResult{}, err
	}
	defer done()
	check, facts, err := s.git.checkRepo(ctx, in.Path)
	if err != nil {
		return RepoSetupResult{}, err
	}
	if check.Ready {
		return RepoSetupResult{Steps: []RepoSetupStep{}, Check: check}, nil
	}
	repository, private, err := githubTarget(check, in)
	if err != nil {
		return RepoSetupResult{}, err
	}
	gitignore := ""
	if facts.Kind != FolderRepo && wantGitignore(in) && !facts.HasGitignore {
		gitignore = facts.SuggestedGitignore
	}
	// Checked against the folder as it is now, not the plan the user saw:
	// a key file added since the review is caught too.
	if !in.PushSecrets {
		secrets, err := secretsToPush(ctx, facts, gitignore)
		if err != nil {
			return RepoSetupResult{}, err
		}
		if len(secrets) > 0 {
			return RepoSetupResult{}, &RepoSecretsError{Files: secrets}
		}
	}
	steps := []RepoSetupStep{}
	// undoInit puts the folder back as it was when GitHub fails after this
	// call made it a repo, so a retry starts from the same plan.
	undoInit := func() {}
	var index pendingIndex
	if facts.Kind != FolderRepo {
		kind, dir := facts.Kind, facts.Path
		undoInit = func() {
			index.discard()
			if gitignore != "" {
				_ = os.Remove(filepath.Join(dir, ".gitignore"))
			}
			if kind == FolderUnborn {
				_, _ = gitOutput(context.WithoutCancel(ctx), dir, "update-ref", "-d", "HEAD")
				return
			}
			_ = os.RemoveAll(filepath.Join(dir, ".git"))
		}
		init := InitFolderInput{Path: facts.Path, Confirm: true, onStep: onStep, index: &index}
		if gitignore != "" {
			init.Gitignore = &gitignore
		}
		if _, err := s.InitFolder(ctx, init); err != nil {
			return RepoSetupResult{}, err
		}
		if facts.Kind != FolderUnborn {
			steps = append(steps, RepoSetupStep{ID: "git_init", Detail: facts.Path})
		}
		if gitignore != "" {
			steps = append(steps, RepoSetupStep{ID: "gitignore"})
		}
		files, _ := gitOutput(ctx, facts.Path, "ls-tree", "-r", "--name-only", "HEAD")
		steps = append(steps, RepoSetupStep{ID: "first_commit", Detail: fmt.Sprint(countLines(files))})
		facts, err = s.git.inspectFolder(ctx, facts.Path)
		if err != nil {
			undoInit()
			return RepoSetupResult{}, err
		}
	}
	if facts.OriginURL == "" {
		owner, name, _ := strings.Cut(repository, "/")
		if _, err := s.SetRemote(ctx, RemoteInput{Path: facts.Path, GitHub: &GitHubRemote{Owner: owner, Name: name, Private: &private}, onStep: onStep}); err != nil {
			undoInit()
			return RepoSetupResult{}, err
		}
		visibility := "private"
		if !private {
			visibility = "public"
		}
		branch, _ := gitOutput(ctx, facts.Path, "symbolic-ref", "--short", "HEAD")
		steps = append(steps,
			RepoSetupStep{ID: "github_created", Detail: visibility},
			RepoSetupStep{ID: "pushed", Detail: branch})
	}
	if err := index.keep(ctx); errors.Is(err, ErrStagingChanged) {
		if len(steps) > 0 && steps[len(steps)-1].ID == "pushed" {
			return RepoSetupResult{Steps: steps}, errors.Errorf("%s was created and pushed, but %w", repository, err)
		}
		return RepoSetupResult{Steps: steps}, err
	} else if err != nil {
		return RepoSetupResult{Steps: steps}, errors.Errorf("%w: %w", errFolderInitGitFailure, err)
	}
	onStep("")
	after, _, err := s.git.checkRepo(ctx, facts.Path)
	if err != nil {
		return RepoSetupResult{Steps: steps}, err
	}
	return RepoSetupResult{
		Steps:      steps,
		Repository: repository,
		URL:        "https://github.com/" + repository,
		Check:      after,
	}, nil
}

func (g folderGit) checkRepo(ctx context.Context, path string) (RepoCheck, FolderFacts, error) {
	facts, err := g.inspectFolder(ctx, path)
	if err != nil {
		return RepoCheck{}, FolderFacts{}, err
	}
	check := RepoCheck{Path: facts.Path, Name: repoNameFromPath(facts.Path)}
	switch facts.Kind {
	case FolderRepo:
		if facts.OriginURL != "" {
			check.Ready = true
			return check, facts, nil
		}
		check.Gaps = []RepoGap{{ID: GapNoRemote, Options: repoOptions(check.Name)}}
	case FolderEmpty, FolderFiles, FolderUnborn:
		if err := checkFolderSafe(facts.Path); err != nil {
			return RepoCheck{}, facts, err
		}
		if len(facts.NestedRepos) > 0 {
			return RepoCheck{}, facts, errors.Errorf("%w: %s", ErrFolderNestedRepos, strings.Join(facts.NestedRepos, ", "))
		}
		if facts.Kind == FolderUnborn && facts.OriginURL != "" {
			if err := gitdefault.New("git", nil).CheckUnbornClone(ctx, facts.Path); err != nil {
				return RepoCheck{}, facts, errors.Errorf("%w: %w", ErrFolderNotInitable, err)
			}
			files, err := gitOutput(ctx, facts.Path, "ls-files", "-z", "--cached", "--others", "--directory", "--no-empty-directory")
			if err != nil {
				return RepoCheck{}, facts, err
			}
			for file := range strings.SplitSeq(files, "\x00") {
				if file != "" && !osClutter[file] {
					check.HasUncommittedFiles = true
					break
				}
			}
			check.Ready = true
			return check, facts, nil
		}
		check.Gaps = []RepoGap{{ID: GapNotGit, Options: repoOptions(check.Name)}}
	default:
		return RepoCheck{}, facts, errors.Errorf("%w: it is %s", ErrFolderNotInitable, facts.Kind)
	}
	return check, facts, nil
}

func repoOptions(name string) []RepoOption {
	return []RepoOption{
		{ID: OptionCreateGitHub, Recommended: true, Inputs: []RepoInputField{
			{ID: "owner", Kind: "owner"},
			{ID: "name", Kind: "text", Default: name},
			{ID: "visibility", Kind: "choice", Default: "private", Choices: []string{"private", "public"}},
		}},
		{ID: OptionPickOther},
	}
}

// githubOwners lists the accounts a repository can be created under. A gh
// that is missing or signed out gives none.
func (g folderGit) githubOwners(ctx context.Context) []string {
	login, err := g.gh(ctx, "", "api", "user", "--jq", ".login")
	if err != nil || strings.TrimSpace(login) == "" {
		return nil
	}
	owners := []string{strings.TrimSpace(login)}
	if orgs, err := g.gh(ctx, "", "api", "user/orgs", "--jq", ".[].login"); err == nil {
		for _, org := range strings.Split(orgs, "\n") {
			if org = strings.TrimSpace(org); org != "" {
				owners = append(owners, org)
			}
		}
	}
	return owners
}

// githubTarget validates the create_github option for a folder with a gap.
func githubTarget(check RepoCheck, in RepoSetupInput) (string, bool, error) {
	if in.Option != OptionCreateGitHub || len(check.Gaps) == 0 {
		return "", false, ErrRepoOptionInvalid
	}
	owner := strings.TrimSpace(in.Owner)
	name := strings.TrimSpace(in.Name)
	if name == "" {
		name = check.Name
	}
	if !githubNamePart(owner) || !githubNamePart(name) {
		return "", false, ErrRemoteInvalid
	}
	private := in.Private == nil || *in.Private
	return owner + "/" + name, private, nil
}

func wantGitignore(in RepoSetupInput) bool { return in.Gitignore == nil || *in.Gitignore }

// previewCommit lists what a first commit of the folder would hold and leave
// out, honouring its own ignore rules, the user's global ones and the
// .gitignore that would be added. It uses a throwaway Git directory, so the
// folder is not touched.
func previewCommit(ctx context.Context, facts FolderFacts, gitignore string, plan *RepoPlan) error {
	tmp, err := os.MkdirTemp("", "ao-bot-repo-plan-")
	if err != nil {
		return err
	}
	defer func() { _ = os.RemoveAll(tmp) }()
	gitDir := filepath.Join(facts.Path, ".git")
	if facts.Kind != FolderUnborn {
		gitDir = filepath.Join(tmp, "git")
		if _, err := gitOutput(ctx, tmp, "init", "--quiet", "--bare", gitDir); err != nil {
			return errors.Errorf("preview the first commit: %w", err)
		}
	}
	excludes := filepath.Join(tmp, "exclude")
	if err := os.WriteFile(excludes, []byte(gitignore), 0o600); err != nil {
		return err
	}
	list := func(extra ...string) ([]string, error) {
		args := append([]string{"--git-dir=" + gitDir, "--work-tree=" + facts.Path, "ls-files", "-z", "--exclude-standard", "--exclude-from=" + excludes}, extra...)
		out, err := gitRaw(ctx, facts.Path, args...)
		if err != nil {
			return nil, errors.Errorf("preview the first commit: %w", err)
		}
		var paths []string
		seen := map[string]bool{}
		for _, p := range strings.Split(out, "\x00") {
			if p != "" && !seen[p] {
				seen[p] = true
				paths = append(paths, p)
			}
		}
		return paths, nil
	}
	untracked, err := list("--others")
	if err != nil {
		return err
	}
	staged, err := list("--cached")
	if err != nil {
		return err
	}
	folder, err := os.OpenRoot(facts.Path)
	if err != nil {
		return err
	}
	defer func() { _ = folder.Close() }()
	included := untracked
	for _, rel := range staged {
		if _, err := folder.Lstat(filepath.FromSlash(rel)); err == nil {
			included = append(included, rel)
		}
	}
	ignored, err := list("--others", "--ignored", "--directory")
	if err != nil {
		return err
	}
	groups := map[string]*RepoFileGroup{}
	for _, rel := range included {
		top, rest, dir := strings.Cut(rel, "/")
		_ = rest
		group := groups[top]
		if group == nil {
			group = &RepoFileGroup{Name: top, Dir: dir, Secret: secretFile(top)}
			groups[top] = group
		}
		if secretFile(slashBase(rel)) {
			plan.Secrets = append(plan.Secrets, rel)
			group.Secret = true
		}
		group.Files++
		plan.IncludedFiles++
		if info, err := folder.Lstat(filepath.FromSlash(rel)); err == nil {
			plan.IncludedBytes += info.Size()
		}
	}
	plan.Included = sortedGroups(groups)
	// git lists an ignored folder and also what is inside it (certs/ and
	// certs/server.pem), so an entry under a listed folder is already counted.
	ignoredDirs := map[string]bool{}
	for _, rel := range ignored {
		if strings.HasSuffix(rel, "/") {
			ignoredDirs[strings.TrimSuffix(rel, "/")] = true
		}
	}
	left := map[string]*RepoFileGroup{}
	for _, rel := range ignored {
		clean := strings.TrimSuffix(rel, "/")
		if underIgnoredDir(clean, ignoredDirs) {
			continue
		}
		top, _, dir := strings.Cut(clean, "/")
		dir = dir || strings.HasSuffix(rel, "/")
		group := left[top]
		if group == nil {
			group = &RepoFileGroup{Name: top, Dir: dir, Secret: secretFile(top)}
			left[top] = group
		}
		files, secret := countFiles(filepath.Join(facts.Path, filepath.FromSlash(clean)))
		group.Files += files
		group.Secret = group.Secret || secret
	}
	plan.LeftOut = sortedGroups(left)
	return nil
}

// underIgnoredDir reports a path inside one of the listed ignored folders.
func underIgnoredDir(rel string, dirs map[string]bool) bool {
	for parent := rel; ; {
		i := strings.LastIndex(parent, "/")
		if i < 0 {
			return false
		}
		parent = parent[:i]
		if dirs[parent] {
			return true
		}
	}
}

// countFiles counts the files under path, stopping at a bound so a huge
// ignored folder (node_modules) cannot stall the preview, and reports whether
// any of them looks like it holds keys.
func countFiles(path string) (int, bool) {
	const bound = 100_000
	info, err := os.Lstat(path)
	if err != nil {
		return 0, false
	}
	if !info.IsDir() {
		return 1, secretFile(info.Name())
	}
	n, secret := 0, false
	_ = filepath.WalkDir(path, func(_ string, entry fs.DirEntry, err error) error {
		if err != nil {
			return nil //nolint:nilerr // an unreadable entry is just not counted
		}
		if !entry.IsDir() {
			n++
			secret = secret || secretFile(entry.Name())
			if n >= bound {
				return filepath.SkipAll
			}
		}
		return nil
	})
	return n, secret
}

func sortedGroups(groups map[string]*RepoFileGroup) []RepoFileGroup {
	out := make([]RepoFileGroup, 0, len(groups))
	for _, group := range groups {
		out = append(out, *group)
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Dir != out[j].Dir {
			return out[i].Dir
		}
		return out[i].Name < out[j].Name
	})
	return out
}

// secretsToPush lists the secret-looking files setting up the folder would
// push: what its first commit would hold with gitignore added, or what a repo
// already tracks.
func secretsToPush(ctx context.Context, facts FolderFacts, gitignore string) ([]string, error) {
	if facts.Kind == FolderRepo {
		return committedSecrets(ctx, facts.Path)
	}
	if facts.Kind == FolderEmpty {
		return nil, nil
	}
	var preview RepoPlan
	if err := previewCommit(ctx, facts, gitignore, &preview); err != nil {
		return nil, err
	}
	return preview.Secrets, nil
}

// committedSecrets lists the secret-looking files a repo already tracks,
// which a push would send.
func committedSecrets(ctx context.Context, dir string) ([]string, error) {
	out, err := gitRaw(ctx, dir, "ls-files", "-z")
	if err != nil {
		return nil, errors.Errorf("list committed files: %w", err)
	}
	secrets := []string{}
	for _, rel := range strings.Split(out, "\x00") {
		if rel != "" && secretFile(slashBase(rel)) {
			secrets = append(secrets, rel)
		}
	}
	return secrets, nil
}

func countLines(s string) int {
	if strings.TrimSpace(s) == "" {
		return 0
	}
	return strings.Count(strings.TrimRight(s, "\n"), "\n") + 1
}

// slashBase is the last element of a slash-separated path git printed.
func slashBase(rel string) string {
	return rel[strings.LastIndex(rel, "/")+1:]
}
