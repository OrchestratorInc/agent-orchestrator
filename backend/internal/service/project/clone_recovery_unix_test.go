//go:build !windows

package project_test

import (
	"context"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/gitrun"
	projectsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/project"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/sqlitetest"
)

func cloneTestGit(t *testing.T, cloneScript string) string {
	t.Helper()
	realGit, err := exec.LookPath("git")
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	count := filepath.Join(dir, "attempts")
	quote := func(value string) string { return "'" + strings.ReplaceAll(value, "'", "'\\''") + "'" }
	script := "#!/bin/sh\nif [ \"$1\" = clone ]; then\n" +
		"n=0; if [ -f " + quote(count) + " ]; then n=$(cat " + quote(count) + "); fi\n" +
		"n=$((n+1)); echo \"$n\" > " + quote(count) + "\n" + cloneScript + "\nfi\nexec " + quote(realGit) + " \"$@\"\n"
	if err := os.WriteFile(filepath.Join(dir, "git"), []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
	return count
}

func TestCloneRetriesTemporaryFailureWithoutChangingDestination(t *testing.T) {
	m := newManager(t)
	source := gitRepo(t)
	count := cloneTestGit(t, "if [ \"$n\" -lt 3 ]; then echo 'fatal: connection reset' >&2; exit 128; fi")
	parent := t.TempDir()
	result, err := m.PrepareClone(t.Context(), projectsvc.CloneInput{RemoteURL: (&url.URL{Scheme: "file", Path: source}).String(), DestinationParent: parent})
	if err != nil {
		t.Fatal(err)
	}
	if result.Path != filepath.Join(parent, filepath.Base(source)) {
		t.Fatalf("unexpected destination: %s", result.Path)
	}
	if data, _ := os.ReadFile(count); strings.TrimSpace(string(data)) != "3" {
		t.Fatalf("attempts = %s, want 3", data)
	}
	if temporary, _ := filepath.Glob(filepath.Join(parent, ".ao-clone-*")); len(temporary) != 0 {
		t.Fatalf("left temporary checkouts: %v", temporary)
	}
}

// The stream reports git's steps, and a retry, as phases only: none of git's
// text (which can hold a credentialed URL) reaches the caller.
func TestCloneWithProgressReportsGitPhasesAndRetries(t *testing.T) {
	m := newManager(t)
	source := gitRepo(t)
	count := cloneTestGit(t, `case " $* " in *" --progress "*) ;; *) echo 'fatal: missing --progress' >&2; exit 2;; esac
printf 'remote: Counting objects: 100%% (3/3), done.\nReceiving objects:  50%% (1/2)\r' >&2
if [ "$n" -lt 2 ]; then echo 'fatal: connection reset' >&2; exit 128; fi
printf 'Receiving objects: 100%% (2/2), done.\nwarning: redirecting to https://user:secret@example.test/\nResolving deltas: 100%% (1/1), done.\n' >&2
exec 2>/dev/null`)
	var got []projectsvc.CloneProgress
	_, err := m.PrepareCloneWithProgress(t.Context(), projectsvc.CloneInput{RemoteURL: (&url.URL{Scheme: "file", Path: source}).String(), DestinationParent: t.TempDir()}, func(progress projectsvc.CloneProgress) {
		got = append(got, progress)
	})
	if err != nil {
		t.Fatal(err)
	}
	percent := func(value int) *int { return &value }
	want := []projectsvc.CloneProgress{
		{Phase: projectsvc.ClonePhaseCountingObjects, Attempt: 1, Percent: percent(100)},
		{Phase: projectsvc.ClonePhaseReceivingObjects, Attempt: 1, Percent: percent(50)},
		{Phase: projectsvc.ClonePhaseRetrying, Attempt: 2},
		{Phase: projectsvc.ClonePhaseCountingObjects, Attempt: 2, Percent: percent(100)},
		{Phase: projectsvc.ClonePhaseReceivingObjects, Attempt: 2, Percent: percent(50)},
		{Phase: projectsvc.ClonePhaseReceivingObjects, Attempt: 2, Percent: percent(100)},
		{Phase: projectsvc.ClonePhaseResolvingDeltas, Attempt: 2, Percent: percent(100)},
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("progress = %+v, want %+v", got, want)
	}
	if data, _ := os.ReadFile(count); strings.TrimSpace(string(data)) != "2" {
		t.Fatalf("attempts = %s, want 2", data)
	}
}

func TestCloneDoesNotRetryAuthenticationFailure(t *testing.T) {
	m := newManager(t)
	source := gitRepo(t)
	count := cloneTestGit(t, "echo 'fatal: Authentication failed for https://user:secret@example.test' >&2; exit 128")
	_, err := m.PrepareClone(t.Context(), projectsvc.CloneInput{RemoteURL: (&url.URL{Scheme: "file", Path: source}).String(), DestinationParent: t.TempDir()})
	wantCode(t, err, "GIT_CLONE_FAILED")
	if strings.Contains(err.Error(), "secret") {
		t.Fatal("Git output leaked into error")
	}
	if data, _ := os.ReadFile(count); strings.TrimSpace(string(data)) != "1" {
		t.Fatalf("attempts = %s, want 1", data)
	}
}

func TestCloneStopsAfterThreeNetworkFailures(t *testing.T) {
	m := newManager(t)
	source := gitRepo(t)
	count := cloneTestGit(t, "echo 'fatal: The requested URL returned error: 503' >&2; exit 128")
	parent := t.TempDir()
	_, err := m.PrepareClone(t.Context(), projectsvc.CloneInput{RemoteURL: (&url.URL{Scheme: "file", Path: source}).String(), DestinationParent: parent})
	wantCode(t, err, "GIT_CLONE_NETWORK_FAILED")
	if data, _ := os.ReadFile(count); strings.TrimSpace(string(data)) != "3" {
		t.Fatalf("attempts = %s, want 3", data)
	}
	if entries, _ := os.ReadDir(parent); len(entries) != 0 {
		t.Fatalf("failed clone left files: %v", entries)
	}
}

func TestCloneForMoveRetriesThenFailsWhenTheRemoteGoesQuiet(t *testing.T) {
	stall, settle := gitrun.StallLimit, gitrun.SettleLimit
	gitrun.StallLimit, gitrun.SettleLimit = 300*time.Millisecond, time.Second
	t.Cleanup(func() { gitrun.StallLimit, gitrun.SettleLimit = stall, settle })
	percent := 10
	receiving := func(attempt int) projectsvc.CloneProgress {
		return projectsvc.CloneProgress{Phase: projectsvc.ClonePhaseReceivingObjects, Attempt: attempt, Percent: &percent}
	}
	for name, tc := range map[string]struct {
		git, attempts string
		want          []projectsvc.CloneProgress
	}{
		"midway": {git: "printf 'Receiving objects:  10%% (1/9)\\r' >&2; sleep 60", attempts: "3", want: []projectsvc.CloneProgress{
			receiving(1), {Phase: projectsvc.ClonePhaseRetrying, Attempt: 2}, receiving(2), {Phase: projectsvc.ClonePhaseRetrying, Attempt: 3}, receiving(3),
		}},
		"from the start": {git: "sleep 60", attempts: "1"},
	} {
		t.Run(name, func(t *testing.T) {
			m := newManager(t)
			count := cloneTestGit(t, tc.git)
			parent := t.TempDir()
			var got []projectsvc.CloneProgress
			_, err := m.(*projectsvc.Service).CloneForMove(t.Context(), projectsvc.CloneInput{RemoteURL: "https://example.test/acme/app.git", DestinationParent: parent}, func(_ int, progress projectsvc.CloneProgress) {
				got = append(got, progress)
			})
			wantCode(t, err, "GIT_CLONE_STALLED")
			if data, _ := os.ReadFile(count); strings.TrimSpace(string(data)) != tc.attempts {
				t.Fatalf("attempts = %s, want %s", data, tc.attempts)
			}
			if !reflect.DeepEqual(got, tc.want) {
				t.Fatalf("progress = %+v, want %+v", got, tc.want)
			}
			if entries, _ := os.ReadDir(parent); len(entries) != 0 {
				t.Fatalf("failed clone left files: %v", entries)
			}
		})
	}
}

func TestCloneForMoveReturnsTheProjectAnEarlierRequestMade(t *testing.T) {
	configureCommitter(t)
	origins := t.TempDir()
	server := httptest.NewServer(http.FileServer(http.Dir(origins)))
	t.Cleanup(server.Close)
	remote := func(path string) string {
		bare := filepath.Join(origins, path+".git")
		for _, args := range [][]string{{"clone", "-q", "--bare", gitRepo(t), bare}, {"-C", bare, "update-server-info"}} {
			if out, err := exec.Command("git", args...).CombinedOutput(); err != nil {
				t.Fatalf("git %v: %v (%s)", args, err, out)
			}
		}
		return server.URL + "/" + path + ".git"
	}
	m, _ := newManager(t).(*projectsvc.Service)
	parent, alias := t.TempDir(), filepath.Join(t.TempDir(), "alias")
	if err := os.Symlink(parent, alias); err != nil {
		t.Fatal(err)
	}
	for name, in := range map[string]projectsvc.CloneInput{
		"one repository":       {RemoteURL: remote("acme/app"), DestinationParent: parent},
		"several repositories": {RemoteURL: remote("acme/api"), WorkspaceRemoteURLs: []string{remote("acme/web")}, DestinationParent: parent, Name: ptr("shop")},
	} {
		first, err := m.CloneForMove(t.Context(), in, func(int, projectsvc.CloneProgress) {})
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		for _, spelling := range []string{parent, alias} {
			in.DestinationParent = spelling
			again, err := m.CloneForMove(t.Context(), in, func(int, projectsvc.CloneProgress) {})
			if err != nil || again.ID != first.ID {
				t.Fatalf("%s: asked again in %s = %q, %v; want %q", name, spelling, again.ID, err, first.ID)
			}
		}
	}
	_, err := m.CloneForMove(t.Context(), projectsvc.CloneInput{RemoteURL: remote("other/app"), DestinationParent: parent}, func(int, projectsvc.CloneProgress) {})
	wantCode(t, err, "CLONE_DESTINATION_EXISTS")
	for folder, in := range map[string]projectsvc.CloneInput{
		"app":      {RemoteURL: server.URL + "/acme/app.git", DestinationParent: parent},
		"shop/web": {RemoteURL: server.URL + "/acme/api.git", WorkspaceRemoteURLs: []string{server.URL + "/acme/web.git"}, DestinationParent: parent, Name: ptr("shop")},
	} {
		for _, lost := range []string{filepath.Join(folder, ".git"), folder} {
			if err := os.RemoveAll(filepath.Join(parent, lost)); err != nil {
				t.Fatal(err)
			}
			_, err := m.CloneForMove(t.Context(), in, func(int, projectsvc.CloneProgress) {})
			wantCode(t, err, "PROJECT_PATH_MISSING")
		}
		if err := os.WriteFile(filepath.Join(parent, folder), nil, 0o600); err != nil {
			t.Fatal(err)
		}
		_, err := m.CloneForMove(t.Context(), in, func(int, projectsvc.CloneProgress) {})
		wantCode(t, err, "PROJECT_PATH_MISSING")
	}
}

func TestPartlyClonedFolderOfAMoveIsRemoved(t *testing.T) {
	store := sqlitetest.MustOpen(t)
	m := projectsvc.New(store)
	cloneTestGit(t, "for folder; do :; done; echo partial > \"$folder/partial\"; sleep 60")
	parent := t.TempDir()
	gone := func(path string) bool {
		_, err := os.Stat(path)
		return os.IsNotExist(err)
	}
	waitFor := func(what string, done func() bool) {
		t.Helper()
		for deadline := time.Now().Add(10 * time.Second); !done(); time.Sleep(10 * time.Millisecond) {
			if time.Now().After(deadline) {
				t.Fatalf("waited for %s", what)
			}
		}
	}

	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	ended := make(chan error, 1)
	go func() {
		_, err := m.CloneForMove(ctx, projectsvc.CloneInput{RemoteURL: "https://example.test/acme/app.git", DestinationParent: parent}, func(int, projectsvc.CloneProgress) {})
		ended <- err
	}()
	var recorded []string
	waitFor("the clone to write", func() bool {
		recorded, _ = store.ListMoveCloneFolders(ctx)
		return len(recorded) == 1 && !gone(filepath.Join(recorded[0], "partial"))
	})
	cancel()
	wantCode(t, <-ended, "GIT_CLONE_CANCELLED")
	if recorded, err := store.ListMoveCloneFolders(t.Context()); err != nil || len(recorded) != 0 {
		t.Fatalf("still recorded after a cancel: %v, %v", recorded, err)
	}
	if entries, _ := os.ReadDir(parent); len(entries) != 0 {
		t.Fatalf("the cancelled clone left %v", entries)
	}

	// A daemon that was killed cleaned up nothing: its next start does, and leaves what no move made.
	left, other := filepath.Join(parent, ".ao-clone-1"), filepath.Join(parent, ".ao-clone-2")
	for _, folder := range []string{left, other} {
		if err := os.MkdirAll(filepath.Join(folder, ".git"), 0o700); err != nil {
			t.Fatal(err)
		}
	}
	if err := store.AddMoveCloneFolder(t.Context(), left, time.Now()); err != nil {
		t.Fatal(err)
	}
	m.RemoveAbandonedClones(t.Context())
	waitFor("the abandoned clone to go", func() bool {
		recorded, err := store.ListMoveCloneFolders(t.Context())
		return err == nil && len(recorded) == 0
	})
	if !gone(left) || gone(other) {
		t.Fatalf("removed the abandoned clone %v and another folder %v", gone(left), gone(other))
	}
}

func TestCloneFolderThatCannotBeRemovedStaysRecorded(t *testing.T) {
	store := sqlitetest.MustOpen(t)
	m := projectsvc.New(store)
	cloneTestGit(t, "for folder; do :; done; mkdir -p \"$folder/sealed/in\"; chmod 500 \"$folder/sealed\"; echo 'fatal: refused' >&2; exit 128")
	_, err := m.CloneForMove(t.Context(), projectsvc.CloneInput{RemoteURL: "https://example.test/acme/app.git", DestinationParent: t.TempDir()}, func(int, projectsvc.CloneProgress) {})
	wantCode(t, err, "GIT_CLONE_FAILED")
	recorded, err := store.ListMoveCloneFolders(t.Context())
	if err != nil || len(recorded) != 1 {
		t.Fatalf("recorded %v (%v), want the folder that is still there", recorded, err)
	}
	if err := os.Chmod(filepath.Join(recorded[0], "sealed"), 0o700); err != nil {
		t.Fatal(err)
	}
}

func TestCloneCancellationStopsRetryAndRemovesStaging(t *testing.T) {
	m := newManager(t)
	source := gitRepo(t)
	count := cloneTestGit(t, "echo 'fatal: connection reset' >&2; exit 128")
	parent := t.TempDir()
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	done := make(chan error, 1)
	go func() {
		_, err := m.PrepareClone(ctx, projectsvc.CloneInput{RemoteURL: (&url.URL{Scheme: "file", Path: source}).String(), DestinationParent: parent})
		done <- err
	}()
	deadline := time.After(5 * time.Second)
	for {
		if _, err := os.Stat(count); err == nil {
			break
		}
		select {
		case <-deadline:
			t.Fatal("clone did not start")
		case <-time.After(10 * time.Millisecond):
		}
	}
	cancel()
	select {
	case err := <-done:
		wantCode(t, err, "GIT_CLONE_CANCELLED")
	case <-time.After(5 * time.Second):
		t.Fatal("cancel did not stop cloning")
	}
	if entries, _ := os.ReadDir(parent); len(entries) != 0 {
		t.Fatalf("cancel left files: %v", entries)
	}
}

func TestCancelledWorkspaceCloneKeepsFoldersInUse(t *testing.T) {
	register := func(in projectsvc.AddInput) func(*testing.T, projectsvc.Manager, string) error {
		return func(t *testing.T, m projectsvc.Manager, parent string) error {
			in.Path = filepath.Join(parent, in.Path)
			if err := os.Symlink(filepath.Join(parent, "shop", "api"), filepath.Join(parent, "link")); err != nil {
				return err
			}
			if _, err := os.Stat(in.Path); err != nil {
				gitRepoWithCommit(t, in.Path)
			}
			_, err := m.Add(t.Context(), in)
			return err
		}
	}
	for name, use := range map[string]func(*testing.T, projectsvc.Manager, string) error{
		"the workspace is registered":     register(projectsvc.AddInput{Path: "shop", AsWorkspace: true}),
		"it holds a registered project":   register(projectsvc.AddInput{Path: "shop/api/tools"}),
		"it is registered through a link": register(projectsvc.AddInput{Path: "link"}),
		"someone changed a file": func(_ *testing.T, _ projectsvc.Manager, parent string) error {
			return os.WriteFile(filepath.Join(parent, "shop", "api", "notes.txt"), nil, 0o600)
		},
		"someone committed": func(_ *testing.T, _ projectsvc.Manager, parent string) error {
			return exec.Command("git", "-C", filepath.Join(parent, "shop", "api"), "commit", "-q", "--allow-empty", "-m", "mine").Run()
		},
	} {
		t.Run(name, func(t *testing.T) {
			configureCommitter(t)
			m := newManager(t)
			remote, parent, reached := workspaceRemotes(t, "api", "web"), t.TempDir(), filepath.Join(t.TempDir(), "reached")
			cloneTestGit(t, "case \"$*\" in *\"/web \"*) touch '"+reached+"'; sleep 60;; esac")
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			cancelled := make(chan error, 1)
			go func() {
				_, err := m.Clone(ctx, projectsvc.CloneInput{RemoteURL: remote("api"), WorkspaceRemoteURLs: []string{remote("web")}, DestinationParent: parent, Name: ptr("shop")})
				cancelled <- err
			}()
			waitForFiles(t, reached, filepath.Join(parent, "shop", "api"))
			useErr := use(t, m, parent)
			cancel()
			if err := <-cancelled; useErr != nil || err == nil {
				t.Fatalf("use = %v, clone = %v; want only the clone refused", useErr, err)
			}
			if _, err := os.Stat(filepath.Join(parent, "shop", "api", ".git")); err != nil {
				t.Fatalf("the cancelled clone removed a folder in use: %v", err)
			}
		})
	}
}

func workspaceRemotes(t *testing.T, names ...string) func(name string) string {
	t.Helper()
	sources := t.TempDir()
	for _, name := range names {
		gitRepoWithCommit(t, filepath.Join(sources, name))
	}
	return func(name string) string {
		return (&url.URL{Scheme: "file", Path: filepath.Join(sources, name)}).String()
	}
}

func waitForFiles(t *testing.T, paths ...string) {
	t.Helper()
	deadline := time.Now().Add(30 * time.Second)
	for _, path := range paths {
		for {
			if _, err := os.Stat(path); err == nil {
				break
			}
			if time.Now().After(deadline) {
				t.Fatalf("%s never appeared", path)
			}
			time.Sleep(20 * time.Millisecond)
		}
	}
}

func TestWorkspaceCloneRetriesOnlyTheRepositoryThatFailed(t *testing.T) {
	configureCommitter(t)
	remote := workspaceRemotes(t, "api", "web", "docs", "other")
	for _, end := range []string{"finishes", "is cancelled", "wants other repositories"} {
		t.Run(end, func(t *testing.T) {
			m := newManager(t)
			parent, signals := t.TempDir(), t.TempDir()
			// Web fails once api and docs run too; those two finish only after it failed.
			cloneTestGit(t, `s='`+signals+`'
await() { i=0; while [ ! -e "$s/$1" ]; do i=$((i+1)); [ $i -lt 400 ] || exit 1; sleep 0.05; done; }
for name in api web docs other; do case "$*" in *"/$name "*) break;; esac; done
echo "$name" >> "$s/log"
touch "$s/$name"
if [ -e "$s/again" ]; then
  if [ -e "$s/hang" ]; then touch "$s/hangs"; sleep 60; fi
elif [ "$name" = web ]; then await api; await docs; touch "$s/failed"; echo 'fatal: Authentication failed' >&2; exit 128
else await failed; sleep 0.2; fi`)
			clones := func() []string {
				data, _ := os.ReadFile(filepath.Join(signals, "log"))
				_ = os.Remove(filepath.Join(signals, "log"))
				names := strings.Fields(string(data))
				slices.Sort(names)
				return names
			}
			in := projectsvc.CloneInput{RemoteURL: remote("api"), WorkspaceRemoteURLs: []string{remote("web"), remote("docs")}, DestinationParent: parent, Name: ptr("shop")}
			_, err := m.Clone(t.Context(), in)
			wantCode(t, err, "GIT_CLONE_FAILED")
			if got := clones(); !strings.Contains(err.Error(), "web: ") || !slices.Equal(got, []string{"api", "docs", "web"}) {
				t.Fatalf("first try = %v after cloning %v", err, got)
			}
			waitForFiles(t, filepath.Join(parent, "shop", "api", ".git"), filepath.Join(parent, "shop", "docs", ".git"))
			if err := os.WriteFile(filepath.Join(signals, "again"), nil, 0o600); err != nil {
				t.Fatal(err)
			}

			if end == "is cancelled" {
				if err := os.WriteFile(filepath.Join(signals, "hang"), nil, 0o600); err != nil {
					t.Fatal(err)
				}
				ctx, cancel := context.WithCancel(t.Context())
				defer cancel()
				cancelled := make(chan error, 1)
				go func() {
					_, err := m.Clone(ctx, in)
					cancelled <- err
				}()
				waitForFiles(t, filepath.Join(signals, "hangs"))
				cancel()
				wantCode(t, <-cancelled, "GIT_CLONE_CANCELLED")
				if entries, _ := os.ReadDir(parent); len(entries) != 0 {
					t.Fatalf("the cancelled clone left %v", entries)
				}
				return
			}
			want := []string{"web"}
			if end == "wants other repositories" {
				in.WorkspaceRemoteURLs, want = []string{remote("other")}, []string{"other"}
			}
			project, err := m.Clone(t.Context(), in)
			if err != nil || len(project.WorkspaceRepos) != len(in.WorkspaceRemoteURLs)+1 {
				t.Fatalf("second try = %+v, %v", project, err)
			}
			if got := clones(); !slices.Equal(got, want) {
				t.Fatalf("second try cloned %v, want only %v", got, want)
			}
		})
	}
}
