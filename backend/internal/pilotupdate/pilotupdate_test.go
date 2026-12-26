package pilotupdate

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestCommitHelpers(t *testing.T) {
	if got := CommitOf("main-aabbccddeeff commit aabbccddeeff built 2026-12-23T00:00:00Z"); got != "aabbccddeeff" {
		t.Fatalf("CommitOf = %q", got)
	}
	if got := CommitOf("dev"); got != "" {
		t.Fatalf("CommitOf(dev) = %q, want empty", got)
	}
	if !SameCommit("aabbccddeeff", "aabbccddeeff00112233445566778899aabbccdd") {
		t.Fatal("a short commit must match its full commit")
	}
	if SameCommit("aabbccd", "aabbccf0000") || SameCommit("", "") || SameCommit("aabb", "aabb") {
		t.Fatal("different, empty or too short commits must not match")
	}
}

func TestVersionAtLeast(t *testing.T) {
	for _, c := range []struct {
		have, want string
		ok         bool
	}{
		{"1.27.4", "1.27.4", true}, {"1.28", "1.27.4", true}, {"1.27.3", "1.27.4", false},
		{"1.26.9", "1.27", false}, {"2.0", "1.99.99", true},
	} {
		if got := versionAtLeast(c.have, c.want); got != c.ok {
			t.Errorf("versionAtLeast(%s, %s) = %v, want %v", c.have, c.want, got, c.ok)
		}
	}
}

// fakeTools answers go and the staged binaries. Git runs for real.
type fakeTools struct {
	goVersion string // output of `go version`; "" means go is missing
	// stagedCommit is the commit that a staged binary names. A test sets a wrong
	// value to model an old binary.
	stagedCommit map[string]string // by binary base name
	installed    string            // commit of the installed ao; "" means unknown
	built        []string
}

func (f *fakeTools) exec(ctx context.Context, c Cmd) (string, error) {
	base := strings.TrimSuffix(filepath.Base(c.Name), ".exe")
	switch base {
	case "go":
		if f.goVersion == "" {
			return "", errors.New("go: not found")
		}
		if len(c.Args) > 0 && c.Args[0] == "version" {
			return f.goVersion, nil
		}
		// go build ... -ldflags FLAGS -o OUT ./cmd/NAME
		var out, flags string
		for i, a := range c.Args {
			switch a {
			case "-o":
				out = c.Args[i+1]
			case "-ldflags":
				flags = c.Args[i+1]
			}
		}
		name := strings.TrimSuffix(filepath.Base(out), ".exe")
		commit := ""
		if i := strings.Index(flags, ".Commit="); i >= 0 {
			commit = strings.Fields(flags[i+len(".Commit="):])[0]
		}
		if forced, ok := f.stagedCommit[name]; ok {
			commit = forced
		}
		f.built = append(f.built, name)
		return "", os.WriteFile(out, []byte(name+"\n"+commit), 0o700)
	case "ao", "ao-pilot":
		if strings.Contains(c.Name, string(filepath.Separator)+"staging"+string(filepath.Separator)) {
			data, err := os.ReadFile(c.Name)
			if err != nil {
				return "", err
			}
			return "main-x commit " + strings.Split(string(data), "\n")[1], nil
		}
		if f.installed == "" {
			return "dev", nil
		}
		return "main-x commit " + f.installed, nil
	}
	return RunCommand(ctx, c)
}

func gitIn(t *testing.T, dir string, args ...string) string {
	t.Helper()
	cmd := exec.Command("git", append([]string{"-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false"}, args...)...)
	cmd.Dir = dir
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git %v: %v\n%s", args, err, out)
	}
	return strings.TrimSpace(string(out))
}

// newOrigin makes a git repository with a backend/go.mod and returns it.
func newOrigin(t *testing.T) (dir string, commit func(msg string) string) {
	t.Helper()
	dir = filepath.Join(t.TempDir(), "origin")
	if err := os.MkdirAll(filepath.Join(dir, "backend"), 0o700); err != nil {
		t.Fatal(err)
	}
	gitIn(t, dir, "init", "-q", "-b", "main")
	if err := os.WriteFile(filepath.Join(dir, "backend", "go.mod"), []byte("module x\n\ngo 1.27.4\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	n := 0
	commit = func(msg string) string {
		n++
		if err := os.WriteFile(filepath.Join(dir, "file.txt"), []byte(strings.Repeat("x", n)), 0o600); err != nil {
			t.Fatal(err)
		}
		gitIn(t, dir, "add", "-A")
		gitIn(t, dir, "commit", "-q", "-m", msg)
		return gitIn(t, dir, "rev-parse", "HEAD")
	}
	return dir, commit
}

func newOptions(t *testing.T, origin string, tools *fakeTools) Options {
	t.Helper()
	pilot := filepath.Join(t.TempDir(), "task-pilot")
	o := Options{
		PilotDir: pilot,
		Repo:     origin,
		Exec:     tools.exec,
		Now:      func() time.Time { return time.Date(2026, 12, 23, 12, 0, 0, 0, time.UTC) },
		Smoke:    func(context.Context, Options, string, string) error { return nil },
	}
	if err := o.defaults(); err != nil {
		t.Fatal(err)
	}
	return o
}

func TestCheckReportsNewerAndUpToDate(t *testing.T) {
	origin, commit := newOrigin(t)
	head := commit("one")
	tools := &fakeTools{goVersion: "go version go1.30.0 x/y", installed: head[:12]}
	o := newOptions(t, origin, tools)
	res, err := Check(context.Background(), o)
	if err != nil || res.Newer || res.Target != head {
		t.Fatalf("up to date: %#v, %v", res, err)
	}
	next := commit("two")
	res, err = Check(context.Background(), o)
	if err != nil || !res.Newer || res.Target != next || res.Current != head[:12] {
		t.Fatalf("newer: %#v, %v", res, err)
	}
	tools.installed = ""
	res, _ = Check(context.Background(), o)
	if !res.Newer || res.Current != "" {
		t.Fatalf("an ao that names no commit must count as old: %#v", res)
	}
}

func TestBuildStagesTheFetchedCommitAndRecordsIt(t *testing.T) {
	origin, commit := newOrigin(t)
	old := commit("one")
	target := commit("two")
	tools := &fakeTools{goVersion: "go version go1.30.0 x/y", installed: old[:12]}
	o := newOptions(t, origin, tools)
	res, err := Build(context.Background(), o)
	if err != nil {
		t.Fatal(err)
	}
	if res.Target != target || res.AlreadyCurrent {
		t.Fatalf("result = %#v", res)
	}
	for _, name := range []string{"ao", "ao-pilot"} {
		if _, err := os.Stat(filepath.Join(res.Staging, "bin", exeName(name))); err != nil {
			t.Fatalf("staged %s: %v", name, err)
		}
	}
	if m, ok := readManifest(res.Staging); !ok || m.SHA != target {
		t.Fatalf("manifest = %#v, %v", m, ok)
	}
	st, _ := ReadState(o.Root)
	if st.Phase != "staged" || !st.UpdateReady || st.Staged != target || st.Current != old[:12] {
		t.Fatalf("state = %#v", st)
	}
	// The fetch pinned the commit. A later push does not change the staged build.
	commit("three")
	if _, err := os.Stat(res.Staging); err != nil {
		t.Fatal(err)
	}
}

func TestBuildDoesNothingWhenUpToDate(t *testing.T) {
	origin, commit := newOrigin(t)
	head := commit("one")
	tools := &fakeTools{goVersion: "go version go1.30.0 x/y", installed: head[:12]}
	o := newOptions(t, origin, tools)
	res, err := Build(context.Background(), o)
	if err != nil || !res.AlreadyCurrent || len(tools.built) != 0 {
		t.Fatalf("result = %#v, built = %v, err = %v", res, tools.built, err)
	}
}

// The false pass of the task: a new build whose CLI is old. The build must fail
// and must leave no staging folder.
func TestBuildRefusesAStagedBinaryThatNamesAnOldCommit(t *testing.T) {
	origin, commit := newOrigin(t)
	old := commit("one")
	commit("two")
	tools := &fakeTools{goVersion: "go version go1.30.0 x/y", installed: old[:12], stagedCommit: map[string]string{"ao-pilot": old[:12]}}
	o := newOptions(t, origin, tools)
	_, err := Build(context.Background(), o)
	if err == nil || !strings.Contains(err.Error(), "ao-pilot") {
		t.Fatalf("error = %v, want a refusal that names ao-pilot", err)
	}
	entries, _ := os.ReadDir(filepath.Join(o.Root, "staging"))
	for _, e := range entries {
		if !strings.HasSuffix(e.Name(), ".part") {
			t.Fatalf("a failed build left a finished staging folder: %s", e.Name())
		}
	}
	if st, _ := ReadState(o.Root); st.Phase != "failed" || st.UpdateReady {
		t.Fatalf("state = %#v", st)
	}
}

func TestBuildRefusesACommitThatDoesNotContainTheRunningOne(t *testing.T) {
	origin, commit := newOrigin(t)
	commit("one")
	running := commit("two")
	tools := &fakeTools{goVersion: "go version go1.30.0 x/y", installed: running[:12]}
	o := newOptions(t, origin, tools)
	// Build once so the clone knows the running commit, then rewrite history.
	gitIn(t, origin, "reset", "-q", "--hard", "HEAD~1")
	rewritten := commit("rewritten")
	if _, err := FetchSource(context.Background(), o.Exec, o.srcDir(), origin, "main"); err != nil {
		t.Fatal(err)
	}
	// The clone has the old commit only if it fetched it before. Fetch it first.
	gitIn(t, o.srcDir(), "fetch", "-q", origin, running)
	if _, err := Build(context.Background(), o); err == nil || !strings.Contains(err.Error(), "does not contain") {
		t.Fatalf("error = %v, want a refusal for a non-descendant", err)
	}
	o.AllowNonDescendant = true
	res, err := Build(context.Background(), o)
	if err != nil || res.Target != rewritten {
		t.Fatalf("with the override: %#v, %v", res, err)
	}
}

func TestBuildRefusesWhenTheRunningCommitIsUnknownToTheClone(t *testing.T) {
	origin, commit := newOrigin(t)
	commit("one")
	tools := &fakeTools{goVersion: "go version go1.30.0 x/y", installed: "0123456789ab"}
	o := newOptions(t, origin, tools)
	if _, err := Build(context.Background(), o); err == nil || !strings.Contains(err.Error(), "not in the source clone") {
		t.Fatalf("error = %v", err)
	}
}

func TestBuildStopsWithAClearMessageWhenGoIsTooOldOrMissing(t *testing.T) {
	origin, commit := newOrigin(t)
	old := commit("one")
	commit("two")
	for _, c := range []struct{ goVersion, want string }{
		{"go version go1.20.1 x/y", "go 1.20.1 is installed"},
		{"", "go does not run"},
	} {
		tools := &fakeTools{goVersion: c.goVersion, installed: old[:12]}
		o := newOptions(t, origin, tools)
		_, err := Build(context.Background(), o)
		if err == nil || !strings.Contains(err.Error(), c.want) || !strings.Contains(err.Error(), "1.27.4") {
			t.Fatalf("go %q: error = %v, want %q", c.goVersion, err, c.want)
		}
		if len(tools.built) != 0 {
			t.Fatal("a build started although the toolchain check failed")
		}
	}
}

func TestBuildStopsWhenTheSourceCloneHoldsLocalChanges(t *testing.T) {
	origin, commit := newOrigin(t)
	old := commit("one")
	commit("two")
	tools := &fakeTools{goVersion: "go version go1.30.0 x/y", installed: old[:12]}
	o := newOptions(t, origin, tools)
	if _, err := Build(context.Background(), o); err != nil {
		t.Fatal(err)
	}
	commit("three")
	if err := os.WriteFile(filepath.Join(o.srcDir(), "stray.txt"), []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := Build(context.Background(), o); err == nil || !strings.Contains(err.Error(), "local changes") {
		t.Fatalf("error = %v", err)
	}
}

func TestBuildRunsWithoutAOEnvironment(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "worker-1")
	t.Setenv("AO_DATA_DIR", "should-not-leak")
	for _, kv := range cleanEnv("EXTRA=1") {
		if strings.HasPrefix(strings.ToUpper(kv), "AO_") {
			t.Fatalf("cleanEnv kept %q", kv)
		}
	}
}

func TestSmokeUsesAFolderUnderTheUpdateRoot(t *testing.T) {
	o := Options{Root: filepath.Join("home", ".ao", "task-pilot", "update")}
	if dir := o.smokeDir("aabbccddeeff0011"); !strings.HasPrefix(dir, filepath.Join(o.Root, "smoke")) {
		t.Fatalf("smoke dir = %s", dir)
	}
}

func TestMainPrintsStatusAndRejectsUnknownCommands(t *testing.T) {
	var out, errOut strings.Builder
	dir := t.TempDir()
	if code := Main(context.Background(), []string{"status", "--pilot-dir", dir}, &out, &errOut); code != 0 || !strings.Contains(out.String(), "phase: idle") {
		t.Fatalf("status: code=%d out=%q err=%q", code, out.String(), errOut.String())
	}
	if code := Main(context.Background(), []string{"nope"}, &out, &errOut); code != 2 {
		t.Fatalf("unknown: code=%d", code)
	}
}
