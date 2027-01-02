package workspacereader

import (
	"context"
	"fmt"
	"os"
)

// GitReadArgs applies the common non-interactive read policy before a host starts Git.
func GitReadArgs(root string, args ...string) []string {
	globalArgs := make([]string, 0, 16+len(args))
	globalArgs = append(globalArgs, "--no-pager", "--no-optional-locks", "-c", "core.hooksPath="+os.DevNull,
		"-c", "color.ui=never", "-c", "color.diff=never", "-c", "diff.external=", "-c", "diff.suppressBlankEmpty=false",
		"-c", "core.fsmonitor=false", "-C", root)
	return append(globalArgs, args...)
}

// GitPatchOptions identifies an authorized comparison and bounds its assembled patch.
type GitPatchOptions struct {
	Scope, Base, Tip, Commit string
	Revisions, Paths         []string
	ContextLines, Limit      int
	IgnoreWhitespace         bool
	Added                    string
}

// GitPatch is a bounded patch and its truncation marker.
type GitPatch struct {
	Text      string
	Truncated bool
}

// GitPatchArgs builds the patch command for a resolved comparison.
func GitPatchArgs(input GitPatchOptions) []string {
	args := []string{"diff", "--no-ext-diff", "--no-textconv", "--find-renames", fmt.Sprintf("--unified=%d", input.ContextLines)}
	if input.IgnoreWhitespace {
		args = append(args, "--ignore-all-space")
	}
	if input.Revisions != nil {
		args = append(args, input.Revisions...)
	} else {
		switch input.Scope {
		case "staged":
			args = append(args, "--cached", "--ignore-submodules=none")
		case "unstaged":
		case "committed":
			if input.Commit != "" {
				args = append(args, input.Commit+"^", input.Commit)
			} else {
				args = append(args, input.Base, input.Tip)
			}
		default:
			args = append(args, input.Base)
		}
	}
	args = append(args, "--")
	return append(args, input.Paths...)
}

// ReadGitPatch keeps Git's patch before synthesized additions within one UTF-8 bound.
func ReadGitPatch(ctx context.Context, execute GitExecutor, input GitPatchOptions) (GitPatch, error) {
	text := ""
	capped := false
	if len(input.Paths) > 0 {
		var err error
		text, capped, err = gitOutput(ctx, execute, int64(input.Limit), GitPatchArgs(input)...)
		if err != nil {
			return GitPatch{}, err
		}
	}
	text, cut := TruncateUTF8(text+input.Added, input.Limit)
	return GitPatch{Text: text, Truncated: capped || cut}, nil
}

// TruncateUTF8 retains the longest rune boundary within limit bytes.
func TruncateUTF8(in string, limit int) (string, bool) {
	if len(in) <= limit {
		return in, false
	}
	end := 0
	for i := range in {
		if i > limit {
			break
		}
		end = i
	}
	if end == 0 {
		end = limit
	}
	return in[:end], true
}
