package reposetup

import (
	"context"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	aoprocess "github.com/OrchestratorInc/agent-orchestrator/backend/internal/process"
)

// repoInspectTimeout bounds the local git reads one repo needs.
const repoInspectTimeout = 10 * time.Second

var repoNameUnsafe = regexp.MustCompile(`[^A-Za-z0-9._-]+`)

// repoNameFromPath derives a repo's name from its folder's name.
func repoNameFromPath(path string) string {
	name := repoNameUnsafe.ReplaceAllString(filepath.Base(path), "-")
	name = strings.TrimLeft(name, "._-")
	if len(name) > domain.MaxWorkspaceRepoNameLength {
		name = name[:domain.MaxWorkspaceRepoNameLength]
	}
	if name == "" {
		name = "repo"
	}
	return name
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
