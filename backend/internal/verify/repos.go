package verify

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"maps"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"slices"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

// An app can need the code of other repositories to run, such as a server and
// its client. The recipe names them in repos. A run gets a throwaway checkout
// of each and gives its path to the recipe's commands.

var (
	repoName       = regexp.MustCompile(`^[a-z][a-z0-9_]*$`)
	repositoryName = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]*/[A-Za-z0-9_][A-Za-z0-9._-]*$`)
	pullRequest    = regexp.MustCompile(`^([1-9]\d*)$`)
	pullRequestURL = regexp.MustCompile(`^https?://([^/]+)/([^/]+/[^/]+)/pull/([1-9]\d*)(?:[/?#].*)?$`)
	// notInBranch is what git allows in no branch's name. A colon would make it
	// write what it fetches to a branch of this checkout.
	notInBranch = regexp.MustCompile(`[\x00-\x20\x7f~^:?*\[\\]|\.\.|@\{|//|^[-/+]|[/.]$|\.lock$`)
)

// Repo is another repository's checkout that a run uses.
type Repo struct {
	Name string `json:"name"`
	// Repository is "owner/name", or empty for a folder the person gave.
	Repository string `json:"repository,omitempty"`
	Commit     string `json:"commit,omitempty"`
	Branch     string `json:"branch,omitempty"`
	Base       *Base  `json:"base,omitempty"`
	With       []With `json:"with,omitempty"`
	Dirty      bool   `json:"dirty,omitempty"`
	Dir        string `json:"-"`
}

// Env is the variable that has the checkout's path.
func (r Repo) Env() string { return "AO_VERIFY_REPO_" + strings.ToUpper(r.Name) }

// With is one change to test together with this checkout: a branch or a pull
// request, of this repository or of another one.
type With struct {
	// Repository is "owner/name", or empty for this checkout's repository.
	Repository string `json:"repository,omitempty"`
	// Host is the one in a pull request's address.
	Host string `json:"host,omitempty"`
	// Ref is what to fetch, and Name how the person wrote it.
	Ref  string `json:"ref"`
	Name string `json:"name"`
	// Trusted is the person's yes to a pull request from a fork.
	Trusted bool `json:"trusted,omitempty"`
	// Commit is what was merged. Before that it is the branch's commit on the
	// computer that sent it, or the one of a pull request that RefuseForks saw.
	// Local is whether origin does not have it.
	Commit string `json:"commit,omitempty"`
	Local  bool   `json:"local,omitempty"`
}

const branchRef = "refs/heads/"

func (w With) branch() bool { return strings.HasPrefix(w.Ref, branchRef) }

// of is whether it is a change of this repository, "owner/name".
func (w With) of(repository string) bool {
	return w.Repository == "" || strings.EqualFold(w.Repository, repository)
}

// ParseWith reads "feature/cart", "#12", "owner/name#12", "owner/name@branch"
// or a pull request's address.
func ParseWith(value string) (With, error) {
	with := With{Ref: value, Name: value}
	if found := pullRequestURL.FindStringSubmatch(value); found != nil {
		return With{Host: strings.ToLower(found[1]), Repository: found[2], Ref: "refs/pull/" + found[3] + "/head", Name: found[2] + "#" + found[3]}, nil
	}
	if repository, number, ok := strings.Cut(value, "#"); ok && (repository == "" || repositoryName.MatchString(repository)) {
		if found := pullRequest.FindStringSubmatch(number); found != nil {
			return With{Repository: repository, Ref: "refs/pull/" + found[1] + "/head", Name: value}, nil
		}
	}
	if repository, branch, ok := strings.Cut(value, "@"); ok && repositoryName.MatchString(repository) {
		with = With{Repository: repository, Ref: branch, Name: value}
	}
	if with.Ref == "" || notInBranch.MatchString(with.Ref) {
		return With{}, fmt.Errorf("%q is not a branch or a pull request", value)
	}
	with.Ref = branchRef + with.Ref
	return with, nil
}

// checkRepos is what is wrong with a recipe's repos.
func checkRepos(repos map[string]string) error {
	for _, name := range slices.Sorted(maps.Keys(repos)) {
		if !repoName.MatchString(name) {
			return fmt.Errorf("repos: %q must be lower-case letters and digits, such as app", name)
		}
		if !repositoryName.MatchString(repos[name]) {
			return fmt.Errorf("repos: %s must be a repository on the same host, such as owner/name", name)
		}
	}
	return nil
}

// SplitWith keeps the changes of root's own repository apart from those of
// others. All are on origin's host.
func SplitWith(ctx context.Context, root string, changes []With) (own, others []With, err error) {
	origin, _ := Git(ctx, root, "config", "--get", "remote.origin.url")
	self, host := repositoryOf(origin), hostOf(origin)
	for _, change := range changes {
		if change.Host != "" && change.Host != host {
			return nil, nil, fmt.Errorf("%s is on %s, and this checkout's origin is not", change.Name, change.Host)
		}
		if change.of(self) {
			own = append(own, change)
		} else {
			others = append(others, change)
		}
	}
	return own, others, nil
}

// RefuseForks is an error for a pull request that no branch of its repository
// has: anybody can open one from a fork, and its code would run here. It notes
// the commits it saw in changes, so that those are merged and no later ones, and
// refuses a pull request that is no longer at the commit noted there.
func RefuseForks(ctx context.Context, root string, changes []With) error {
	origin, _ := Git(ctx, root, "config", "--get", "remote.origin.url")
	for i := range changes {
		change := &changes[i]
		if change.branch() {
			continue
		}
		remote := "origin"
		if !change.of(repositoryOf(origin)) {
			var err error
			if remote, err = siblingRemote(origin, change.Repository); err != nil {
				return err
			}
		}
		listed, err := Git(ctx, root, "ls-remote", "--", remote, change.Ref, branchRef+"*")
		if err != nil {
			return fmt.Errorf("pull request %s: %w", change.Name, err)
		}
		checked := change.Commit
		change.Commit = ""
		branches := map[string]bool{}
		for line := range strings.Lines(listed) {
			switch commit, ref, _ := strings.Cut(strings.TrimSpace(line), "\t"); {
			case ref == change.Ref:
				change.Commit = commit
			case strings.HasPrefix(ref, branchRef):
				branches[commit] = true
			}
		}
		if checked != "" && change.Commit != checked {
			return fmt.Errorf("%s changed since this test was asked for; run it again to test what it has now", change.Name)
		}
		if change.Commit != "" && !change.Trusted && !branches[change.Commit] {
			return fmt.Errorf("%[1]s is on no branch of its repository, so it comes from a fork (or its branch was deleted), and its code could use the files, the sign-ins and the Docker of the machine that tests it. "+
				"When the person asked for a test of this pull request, add --trust '%[1]s'", change.Name)
		}
	}
	return nil
}

// hostOf is the host of a remote's address as a pull request's address has it.
func hostOf(remote string) string {
	host := ""
	if parsed, err := url.Parse(remote); err == nil && strings.Contains(remote, "://") {
		host = parsed.Host
		if parsed.Scheme == "ssh" || parsed.Port() == "443" {
			host = parsed.Hostname() // that port is not the web page's
		}
	} else if before, _, ok := strings.Cut(remote, ":"); ok {
		host = before[strings.LastIndex(before, "@")+1:]
	}
	switch host = strings.ToLower(host); host {
	case "ssh.github.com", "www.github.com":
		return "github.com"
	}
	return host
}

// repositoryOf is "owner/name" of a remote's address.
func repositoryOf(remote string) string {
	remote = strings.TrimSuffix(strings.TrimRight(remote, "/"), ".git")
	if parsed, err := url.Parse(remote); err == nil && parsed.Host != "" {
		remote = parsed.Path
	} else if _, after, ok := strings.Cut(remote, ":"); ok {
		remote = after
	}
	return path.Join(path.Base(path.Dir(remote)), path.Base(remote))
}

// siblingRemote is the address of another repository beside the one at origin:
// the same host, the same way to sign in.
func siblingRemote(origin, repository string) (string, error) {
	origin = strings.TrimRight(origin, "/")
	base := strings.TrimSuffix(origin, ".git")
	prefix, ok := strings.CutSuffix(base, repositoryOf(origin))
	if origin == "" || !ok {
		return "", errors.New("this checkout has no origin to find " + repository + " beside")
	}
	return prefix + repository + strings.TrimPrefix(origin, base), nil
}

// CheckNames is what is wrong with folders and changes that a person gave for
// the recipe's repos.
func CheckNames(repos, given map[string]string, changes []With) error {
	for name := range given {
		if repos[name] == "" {
			return fmt.Errorf("%s names no %q in repos", RecipePath, name)
		}
	}
	for _, change := range changes {
		if !slices.ContainsFunc(slices.Collect(maps.Values(repos)), func(repository string) bool { return strings.EqualFold(repository, change.Repository) }) {
			return fmt.Errorf("%s is of another repository, which %s does not name in repos", change.Name, RecipePath)
		}
	}
	return nil
}

// CheckOutRepos makes the checkouts of the recipe's other repositories: the
// folder in given, else a throwaway checkout of the newest default branch with
// changes merged into it. The clones stay below lockDir for the next run.
// remove deletes the checkouts.
func CheckOutRepos(ctx context.Context, root, lockDir string, repos, given map[string]string, changes []With) (found []Repo, remove func(), err error) {
	var removes []func()
	remove = func() {
		for _, one := range slices.Backward(removes) {
			one()
		}
	}
	defer func() {
		if err != nil {
			remove()
			found, remove = nil, nil
		}
	}()
	if err := CheckNames(repos, given, changes); err != nil {
		return nil, remove, err
	}
	for _, name := range slices.Sorted(maps.Keys(repos)) {
		repo := Repo{Name: name, Repository: repos[name]}
		var merge []With
		for _, change := range changes {
			if strings.EqualFold(change.Repository, repo.Repository) {
				merge = append(merge, change)
			}
		}
		if dir := given[name]; dir != "" {
			if len(merge) > 0 {
				return nil, remove, fmt.Errorf("%s comes from the folder %s, which stays as it is, so %s cannot be merged into it", name, dir, merge[0].Name)
			}
			if repo.Dir, err = Git(ctx, dir, "rev-parse", "--show-toplevel"); err != nil {
				return nil, remove, fmt.Errorf("%s: %w", name, err)
			}
			changed, statusErr := changedFiles(ctx, repo.Dir)
			repo.Dirty = statusErr == nil && changed != ""
		} else {
			clone, cloneErr := cloneBeside(ctx, root, filepath.Join(lockDir, "repos"), repo.Repository)
			if cloneErr != nil {
				return nil, remove, cloneErr
			}
			checkout, removeOne, checkOutErr := checkOut(ctx, clone, "HEAD", merge)
			if checkOutErr != nil {
				return nil, remove, fmt.Errorf("%s: %w", repo.Repository, checkOutErr)
			}
			removes = append(removes, removeOne)
			repo.Dir, repo.With = checkout, merge
		}
		if repo.Commit, err = Git(ctx, repo.Dir, "rev-parse", "HEAD"); err != nil {
			return nil, remove, err
		}
		found = append(found, repo)
	}
	return found, remove, nil
}

// cloneBeside is this machine's clone of repository, which runs share.
func cloneBeside(ctx context.Context, root, cacheDir, repository string) (string, error) {
	origin, _ := Git(ctx, root, "config", "--get", "remote.origin.url")
	remote, err := siblingRemote(origin, repository)
	if err != nil {
		return "", err
	}
	return cloneOf(ctx, cacheDir, remote)
}

// cloneOf is this machine's clone of the repository at remote. Its origin never
// changes: other runs may be using it.
func cloneOf(ctx context.Context, cacheDir, remote string) (string, error) {
	repository, sum := repositoryOf(remote), sha256.Sum256([]byte(remote))
	clone := filepath.Join(cacheDir, strings.ReplaceAll(strings.ToLower(repository), "/", "__")+"-"+hex.EncodeToString(sum[:6])+".git")
	if _, err := os.Stat(clone); err == nil {
		return clone, nil
	}
	if err := os.MkdirAll(cacheDir, 0o700); err != nil {
		return "", err
	}
	partial, err := os.MkdirTemp(cacheDir, ".clone-")
	if err != nil {
		return "", err
	}
	defer func() { _ = os.RemoveAll(partial) }()
	// Old versions of the files come only when they are needed. Without the other
	// branches, none is ever taken from here that origin has deleted.
	if _, err := Git(ctx, cacheDir, "clone", "--quiet", "--bare", "--single-branch", "--filter=blob:none", "--", remote, partial); err != nil {
		return "", fmt.Errorf("clone %s: %w", repository, err)
	}
	// Another run may have made it meanwhile.
	if err := os.Rename(partial, clone); err != nil {
		if _, statErr := os.Stat(clone); statErr != nil {
			return "", err
		}
	}
	return clone, nil
}
