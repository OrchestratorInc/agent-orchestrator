package cli

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"io"
	"maps"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/verify"
)

// withNewest makes throwaway copies of the checkout at root and of the folders
// of --repo, each with the newest base branch of its origin merged in. tested is
// root's. result is set when a change does not merge: that is a failed test.
func (c *commandContext) withNewest(ctx context.Context, log io.Writer, root string, run *verifyRun) (tested string, remove func(), result *verify.Result, err error) {
	var removes []func()
	remove = func() {
		for _, one := range slices.Backward(removes) {
			one()
		}
	}
	run.sources = map[string]verify.Source{}
	take := func(name, folder, base string, needed bool) (dir string, err error) {
		top, err := verify.Git(ctx, folder, "rev-parse", "--show-toplevel")
		if err != nil {
			return "", usageError{fmt.Errorf("--repo %s: %w", name, err)}
		}
		dir, removeOne, source, err := verify.WithNewest(ctx, top, base)
		if removeOne != nil {
			removes = append(removes, removeOne)
		}
		if err == nil && needed && source.Base != nil && source.Base.Problem != "" {
			return "", usageError{fmt.Errorf("origin's %s: %s", base, source.Base.Problem)}
		}
		run.sources[name] = source
		if err != nil {
			return "", err
		}
		if source.Base != nil && source.Base.Problem != "" {
			_, _ = fmt.Fprintf(log, "Testing without the newest %s: %s\n", source.Base.Branch, source.Base.Problem)
		}
		return dir, nil
	}
	base := cmp.Or(run.base, c.projectBase(ctx, root))
	result = &verify.Result{}
	folders := maps.Clone(run.folders)
	var wrong usageError
	merged := result.Step(log, "Merge the newest "+cmp.Or(base, "default branch")+" into a copy", func() (string, error) {
		if tested, err = take("", root, base, run.base != ""); err != nil {
			return "", err
		}
		for _, name := range slices.Sorted(maps.Keys(run.folders)) {
			if folders[name], err = take(name, run.folders[name], "", false); err != nil {
				return "", fmt.Errorf("%s: %w", name, err)
			}
		}
		return (&verify.Result{Branch: run.sources[""].Branch, Commit: run.sources[""].Commit, Base: run.sources[""].Base}).Label(), nil
	})
	if ctx.Err() != nil {
		return "", remove, nil, ctx.Err()
	}
	if merged {
		run.folders = folders
		return tested, remove, nil, nil
	}
	if errors.As(err, &wrong) {
		return "", remove, nil, wrong
	}
	source := run.sources[""]
	result.Branch, result.Commit, result.Dirty, result.Base = source.Branch, source.Commit, source.Dirty, source.Base
	result.NoVideo = "the test did not start"
	result.Finished = time.Now().UTC().Format("2006-01-02 15:04 UTC")
	return "", remove, result, verify.WriteReport(run.outDir, "Test of "+filepath.Base(root), verify.Recipe{}, result)
}

// projectBase is the branch that the session's project works from, when the
// person chose one and root is that project's repository.
func (c *commandContext) projectBase(ctx context.Context, root string) string {
	id := strings.TrimSpace(os.Getenv("AO_PROJECT_ID"))
	if id == "" || os.Getenv(envSessionArtifactsDir) != "" {
		return ""
	}
	var found projectGetResult
	if err := c.getJSON(ctx, "projects/"+url.PathEscape(id), &found); err != nil || found.Project.Config == nil {
		return ""
	}
	origin, _ := verify.Git(ctx, root, "config", "--get", "remote.origin.url")
	if key := domain.TransferRepoKey(origin); key == "" || key != domain.TransferRepoKey(found.Project.Repo) {
		return ""
	}
	return found.Project.Config.DefaultBranch
}
