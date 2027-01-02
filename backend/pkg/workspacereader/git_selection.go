package workspacereader

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"maps"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"unicode/utf8"
)

const (
	maxSelectionRuns          = 100
	maxSelectionRangeCommits  = 5000
	maxSelectionConflictPaths = 20
)

// MaxRecentCommits caps a recent-mode view's first-parent history.
const MaxRecentCommits = 50

// CommitConflictReason identifies why selected changes cannot be combined.
type CommitConflictReason string

const (
	// CommitConflict identifies changes that cannot be applied.
	CommitConflict CommitConflictReason = "conflict"
	// CommitUnsupportedHistory identifies a later run without a parent.
	CommitUnsupportedHistory CommitConflictReason = "unsupported_history"
)

// CommitSelectionConflict names the commit and paths that could not be replayed.
type CommitSelectionConflict struct {
	CommitSHA string
	Paths     []string
	Reason    CommitConflictReason
}

// CommitRange identifies already resolved and authorized revisions.
type CommitRange struct {
	Before, Tip string
	LogArgs     []string
	Recent      bool
}

// CommitSelection resolves chosen changes to immutable before and after objects.
type CommitSelection struct {
	Before, After          string
	Contiguous, Combinable bool
	Conflict               *CommitSelectionConflict
}

// SelectionError identifies selection failures for host error mapping.
type SelectionError struct {
	Code  string
	Limit int
	Err   error
}

func (e *SelectionError) Error() string {
	if e.Err != nil {
		return e.Err.Error()
	}
	return e.Code
}
func (e *SelectionError) Unwrap() error { return e.Err }

type commitRun struct{ first, last, base string }

// SelectCommits resolves selected commits, or an entire range, without changing HEAD or the real index.
func SelectCommits(ctx context.Context, execute GitExecutor, view CommitRange, shas []string) (CommitSelection, error) {
	selection := CommitSelection{Contiguous: true, Combinable: true}
	if view.Before == "" || view.Tip == "" {
		if len(shas) > 0 {
			return CommitSelection{}, &SelectionError{Code: "WORKSPACE_COMMIT_NOT_FOUND"}
		}
		return selection, nil
	}
	if len(shas) == 0 {
		selection.Before, selection.After = view.Before, view.Tip
		return selection, nil
	}
	runs, err := selectionCommitRuns(ctx, execute, view, shas)
	if err != nil {
		return CommitSelection{}, err
	}
	selection.Before = runs[0].base
	if selection.Before == "" {
		tree, _, err := gitOutput(ctx, execute, 0, "hash-object", "-t", "tree", "--stdin")
		if err != nil {
			return CommitSelection{}, &SelectionError{Code: "empty_tree", Err: err}
		}
		selection.Before = strings.TrimSpace(tree)
	}
	if len(runs) == 1 {
		selection.After = runs[0].last
		return selection, nil
	}
	if len(runs) > maxSelectionRuns {
		return CommitSelection{}, &SelectionError{Code: "WORKSPACE_COMMIT_SELECTION_TOO_LARGE", Limit: maxSelectionRuns}
	}
	selection.Contiguous = false
	tree, conflict, err := replayCommitRuns(ctx, execute, runs)
	if err != nil {
		return CommitSelection{}, err
	}
	if conflict != nil {
		selection.Combinable = false
		selection.Conflict = conflict
		selection.Before = ""
		return selection, nil
	}
	selection.After = tree
	return selection, nil
}

func selectionCommitRuns(ctx context.Context, execute GitExecutor, view CommitRange, shas []string) ([]commitRun, error) {
	limit := maxSelectionRangeCommits
	if view.Recent {
		limit = MaxRecentCommits
	}
	args := append([]string{"rev-list", "--topo-order", "--parents", "--max-count=" + strconv.Itoa(limit)}, view.LogArgs...)
	out, _, err := gitOutput(ctx, execute, 0, args...)
	if err != nil {
		return nil, err
	}
	position := map[string]int{}
	parents := map[string][]string{}
	for i, line := range strings.Split(strings.TrimSpace(out), "\n") {
		fields := strings.Fields(line)
		if len(fields) == 0 {
			continue
		}
		position[fields[0]] = i
		parents[fields[0]] = fields[1:]
	}
	firstParent := func(sha string) string {
		if len(parents[sha]) == 0 {
			return ""
		}
		return parents[sha][0]
	}
	ordered := slices.Clone(shas)
	for _, sha := range ordered {
		if _, ok := position[sha]; !ok {
			return nil, &SelectionError{Code: "WORKSPACE_COMMIT_NOT_FOUND"}
		}
	}
	// rev-list lists newest first, so the highest position is the oldest.
	slices.SortFunc(ordered, func(a, b string) int { return position[b] - position[a] })
	// A truncated listing hides ancestors, so only a complete one may stand
	// in for the history between the ticked commits.
	if len(position) < limit {
		if run, ok := ancestryClosedRun(parents, view.Before, ordered); ok {
			return []commitRun{run}, nil
		}
	}
	runs := []commitRun{{first: ordered[0], last: ordered[0], base: firstParent(ordered[0])}}
	for _, sha := range ordered[1:] {
		if run := &runs[len(runs)-1]; firstParent(sha) == run.last {
			run.last = sha
			continue
		}
		runs = append(runs, commitRun{first: sha, last: sha, base: firstParent(sha)})
	}
	return runs, nil
}

// ancestryClosedRun reads ticked commits (oldest first) as one range when the
// history between them allows it, so a merged side branch ticked with its
// merge is one diff rather than runs that each carry the side's changes. The
// newest ticked commit n must reach every other one. The unticked listed
// ancestors of n must then be nothing (the range rangeBefore..n) or exactly
// the listed ancestors of one commit m (the range m..n). Either "before" must
// descend from rangeBefore, as only then are the unlisted ancestors of n
// already in it.
func ancestryClosedRun(parents map[string][]string, rangeBefore string, ordered []string) (commitRun, bool) {
	newest := ordered[len(ordered)-1]
	reach := listedAncestors(parents, newest)
	ticked := map[string]struct{}{}
	for _, sha := range ordered {
		if _, ok := reach[sha]; !ok {
			return commitRun{}, false
		}
		ticked[sha] = struct{}{}
	}
	unticked := map[string]struct{}{}
	for sha := range reach {
		if _, ok := ticked[sha]; !ok {
			unticked[sha] = struct{}{}
		}
	}
	if len(unticked) == 0 {
		return commitRun{first: ordered[0], last: newest, base: rangeBefore}, descendsFrom(parents, reach, rangeBefore)
	}
	// m is the one unticked commit no other unticked commit has as a parent.
	heads := maps.Clone(unticked)
	for sha := range unticked {
		for _, parent := range parents[sha] {
			delete(heads, parent)
		}
	}
	if len(heads) != 1 {
		return commitRun{}, false
	}
	var head string
	for sha := range heads {
		head = sha
	}
	below := listedAncestors(parents, head)
	if len(below) != len(unticked) || !descendsFrom(parents, below, rangeBefore) {
		return commitRun{}, false
	}
	for sha := range below {
		if _, ok := unticked[sha]; !ok {
			return commitRun{}, false
		}
	}
	return commitRun{first: ordered[0], last: newest, base: head}, true
}

// listedAncestors is sha and its ancestors among the listed commits.
func listedAncestors(parents map[string][]string, sha string) map[string]struct{} {
	seen := map[string]struct{}{sha: {}}
	stack := []string{sha}
	for len(stack) > 0 {
		next := stack[len(stack)-1]
		stack = stack[:len(stack)-1]
		for _, parent := range parents[next] {
			if _, listed := parents[parent]; !listed {
				continue
			}
			if _, ok := seen[parent]; !ok {
				seen[parent] = struct{}{}
				stack = append(stack, parent)
			}
		}
	}
	return seen
}

// descendsFrom reports whether one of commits has rangeBefore as a parent.
// rangeBefore is never listed, so that is the only way commits reach it.
func descendsFrom(parents map[string][]string, commits map[string]struct{}, rangeBefore string) bool {
	for sha := range commits {
		if slices.Contains(parents[sha], rangeBefore) {
			return true
		}
	}
	return false
}

func replayCommitRuns(ctx context.Context, execute GitExecutor, runs []commitRun) (string, *CommitSelectionConflict, error) {
	for _, run := range runs[1:] {
		if run.base == "" {
			return "", &CommitSelectionConflict{CommitSHA: run.first, Paths: []string{}, Reason: CommitUnsupportedHistory}, nil
		}
	}
	// Git creates the index (and its .lock) itself inside a private
	// directory, which is removed whole even after a killed git leaves the
	// lock behind.
	dir, err := os.MkdirTemp("", "ao-review-idx-*")
	if err != nil {
		return "", nil, fmt.Errorf("reserve a scratch index: %w", err)
	}
	defer func() { _ = os.RemoveAll(dir) }()
	indexPath := filepath.Join(dir, "index")
	// A split index would write its shared part into the repository.
	env := []string{"GIT_INDEX_FILE=" + indexPath}
	if _, _, err := executeGitOutput(ctx, execute, env, nil, 0, "-c", "core.splitIndex=false", "read-tree", runs[0].last); err != nil {
		return "", nil, err
	}
	for _, run := range runs[1:] {
		paths, err := applyCommitRun(ctx, execute, env, run)
		if err != nil {
			return "", nil, err
		}
		if paths != nil {
			return "", &CommitSelectionConflict{CommitSHA: run.first, Paths: paths, Reason: CommitConflict}, nil
		}
	}
	out, _, err := executeGitOutput(ctx, execute, env, nil, 0, "-c", "core.splitIndex=false", "write-tree")
	if err != nil {
		return "", nil, err
	}
	return strings.TrimSpace(out), nil, nil
}

func executeGitOutput(ctx context.Context, execute GitExecutor, env []string, stdin io.Reader, limit int64, args ...string) (string, bool, error) {
	stdout := &cappedGitOutput{limit: limit}
	result, err := execute(ctx, GitCommand{Args: args, Env: env, Stdin: stdin, Stdout: stdout})
	return stdout.buffer.String(), stdout.truncated || result.Truncated, err
}

func applyCommitRun(ctx context.Context, execute GitExecutor, env []string, run commitRun) ([]string, error) {
	input, output := io.Pipe()
	type diffResult struct {
		meta GitCommandResult
		err  error
	}
	done := make(chan diffResult, 1)
	go func() {
		meta, err := execute(ctx, GitCommand{Args: []string{"diff", "--binary", "--full-index", "--find-renames", "--no-ext-diff", "--no-textconv", "--no-color", "--unified=3", "--submodule=short", "--ignore-submodules=none", "--src-prefix=a/", "--dst-prefix=b/", run.base, run.last, "--"}, Stdout: output})
		_ = output.CloseWithError(err)
		done <- diffResult{meta, err}
	}()
	reader := bufio.NewReaderSize(input, 64*1024)
	if _, peekErr := reader.Peek(1); peekErr != nil {
		_ = input.Close()
		diff := <-done
		if diff.meta.Truncated {
			return nil, &SelectionError{Code: "patch_limit"}
		}
		if diff.err != nil {
			return nil, diff.err
		}
		if !errors.Is(peekErr, io.EOF) {
			return nil, peekErr
		}
		return nil, nil
	}
	meta, applyErr := execute(ctx, GitCommand{Args: []string{"-c", "core.splitIndex=false", "apply", "--cached", "--whitespace=nowarn"}, Env: env, Stdin: reader})
	_ = input.Close()
	diff := <-done
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	if diff.meta.Truncated {
		return nil, &SelectionError{Code: "patch_limit"}
	}
	if applyErr != nil {
		if !meta.Exited {
			return nil, applyErr
		}
		return applyConflictPaths(meta.Stderr), nil
	}
	if diff.err != nil {
		return nil, diff.err
	}
	return nil, nil
}

// applyConflictLine matches the git apply errors that name a rejected path.
var applyConflictLine = regexp.MustCompile(`^error: (?:patch failed: (.+):\d+|(.+): (?:does not exist in index|already exists in index|patch does not apply))$`)

// applyConflictPaths reads the rejected paths from git apply's stderr,
// deduplicated and capped. It is never nil.
func applyConflictPaths(stderr string) []string {
	paths := []string{}
	seen := map[string]struct{}{}
	for _, line := range strings.Split(stderr, "\n") {
		match := applyConflictLine.FindStringSubmatch(strings.TrimSpace(line))
		if match == nil {
			continue
		}
		path := match[1]
		if path == "" {
			path = match[2]
		}
		if _, ok := seen[path]; ok || !utf8.ValidString(path) {
			continue
		}
		seen[path] = struct{}{}
		paths = append(paths, path)
		if len(paths) == maxSelectionConflictPaths {
			break
		}
	}
	return paths
}
