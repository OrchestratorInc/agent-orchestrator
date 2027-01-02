package session

import (
	"bytes"
	"context"
	"image"
	"image/jpeg"
	"runtime"
	"slices"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// Backslash is a path separator only on Windows. On Linux and macOS it is an
// ordinary filename character, so folding it into "/" made a file named
// `weird\name.txt` unopenable and silently resolved it to `weird/name.txt` —
// a different path that may exist and hold something else entirely.
func TestCleanWorkspaceRelativePathKeepsBackslashOnPOSIX(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("backslash is a separator on Windows; this pins the POSIX behaviour")
	}

	got, err := cleanWorkspaceRelativePath(`dir/weird\name.txt`)
	if err != nil {
		t.Fatalf("cleanWorkspaceRelativePath: %v", err)
	}
	if want := `dir/weird\name.txt`; got != want {
		t.Fatalf("got %q, want %q; a backslash must stay part of the filename on this platform", got, want)
	}
}

// The traversal guards must keep working on a name that contains a backslash,
// so the fix above cannot be read as "stop validating these".
func TestCleanWorkspaceRelativePathStillRejectsEscapes(t *testing.T) {
	for _, raw := range []string{"", "..", "../outside.txt", "/abs/path.txt"} {
		if _, err := cleanWorkspaceRelativePath(raw); err == nil {
			t.Fatalf("cleanWorkspaceRelativePath(%q) = nil error, want rejection", raw)
		}
	}
}

// Spaces at either end of a name are part of the name on Linux and macOS.
// Trimming them opened `notes.txt` when the user picked `notes.txt `.
func TestCleanWorkspaceRelativePathKeepsBoundarySpaces(t *testing.T) {
	// " ../x" names a directory called " ..", which stays inside the root.
	for _, raw := range []string{"notes.txt ", " notes.txt", "dir /notes.txt", " dir/ notes.txt ", " ../inside.txt"} {
		got, err := cleanWorkspaceRelativePath(raw)
		if err != nil {
			t.Fatalf("cleanWorkspaceRelativePath(%q): %v", raw, err)
		}
		if got != raw {
			t.Fatalf("cleanWorkspaceRelativePath(%q) = %q, want the name unchanged", raw, got)
		}
	}
	for _, raw := range []string{" ", "\t", "../outside.txt"} {
		if _, err := cleanWorkspaceRelativePath(raw); err == nil {
			t.Fatalf("cleanWorkspaceRelativePath(%q) = nil error, want rejection", raw)
		}
	}
}

func TestWorkspaceFilesListAndOpenPOSIXNames(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Windows strips trailing spaces from file names")
	}
	names := map[string]string{
		"notes.txt":        "plain\n",
		"notes.txt ":       "trailing\n",
		" notes.txt":       "leading\n",
		"dir /a.txt":       "spaced dir\n",
		"valid-\ufffd.txt": "literal replacement character\n",
	}
	for _, kind := range []string{"git", "scratch"} {
		t.Run(kind, func(t *testing.T) {
			st := newFakeStore()
			var root string
			if kind == "git" {
				root = newWorkspaceRepo(t)
				st.sessions["ao-1"] = domain.SessionRecord{ID: "ao-1", Metadata: domain.SessionMetadata{WorkspacePath: root}}
			} else {
				root = t.TempDir()
				st.projects["scratch"] = domain.ProjectRecord{ID: "scratch", Kind: domain.ProjectKindScratch}
				st.sessions["ao-1"] = domain.SessionRecord{ID: "ao-1", ProjectID: "scratch", Metadata: domain.SessionMetadata{WorkspacePath: root}}
			}
			for name, content := range names {
				writeWorkspaceFile(t, root, name, content)
			}
			const invalidName = "broken-\xff.txt"
			const invalidStaged = "staged-\xff.txt"
			if runtime.GOOS == "linux" {
				writeWorkspaceFile(t, root, invalidName, "invalid UTF-8 filename\n")
				if kind == "git" {
					writeWorkspaceFile(t, root, invalidStaged, "invalid UTF-8 staged filename\n")
					runGit(t, root, "add", "--", invalidStaged)
				}
			}
			svc := &Service{store: st}
			listed, err := svc.ListWorkspaceFiles(context.Background(), "ao-1")
			if err != nil {
				t.Fatal(err)
			}
			seen := map[string]bool{}
			for _, f := range listed.Files {
				seen[f.Path] = true
			}
			picker, err := svc.ListWorkspaceFilePaths(context.Background(), "ao-1")
			if err != nil {
				t.Fatal(err)
			}
			sections := [][]WorkspaceFileSummary{listed.Sections.Untracked, listed.Sections.Staged, listed.Sections.Uncommitted}
			for _, name := range []string{invalidName, "broken-\ufffd.txt", invalidStaged, "staged-\ufffd.txt"} {
				if seen[name] || slices.Contains(picker.Paths, name) {
					t.Errorf("unrepresentable filename was listed as %q", name)
				}
				for _, section := range sections {
					if slices.ContainsFunc(section, func(file WorkspaceFileSummary) bool { return file.Path == name }) {
						t.Errorf("unrepresentable filename was listed in a change section as %q", name)
					}
				}
			}
			for name, content := range names {
				if !seen[name] || !slices.Contains(picker.Paths, name) {
					t.Errorf("listing is missing %q", name)
				}
				got, err := svc.GetWorkspaceFile(context.Background(), "ao-1", name, "")
				if err != nil {
					t.Errorf("open %q: %v", name, err)
					continue
				}
				if got.Content != content {
					t.Errorf("open %q = %q, want %q", name, got.Content, content)
				}
			}
		})
	}
}

// With no sibling to fall back on, the trimmed lookup failed outright.
func TestGetWorkspaceFileOpensLoneTrailingSpaceName(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Windows strips trailing spaces from file names")
	}
	repo := newWorkspaceRepo(t)
	writeWorkspaceFile(t, repo, "only.txt ", "alone\n")
	st := newFakeStore()
	st.sessions["ao-1"] = domain.SessionRecord{ID: "ao-1", Metadata: domain.SessionMetadata{WorkspacePath: repo}}
	got, err := (&Service{store: st}).GetWorkspaceFile(context.Background(), "ao-1", "only.txt ", "")
	if err != nil {
		t.Fatal(err)
	}
	if got.Content != "alone\n" {
		t.Fatalf("content = %q, want alone", got.Content)
	}
}

// The extension of `logo.png ` still names a PNG, and the blob read must use the
// exact name rather than falling back to a `logo.png` sibling.
func TestGetWorkspaceFileBlobPreviewsImageWithTrailingSpace(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Windows strips trailing spaces from file names")
	}
	repo := newWorkspaceRepo(t)
	writeWorkspaceFile(t, repo, "logo.png ", pngBytes("spaced"))
	writeWorkspaceFile(t, repo, "logo.png", pngBytes("sibling"))
	st := newFakeStore()
	st.sessions["ao-1"] = domain.SessionRecord{ID: "ao-1", Metadata: domain.SessionMetadata{WorkspacePath: repo}}
	blob, err := (&Service{store: st}).GetWorkspaceFileBlob(context.Background(), "ao-1", "logo.png ", WorkspaceBlobAfter)
	if err != nil {
		t.Fatal(err)
	}
	if string(blob.Data) != pngBytes("spaced") || blob.MediaType != "image/png" {
		t.Fatalf("blob = %q (%s), want the spaced file as image/png", blob.Data, blob.MediaType)
	}
}

func TestWorkspaceImageRecognizesJFIFCaseInsensitively(t *testing.T) {
	var encoded bytes.Buffer
	if err := jpeg.Encode(&encoded, image.NewRGBA(image.Rect(0, 0, 1, 1)), nil); err != nil {
		t.Fatal(err)
	}
	jpegBytes := encoded.String()
	repo := newWorkspaceRepo(t)
	writeWorkspaceFile(t, repo, "image.JFIF", jpegBytes)
	st := newFakeStore()
	st.sessions["ao-1"] = domain.SessionRecord{ID: "ao-1", Metadata: domain.SessionMetadata{WorkspacePath: repo}}
	svc := &Service{store: st}

	blob, err := svc.GetWorkspaceFileBlob(context.Background(), "ao-1", "image.JFIF", WorkspaceBlobAfter)
	if err != nil {
		t.Fatal(err)
	}
	if string(blob.Data) != jpegBytes || blob.MediaType != "image/jpeg" {
		t.Fatalf("blob media type = %q (len=%d), want image/jpeg (len=%d)", blob.MediaType, len(blob.Data), len(jpegBytes))
	}
	if got := workspaceImageDetailMediaType("image.JFIF", true, false); got != "image/jpeg" {
		t.Fatalf("workspaceImageDetailMediaType(binary) = %q, want image/jpeg", got)
	}
	if got := workspaceImageDetailMediaType("image.jfif", false, true); got != "image/jpeg" {
		t.Fatalf("workspaceImageDetailMediaType(deleted) = %q, want image/jpeg", got)
	}
	if got := workspaceImageDetailMediaType("image.JFIF", false, false); got != "" {
		t.Fatalf("workspaceImageDetailMediaType(text) = %q, want empty", got)
	}
}
