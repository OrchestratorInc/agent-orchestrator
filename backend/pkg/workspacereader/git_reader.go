package workspacereader

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"strconv"
	"strings"
)

// GitCommand supplies a read command and its bounded streams.
type GitCommand struct {
	Args   []string
	Env    []string
	Stdin  io.Reader
	Stdout io.Writer
}

// GitCommandResult preserves bounded executor diagnostics.
type GitCommandResult struct {
	Stderr            string
	Exited, Truncated bool
}

// GitExecutor runs a command under the host's process and output policy.
type GitExecutor func(context.Context, GitCommand) (GitCommandResult, error)

// GitEntry describes an entry in a tree or index.
type GitEntry struct{ Kind, Object, Size string }

// GitRevisionOptions bounds content and selects oversized prefix reads.
type GitRevisionOptions struct {
	Limit                  int64
	IncludeOversizedPrefix bool
}

// GitRevision holds a file revision and its read state.
type GitRevision struct {
	Kind              string
	Data              []byte
	Size              int64
	Exists, Truncated bool
}

// ReadGitRevision reads a tree or index file, including gitlink text.
func ReadGitRevision(ctx context.Context, execute GitExecutor, spec string, options GitRevisionOptions) (GitRevision, error) {
	entry, found, err := ReadGitEntry(ctx, execute, spec)
	if err != nil || !found {
		return GitRevision{}, err
	}
	if entry.Kind == "commit" {
		data := []byte("Subproject commit " + entry.Object + "\n")
		return GitRevision{Kind: entry.Kind, Data: data, Size: int64(len(data)), Exists: true}, nil
	}
	if entry.Kind != "blob" {
		return GitRevision{Kind: entry.Kind}, nil
	}
	result := GitRevision{Kind: entry.Kind, Exists: true}
	if entry.Size == "" {
		entry.Size, _, err = gitOutput(ctx, execute, 64, "cat-file", "-s", entry.Object)
		if err != nil {
			return result, err
		}
	}
	result.Size, err = strconv.ParseInt(strings.TrimSpace(entry.Size), 10, 64)
	if err != nil {
		return result, fmt.Errorf("parse workspace revision size: %w", err)
	}
	result.Truncated = result.Size > options.Limit
	if result.Truncated && !options.IncludeOversizedPrefix {
		return result, nil
	}
	data, _, err := ReadGitBlob(ctx, execute, entry.Object, options.Limit)
	result.Data = data
	return result, err
}

// ReadGitEntry resolves a literal path in a tree or index.
func ReadGitEntry(ctx context.Context, execute GitExecutor, spec string) (GitEntry, bool, error) {
	rev, path, _ := strings.Cut(spec, ":")
	if path == "" {
		return GitEntry{}, false, nil
	}
	args := []string{"--literal-pathspecs", "ls-tree", "-l", "-z", "--full-tree", rev, "--", path}
	if rev == "" {
		args = []string{"--literal-pathspecs", "ls-files", "-s", "-z", "--full-name", "--", path}
	}
	out, _, err := gitOutput(ctx, execute, 64<<10, args...)
	if err != nil {
		return GitEntry{}, false, err
	}
	meta, name, _ := strings.Cut(strings.TrimSuffix(out, "\x00"), "\t")
	fields := strings.Fields(meta)
	switch {
	case name != path:
		return GitEntry{}, false, nil
	case rev != "" && len(fields) == 4:
		return GitEntry{Kind: fields[1], Object: fields[2], Size: fields[3]}, true, nil
	case rev == "" && len(fields) == 3 && fields[2] == "0":
		kind := "blob"
		if fields[0] == "160000" {
			kind = "commit"
		}
		return GitEntry{Kind: kind, Object: fields[1]}, true, nil
	default:
		return GitEntry{}, false, nil
	}
}

type cappedGitOutput struct {
	buffer    bytes.Buffer
	limit     int64
	truncated bool
}

func (w *cappedGitOutput) Write(p []byte) (int, error) {
	n := len(p)
	if w.limit <= 0 {
		_, _ = w.buffer.Write(p)
		return n, nil
	}
	remaining := w.limit - int64(w.buffer.Len())
	if remaining > 0 {
		_, _ = w.buffer.Write(p[:min(int64(n), remaining)])
	}
	if int64(n) > remaining {
		w.truncated = true
	}
	return n, nil
}
func gitOutput(ctx context.Context, execute GitExecutor, limit int64, args ...string) (string, bool, error) {
	return executeGitOutput(ctx, execute, nil, nil, limit, args...)
}

// AddedFileDiff builds the patch that adds a text file.
func AddedFileDiff(rel, content string) string {
	lines := strings.SplitAfter(content, "\n")
	if content == "" {
		lines = nil
	} else if strings.HasSuffix(content, "\n") {
		lines = lines[:len(lines)-1]
	}
	var b strings.Builder
	fmt.Fprintf(&b, "diff --git a/%s b/%s\n", rel, rel)
	b.WriteString("new file mode 100644\n")
	b.WriteString("--- /dev/null\n")
	fmt.Fprintf(&b, "+++ b/%s\n", rel)
	fmt.Fprintf(&b, "@@ -0,0 +1,%d @@\n", len(lines))
	for _, line := range lines {
		b.WriteByte('+')
		b.WriteString(line)
		if !strings.HasSuffix(line, "\n") {
			b.WriteByte('\n')
		}
	}
	return b.String()
}

// ReadGitBlob reads a bounded object, resolving a gitlink pointer when the object is a commit.
func ReadGitBlob(ctx context.Context, execute GitExecutor, spec string, limit int64) ([]byte, bool, error) {
	text, capped, err := gitOutput(ctx, execute, limit+1, "cat-file", "blob", spec)
	if err != nil && ctx.Err() == nil && strings.Contains(spec, ":") {
		entry, found, entryErr := ReadGitEntry(ctx, execute, spec)
		if entryErr == nil && found && entry.Kind == "commit" {
			text = "Subproject commit " + entry.Object + "\n"
			err = nil
		}
	}
	return []byte(text), capped || int64(len(text)) > limit, err
}

// ReadGitBlobSizes reads authorized object or revision:path specs in one batch.
func ReadGitBlobSizes(ctx context.Context, execute GitExecutor, objects []string) ([]int64, error) {
	if len(objects) == 0 {
		return nil, nil
	}
	out, _, err := executeGitOutput(ctx, execute, nil, strings.NewReader(strings.Join(objects, "\x00")+"\x00"), 0, "cat-file", "-z", "--batch-check=%(objecttype) %(objectsize)")
	if err != nil {
		return nil, err
	}
	lines := strings.Split(strings.TrimRight(out, "\n"), "\n")
	if len(lines) != len(objects) {
		return nil, fmt.Errorf("cat-file returned %d lines for %d objects", len(lines), len(objects))
	}
	sizes := make([]int64, len(objects))
	for i, line := range lines {
		kind, size, _ := strings.Cut(line, " ")
		if kind != "blob" {
			continue
		}
		if sizes[i], err = strconv.ParseInt(size, 10, 64); err != nil {
			return nil, fmt.Errorf("cat-file size %q: %w", line, err)
		}
	}
	return sizes, nil
}
