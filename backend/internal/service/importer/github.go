package importer

import (
	"context"
	"encoding/json"
	"os"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	aoprocess "github.com/aoagents/agent-orchestrator/backend/internal/process"
)

// GitHubOwner is an account a project import can create its GitHub repository
// under: the signed-in gh user or one of its organizations.
type GitHubOwner struct {
	Login     string `json:"login"`
	AvatarURL string `json:"avatarUrl"`
}

// GitHubOwnersResult is the body of GET /api/v1/imports/github-owners.
type GitHubOwnersResult struct {
	Owners []GitHubOwner `json:"owners"`
}

// GitHubAvailabilityQuery is the query of GET /api/v1/imports/github-availability.
type GitHubAvailabilityQuery struct {
	Owner string `query:"owner" description:"GitHub user or organization the repository would be created under."`
	Name  string `query:"name" description:"Repository name to check."`
}

// GitHubAvailabilityResult reports whether a project import may create owner/name.
type GitHubAvailabilityResult struct {
	Available bool   `json:"available"`
	Message   string `json:"message,omitempty"`
}

// GitHubRepo is one repository a GitHub account on this machine can clone.
type GitHubRepo struct {
	FullName string `json:"fullName"`
	CloneURL string `json:"cloneUrl"`
	Private  bool   `json:"private"`
}

// GitHubAccountRepos is one GitHub account gh is signed in to on this
// machine, with its most recently pushed repositories. Error says why they
// could not be listed.
type GitHubAccountRepos struct {
	Login string       `json:"login"`
	Repos []GitHubRepo `json:"repos"`
	Error string       `json:"error,omitempty"`
}

// GitHubReposResult is the body of GET /api/v1/imports/github-repos.
type GitHubReposResult struct {
	Accounts []GitHubAccountRepos `json:"accounts"`
}

const (
	githubReposTimeout  = 20 * time.Second
	githubOwnersTimeout = 8 * time.Second
	githubLookupTimeout = 8 * time.Second
)

// githubOwnerSegment and githubNameSegment bound owner and name to what GitHub
// allows, so neither can reach gh as a flag or another API path. Owners start
// with a letter or digit; repository names may start with a period (.github),
// but "." and ".." are refused because they would change the API path.
var (
	githubOwnerSegment = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$`)
	githubNameSegment  = regexp.MustCompile(`^[A-Za-z0-9._-]{1,100}$`)
)

// GitHubOwners lists the accounts gh on this machine can create repositories
// under, the user first. The same lookup the desktop app runs locally, so a
// client without gh (the phone) can offer the same choice. An account
// without the read:org scope still yields the user; no gh, or gh signed out,
// yields none.
func (m *Manager) GitHubOwners(ctx context.Context) (GitHubOwnersResult, error) {
	ctx, cancel := context.WithTimeout(ctx, githubOwnersTimeout)
	defer cancel()
	user, err := importGhOutputFunc(ctx, "", "api", "user", "--jq", "[.login, .avatar_url] | @tsv")
	if err != nil {
		return GitHubOwnersResult{Owners: []GitHubOwner{}}, nil //nolint:nilerr // signed out is an empty list, not a failure
	}
	orgs, orgErr := importGhOutputFunc(ctx, "", "api", "user/memberships/orgs", "--paginate", "--jq", ".[] | [.organization.login, .organization.avatar_url] | @tsv")
	if orgErr != nil {
		orgs = ""
	}
	owners := []GitHubOwner{}
	seen := map[string]bool{}
	for _, line := range append(strings.Split(user, "\n"), strings.Split(orgs, "\n")...) {
		login, avatar, ok := strings.Cut(strings.TrimSpace(line), "\t")
		if !ok || login == "" || avatar == "" || seen[login] {
			continue
		}
		seen[login] = true
		owners = append(owners, GitHubOwner{Login: login, AvatarURL: avatar})
	}
	return GitHubOwnersResult{Owners: owners}, nil
}

// GitHubRepositoryAvailability reports whether owner/name is free to create,
// as the desktop app checks before creating a project's GitHub repository.
func (m *Manager) GitHubRepositoryAvailability(ctx context.Context, in GitHubAvailabilityQuery) (GitHubAvailabilityResult, error) {
	owner := strings.TrimSpace(in.Owner)
	name := strings.TrimSpace(in.Name)
	if owner == "" || name == "" {
		return GitHubAvailabilityResult{Message: "Owner and repository name are required."}, nil
	}
	if !githubOwnerSegment.MatchString(owner) || !githubNameSegment.MatchString(name) || name == "." || name == ".." {
		return GitHubAvailabilityResult{Message: "Use letters, numbers, hyphens, underscores, or periods."}, nil
	}
	ctx, cancel := context.WithTimeout(ctx, githubLookupTimeout)
	defer cancel()
	out, err := importGhOutputFunc(ctx, "", "api", "repos/"+owner+"/"+name)
	if err == nil {
		return GitHubAvailabilityResult{Message: "Repository name is already in use for this owner."}, nil
	}
	// Only gh's own output names GitHub's answer: the process error also holds
	// the command line, and a missing gh reads "executable file not found".
	if strings.Contains(out, "HTTP 404") {
		return GitHubAvailabilityResult{Available: true}, nil
	}
	return GitHubAvailabilityResult{Message: "Could not check this repository name. Confirm GitHub CLI is signed in."}, nil
}

// githubReposPath lists an account's own, collaborator and organization
// repositories, most recently pushed first.
const githubReposPath = "user/repos?per_page=100&sort=pushed&affiliation=owner,collaborator,organization_member"

// GitHubRepos lists the repositories of every GitHub account gh is signed in
// to on this machine, the active one first, so a project can clone one here.
// gh without multi-account status lists the active account only; no gh, or gh
// signed out, lists none.
func (m *Manager) GitHubRepos(ctx context.Context) (GitHubReposResult, error) {
	ctx, cancel := context.WithTimeout(ctx, githubReposTimeout)
	defer cancel()
	logins := githubAccountLogins(ctx)
	accounts := make([]GitHubAccountRepos, len(logins))
	var wg sync.WaitGroup
	for i, login := range logins {
		wg.Add(1)
		go func() {
			defer wg.Done()
			accounts[i] = githubAccountRepos(ctx, login, i == 0)
		}()
	}
	wg.Wait()
	return GitHubReposResult{Accounts: accounts}, nil
}

// githubAccountRepos lists one account's repositories within its own time
// limit, so a slow account leaves the others theirs.
func githubAccountRepos(ctx context.Context, login string, active bool) GitHubAccountRepos {
	ctx, cancel := context.WithTimeout(ctx, githubLookupTimeout)
	defer cancel()
	args := []string{"api", githubReposPath, "--hostname", "github.com", "--jq", ".[] | [.full_name, .clone_url, (.private | tostring)] | @tsv"}
	var out string
	var err error
	if active {
		out, err = importGhOutputFunc(ctx, "", args...)
	} else {
		out, err = githubAccountOutput(ctx, login, args...)
	}
	account := GitHubAccountRepos{Login: login, Repos: []GitHubRepo{}}
	if err != nil {
		account.Error = "Couldn't list this account's repositories. Check `gh auth status` on this machine."
		return account
	}
	for _, line := range strings.Split(out, "\n") {
		fields := strings.Split(strings.TrimSpace(line), "\t")
		if len(fields) != 3 || fields[0] == "" || fields[1] == "" {
			continue
		}
		account.Repos = append(account.Repos, GitHubRepo{FullName: fields[0], CloneURL: fields[1], Private: fields[2] == "true"})
	}
	return account
}

// githubAccountLogins is every account gh is signed in to on github.com, the
// active one first. A gh too old to report them all gives the active one.
func githubAccountLogins(ctx context.Context) []string {
	var status struct {
		Hosts map[string][]struct {
			Login  string `json:"login"`
			Active bool   `json:"active"`
			State  string `json:"state"`
		} `json:"hosts"`
	}
	if out, err := importGhOutputFunc(ctx, "", "auth", "status", "--hostname", "github.com", "--json", "hosts"); err == nil && json.Unmarshal([]byte(out), &status) == nil {
		var active, others []string
		for _, account := range status.Hosts["github.com"] {
			if account.Login == "" || (account.State != "" && account.State != "success") || !githubOwnerSegment.MatchString(account.Login) {
				continue
			}
			if account.Active {
				active = append(active, account.Login)
			} else {
				others = append(others, account.Login)
			}
		}
		if len(active) > 0 {
			return append(active, others...)
		}
	}
	login, err := importGhOutputFunc(ctx, "", "api", "user", "--hostname", "github.com", "--jq", ".login")
	if login = strings.TrimSpace(login); err != nil || !githubOwnerSegment.MatchString(login) {
		return nil
	}
	return []string{login}
}

// githubAccountOutput runs gh as login, one of the accounts gh holds that is
// not the active one, without switching the active account. Its token reaches
// gh only through the environment, never the command line.
var githubAccountOutput = func(ctx context.Context, login string, args ...string) (string, error) {
	token, err := importGhOutputFunc(ctx, "", "auth", "token", "--hostname", "github.com", "--user", login)
	if token = strings.TrimSpace(token); err != nil || token == "" {
		return "", errors.Errorf("gh has no token for %s: %w", login, err)
	}
	cmd := aoprocess.CommandContext(ctx, "gh", args...)
	cmd.Env = append(os.Environ(), "GH_TOKEN="+token, "GH_HOST=github.com")
	out, err := cmd.Output()
	if err != nil {
		return "", errors.Errorf("gh %s as %s: %w", strings.Join(args, " "), login, err)
	}
	return string(out), nil
}
