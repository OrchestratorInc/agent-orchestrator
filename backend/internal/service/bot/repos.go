package bot

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/gitdefault"
	aoprocess "github.com/OrchestratorInc/agent-orchestrator/backend/internal/process"
)

// repoInspectTimeout bounds the local git reads one repo needs.
const repoInspectTimeout = 10 * time.Second

// GitRepos inspects repos with the local git binary. It never contacts a
// remote: the default branch comes from cached remote metadata, so a repo
// whose remote HEAD was never fetched is added without one.
type GitRepos struct{}

// InspectRepo checks that path is the top of a git repo and reads its origin
// and default branch.
func (GitRepos) InspectRepo(ctx context.Context, path string) (RepoFacts, error) {
	path = strings.TrimSpace(path)
	if path == "" || !filepath.IsAbs(path) {
		return RepoFacts{}, errors.New("path must be absolute")
	}
	path = filepath.Clean(path)
	if info, err := os.Stat(path); err != nil {
		return RepoFacts{}, err
	} else if !info.IsDir() {
		return RepoFacts{}, errors.New("not a folder")
	}
	ctx, cancel := context.WithTimeout(ctx, repoInspectTimeout)
	defer cancel()

	top, err := gitPathOutput(ctx, path, "rev-parse", "--show-toplevel")
	if err != nil {
		return RepoFacts{}, errors.Errorf("not a git repo: %w", err)
	}
	if !samePath(top, path) {
		return RepoFacts{}, errors.Errorf("not the top of a git repo (the repo starts at %s)", top)
	}
	facts := RepoFacts{Path: path}
	// A repo without an origin is still a repo; it just has no remote identity.
	if origin, err := gitOutput(ctx, path, "remote", "get-url", "origin"); err == nil {
		facts.OriginURL = origin
	}
	if resolution, err := gitdefault.New("git", nil).Inspect(ctx, path); err == nil {
		facts.DefaultBranch = resolution.Branch
	}
	return facts, nil
}

func ghOutput(ctx context.Context, dir string, args ...string) (string, error) {
	cmd := aoprocess.CommandContext(ctx, "gh", args...)
	cmd.Dir = dir
	out, err := cmd.CombinedOutput()
	if err != nil {
		return "", errors.Errorf("%w: %s", err, strings.TrimSpace(string(out)))
	}
	return strings.TrimSpace(string(out)), nil
}

// gitRaw is gitOutput without trimming, for -z output.
func gitRaw(ctx context.Context, dir string, args ...string) (string, error) {
	cmd := aoprocess.CommandContext(ctx, "git", append([]string{"-C", dir}, args...)...)
	out, err := cmd.Output()
	return string(out), err
}

func gitOutput(ctx context.Context, dir string, args ...string) (string, error) {
	cmd := aoprocess.CommandContext(ctx, "git", append([]string{"-C", dir}, args...)...)
	out, err := cmd.Output()
	if err != nil {
		return "", err
	}
	return strings.TrimSpace(string(out)), nil
}

// gitPathOutput runs git for a path it prints, trimming only git's one "\n":
// gitOutput's TrimSpace would strip whitespace a folder name ends with.
func gitPathOutput(ctx context.Context, dir string, args ...string) (string, error) {
	cmd := aoprocess.CommandContext(ctx, "git", append([]string{"-C", dir}, args...)...)
	out, err := cmd.Output()
	if err != nil {
		return "", err
	}
	return strings.TrimSuffix(string(out), "\n"), nil
}

// samePath compares two folders after resolving symlinks, so /tmp and
// /private/tmp on macOS match.
func samePath(a, b string) bool {
	ra, errA := filepath.EvalSymlinks(a)
	rb, errB := filepath.EvalSymlinks(b)
	if errA != nil || errB != nil {
		return filepath.Clean(a) == filepath.Clean(b)
	}
	return ra == rb
}
