package pilotupdate

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/datadirlock"
)

const (
	cliPackage   = "github.com/aoagents/agent-orchestrator/backend/internal/cli"
	pilotPackage = "github.com/aoagents/agent-orchestrator/backend/internal/pilotupdate"
)

// BuildResult is the answer of Build.
type BuildResult struct {
	Target         string `json:"target"`
	Staging        string `json:"staging,omitempty"`
	AlreadyCurrent bool   `json:"alreadyCurrent"`
}

// Manifest is written to a finished staging folder.
type Manifest struct {
	SHA       string    `json:"sha"`
	BuiltAt   time.Time `json:"builtAt"`
	AoVersion string    `json:"aoVersion"`
	Pilot     string    `json:"pilotVersion"`
}

// Build fetches the branch, builds the pinned commit into a staging folder and
// checks the result. It changes nothing outside the update folder.
func Build(ctx context.Context, o Options) (res BuildResult, err error) {
	if err := o.defaults(); err != nil {
		return res, err
	}
	if err := os.MkdirAll(o.Root, 0o700); err != nil {
		return res, err
	}
	lock, err := datadirlock.Acquire(ctx, o.Root, 0)
	if err != nil {
		return res, errorf("another update is running: %w", err)
	}
	defer func() { _ = lock.Release() }()

	st, _ := ReadState(o.Root)
	fail := func(err error) (BuildResult, error) {
		st.Phase, st.Message, st.UpdatedAt = "failed", err.Error(), o.Now()
		_ = WriteState(o.Root, st)
		return res, err
	}
	st.Phase, st.Message, st.UpdatedAt, st.UpdateReady = "building", "", o.Now(), false
	_ = WriteState(o.Root, st)

	logFile, closeLog, err := o.openLog()
	if err != nil {
		return fail(err)
	}
	defer closeLog()

	target, err := FetchSource(ctx, o.Exec, o.srcDir(), o.Repo, o.Branch)
	if err != nil {
		return fail(err)
	}
	res.Target = target
	current := installedCommit(ctx, o)
	st.Current, st.Target = current, target
	if current != "" && SameCommit(current, target) {
		res.AlreadyCurrent = true
		st.Phase, st.Message, st.UpdatedAt = "idle", "Up to date.", o.Now()
		_ = WriteState(o.Root, st)
		return res, nil
	}
	if current != "" && !o.AllowNonDescendant {
		ok, derr := IsDescendant(ctx, o.Exec, o.srcDir(), current, target)
		if derr != nil {
			return fail(errorf("cannot prove that %s contains the running commit: %w. Use --allow-non-descendant if you accept this", short(target), derr))
		}
		if !ok {
			return fail(errorf("%s does not contain the running commit %s. A forced push can cause this. Use --allow-non-descendant if you accept this", short(target), short(current)))
		}
	}
	if err := Checkout(ctx, o.Exec, o.srcDir(), target); err != nil {
		return fail(err)
	}
	if err := CheckToolchain(ctx, o.Exec, o.srcDir()); err != nil {
		return fail(err)
	}

	final := o.stagingDir(target)
	if m, ok := readManifest(final); ok && SameCommit(m.SHA, target) {
		// A finished build of this commit exists. Check it again and use it.
		if err := o.verifyStaged(ctx, filepath.Join(final, "bin"), target); err == nil && (!o.GUI || o.verifyApp(ctx, filepath.Join(final, "app"), target) == nil) {
			res.Staging = final
			return o.finishBuild(&st, res)
		}
	}
	tmp := final + ".part"
	if err := os.RemoveAll(tmp); err != nil {
		return fail(err)
	}
	bin := filepath.Join(tmp, "bin")
	if err := os.MkdirAll(bin, 0o700); err != nil {
		return fail(err)
	}
	if err := o.goBuild(ctx, logFile, bin, target); err != nil {
		return fail(err)
	}
	if err := o.verifyStaged(ctx, bin, target); err != nil {
		return fail(err)
	}
	if o.GUI {
		app := filepath.Join(tmp, "app")
		if err := o.buildGUI(ctx, logFile, app); err != nil {
			return fail(err)
		}
		if err := o.verifyApp(ctx, app, target); err != nil {
			return fail(err)
		}
	}
	smoke := o.Smoke
	if smoke == nil {
		smoke = RunSmoke
	}
	if err := smoke(ctx, o, bin, target); err != nil {
		return fail(errorf("the smoke start failed: %w", err))
	}
	aoV, _ := o.Exec(ctx, Cmd{Name: filepath.Join(bin, exeName("ao")), Args: []string{"version"}, Env: cleanEnv()})
	pV, _ := o.Exec(ctx, Cmd{Name: filepath.Join(bin, exeName("ao-pilot")), Args: []string{"version"}, Env: cleanEnv()})
	if err := writeManifest(tmp, Manifest{SHA: target, BuiltAt: o.Now(), AoVersion: aoV, Pilot: pV}); err != nil {
		return fail(err)
	}
	if err := os.RemoveAll(final); err != nil {
		return fail(err)
	}
	if err := os.Rename(tmp, final); err != nil {
		return fail(err)
	}
	res.Staging = final
	return o.finishBuild(&st, res)
}

func (o Options) finishBuild(st *State, res BuildResult) (BuildResult, error) {
	st.Phase, st.Staged, st.UpdateReady, st.UpdatedAt = "staged", res.Target, true, o.Now()
	st.Message = "Build " + short(res.Target) + " is ready to install."
	return res, WriteState(o.Root, *st)
}

func (o Options) goBuild(ctx context.Context, log io.Writer, bin, sha string) error {
	date := o.Now().UTC().Format("2006-01-02T15:04:05Z")
	flags := func(pkg string) string {
		return "-X " + pkg + ".Version=main-" + short(sha) + " -X " + pkg + ".Commit=" + short(sha) + " -X " + pkg + ".Date=" + date
	}
	for _, t := range []struct{ name, pkg string }{{"ao", cliPackage}, {"ao-pilot", pilotPackage}} {
		_, err := o.Exec(ctx, Cmd{
			Dir:         filepath.Join(o.srcDir(), "backend"),
			Name:        "go",
			Args:        []string{"build", "-trimpath", "-ldflags", flags(t.pkg), "-o", filepath.Join(bin, exeName(t.name)), "./cmd/" + t.name},
			Env:         cleanEnv(),
			Log:         log,
			LowPriority: true,
		})
		if err != nil {
			return errorf("go build of %s failed: %w", t.name, err)
		}
	}
	return nil
}

// verifyStaged checks that each staged binary names the target commit.
func (o Options) verifyStaged(ctx context.Context, bin, sha string) error {
	for _, name := range []string{"ao", "ao-pilot"} {
		out, err := o.Exec(ctx, Cmd{Name: filepath.Join(bin, exeName(name)), Args: []string{"version"}, Env: cleanEnv()})
		if err != nil {
			return errorf("the staged %s does not run: %w", name, err)
		}
		if got := CommitOf(out); !SameCommit(got, sha) {
			return errorf("the staged %s names commit %q, not %s", name, got, short(sha))
		}
	}
	return nil
}

func (o Options) openLog() (io.Writer, func(), error) {
	if o.Log != nil {
		return o.Log, func() {}, nil
	}
	dir := filepath.Join(o.Root, "logs")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, nil, err
	}
	f, err := os.OpenFile(filepath.Join(dir, "build.log"), os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o600)
	if err != nil {
		return nil, nil, err
	}
	return f, func() { _ = f.Close() }, nil
}

func readManifest(dir string) (Manifest, bool) {
	data, err := os.ReadFile(filepath.Join(dir, "manifest.json"))
	if err != nil {
		return Manifest{}, false
	}
	var m Manifest
	if json.Unmarshal(data, &m) != nil {
		return Manifest{}, false
	}
	return m, true
}

func writeManifest(dir string, m Manifest) error {
	data, err := json.MarshalIndent(m, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(filepath.Join(dir, "manifest.json"), append(data, '\n'), 0o600)
}

var errNotReady = errors.New("daemon did not become ready")
