package preview

import (
	"context"
	"errors"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

const (
	site    = "http://127.0.0.1:3001"
	quiet   = 400 * time.Millisecond
	arrival = 5 * time.Second
)

type fakePreviews struct {
	mu     sync.Mutex
	record domain.SessionRecord
	fails  int
	sets   chan string
}

func (f *fakePreviews) GetRecord(context.Context, domain.SessionID) (domain.SessionRecord, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.record, nil
}

func (f *fakePreviews) choose(previewURL string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.record.Metadata.PreviewURL = previewURL
	f.record.Metadata.PreviewRevision++
}

func (f *fakePreviews) SetPreview(_ context.Context, _ domain.SessionID, previewURL string) (domain.Session, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.fails > 0 {
		f.fails--
		return domain.Session{}, errors.New("database is locked")
	}
	f.sets <- previewURL
	return domain.Session{}, nil
}

func (f *fakePreviews) expect(t *testing.T, want string) {
	t.Helper()
	select {
	case got := <-f.sets:
		if got != want {
			t.Fatalf("preview set to %q, want %q", got, want)
		}
	case <-time.After(arrival):
		t.Fatalf("preview was not set to %q", want)
	}
}

func (f *fakePreviews) expectNone(t *testing.T) {
	t.Helper()
	select {
	case got := <-f.sets:
		t.Fatalf("preview set to %q, want no reload", got)
	case <-time.After(quiet):
	}
}

func openSite(t *testing.T) (*Reloader, *fakePreviews, string) {
	t.Helper()
	root := t.TempDir()
	save(t, root, "site/index.html", "first")
	save(t, root, "site/style.css", "first")
	previews := &fakePreviews{sets: make(chan string, 8), record: domain.SessionRecord{
		ID: "ao-1", Metadata: domain.SessionMetadata{WorkspacePath: root, PreviewURL: fileURL(t, "site/index.html")},
	}}
	ctx, cancel := context.WithCancel(context.Background())
	reloader := NewReloader(ctx, slog.New(slog.DiscardHandler))
	reloader.Bind(previews)
	t.Cleanup(func() { cancel(); reloader.Wait() })
	load(t, reloader, root, "site/index.html", true)
	load(t, reloader, root, "site/style.css", false)
	load(t, reloader, root, "site/js/app.js", false)
	return reloader, previews, root
}

func load(t *testing.T, reloader *Reloader, root, file string, document bool) {
	t.Helper()
	reloader.Loaded(domain.SessionRecord{ID: "ao-1", Metadata: domain.SessionMetadata{WorkspacePath: root}}, fileURL(t, file), file, document)
}

func fileURL(t *testing.T, entry string) string {
	t.Helper()
	url, err := FileURL(site, "ao-1", entry)
	if err != nil {
		t.Fatal(err)
	}
	return url
}

func save(t *testing.T, root, name, content string) {
	t.Helper()
	path := filepath.Join(root, filepath.FromSlash(name))
	if err := os.MkdirAll(filepath.Dir(path), 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
}

func remove(t *testing.T, root, name string) {
	t.Helper()
	if err := os.RemoveAll(filepath.Join(root, filepath.FromSlash(name))); err != nil {
		t.Fatal(err)
	}
}

func TestReloaderReloadsOnceWhenALoadedFileChanges(t *testing.T) {
	for name, change := range map[string]func(t *testing.T, root string){
		"page edited": func(t *testing.T, root string) { save(t, root, "site/index.html", "second") },
		"page replaced by a rename": func(t *testing.T, root string) {
			save(t, root, "site/.tmp", "second")
			if err := os.Rename(filepath.Join(root, "site", ".tmp"), filepath.Join(root, "site", "index.html")); err != nil {
				t.Fatal(err)
			}
		},
		"stylesheet edited":                      func(t *testing.T, root string) { save(t, root, "site/style.css", "second") },
		"missing script created in a new folder": func(t *testing.T, root string) { save(t, root, "site/js/app.js", "first") },
		"site rebuilt": func(t *testing.T, root string) {
			remove(t, root, "site")
			time.Sleep(2 * reloadSettle)
			save(t, root, "site/index.html", "second")
		},
	} {
		t.Run(name, func(t *testing.T) {
			_, previews, root := openSite(t)
			change(t, root)
			previews.expect(t, fileURL(t, "site/index.html"))
			previews.expectNone(t)
		})
	}
}

func TestReloaderIgnoresChangesThePageDoesNotShow(t *testing.T) {
	for name, change := range map[string]func(t *testing.T, reloader *Reloader, previews *fakePreviews, root string){
		"file the page never loaded": func(t *testing.T, _ *Reloader, _ *fakePreviews, root string) {
			save(t, root, "site/notes.md", "new")
		},
		"session ended": func(t *testing.T, reloader *Reloader, _ *fakePreviews, root string) {
			reloader.StopSession("ao-1")
			save(t, root, "site/index.html", "second")
		},
		"panel moved to a website": func(t *testing.T, _ *Reloader, previews *fakePreviews, root string) {
			previews.choose("https://example.com/")
			save(t, root, "site/index.html", "second")
		},
	} {
		t.Run(name, func(t *testing.T) {
			reloader, previews, root := openSite(t)
			change(t, reloader, previews, root)
			previews.expectNone(t)
		})
	}
}

func TestReloaderFollowsThePageTheUserOpened(t *testing.T) {
	reloader, previews, root := openSite(t)
	save(t, root, "site/about.html", "first")
	load(t, reloader, root, "site/about.html", true)

	save(t, root, "site/index.html", "second")
	previews.expectNone(t)
	save(t, root, "site/about.html", "second")
	previews.expect(t, fileURL(t, "site/about.html"))
}

func TestReloaderKeepsAPreviewChosenDuringARebuild(t *testing.T) {
	_, previews, root := openSite(t)
	remove(t, root, "site")
	time.Sleep(2 * reloadSettle)
	previews.choose(fileURL(t, "docs/guide.md"))
	save(t, root, "site/index.html", "second")
	previews.expectNone(t)
}

func TestReloaderReloadsWhenASymlinkedFileIsEdited(t *testing.T) {
	reloader, previews, root := openSite(t)
	save(t, root, "shared/theme.css", "first")
	if err := os.Symlink(filepath.Join("..", "shared", "theme.css"), filepath.Join(root, "site", "theme.css")); err != nil {
		t.Skipf("symlinks are unavailable: %v", err)
	}
	load(t, reloader, root, "site/index.html", true)
	load(t, reloader, root, "site/theme.css", false)
	save(t, root, "shared/theme.css", "second")
	previews.expect(t, fileURL(t, "site/index.html"))
}

func TestReloaderStaysInsideTheWorkspace(t *testing.T) {
	reloader, previews, root := openSite(t)
	outside := t.TempDir()
	save(t, outside, "page.html", "first")
	if err := os.Symlink(outside, filepath.Join(root, "site", "linked")); err != nil {
		t.Skipf("symlinks are unavailable: %v", err)
	}
	load(t, reloader, root, "site/index.html", true)
	load(t, reloader, root, "site/linked/page.html", true)
	load(t, reloader, root, "site/linked/missing.css", false)
	save(t, outside, "missing.css", "new")
	save(t, outside, "page.html", "second")
	previews.expectNone(t)
	save(t, root, "site/index.html", "second")
	previews.expect(t, fileURL(t, "site/index.html"))
}

func TestReloaderRetriesAFailedWrite(t *testing.T) {
	_, previews, root := openSite(t)
	previews.mu.Lock()
	previews.fails = 2
	previews.mu.Unlock()
	save(t, root, "site/index.html", "second")
	previews.expect(t, fileURL(t, "site/index.html"))
}

func TestReloaderClearsAPageThatStaysDeleted(t *testing.T) {
	reloader, previews, root := openSite(t)
	reloader.rebuildWait = 0
	load(t, reloader, root, "site/index.html", true)
	remove(t, root, "site/index.html")
	previews.expect(t, "")
}

func TestReloaderRestoresSavedPreviewsAtStart(t *testing.T) {
	reloader, previews, root := openSite(t)
	for _, tc := range []struct{ name, saved, want string }{
		{"old port", strings.Replace(fileURL(t, "site/index.html"), ":3001", ":3999", 1), fileURL(t, "site/index.html")},
		{"legacy address", site + "/api/v1/sessions/ao-1/preview/files/site/index.html", fileURL(t, "site/index.html")},
		{"relative path", "site/index.html", fileURL(t, "site/index.html")},
		{"file gone", fileURL(t, "site/gone.html"), ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			reloader.Restore(context.Background(), site, []domain.SessionRecord{{ID: "ao-1", Metadata: domain.SessionMetadata{WorkspacePath: root, PreviewURL: tc.saved}}})
			previews.expect(t, tc.want)
		})
	}
	for _, unchanged := range []string{"", "https://example.com/", "http://localhost:5173/", fileURL(t, "site/index.html")} {
		reloader.Restore(context.Background(), site, []domain.SessionRecord{{ID: "ao-1", Metadata: domain.SessionMetadata{WorkspacePath: root, PreviewURL: unchanged}}})
	}
	previews.expectNone(t)
}
