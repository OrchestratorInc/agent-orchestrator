package domain

import (
	"fmt"
	"path/filepath"
	"regexp"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

// ProjectReposFileName is the file Orchestrator writes in a project's root and
// session folders listing the project's repos.
const ProjectReposFileName = "REPOS.md"

// ProjectObjectiveFileName is the file Orchestrator writes in an orchestrator's
// folder holding the bot's objective.
const ProjectObjectiveFileName = "OBJECTIVE.md"

// MaxWorkspaceRepoNameLength bounds an added repo's folder name.
const MaxWorkspaceRepoNameLength = 64

var workspaceRepoNamePattern = regexp.MustCompile(`^[A-Za-z0-9._-]+$`)

var workspaceRepoNameUnsafe = regexp.MustCompile(`[^A-Za-z0-9._-]+`)

// WorkspaceRepoNameFromPath derives a repo's name from its folder's name.
func WorkspaceRepoNameFromPath(path string) string {
	name := workspaceRepoNameUnsafe.ReplaceAllString(filepath.Base(filepath.Clean(path)), "-")
	name = strings.TrimLeft(name, "._-")
	if len(name) > MaxWorkspaceRepoNameLength {
		name = name[:MaxWorkspaceRepoNameLength]
	}
	if name == "" {
		name = "repo"
	}
	return name
}

// OwnedProjectRoot is the git root Orchestrator creates for a project under its
// data dir.
func OwnedProjectRoot(dataDir string, id ProjectID) string {
	return filepath.Join(dataDir, "projects", string(id))
}

// IsReservedWorkspaceRepoName reports a name an added repo may not take because
// git or Orchestrator already uses it in the root. Case is ignored, for
// case-insensitive disks.
func IsReservedWorkspaceRepoName(name string) bool {
	for _, reserved := range []string{RootWorkspaceRepoName, ".git", ".gitignore", ProjectReposFileName, ProjectObjectiveFileName} {
		if strings.EqualFold(name, reserved) {
			return true
		}
	}
	return false
}

// ValidateWorkspaceRepoName checks an added repo's name: the folder its
// checkout takes in a session folder.
func ValidateWorkspaceRepoName(name string) error {
	if name == "" || name == "." || name == ".." || len(name) > MaxWorkspaceRepoNameLength || !workspaceRepoNamePattern.MatchString(name) {
		return errors.Errorf("name %q must be 1-%d letters, digits, '.', '_' or '-'", name, MaxWorkspaceRepoNameLength)
	}
	if IsReservedWorkspaceRepoName(name) {
		return errors.Errorf("name %q is reserved", name)
	}
	return nil
}

// ProjectReposFileText renders REPOS.md for a project's repos.
func ProjectReposFileText(projectName string, repos []WorkspaceRepoRecord) string {
	var b strings.Builder
	fmt.Fprintf(&b, "# Repos in %s\n\n", projectName)
	b.WriteString("Orchestrator keeps this file up to date. Each repo is a folder next to this file; work inside those folders. The folder holding this file is Orchestrator's own root and only holds its files.\n\n")
	if len(repos) == 0 {
		b.WriteString("There are no repos yet. Ask the user to add one.\n")
		return b.String()
	}
	b.WriteString("| Folder | Origin | Default branch | Status |\n|---|---|---|---|\n")
	for _, repo := range repos {
		status := "ready"
		if repo.GitStatus.WithDefault() == GitStatusNeedsInit {
			status = "not a git repo yet"
		}
		branch := repo.DefaultBranch
		if branch == "" {
			branch = "-"
		}
		origin := repo.RepoOriginURL
		if origin == "" {
			origin = "-"
		}
		fmt.Fprintf(&b, "| `%s/` | %s | %s | %s |\n", repo.RelativePath, origin, branch, status)
	}
	return b.String()
}

// OwnedRootChange moves a project onto a git root Orchestrator owns.
type OwnedRootChange struct {
	ProjectID string
	Path      string
	// PriorLayout is recorded on the project's sessions that have none yet,
	// so they keep restoring the way they were made.
	PriorLayout SessionWorkspaceLayout
	// SetupRepo, when set, names the repo in Repos that the old root became.
	// The setup and default branch that ran in the old root move from the
	// project's config, as stored when the change is written, onto that repo.
	SetupRepo string
	// Repos, when not nil, replaces the project's whole repo list.
	Repos []WorkspaceRepoRecord
}

// SetupSteps are the post-create steps a new session of the project runs: the
// project's own, then each child repo's in list order.
func (p ProjectRecord) SetupSteps(repos []WorkspaceRepoRecord) []string {
	steps := append([]string(nil), p.Config.PostCreate...)
	if p.Kind.WithDefault() != ProjectKindWorkspace {
		return steps
	}
	for _, repo := range repos {
		steps = append(steps, repo.Setup.PostCreate...)
	}
	return steps
}

// WithoutRootSetup splits off the setup and default branch that run in a
// project's own root, for moving onto the repo that root becomes. It returns
// the config without them; every other field stays.
func (c ProjectConfig) WithoutRootSetup() (ProjectConfig, WorkspaceRepoSetup, string) {
	setup := WorkspaceRepoSetup{Symlinks: c.Symlinks, PostCreate: c.PostCreate, PreRemove: c.PreRemove}
	branch := strings.TrimSpace(c.DefaultBranch)
	if branch == DefaultBranchAuto {
		branch = ""
	}
	c.DefaultBranch, c.Symlinks, c.PostCreate, c.PreRemove = "", nil, nil, nil
	return c, setup, branch
}
