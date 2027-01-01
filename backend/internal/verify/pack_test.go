//go:build !windows

package verify

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func writeFile(t *testing.T, dir, name, text string) {
	t.Helper()
	path := filepath.Join(dir, name)
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(text), 0o600); err != nil {
		t.Fatal(err)
	}
}

// send packs the checkout at root and unpacks it on "another machine".
func send(t *testing.T, root, lockDir string, changes []With) (dir string, packed Packed, remove func()) {
	t.Helper()
	var objects bytes.Buffer
	packed, err := Pack(t.Context(), root, changes, &objects)
	if err != nil {
		t.Fatal(err)
	}
	if packed.Size != int64(objects.Len()) {
		t.Fatalf("size %d, sent %d bytes", packed.Size, objects.Len())
	}
	objects.WriteString("the next checkout")
	dir = filepath.Join(lockDir, "checkouts", "k", packed.Folder)
	remove, err = Unpack(t.Context(), lockDir, dir, packed, &objects)
	if err != nil {
		t.Fatal(err)
	}
	if objects.String() != "the next checkout" {
		t.Fatalf("left to read: %q", objects.String())
	}
	return dir, packed, remove
}

func TestACheckoutGoesToAnotherMachineAsItIs(t *testing.T) {
	host := t.TempDir()
	origin := filepath.Join(host, "acme", "shop")
	if err := os.MkdirAll(origin, 0o700); err != nil {
		t.Fatal(err)
	}
	mustGit(t, origin, "init", "-q", "-b", "trunk")
	writeFile(t, origin, "app.txt", "one\n")
	writeFile(t, origin, "old.txt", "old\n")
	writeFile(t, origin, ".gitignore", "secret.env\n")
	mustGit(t, origin, "add", ".")
	mustGit(t, origin, "commit", "-q", "-m", "main")

	root, lockDir := filepath.Join(t.TempDir(), "my-shop"), t.TempDir()
	mustGit(t, host, "clone", "-q", "file://"+origin, root)

	// Nothing of its own: only names travel.
	dir, packed, remove := send(t, root, lockDir, nil)
	if packed.Size != 0 || packed.Folder != "my-shop" || packed.Branch != "trunk" || packed.Tree != "" {
		t.Errorf("packed = %+v", packed)
	}
	if text, _ := os.ReadFile(filepath.Join(dir, "app.txt")); string(text) != "one\n" {
		t.Errorf("app.txt = %q", text)
	}
	if got := mustGit(t, dir, "rev-parse", "origin/trunk"); got != packed.Commit {
		t.Errorf("origin/trunk = %s, want %s", got, packed.Commit)
	}
	remove()
	if _, err := os.Stat(dir); !os.IsNotExist(err) {
		t.Errorf("the checkout is still there: %v", err)
	}

	// Origin moved on, and this checkout has commits and files of its own.
	writeFile(t, origin, "app.txt", "two\n")
	mustGit(t, origin, "commit", "-q", "-am", "newer main")
	mustGit(t, root, "switch", "-q", "-c", "side")
	writeFile(t, root, "side.txt", "side\n")
	mustGit(t, root, "add", ".")
	mustGit(t, root, "commit", "-q", "-m", "side")
	side := mustGit(t, root, "rev-parse", "HEAD")
	mustGit(t, root, "switch", "-q", "-c", "cart", "trunk")
	writeFile(t, root, "cart.txt", "cart\n")
	mustGit(t, root, "add", ".")
	mustGit(t, root, "commit", "-q", "-m", "cart")
	writeFile(t, root, "app.txt", "changed\n")
	writeFile(t, root, "flows/new.sh", "echo hi\n")
	writeFile(t, root, "secret.env", "TOKEN=x\n")
	if err := os.Remove(filepath.Join(root, "old.txt")); err != nil {
		t.Fatal(err)
	}
	before := mustGit(t, root, "status", "--porcelain")
	changes := []With{{Ref: "refs/heads/side", Name: "side"}, {Ref: "refs/pull/7/head", Name: "#7"}}
	dir, packed, remove = send(t, root, lockDir, changes)
	defer remove()
	if packed.Branch != "cart" || packed.Commit != mustGit(t, dir, "rev-parse", "HEAD") || changes[0].Commit != side || changes[1].Commit != "" {
		t.Errorf("packed = %+v, changes = %+v", packed, changes)
	}
	for name, want := range map[string]string{"app.txt": "changed\n", "cart.txt": "cart\n", "flows/new.sh": "echo hi\n"} {
		if text, _ := os.ReadFile(filepath.Join(dir, name)); string(text) != want {
			t.Errorf("%s = %q, want %q", name, text, want)
		}
	}
	if got := mustGit(t, dir, "status", "--porcelain"); got != before {
		t.Errorf("status there:\n%s\nhere:\n%s", got, before)
	}
	if after := mustGit(t, root, "status", "--porcelain"); after != before {
		t.Errorf("packing changed this checkout:\n%s", after)
	}
	for _, name := range []string{"secret.env", "old.txt"} {
		if _, err := os.Stat(filepath.Join(dir, name)); !os.IsNotExist(err) {
			t.Errorf("%s is there: %v", name, err)
		}
	}
	// A branch that only the first computer has merges there too.
	combined, discard, err := Combine(t.Context(), dir, changes[:1])
	if err != nil {
		t.Fatal(err)
	}
	defer discard()
	for _, name := range []string{"side.txt", "cart.txt"} {
		if _, err := os.Stat(filepath.Join(combined, name)); err != nil {
			t.Error(err)
		}
	}
}

// Another repository's change can have the name of a branch that is only here.
// That branch stays here.
func TestABranchOfAnotherRepositoryIsNotTakenFromHere(t *testing.T) {
	host, root := t.TempDir(), filepath.Join(t.TempDir(), "server")
	origin := filepath.Join(host, "acme", "server")
	if err := os.MkdirAll(origin, 0o700); err != nil {
		t.Fatal(err)
	}
	mustGit(t, origin, "init", "-q", "-b", "main")
	writeFile(t, origin, "app.txt", "one\n")
	mustGit(t, origin, "add", ".")
	mustGit(t, origin, "commit", "-q", "-m", "main")
	mustGit(t, host, "clone", "-q", "file://"+origin, root)
	mustGit(t, root, "switch", "-q", "-c", "topic")
	writeFile(t, root, "private.txt", "not pushed\n")
	mustGit(t, root, "add", ".")
	mustGit(t, root, "commit", "-q", "-m", "only here")
	private := mustGit(t, root, "rev-parse", "HEAD")
	mustGit(t, root, "switch", "-q", "main")

	for value, taken := range map[string]bool{"acme/app@topic": false, "topic": true, "Acme/Server@topic": true} {
		change, err := ParseWith(value)
		if err != nil {
			t.Fatal(err)
		}
		changes := []With{change}
		var objects bytes.Buffer
		packed, err := Pack(t.Context(), root, changes, &objects)
		if err != nil {
			t.Fatal(err)
		}
		told, err := json.Marshal([]any{packed, changes})
		if err != nil {
			t.Fatal(err)
		}
		if got := strings.Contains(string(told), private); got != taken || (objects.Len() > 0) != taken {
			t.Errorf("%s: sends %d bytes and %s", value, objects.Len(), told)
		}
	}
}

func TestACheckoutWithoutAnOriginStaysHere(t *testing.T) {
	root := t.TempDir()
	mustGit(t, root, "init", "-q")
	if _, err := Pack(t.Context(), root, nil, &bytes.Buffer{}); err == nil || !strings.Contains(err.Error(), "no origin") {
		t.Errorf("err = %v", err)
	}
}

func TestCloneURL(t *testing.T) {
	for origin, want := range map[string]string{
		"git@github.com:acme/shop.git":              "https://github.com/acme/shop.git",
		"https://x:token@github.com/acme/shop":      "https://github.com/acme/shop.git",
		"git@git.example.com:acme/shop.git":         "git@git.example.com:acme/shop.git",
		"https://user:pw@git.example.com/acme/shop": "https://git.example.com/acme/shop",
		"": "",
	} {
		if got := cloneURL(origin); got != want {
			t.Errorf("%q: %q, want %q", origin, got, want)
		}
	}
}

func TestNeeds(t *testing.T) {
	for _, test := range []struct {
		recipe Recipe
		want   []string
	}{
		{Recipe{Start: "npm start"}, nil},
		{Recipe{Start: "docker compose up"}, []string{Docker}},
		{Recipe{Start: "./up.sh", Needs: []string{"docker", "python3"}}, []string{"docker", "python3"}},
		{Recipe{Start: "docker compose up", Needs: []string{"python3"}}, []string{"python3", "docker"}},
		{Recipe{Start: "./up.sh", Test: "sh -c 'docker ps'"}, []string{"docker"}},
		{Recipe{Start: "./up.sh", Stop: "true;docker compose down"}, []string{"docker"}},
		{Recipe{Start: "./docker/up.sh --no-docker", Test: "cat docker-compose.yml"}, nil},
	} {
		if got := test.recipe.AllNeeds(); !slices.Equal(got, test.want) {
			t.Errorf("%+v: %v", test.recipe, got)
		}
	}
	for _, need := range []string{"", "-y", "a b", "x;y", "../sh", "Docker"} {
		if checkNeeds([]string{need}) == nil {
			t.Errorf("%q is taken as a program", need)
		}
	}
	if problem := Lacks(t.Context(), "sh"); problem != "" {
		t.Errorf("sh: %s", problem)
	}
	if problem := Lacks(t.Context(), "no-such-program"); problem != "no-such-program is not installed on this machine" {
		t.Errorf("no-such-program: %q", problem)
	}
}
