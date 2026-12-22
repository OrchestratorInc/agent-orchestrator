package gitworktree

import (
	"bytes"
	"context"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"golang.org/x/sys/unix"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/workspace/dirseed"
	aoprocess "github.com/aoagents/agent-orchestrator/backend/internal/process"
)

func (w *Workspace) importCheckout(ctx context.Context, repo, worktree, sha string) func(context.Context) error {
	out, err := aoprocess.CommandContext(ctx, w.binary, "-C", repo, "ls-tree", "-rlz", sha).Output()
	if err != nil {
		return nil
	}
	var files []string
	for record := range bytes.SplitSeq(out, []byte{0}) {
		meta, name, ok := bytes.Cut(record, []byte{'\t'})
		fields := bytes.Fields(meta)
		if !ok || len(fields) != 4 || (string(fields[0]) != "100644" && string(fields[0]) != "100755") {
			continue
		}
		size, err := strconv.ParseInt(string(fields[3]), 10, 64)
		path := string(name)
		if err == nil && size >= 256<<10 && filepath.IsLocal(path) && filepath.Clean(path) == path && !strings.Contains("/"+strings.ToLower(path)+"/", "/.git/") {
			files = append(files, path)
		}
	}
	if len(files) == 0 {
		return nil
	}
	return func(ctx context.Context) error {
		if err := checkRepository(ctx, w.binary, worktree); err != nil {
			return err
		}
		if _, err := w.run(ctx, w.binary, "-C", worktree, "read-tree", sha); err != nil {
			return err
		}
		src, err := os.Open(repo)
		if err != nil {
			return err
		}
		defer src.Close()
		dst, err := os.OpenRoot(worktree)
		if err != nil {
			return err
		}
		defer dst.Close()
		for _, path := range files {
			if err := ctx.Err(); err != nil {
				return err
			}
			cloneImportFile(src, dst, path)
		}
		// Git refreshes matching clones and checks out all changed or missing files.
		if _, err := w.run(ctx, w.binary, "-C", worktree, "update-index", "-q", "--refresh"); err != nil {
			return err
		}
		_, err = w.run(ctx, w.binary, "-C", worktree, "read-tree", "--reset", "-u", sha)
		return err
	}
}

func cloneImportFile(src *os.File, dst *os.Root, path string) {
	fd, err := unix.Openat(int(src.Fd()), path, unix.O_RDONLY|unix.O_NONBLOCK|unix.O_NOFOLLOW_ANY|unix.O_CLOEXEC, 0)
	if err != nil {
		return
	}
	in := os.NewFile(uintptr(fd), path)
	defer in.Close()
	if err := dst.MkdirAll(filepath.Dir(path), 0o755); err == nil {
		dirseed.CloneFile(in, dst, path)
	}
}
