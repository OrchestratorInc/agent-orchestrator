package verify

import (
	"context"
	"fmt"
	"os"
	"path"
	"path/filepath"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

// A change is tested as it would land: together with the newest default branch.

// Source is what the tested copy of a checkout was made from.
type Source struct {
	Branch string `json:"branch,omitempty"`
	Commit string `json:"commit,omitempty"`
	// Dirty is whether some of its files are not committed. The copy has them.
	Dirty bool  `json:"dirty,omitempty"`
	Base  *Base `json:"base,omitempty"`
}

// Base is the branch whose newest commit was merged in.
type Base struct {
	Branch string `json:"branch"`
	Commit string `json:"commit,omitempty"`
	// Day is the commit's, as in 2 Jan 2027.
	Day string `json:"day,omitempty"`
	// Problem is why the test is without it.
	Problem string `json:"problem,omitempty"`
}

// SourceOf is what the checkout at root has, without another branch merged in.
func SourceOf(ctx context.Context, root string) (source Source, err error) {
	if source.Commit, err = Git(ctx, root, "rev-parse", "--verify", "HEAD^{commit}"); err != nil {
		return source, err
	}
	source.Branch, _ = Git(ctx, root, "branch", "--show-current")
	changed, err := changedFiles(ctx, root)
	source.Dirty = changed != ""
	return source, err
}

// WithNewest makes a throwaway copy of the checkout at root as it is, also what
// is not committed but not what Git ignores, and merges the newest commit of
// branch on origin into it. Without a branch it is origin's default one. No
// branch of root's own and no file of it changes. A base that origin does not
// give is noted in the source; changes that conflict with it are an error.
// remove deletes the copy.
func WithNewest(ctx context.Context, root, branch string) (dir string, remove func(), source Source, err error) {
	if source, err = SourceOf(ctx, root); err != nil {
		return "", nil, source, err
	}
	dir, remove, err = throwaway(ctx, root)
	if err != nil {
		return "", nil, source, err
	}
	defer func() {
		if err != nil {
			remove()
			dir, remove = "", nil
		}
	}()
	commit := source.Commit
	if source.Dirty {
		if commit, err = keepSnapshot(ctx, root); err != nil {
			return dir, remove, source, err
		}
	}
	if _, err = Git(ctx, dir, "reset", "--quiet", "--hard", commit); err != nil {
		return dir, remove, source, err
	}
	source.Base = newestBase(ctx, dir, branch)
	if source.Base == nil || source.Base.Problem != "" {
		return dir, remove, source, nil
	}
	err = mergeInto(ctx, dir, source.Base.Branch, source.Base.Commit)
	var conflict *conflictError
	if errors.As(err, &conflict) {
		err = fmt.Errorf("the newest %s and this branch both change %s. Merge %s into the branch, then test again",
			source.Base.Branch, conflict.files, source.Base.Branch)
	}
	return dir, remove, source, err
}

// RecipeEdits are the files of .ao that the change in the checkout at dir edits,
// compared with base, or with what this clone knows of origin's default branch.
func RecipeEdits(ctx context.Context, dir string, base *Base) []string {
	from := "refs/remotes/origin/HEAD"
	if base != nil && base.Commit != "" {
		from = base.Commit
	}
	folder := path.Dir(RecipePath)
	edited, err := Git(ctx, dir, "diff", "--name-only", "--merge-base", from, "--", folder)
	if err != nil {
		return nil // no origin to compare with
	}
	added, _ := Git(ctx, dir, "ls-files", "--others", "--exclude-standard", "--", folder)
	return strings.FieldsFunc(edited+"\n"+added, func(r rune) bool { return r == '\n' })
}

// RecipeNote says what a person checks before the result counts, or "".
func (r *Result) RecipeNote() string {
	if len(r.RecipeEdits) == 0 {
		return ""
	}
	return "This change edits " + strings.Join(r.RecipeEdits, ", ") + ", which decides what is tested. Read that part before you rely on the result."
}

// newestBase fetches branch from the origin of the throwaway copy at dir. It is
// nil when nobody named a branch and there is no origin.
func newestBase(ctx context.Context, dir, branch string) *Base {
	if origin, _ := Git(ctx, dir, "config", "--get", "remote.origin.url"); origin == "" {
		if branch == "" {
			return nil
		}
		return &Base{Branch: branch, Problem: "this repository has no origin"}
	}
	base := &Base{Branch: branch}
	if branch != "" {
		// More than a name, such as main:refs/heads/other, would also write to the clone's own branches.
		if _, err := Git(ctx, dir, "check-ref-format", branchRef+branch); err != nil {
			base.Problem = "that is not the name of a branch"
			return base
		}
	} else {
		// As in "ref: refs/heads/main	HEAD".
		listed, err := Git(ctx, dir, "ls-remote", "--symref", "origin", "HEAD")
		if err != nil {
			base.Branch, base.Problem = "default branch", err.Error()
			return base
		}
		if fields := strings.Fields(listed); len(fields) > 1 && fields[0] == "ref:" {
			base.Branch = strings.TrimPrefix(fields[1], branchRef)
		}
	}
	ref := "HEAD"
	if base.Branch != "" {
		ref = branchRef + base.Branch
	}
	commit, err := fetch(ctx, dir, ref)
	if err == nil {
		err = completeHistory(ctx, dir, ref, commit)
	}
	if err != nil {
		base.Problem = err.Error()
		return base
	}
	base.Branch, base.Commit = firstOf(base.Branch, "default branch"), commit
	if when, err := Git(ctx, dir, "show", "--no-patch", "--format=%cI", commit); err == nil {
		if at, err := time.Parse(time.RFC3339, when); err == nil {
			base.Day = at.UTC().Format("2 Jan 2006")
		}
	}
	return base
}

func firstOf(text, otherwise string) string {
	if text == "" {
		return otherwise
	}
	return text
}

// completeHistory fetches the history that a shallow clone lacks: a merge needs
// the commit where both sides part.
func completeHistory(ctx context.Context, dir, ref, commit string) error {
	shallow, _ := Git(ctx, dir, "rev-parse", "--is-shallow-repository")
	if shallow != "true" {
		return nil
	}
	if _, err := Git(ctx, dir, "merge-base", "HEAD", commit); err == nil {
		return nil
	}
	_, err := Git(ctx, dir, "fetch", "--quiet", "--no-tags", "--unshallow", "origin", ref)
	return err
}

// keepSnapshot is a commit with root's files as they are. Like the one of `git
// stash create` it belongs to no branch, and git clears it away in time.
func keepSnapshot(ctx context.Context, root string) (string, error) {
	scratch, err := os.MkdirTemp("", "ao-verify-index-")
	if err != nil {
		return "", err
	}
	defer func() { _ = os.RemoveAll(scratch) }()
	index, err := Git(ctx, root, "rev-parse", "--path-format=absolute", "--git-path", "index")
	if err != nil {
		return "", err
	}
	return commitFiles(ctx, root, index, filepath.Join(scratch, "index"), nil)
}

// Label says in one line which code a run tests, for its video.
func (r *Result) Label() string {
	parts := make([]string, 0, 1+len(r.Repos))
	parts = append(parts, describe(r.Branch, r.Commit, r.Base, r.With, r.Dirty))
	for _, repo := range r.Repos {
		parts = append(parts, repo.Name+": "+describe(repo.Branch, repo.Commit, repo.Base, repo.With, repo.Dirty))
	}
	return strings.Join(parts, "   |   ")
}

func describe(branch, commit string, base *Base, with []With, dirty bool) string {
	text := strings.TrimSpace(branch + " " + short(commit))
	if dirty {
		text += " + not committed"
	}
	if base != nil && base.Commit != "" && base.Commit != commit {
		text += " + " + base.Branch + " " + short(base.Commit)
		if base.Day != "" {
			text += " of " + base.Day
		}
	}
	for _, change := range with {
		text += " + " + change.Name + " " + short(change.Commit)
	}
	return text
}

// short is a commit as Git shortens it, so that two repositories fit in one line.
func short(commit string) string { return commit[:min(len(commit), 7)] }
