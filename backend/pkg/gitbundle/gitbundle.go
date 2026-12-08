// Package gitbundle supports isolated Git bundle transport. A bundle names the commits
// the receiving repository must already hold (its prerequisites) before it
// can be fetched from; pkg/forkseed and pkg/filesnapshot report them, so a
// caller can make sure the receiver has them first.
package gitbundle

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"strings"
)

// ErrNotBundle means the file does not start with a git bundle header.
var ErrNotBundle = errors.New("not a git bundle")

// Prerequisites are the commits the bundle at path requires, in header order.
// A self-contained bundle has none.
func Prerequisites(path string) ([]string, error) {
	file, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer func() { _ = file.Close() }()
	reader := bufio.NewReader(file)
	signature, err := reader.ReadString('\n')
	if err != nil || (signature != "# v2 git bundle\n" && signature != "# v3 git bundle\n") {
		return nil, fmt.Errorf("%w: %s", ErrNotBundle, path)
	}
	var prerequisites []string
	for {
		line, err := reader.ReadString('\n')
		if err != nil {
			return nil, fmt.Errorf("read bundle header: %w", err)
		}
		line = strings.TrimSuffix(line, "\n")
		switch {
		case line == "":
			// The header ends with an empty line; the pack follows.
			return prerequisites, nil
		case strings.HasPrefix(line, "-"):
			id, _, _ := strings.Cut(line[1:], " ")
			prerequisites = append(prerequisites, id)
		}
	}
}

// ProcessEnv removes Git's repository-local environment (the variables listed
// by git rev-parse --local-env-vars), plus namespace and quarantine routing.
// Callers append only their intentional per-command overrides afterwards.
func ProcessEnv() []string {
	local := map[string]bool{
		"GIT_ALTERNATE_OBJECT_DIRECTORIES": true, "GIT_CONFIG": true,
		"GIT_CONFIG_PARAMETERS": true, "GIT_CONFIG_COUNT": true,
		"GIT_OBJECT_DIRECTORY": true, "GIT_DIR": true, "GIT_WORK_TREE": true,
		"GIT_IMPLICIT_WORK_TREE": true, "GIT_GRAFT_FILE": true, "GIT_INDEX_FILE": true,
		"GIT_NO_REPLACE_OBJECTS": true, "GIT_REPLACE_REF_BASE": true, "GIT_PREFIX": true,
		"GIT_SHALLOW_FILE": true, "GIT_COMMON_DIR": true,
		"GIT_NAMESPACE": true, "GIT_QUARANTINE_PATH": true,
	}
	env := os.Environ()
	out := make([]string, 0, len(env))
	for _, entry := range env {
		key, _, _ := strings.Cut(entry, "=")
		key = strings.ToUpper(key)
		// Indexed config entries belong to the inherited GIT_CONFIG_COUNT too.
		if !local[key] && !strings.HasPrefix(key, "GIT_CONFIG_KEY_") && !strings.HasPrefix(key, "GIT_CONFIG_VALUE_") {
			out = append(out, entry)
		}
	}
	return out
}

// MissingCommits checks each prerequisite with one cat-file command in the
// caller's repository. Missing objects remain distinct from command failures.
func MissingCommits(ctx context.Context, commits []string, run func(context.Context, io.Reader, ...string) (string, error)) ([]string, error) {
	if len(commits) == 0 {
		return nil, nil
	}
	var input strings.Builder
	for _, commit := range commits {
		input.WriteString(commit + "^{commit}\n")
	}
	out, err := run(ctx, strings.NewReader(input.String()), "cat-file", "--batch-check=%(objecttype)")
	if err != nil {
		return nil, err
	}
	types := strings.Split(strings.TrimRight(out, "\n"), "\n")
	if len(types) != len(commits) {
		return nil, fmt.Errorf("git cat-file --batch-check answered %d lines for %d commits", len(types), len(commits))
	}
	var missing []string
	for i, kind := range types {
		if kind != "commit" {
			missing = append(missing, commits[i])
		}
	}
	return missing, nil
}

// Failure preserves cancellation when it was the reason a Git command failed.
func Failure(ctx context.Context, err error) error {
	if ctxErr := ctx.Err(); ctxErr != nil {
		return ctxErr
	}
	return err
}
