package gitreview

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"strconv"
	"strings"
)

type Command struct {
	Args   []string
	Env    []string
	Stdin  io.Reader
	Stdout io.Writer
}

type Executor func(context.Context, Command) error

type Entry struct{ Kind, Object, Size string }

type RevisionOptions struct {
	Limit                  int64
	IncludeOversizedPrefix bool
}

type Revision struct {
	Kind              string
	Data              []byte
	Size              int64
	Exists, Truncated bool
}

func ReadRevision(ctx context.Context, execute Executor, spec string, options RevisionOptions) (Revision, error) {
	entry, found, err := ReadEntry(ctx, execute, spec)
	if err != nil || !found {
		return Revision{}, err
	}
	if entry.Kind == "commit" {
		data := []byte("Subproject commit " + entry.Object + "\n")
		return Revision{Kind: entry.Kind, Data: data, Size: int64(len(data)), Exists: true}, nil
	}
	if entry.Kind != "blob" {
		return Revision{Kind: entry.Kind}, nil
	}
	result := Revision{Kind: entry.Kind, Exists: true}
	if entry.Size == "" {
		entry.Size, err = output(ctx, execute, 64, "cat-file", "-s", entry.Object)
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
	text, err := output(ctx, execute, options.Limit+1, "cat-file", "blob", entry.Object)
	result.Data = []byte(text)
	return result, err
}

func ReadEntry(ctx context.Context, execute Executor, spec string) (Entry, bool, error) {
	rev, path, _ := strings.Cut(spec, ":")
	if path == "" {
		return Entry{}, false, nil
	}
	args := []string{"--literal-pathspecs", "ls-tree", "-l", "-z", "--full-tree", rev, "--", path}
	if rev == "" {
		args = []string{"--literal-pathspecs", "ls-files", "-s", "-z", "--full-name", "--", path}
	}
	out, err := output(ctx, execute, 64<<10, args...)
	if err != nil {
		return Entry{}, false, err
	}
	meta, name, _ := strings.Cut(strings.TrimSuffix(out, "\x00"), "\t")
	fields := strings.Fields(meta)
	switch {
	case name != path:
		return Entry{}, false, nil
	case rev != "" && len(fields) == 4:
		return Entry{Kind: fields[1], Object: fields[2], Size: fields[3]}, true, nil
	case rev == "" && len(fields) == 3 && fields[2] == "0":
		kind := "blob"
		if fields[0] == "160000" {
			kind = "commit"
		}
		return Entry{Kind: kind, Object: fields[1]}, true, nil
	default:
		return Entry{}, false, nil
	}
}

type cappedOutput struct {
	buffer bytes.Buffer
	limit  int64
}

func (w *cappedOutput) Write(p []byte) (int, error) {
	remaining := w.limit - int64(w.buffer.Len())
	if remaining > 0 {
		_, _ = w.buffer.Write(p[:min(int64(len(p)), remaining)])
	}
	return len(p), nil
}

func output(ctx context.Context, execute Executor, limit int64, args ...string) (string, error) {
	stdout := &cappedOutput{limit: limit}
	err := execute(ctx, Command{Args: args, Stdout: stdout})
	return stdout.buffer.String(), err
}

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
