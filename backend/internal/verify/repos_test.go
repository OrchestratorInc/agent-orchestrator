//go:build !windows

package verify

import (
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func TestParseWith(t *testing.T) {
	for value, want := range map[string]With{
		"feature/cart":           {Ref: "refs/heads/feature/cart", Name: "feature/cart"},
		"fix/issue#12b":          {Ref: "refs/heads/fix/issue#12b", Name: "fix/issue#12b"},
		"#12":                    {Ref: "refs/pull/12/head", Name: "#12"},
		"acme/shop#12":           {Repository: "acme/shop", Ref: "refs/pull/12/head", Name: "acme/shop#12"},
		"acme/shop@feature/cart": {Repository: "acme/shop", Ref: "refs/heads/feature/cart", Name: "acme/shop@feature/cart"},
		"user@home":              {Ref: "refs/heads/user@home", Name: "user@home"},
		"https://github.com/acme/shop/pull/12/files": {Host: "github.com", Repository: "acme/shop", Ref: "refs/pull/12/head", Name: "acme/shop#12"},
	} {
		if got, err := ParseWith(value); err != nil || got != want {
			t.Errorf("%s: %+v, %v", value, got, err)
		}
	}
	for _, value := range []string{"", "-f", "acme/shop@", "acme/shop@--upload-pack=x",
		"refs/heads/topic:refs/heads/other", "+topic:refs/heads/spare", "topic:", "+topic", "a..b", "a b", "a^", "a*", "@{-1}", "a/", "a.lock"} {
		if got, err := ParseWith(value); err == nil {
			t.Errorf("%q was read as %+v", value, got)
		}
	}
}

func TestSiblingRemote(t *testing.T) {
	for origin, want := range map[string]string{
		"https://github.com/acme/server.git":        "https://github.com/acme/app.git",
		"https://github.com/acme/server":            "https://github.com/acme/app",
		"git@github.com:acme/server.git":            "git@github.com:acme/app.git",
		"ssh://git@git.example.com:22/acme/server/": "ssh://git@git.example.com:22/acme/app",
	} {
		if got, err := siblingRemote(origin, "acme/app"); err != nil || got != want {
			t.Errorf("%s: %q, %v, want %q", origin, got, err, want)
		}
	}
	if got, err := siblingRemote("", "acme/app"); err == nil {
		t.Errorf("without an origin: %q", got)
	}
}

// twoRepositories are a server and its app on one host. The app has a pull
// request; the server's recipe names the app.
func twoRepositories(t *testing.T) (server, app string) {
	t.Helper()
	host := t.TempDir()
	app = filepath.Join(host, "acme", "app")
	if err := os.MkdirAll(app, 0o700); err != nil {
		t.Fatal(err)
	}
	mustGit(t, app, "init", "-q", "-b", "trunk")
	mustGit(t, app, "config", "uploadpack.allowFilter", "true")
	mustGit(t, app, "config", "uploadpack.allowAnySHA1InWant", "true")
	commit(t, app, "app.txt", "one\n")
	mustGit(t, app, "switch", "-q", "-c", "blue")
	commit(t, app, "blue.txt", "blue\n")
	mustGit(t, app, "update-ref", "refs/pull/7/head", "blue")
	mustGit(t, app, "switch", "-q", "trunk")
	mustGit(t, app, "branch", "-q", "-D", "blue")
	server = repository(t)
	mustGit(t, server, "remote", "add", "origin", "file://"+filepath.Join(host, "acme", "server"))
	return server, app
}

func TestARunGetsTheOtherRepositoriesOfItsRecipe(t *testing.T) {
	server, app := twoRepositories(t)
	locks := t.TempDir()
	repos := map[string]string{"app": "acme/app"}
	found, remove, err := CheckOutRepos(t.Context(), server, locks, repos, nil, []With{{Repository: "Acme/App", Ref: "refs/pull/7/head", Name: "acme/app#7"}})
	if err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"app.txt", "blue.txt"} {
		if _, err := os.Stat(filepath.Join(found[0].Dir, name)); err != nil {
			t.Error(err)
		}
	}
	// The run's commands get the checkout's path, and the report names it.
	recipe, _ := appRecipe(t)
	recipe.Test = `test -f "$AO_VERIFY_REPO_APP/blue.txt"`
	result := &Result{Repos: found}
	out := t.TempDir()
	if err := Run(t.Context(), Options{Root: server, OutDir: out, LockDir: locks, Recipe: recipe, Repos: found, Log: &liveLog{}}, result); err != nil || !result.OK {
		t.Fatalf("%v: %s", err, failedStep(result))
	}
	if err := WriteReport(out, "Test", recipe, result); err != nil {
		t.Fatal(err)
	}
	page, _ := os.ReadFile(filepath.Join(out, "report.html"))
	if want := "With acme/app at " + found[0].Commit[:10] + " + acme/app#7 at " + found[0].With[0].Commit[:10]; !strings.Contains(string(page), want) {
		t.Errorf("the report lacks %q", want)
	}
	remove()
	if _, err := os.Stat(found[0].Dir); !os.IsNotExist(err) {
		t.Errorf("the checkout stays: %v", err)
	}

	// The next run uses the same clone, and sees what is new.
	commit(t, app, "later.txt", "later\n")
	found, remove, err = CheckOutRepos(t.Context(), server, locks, repos, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer remove()
	if _, err := os.Stat(filepath.Join(found[0].Dir, "later.txt")); err != nil {
		t.Error("a newer commit is missing:", err)
	}
	if _, err := os.Stat(filepath.Join(found[0].Dir, "blue.txt")); err == nil {
		t.Error("the pull request of the last run is still there")
	}
}

func TestAPullRequestFromAForkNeedsTrust(t *testing.T) {
	server, app := twoRepositories(t)
	mustGit(t, app, "switch", "-q", "-c", "green")
	commit(t, app, "green.txt", "green\n")
	mustGit(t, app, "update-ref", "refs/pull/8/head", "green")
	mustGit(t, app, "switch", "-q", "trunk")
	own := filepath.Join(t.TempDir(), "app")
	mustGit(t, server, "clone", "-q", "file://"+app, own)

	for name, tc := range map[string]struct {
		root    string
		change  With
		refused bool
	}{
		"from a fork":                       {own, With{Ref: "refs/pull/7/head", Name: "#7"}, true},
		"from a fork, trusted":              {own, With{Ref: "refs/pull/7/head", Name: "#7", Trusted: true}, false},
		"from a fork of another repository": {server, With{Repository: "acme/app", Ref: "refs/pull/7/head", Name: "acme/app#7"}, true},
		"from a branch":                     {own, With{Ref: "refs/pull/8/head", Name: "#8"}, false},
		"from another repository's branch":  {server, With{Repository: "acme/app", Ref: "refs/pull/8/head", Name: "acme/app#8"}, false},
		"a branch":                          {own, With{Ref: "refs/heads/green", Name: "green"}, false},
	} {
		err := RefuseForks(t.Context(), tc.root, []With{tc.change})
		if refused := err != nil && strings.Contains(err.Error(), "--trust '"+tc.change.Name+"'"); refused != tc.refused || !refused && err != nil {
			t.Errorf("%s: %v", name, err)
		}
	}

	// What is pushed after that is not merged.
	changes := []With{{Repository: "acme/app", Ref: "refs/pull/8/head", Name: "acme/app#8"}}
	if err := RefuseForks(t.Context(), server, changes); err != nil {
		t.Fatal(err)
	}
	mustGit(t, app, "update-ref", "refs/pull/8/head", "refs/pull/7/head")
	found, remove, err := CheckOutRepos(t.Context(), server, t.TempDir(), map[string]string{"app": "acme/app"}, nil, changes)
	if err != nil {
		t.Fatal(err)
	}
	defer remove()
	if got := mustGit(t, found[0].Dir, "ls-files"); got != "app.txt\ngreen.txt" {
		t.Errorf("tested %s", got)
	}
	// Another machine that gets the commit that was checked refuses a later one,
	// trusted or not.
	for _, trusted := range []bool{false, true} {
		changes := []With{{Repository: "acme/app", Ref: "refs/pull/8/head", Name: "acme/app#8", Commit: changes[0].Commit, Trusted: trusted}}
		if err := RefuseForks(t.Context(), server, changes); err == nil || !strings.Contains(err.Error(), "acme/app#8 changed since") {
			t.Errorf("trusted %v: %v", trusted, err)
		}
	}
}

func TestAFolderStandsInForARepository(t *testing.T) {
	server, app := twoRepositories(t)
	if err := os.WriteFile(filepath.Join(app, "new.txt"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	repos, folder := map[string]string{"app": "acme/app"}, map[string]string{"app": app}
	found, remove, err := CheckOutRepos(t.Context(), server, t.TempDir(), repos, folder, nil)
	if err != nil {
		t.Fatal(err)
	}
	remove()
	want, _ := filepath.EvalSymlinks(app)
	if got, _ := filepath.EvalSymlinks(found[0].Dir); got != want || !found[0].Dirty {
		t.Errorf("%+v, want the folder as it is", found[0])
	}
	if _, err := os.Stat(filepath.Join(app, "app.txt")); err != nil {
		t.Error("the person's folder was changed:", err)
	}
	change := []With{{Repository: "acme/app", Ref: "refs/pull/7/head", Name: "acme/app#7"}}
	if _, _, err := CheckOutRepos(t.Context(), server, t.TempDir(), repos, folder, change); err == nil || !strings.Contains(err.Error(), "stays as it is") {
		t.Errorf("a change was merged into a person's folder: %v", err)
	}
}

func TestOtherRepositoriesThatCannotBeUsed(t *testing.T) {
	server, _ := twoRepositories(t)
	repos := map[string]string{"app": "acme/app"}
	for name, tc := range map[string]struct {
		repos, folders map[string]string
		change         With
		want           string
	}{
		"not in the recipe":   {repos, nil, With{Repository: "acme/other", Ref: "refs/heads/main", Name: "acme/other@main"}, "does not name in repos"},
		"unknown folder name": {repos, map[string]string{"web": "."}, With{}, `names no "web"`},
		"no pull request":     {repos, nil, With{Repository: "acme/app", Ref: "refs/pull/99/head", Name: "acme/app#99"}, "pull request acme/app#99"},
		"no repository":       {map[string]string{"app": "acme/gone"}, nil, With{}, "clone acme/gone"},
	} {
		var changes []With
		if tc.change.Name != "" {
			changes = []With{tc.change}
		}
		locks := t.TempDir()
		found, _, err := CheckOutRepos(t.Context(), server, locks, tc.repos, tc.folders, changes)
		if err == nil || !strings.Contains(err.Error(), tc.want) || found != nil {
			t.Errorf("%s: %v, %v", name, found, err)
		}
		if left, _ := filepath.Glob(filepath.Join(locks, "repos", ".clone-*")); len(left) > 0 {
			t.Errorf("%s left %v", name, left)
		}
	}
}

func TestChangesOfThisRepositoryStayApart(t *testing.T) {
	server, _ := twoRepositories(t)
	own, others, err := SplitWith(t.Context(), server, []With{{Name: "a"}, {Repository: "Acme/Server", Name: "b"}, {Repository: "acme/app", Name: "c"}})
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := SplitWith(t.Context(), server, []With{{Host: "b.example", Repository: "acme/server", Name: "acme/server#7"}}); err == nil || !strings.Contains(err.Error(), "b.example") {
		t.Errorf("a pull request of another host: %v", err)
	}
	names := func(changes []With) (all []string) {
		for _, change := range changes {
			all = append(all, change.Name)
		}
		return all
	}
	if got := names(own); !slices.Equal(got, []string{"a", "b"}) {
		t.Errorf("own %v", got)
	}
	if got := names(others); !slices.Equal(got, []string{"c"}) {
		t.Errorf("others %v", got)
	}
}

func TestTheRecipesReposAreChecked(t *testing.T) {
	for repos, want := range map[string]string{
		`{"app":"acme/app"}`: "", `{"App":"acme/app"}`: "lower-case", `{"app":"../app"}`: "owner/name", `{"app":"https://x.test/a/b"}`: "owner/name", `{"app":"-x/app"}`: "owner/name",
	} {
		root := t.TempDir()
		_ = os.Mkdir(filepath.Join(root, ".ao"), 0o700)
		content, _ := json.Marshal(map[string]any{"version": 1, "start": "x", "url": "http://localhost:3000/", "repos": json.RawMessage(repos)})
		if err := os.WriteFile(filepath.Join(root, RecipePath), content, 0o600); err != nil {
			t.Fatal(err)
		}
		if _, err := LoadRecipe(root); want == "" && err != nil || want != "" && (err == nil || !strings.Contains(err.Error(), want)) {
			t.Errorf("%s: %v, want %q", repos, err, want)
		}
	}
}

func TestHostOf(t *testing.T) {
	for remote, want := range map[string]string{
		"git@github.com:acme/shop.git":            "github.com",
		"ssh://git@ssh.github.com:443/acme/shop":  "github.com",
		"https://x:token@GitHub.com/acme/shop":    "github.com",
		"https://git.example.com:8443/acme/shop":  "git.example.com:8443",
		"ssh://git@git.example.com:22/acme/shop/": "git.example.com",
		"file:///srv/git/acme/shop":               "",
		"/srv/git/acme/shop":                      "",
	} {
		if got := hostOf(remote); got != want {
			t.Errorf("%s: %q, want %q", remote, got, want)
		}
	}
}

// Two hosts can have a repository of the same name. Each keeps a clone of its
// own, also when their runs overlap.
func TestTheSameNameOnTwoHostsStaysApart(t *testing.T) {
	locks, repos := t.TempDir(), map[string]string{"app": "acme/app"}
	clones := map[string]string{}
	var roots, apps []string
	for range 2 {
		server, app := twoRepositories(t)
		commit(t, app, "host.txt", app)
		clone, err := cloneBeside(t.Context(), server, filepath.Join(locks, "repos"), "acme/app")
		if err != nil {
			t.Fatal(err)
		}
		clones[app], roots, apps = clone, append(roots, server), append(apps, app)
	}
	for i, root := range roots {
		found, remove, err := CheckOutRepos(t.Context(), root, locks, repos, nil, nil)
		if err != nil {
			t.Fatal(err)
		}
		if text, _ := os.ReadFile(filepath.Join(found[0].Dir, "host.txt")); string(text) != apps[i] {
			t.Errorf("host %d: the checkout is of %q", i, text)
		}
		remove()
		if origin := mustGit(t, clones[apps[i]], "config", "remote.origin.url"); origin != "file://"+apps[i] {
			t.Errorf("host %d: the clone's origin is now %s", i, origin)
		}
	}
}
