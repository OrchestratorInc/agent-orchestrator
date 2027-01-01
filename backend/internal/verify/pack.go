package verify

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

// A checkout goes to another machine as what origin does not have: its own
// commits and what is not committed. That machine gets the rest from origin.

// Packed is a checkout on its way to another machine. Size bytes of Git
// objects travel beside it.
type Packed struct {
	// Name is the recipe's name for the repository, or empty for the checkout
	// that is tested.
	Name string `json:"name,omitempty"`
	// Folder is the checkout's folder, and Remote where its repository is.
	Folder string `json:"folder"`
	Remote string `json:"remote"`
	Branch string `json:"branch,omitempty"`
	Commit string `json:"commit"`
	// Tree is a commit with the files as they are, when some are not committed.
	Tree string `json:"tree,omitempty"`
	// Fetch are the commits that the other machine needs from origin.
	Fetch []string `json:"fetch"`
	Size  int64    `json:"size"`
}

// Pack writes to objects what another machine needs to have the checkout at
// root as it is now, with the commits of the local branches among changes. It
// notes those commits in changes. Nothing at root changes. Files that Git
// ignores stay behind.
func Pack(ctx context.Context, root string, changes []With, objects io.Writer) (Packed, error) {
	packed := Packed{Folder: filepath.Base(root)}
	origin, _ := Git(ctx, root, "config", "--get", "remote.origin.url")
	if packed.Remote = cloneURL(origin); packed.Remote == "" {
		return packed, errors.New("this repository has no origin that another machine can clone")
	}
	var err error
	if packed.Commit, err = Git(ctx, root, "rev-parse", "--verify", "HEAD^{commit}"); err != nil {
		return packed, err
	}
	packed.Branch, _ = Git(ctx, root, "branch", "--show-current")
	wanted := []string{packed.Commit}

	scratch, err := os.MkdirTemp("", "ao-verify-pack-")
	if err != nil {
		return packed, err
	}
	defer func() { _ = os.RemoveAll(scratch) }()
	changed, err := changedFiles(ctx, root)
	if err != nil {
		return packed, err
	}
	var env []string
	if changed != "" {
		if packed.Tree, env, err = snapshot(ctx, root, scratch); err != nil {
			return packed, err
		}
		wanted = append(wanted, packed.Tree)
	}
	for i, change := range changes {
		// Another repository's branch can have the name of one here.
		if !change.branch() || !change.of(repositoryOf(origin)) {
			continue
		}
		// Origin's version goes first, as in a run on this machine.
		if commit, err := Git(ctx, root, "rev-parse", "--verify", "--quiet", change.Ref+"^{commit}"); err == nil {
			changes[i].Commit = commit
			wanted = append(wanted, commit)
		}
	}
	// The own commits, and with a minus the ones of origin they start from.
	list := gitCommand(ctx, root, append(append([]string{"rev-list", "--boundary"}, wanted...), "--not", "--remotes=origin")...)
	list.Env = append(list.Env, env...)
	listed, err := gitOutput("rev-list", list)
	if err != nil {
		return packed, err
	}
	var own []string
	for _, line := range strings.Fields(listed) {
		if base, ok := strings.CutPrefix(line, "-"); ok {
			packed.Fetch = append(packed.Fetch, base)
		} else {
			own = append(own, line)
		}
	}
	for _, commit := range wanted {
		if !slices.Contains(own, commit) && !slices.Contains(packed.Fetch, commit) {
			packed.Fetch = append(packed.Fetch, commit)
		}
	}
	if len(own) == 0 {
		return packed, nil
	}
	revisions := strings.Join(wanted, "\n") + "\n"
	for _, base := range packed.Fetch {
		revisions += "^" + base + "\n"
	}
	cmd := gitCommand(ctx, root, "pack-objects", "--quiet", "--revs", "--thin", "--stdout")
	cmd.Env = append(cmd.Env, env...)
	cmd.Stdin = strings.NewReader(revisions)
	count := &counter{to: objects}
	var problem bytes.Buffer
	cmd.Stdout, cmd.Stderr = count, &problem
	if err := cmd.Run(); err != nil {
		return packed, fmt.Errorf("git pack-objects: %w: %s", err, strings.TrimSpace(problem.String()))
	}
	packed.Size = count.n
	return packed, nil
}

// snapshot is a commit with root's files as they are, on top of the current
// one. The commit is only in scratch: env lets git find it.
func snapshot(ctx context.Context, root, scratch string) (commit string, env []string, err error) {
	paths, err := Git(ctx, root, "rev-parse", "--path-format=absolute", "--git-path", "index", "--git-path", "objects")
	if err != nil {
		return "", nil, err
	}
	index, objects, ok := strings.Cut(paths, "\n")
	if !ok {
		return "", nil, errors.New("git does not say where its objects are")
	}
	if err := os.Mkdir(filepath.Join(scratch, "objects"), 0o700); err != nil {
		return "", nil, err
	}
	mine := filepath.Join(scratch, "index")
	env = []string{"GIT_INDEX_FILE=" + mine, "GIT_OBJECT_DIRECTORY=" + filepath.Join(scratch, "objects"),
		"GIT_ALTERNATE_OBJECT_DIRECTORIES=" + objects}
	commit, err = commitFiles(ctx, root, index, mine, env)
	return commit, env, err
}

// commitFiles makes a commit with root's files as they are, on top of the
// current one. It works on mine, a copy of the person's index.
func commitFiles(ctx context.Context, root, index, mine string, env []string) (commit string, err error) {
	// With the person's own index, git reads only the files that changed.
	if data, readErr := os.ReadFile(index); readErr == nil {
		if err := os.WriteFile(mine, data, 0o600); err != nil {
			return "", err
		}
	}
	run := func(args ...string) (string, error) {
		cmd := gitCommand(ctx, root, args...)
		cmd.Env = append(append(cmd.Env, env...), "GIT_INDEX_FILE="+mine)
		return gitOutput(args[0], cmd)
	}
	if _, err := run("add", "--all"); err != nil {
		return "", err
	}
	tree, err := run("write-tree")
	if err != nil {
		return "", err
	}
	return run("commit-tree", tree, "-p", "HEAD", "-m", "Not committed")
}

// TakeCheckout waits until no other run holds the checkout called key.
func TakeCheckout(ctx context.Context, lockDir, key string, log io.Writer) (release func(), err error) {
	o := Options{LockDir: lockDir, Log: log}
	return o.turn(ctx, "checkout-"+key, "is testing this checkout")
}

// Unpack makes the checkout packed at dir, from its repository's clone below
// lockDir and the objects that came with it. remove deletes the checkout.
func Unpack(ctx context.Context, lockDir, dir string, packed Packed, objects io.Reader) (remove func(), err error) {
	clone, err := cloneOf(ctx, filepath.Join(lockDir, "repos"), packed.Remote)
	if err != nil {
		return nil, err
	}
	for _, commit := range packed.Fetch {
		if _, err := Git(ctx, clone, "cat-file", "-e", commit+"^{commit}"); err == nil {
			continue
		}
		if _, err := Git(ctx, clone, "fetch", "--quiet", "--no-tags", "origin", commit); err != nil {
			return nil, err
		}
	}
	if packed.Size > 0 {
		cmd := gitCommand(ctx, clone, "index-pack", "--stdin", "--fix-thin")
		cmd.Stdin = io.LimitReader(objects, packed.Size)
		if _, err := gitOutput("index-pack", cmd); err != nil {
			return nil, err
		}
	}
	// Tests compare with it, and a bare clone does not follow origin's. Another
	// run may be doing the same now, which is as good.
	if branch, err := Git(ctx, clone, "symbolic-ref", "--short", "HEAD"); err == nil {
		_, _ = Git(ctx, clone, "fetch", "--quiet", "--no-tags", "origin", "+refs/heads/"+branch+":refs/remotes/origin/"+branch)
	}
	discard := func() {
		cleanup := context.WithoutCancel(ctx)
		_, _ = Git(cleanup, clone, "worktree", "remove", "--force", dir)
		_ = os.RemoveAll(dir)
		for _, note := range []string{copyNote, keptNote} {
			_ = os.Remove(filepath.Join(filepath.Dir(dir), note))
		}
		_, _ = Git(cleanup, clone, "worktree", "prune")
	}
	remove = func() {
		if !kept(dir) {
			discard()
		}
	}
	discard() // what an earlier run left
	if err := os.MkdirAll(filepath.Dir(dir), 0o700); err != nil {
		return nil, err
	}
	if err := noteCopy(dir, ""); err != nil {
		return nil, err
	}
	if _, err := Git(ctx, clone, "worktree", "add", "--quiet", "--detach", dir, packed.Commit); err != nil {
		remove()
		return nil, err
	}
	if packed.Tree != "" {
		// The files as they were there, and the index as it was: not committed.
		if _, err = Git(ctx, dir, "read-tree", "-u", "--reset", packed.Tree); err == nil {
			_, err = Git(ctx, dir, "read-tree", "--reset", packed.Commit)
		}
		if err != nil {
			remove()
			return nil, err
		}
	}
	return remove, nil
}

// cloneURL is where another machine clones origin from, or "". GitHub goes
// over HTTPS: that machine has its own sign-in, and none of this one's keys.
func cloneURL(origin string) string {
	remote := domain.CloneURL(origin)
	if id, err := domain.ParseRepositoryIdentity(remote); err == nil && strings.HasPrefix(domain.TransferRepoKey(origin), "github.com/") {
		return "https://github.com/" + id.Namespace + "/" + id.Name + ".git"
	}
	return remote
}

// counter counts what goes to to.
type counter struct {
	to io.Writer
	n  int64
}

func (c *counter) Write(p []byte) (int, error) {
	n, err := c.to.Write(p)
	c.n += int64(n)
	return n, err
}
