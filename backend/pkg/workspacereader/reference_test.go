package workspacereader

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func TestResolveCapturedFileRows(t *testing.T) {
	n := 2
	ref := Reference{Path: "a.ts", Side: "file", Line: 2, EndLine: 2, Lines: []ReferenceLine{{Kind: "context", OldNo: &n, NewNo: &n, Text: "  captured();"}}}
	for _, tc := range []struct {
		name, content, want        string
		missing, binary, truncated bool
	}{
		{name: "same", content: "before\n  captured();\nafter", want: "unchanged"},
		{name: "unrelated edit", content: "different\n  captured();\nafter", want: "unchanged"},
		{name: "line endings", content: "before\r\n  captured();\r\nafter", want: "unchanged"},
		{name: "moved", content: "inserted\nbefore\n  captured();\nafter", want: "moved"},
		{name: "modified", content: "before\n  changed();", want: "changed"},
		{name: "indentation", content: "before\ncaptured();", want: "changed"},
		{name: "deleted", want: "unavailable", missing: true},
		{name: "binary", want: "unavailable", binary: true},
		{name: "bounded source", want: "unavailable", truncated: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			result := ResolveCapturedFileRows(ref, func(Side) (Revision, error) {
				return Revision{Exists: !tc.missing, Content: tc.content, Binary: tc.binary, Truncated: tc.truncated}, nil
			})
			if result.State != tc.want {
				t.Fatalf("got %+v want %s", result, tc.want)
			}
			if ref.Lines[0].Text != "  captured();" {
				t.Fatal("changed snapshot")
			}
		})
	}
	result := ResolveCapturedFileRows(ref, func(Side) (Revision, error) {
		return Revision{}, errors.New("offline")
	})
	if result.State != "unavailable" {
		t.Fatalf("offline: %+v", result)
	}
}

func TestResolveCapturedDiffChecksEachSidesLineNumbers(t *testing.T) {
	oldLine, newLine := 2, 3
	ref := Reference{Path: "a.ts", Side: "new", Line: 2, EndLine: 3, Lines: []ReferenceLine{{Kind: "del", OldNo: &oldLine, Text: "removed();"}, {Kind: "add", NewNo: &newLine, Text: "added();"}}}
	result := ResolveCapturedFileRows(ref, func(side Side) (Revision, error) {
		text := "before\nremoved();"
		if side == After {
			text = "before\ncontext\nadded();"
		}
		return Revision{Exists: true, Content: text}, nil
	})
	if result.State != "unchanged" {
		t.Fatalf("result %+v", result)
	}
}

func TestFileReferenceHonorsContextRowsOwnDiffSide(t *testing.T) {
	oldLine, newLine := 3, 2
	ref := Reference{Path: "a.ts", Side: "old", Line: 2, EndLine: 2, Lines: []ReferenceLine{{Kind: "del", Side: "old", OldNo: &newLine, Text: "removed();"}, {Kind: "context", Side: "new", OldNo: &oldLine, NewNo: &newLine, Text: "context();"}}}
	result := ResolveCapturedFileRows(ref, func(side Side) (Revision, error) {
		text := "before\nremoved();\ncontext();"
		if side == After {
			text = "before\nchanged();"
		}
		return Revision{Exists: true, Content: text}, nil
	})
	if result.State != "changed" {
		t.Fatalf("new-side context was incorrectly verified against old contents: %+v", result)
	}
}

func TestCapturedBlankRowsMatchCRLFSource(t *testing.T) {
	ref := Reference{Side: "file", Line: 1, EndLine: 5}
	for i, text := range []string{"services:", "", "  web:", " \t", "    image: example"} {
		n := i + 1
		ref.Lines = append(ref.Lines, ReferenceLine{Kind: "context", OldNo: &n, NewNo: &n, Text: text})
	}
	result := ResolveCapturedFileRows(ref, func(Side) (Revision, error) {
		return Revision{Exists: true, Content: "services:\r\n\r\n  web:\r\n \t\r\n    image: example\r\n"}, nil
	})
	if result.State != "unchanged" {
		t.Fatalf("blank CRLF rows were not unchanged: %+v", result)
	}
}

func TestFileReferenceRelocationIsExactUniqueAndImmutable(t *testing.T) {
	n := 2
	ref := Reference{Path: "src/a.ts", Side: "file", Line: 2, EndLine: 2, Lines: []ReferenceLine{{Kind: "context", OldNo: &n, NewNo: &n, Text: "  selected();"}}}
	for _, tc := range []struct {
		name, content, state, reason string
		offset                       int
	}{
		{"moved", "insert\nbefore\n  selected();\nafter", "moved", "", 1},
		{"ambiguous", "  selected();\nbefore\n  selected();", "changed", "ambiguous", 0},
		{"changed indent", "before\nselected();", "changed", "", 0},
		{"deleted selection", "before\nafter", "changed", "", 0},
		{"recorded wins", "  selected();\n  selected();", "unchanged", "", 0},
		{"CRLF", "insert\r\nbefore\r\n  selected();", "moved", "", 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			result := ResolveCapturedFileRows(ref, func(Side) (Revision, error) {
				return Revision{Exists: true, Content: tc.content}, nil
			})
			if result.State != tc.state || result.Reason != tc.reason || result.NewLineOffset != tc.offset {
				t.Fatalf("got %+v want %+v", result, tc)
			}
			if *ref.Lines[0].NewNo != 2 {
				t.Fatal("rewrote captured metadata")
			}
		})
	}
	ref.Truncated = true
	result := ResolveCapturedFileRows(ref, func(Side) (Revision, error) {
		t.Fatal("read a truncated selection")
		return Revision{}, nil
	})
	if result.State != "unavailable" || result.Reason != "truncated" {
		t.Fatalf("truncated: %+v", result)
	}
}

func TestCapturedDiffExpandedMixedInterval(t *testing.T) {
	before, after := expandedContextFixture()
	patch := "@@ -60 +60 @@\n-unique row 60\n+replacement 60\n@@ -120 +120 @@\n-unique row 120\n+replacement 120\n"
	for _, side := range []string{"old", "new"} {
		for _, interval := range [][2]int{{1, 3}, {89, 92}, {158, 160}} {
			ref := contextReference(side, interval[0], interval[1], before)
			if _, ok := ResolveCapturedDiffInterval(ref, Resolution{State: "unchanged"}, patch, Revision{Exists: true, Content: strings.Join(before, "\n")}, Revision{Exists: true, Content: strings.Join(after, "\n")}); !ok {
				t.Fatalf("omitted %s context %v", side, interval)
			}
		}
	}
	for _, ending := range []string{"\n", "\r\n"} {
		for _, finalNewline := range []bool{false, true} {
			oldText, newText := strings.Join(before, ending), strings.Join(after, ending)
			if finalNewline {
				oldText += ending
				newText += ending
			}
			ref := contextReference("new", 50, 59, before)
			ref.Lines = append(ref.Lines,
				ReferenceLine{Kind: "del", Side: "old", OldNo: intPointer(60), Text: before[59]},
				ReferenceLine{Kind: "add", Side: "new", NewNo: intPointer(60), Text: after[59]})
			ref.Lines = append(ref.Lines, contextReference("new", 61, 70, before).Lines...)
			result, ok := ResolveCapturedDiffInterval(ref, Resolution{State: "unchanged"}, patch, Revision{Exists: true, Content: oldText}, Revision{Exists: true, Content: newText})
			if !ok || result.Line != 50 || result.EndLine != 70 {
				t.Fatalf("ending=%q final=%v: %+v %v", ending, finalNewline, result, ok)
			}
			// Dropping even a context row cannot join unrelated code into a highlight.
			ref.Lines = append(ref.Lines[:3:3], ref.Lines[4:]...)
			if _, ok := ResolveCapturedDiffInterval(ref, result, patch, Revision{Exists: true, Content: oldText}, Revision{Exists: true, Content: newText}); ok {
				t.Fatal("accepted a nonconsecutive capture")
			}
		}
	}
}

func TestCapturedDiffExpandedContextDerivesPeerOffsets(t *testing.T) {
	before := Revision{Exists: true, Content: "first\nkeep\nold\ntail\n"}
	after := Revision{Exists: true, Content: "insert\nfirst\nkeep\nnew\ntail\n"}
	patch := "@@ -0,0 +1 @@\n+insert\n@@ -3 +4 @@\n-old\n+new\n"
	for _, side := range []string{"old", "new"} {
		ref := contextReference(side, 2, 2, []string{"first", "keep"})
		initial := Resolution{State: "unchanged"}
		if side == "new" {
			initial.NewLineOffset = 1
		}
		result, ok := ResolveCapturedDiffInterval(ref, initial, patch, before, after)
		if !ok || result.State != "moved" || result.OldLineOffset != 0 || result.NewLineOffset != 1 {
			t.Fatalf("%s: %+v %v", side, result, ok)
		}
	}
}

func TestCapturedDiffRejectsMalformedOrIncompleteSource(t *testing.T) {
	ref := contextReference("new", 1, 1, []string{"keep"})
	before := Revision{Exists: true, Content: "keep\nold\n"}
	after := Revision{Exists: true, Content: "keep\nnew\n"}
	for _, patch := range []string{"", "@@ broken\n", "@@ -2,2 +2 @@\n-old\n+new\n", "@@ -0 +0 @@\n-old\n+new\n", "@@ -2 +2 @@\n-old\n+new\n@@ -1 +1 @@\n keep\n"} {
		if _, ok := ResolveCapturedDiffInterval(ref, Resolution{}, patch, before, after); ok {
			t.Fatalf("accepted malformed patch %q", patch)
		}
	}
	patch := "@@ -2 +2 @@\n-old\n+new\n"
	for _, broken := range []Revision{{Exists: true, Content: after.Content, Truncated: true}, {Exists: true, Content: after.Content, Binary: true}, {Exists: true, Content: "changed\nnew\n"}} {
		if _, ok := ResolveCapturedDiffInterval(ref, Resolution{}, patch, before, broken); ok {
			t.Fatal("accepted unsafe context")
		}
	}
}

func BenchmarkCapturedDiffOmittedContext(b *testing.B) {
	for _, lines := range []int{100, 100000} {
		b.Run(fmt.Sprint(lines), func(b *testing.B) {
			patch := "@@ -2 +2 @@\n-old\n+new\n"
			b.ReportAllocs()
			for b.Loop() {
				segments, ok := capturedDiffSegments(patch, lines, lines)
				if !ok || len(segments) != 4 {
					b.Fatalf("segments=%d valid=%v", len(segments), ok)
				}
			}
		})
	}
}
func TestCapturedDiffIntervalRequiresEveryRow(t *testing.T) {
	ref := Reference{Side: "old", Lines: []ReferenceLine{{Kind: "del", Side: "old", OldNo: intPointer(2), Text: "old();"}, {Kind: "add", Side: "new", NewNo: intPointer(2), Text: "new();"}}}
	for _, tc := range []struct {
		name, patch string
		want        bool
	}{
		{"adjacent", "@@ -1,2 +1,2 @@\n keep\n-old();\n+new();\n", true},
		{"CRLF", "@@ -1,2 +1,2 @@\r\n keep\r\n-old();\r\n+new();\r\n", true},
		{"intervening", "@@ -1,2 +1,3 @@\n keep\n-old();\n+other();\n+new();\n", false},
		{"different hunks", "@@ -2 +2 @@\n-old();\n@@ -2 +2 @@\n+new();\n", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			_, got := ResolveCapturedDiffInterval(ref, Resolution{}, tc.patch, Revision{Exists: true, Content: "keep\nold();\n"}, Revision{Exists: true, Content: "keep\nnew();\n"})
			if got != tc.want {
				t.Fatalf("match=%v want %v", got, tc.want)
			}
		})
	}
}

func intPointer(n int) *int { return &n }

func expandedContextFixture() ([]string, []string) {
	before := make([]string, 160)
	for i := range before {
		before[i] = fmt.Sprintf("unique row %d", i+1)
	}
	after := append([]string(nil), before...)
	after[59], after[119] = "replacement 60", "replacement 120"
	return before, after
}

func contextReference(side string, start, end int, lines []string) Reference {
	ref := Reference{ID: "expanded", SessionID: "ao-1", Path: "README.md", Source: ReferenceSource{Kind: "workspace"}, Scope: "combined", Side: side, EndSide: side, Line: start, EndLine: end}
	for n := start; n <= end; n++ {
		ref.Lines = append(ref.Lines, ReferenceLine{Kind: "context", Side: side, OldNo: intPointer(n), NewNo: intPointer(n), Text: lines[n-1]})
	}
	return ref
}

func TestReplayRejectsParentlessLaterRun(t *testing.T) {
	_, conflict, err := replayCommitRuns(context.Background(), nil, []commitRun{{first: "second", last: "second", base: "root"}, {first: "root", last: "root"}})
	if err != nil {
		t.Fatal(err)
	}
	if conflict == nil || conflict.Reason != CommitUnsupportedHistory || conflict.CommitSHA != "root" {
		t.Fatalf("conflict = %+v, want unsupported history at the root commit", conflict)
	}
}

func TestGitLogKeepsCommitIDsWhenDetailsTimeOut(t *testing.T) {
	root, run := gitLogTestRepository(t)
	run("init", "-q")
	for i := range 4 {
		if err := os.WriteFile(filepath.Join(root, "file.txt"), []byte(strings.Repeat("line\n", i+1)), 0o600); err != nil {
			t.Fatal(err)
		}
		run("add", ".")
		run("commit", "-qm", fmt.Sprint(i))
	}
	execute := func(ctx context.Context, request GitCommand) (GitCommandResult, error) {
		cmd := exec.CommandContext(ctx, "git", append([]string{"-C", root}, request.Args...)...)
		out, err := cmd.Output()
		if request.Args[0] == "log" && slices.Contains(request.Args, "--numstat") {
			chunks := strings.Split(string(out), "\x1e")
			if len(chunks) < 4 {
				t.Fatalf("detail chunks: %d", len(chunks))
			}
			_, _ = io.WriteString(request.Stdout, "\x1e"+chunks[1]+"\x1e"+chunks[2]+"\x1e"+strings.SplitN(chunks[3], "\x00", 2)[0]+"\x00")
			return GitCommandResult{}, context.DeadlineExceeded
		}
		_, _ = request.Stdout.Write(out)
		return GitCommandResult{}, err
	}
	rows, truncated, err := ReadGitLog(context.Background(), execute, []string{"HEAD"}, GitLogOptions{MaxCommits: 4, MaxBytes: 1 << 20})
	if err != nil || !truncated || len(rows) != 4 {
		t.Fatalf("history: rows=%d truncated=%v err=%v", len(rows), truncated, err)
	}
	for i := range 2 {
		if got := rows[i].Counts["file.txt"]; got != [2]int{1, 0} {
			t.Fatalf("complete commit %d counts=%v", i, got)
		}
	}
	if len(rows[2].Counts) != 0 || len(rows[3].Counts) != 0 {
		t.Fatal("incomplete commits have counts")
	}

}

func TestGitLogResumesAfterOversizedCommitDetails(t *testing.T) {
	root, run := gitLogTestRepository(t)
	run("init", "-q")
	for i := range 40 {
		files := 1
		if i == 10 || i == 25 {
			files = 300
		}
		for j := range files {
			name := fmt.Sprintf("commit-%02d-file-%03d.txt", i, j)
			if err := os.WriteFile(filepath.Join(root, name), []byte("line\n"), 0o600); err != nil {
				t.Fatal(err)
			}
		}
		run("add", ".")
		run("commit", "-qm", fmt.Sprint(i))
	}
	execute := func(ctx context.Context, request GitCommand) (GitCommandResult, error) {
		cmd := exec.CommandContext(ctx, "git", append([]string{"-C", root}, request.Args...)...)
		cmd.Stdout = request.Stdout
		return GitCommandResult{}, cmd.Run()
	}
	rows, truncated, err := ReadGitLog(context.Background(), execute, []string{"HEAD"}, GitLogOptions{MaxCommits: 40, MaxBytes: 8 << 10})
	if err != nil || !truncated || len(rows) != 40 {
		t.Fatalf("history: rows=%d truncated=%v err=%v", len(rows), truncated, err)
	}
	for _, row := range rows {
		if row.Subject == "10" || row.Subject == "25" {
			if len(row.Statuses) == 0 || len(row.Statuses) >= 300 || len(row.Counts) != 0 {
				t.Fatalf("oversized commit %s: statuses=%d counts=%d", row.Subject, len(row.Statuses), len(row.Counts))
			}
			continue
		}
		if len(row.Statuses) != 1 || len(row.Counts) != 1 {
			t.Fatalf("commit %s statuses=%d counts=%d", row.Subject, len(row.Statuses), len(row.Counts))
		}
		for _, counts := range row.Counts {
			if counts != [2]int{1, 0} {
				t.Fatalf("commit %s counts=%v", row.Subject, counts)
			}
		}
	}
}

func gitLogTestRepository(t *testing.T) (string, func(...string) string) {
	t.Helper()
	root := t.TempDir()
	run := func(args ...string) string {
		t.Helper()
		cmd := exec.Command("git", append([]string{"-C", root, "-c", "user.name=Example", "-c", "user.email=example@example.invalid", "-c", "commit.gpgSign=false"}, args...)...)
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("git %v: %v: %s", args, err, out)
		}
		return strings.TrimSpace(string(out))
	}
	return root, run
}
