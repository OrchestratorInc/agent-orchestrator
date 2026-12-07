//go:build darwin || linux

package hostinstall

import (
	"archive/tar"
	"bytes"
	"cmp"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"
)

type entry struct {
	name, link string
	typ        byte
	mode       int64
}

func bundle(t *testing.T, extra ...entry) string {
	t.Helper()
	var buf bytes.Buffer
	gz := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gz)
	entries := []entry{{name: "resources/", typ: tar.TypeDir}}
	for _, f := range required {
		entries = append(entries, entry{name: "resources/" + f, typ: tar.TypeReg})
	}
	for _, e := range extra {
		if i := slices.IndexFunc(entries, func(x entry) bool { return x.name == e.name }); i >= 0 {
			entries[i] = e
		} else {
			entries = append(entries, e)
		}
	}
	for _, e := range entries {
		h := &tar.Header{Name: e.name, Typeflag: e.typ, Mode: cmp.Or(e.mode, 0o755), Linkname: e.link}
		body := []byte("#!/bin/sh\n")
		if e.typ == tar.TypeReg {
			h.Size = int64(len(body))
		}
		if err := tw.WriteHeader(h); err != nil {
			t.Fatal(err)
		}
		if e.typ == tar.TypeReg {
			if _, err := tw.Write(body); err != nil {
				t.Fatal(err)
			}
		}
	}
	if err := tw.Close(); err != nil {
		t.Fatal(err)
	}
	if err := gz.Close(); err != nil {
		t.Fatal(err)
	}
	file := filepath.Join(t.TempDir(), "ao-host.tar.gz")
	if err := os.WriteFile(file, buf.Bytes(), 0o644); err != nil {
		t.Fatal(err)
	}
	return file
}

func options(t *testing.T, home, file string, now time.Time) Options {
	t.Helper()
	t.Setenv("XDG_CONFIG_HOME", "")
	return Options{
		Home:   home,
		BinDir: filepath.Join(home, ".local", "bin"),
		Bundle: file,
		Now:    func() time.Time { return now },
		Pid:    7,
		Run: func(_ context.Context, name string, args ...string) (string, error) {
			if strings.HasSuffix(name, "/daemon/ao") {
				return "1.2.3 commit abc", nil
			}
			return "ok", nil
		},
		Mapped: func(context.Context) ([]string, error) { return nil, nil },
	}
}

func release(t *testing.T, home, name string) string {
	t.Helper()
	dir := filepath.Join(Root(home), "releases", name, "resources", "daemon")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "ao"), []byte("#!/bin/sh\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	return filepath.Dir(filepath.Dir(dir))
}

func remaining(t *testing.T, home string) []string {
	t.Helper()
	names, err := releaseNames(filepath.Join(Root(home), "releases"))
	if err != nil {
		t.Fatal(err)
	}
	return names
}

var installTime = time.Date(2026, 12, 7, 10, 0, 0, 0, time.Local)

func TestInstallSwitchesCurrentAndWritesLauncher(t *testing.T) {
	home := t.TempDir()
	res, err := Install(context.Background(), options(t, home, bundle(t), installTime))
	if err != nil {
		t.Fatal(err)
	}
	if res.Version != "1.2.3" {
		t.Fatalf("version = %q", res.Version)
	}
	current, err := os.Readlink(filepath.Join(Root(home), "current"))
	if err != nil || current != res.Release || filepath.Base(res.Release) != "20261207100000-7" {
		t.Fatalf("current = %q, release = %q, err = %v", current, res.Release, err)
	}
	script, err := os.ReadFile(res.Launcher)
	if err != nil {
		t.Fatal(err)
	}
	want := launcherScript(filepath.Join(Root(home), "current", "resources", "daemon", "ao"))
	if string(script) != want {
		t.Fatalf("launcher = %q, want %q", script, want)
	}
	if _, err := os.Stat(filepath.Join(res.Release, "resources", "tmux", "bin", "tmux")); err != nil {
		t.Fatal(err)
	}
}

func TestInstallChecksSHA256(t *testing.T) {
	home := t.TempDir()
	file := bundle(t)
	opts := options(t, home, file, installTime)
	opts.SHA256 = strings.Repeat("0", 64)
	if _, err := Install(context.Background(), opts); err == nil || !strings.Contains(err.Error(), "SHA-256") {
		t.Fatalf("err = %v", err)
	}
	if entries, _ := os.ReadDir(filepath.Join(Root(home), "releases")); len(entries) != 0 {
		t.Fatalf("a refused package left %v", entries)
	}
	if _, err := os.Lstat(filepath.Join(Root(home), "current")); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("a refused package became current")
	}
	data, _ := os.ReadFile(file)
	sum := sha256.Sum256(data)
	opts.SHA256 = strings.ToUpper(hex.EncodeToString(sum[:]))
	if _, err := Install(context.Background(), opts); err != nil {
		t.Fatal(err)
	}
}

func TestInstallRefusesUnsafePackages(t *testing.T) {
	for name, extra := range map[string]entry{
		"outside":       {name: "resources/../x", typ: tar.TypeReg},
		"escaping link": {name: "resources/l", link: "../x", typ: tar.TypeSymlink},
		"hard link":     {name: "resources/h", link: "resources/daemon/ao", typ: tar.TypeLink},
	} {
		t.Run(name, func(t *testing.T) {
			home := t.TempDir()
			if _, err := Install(context.Background(), options(t, home, bundle(t, extra), installTime)); err == nil {
				t.Fatal("unsafe package installed")
			}
			if names := remaining(t, home); len(names) != 0 {
				t.Fatalf("left releases %v", names)
			}
			if entries, _ := os.ReadDir(filepath.Join(Root(home), "releases")); len(entries) != 0 {
				t.Fatalf("left stage %v", entries)
			}
		})
	}
	t.Run("beneath a link", func(t *testing.T) {
		file := bundle(t, entry{name: "resources/l", link: "daemon", typ: tar.TypeSymlink}, entry{name: "resources/l/x", typ: tar.TypeReg})
		if _, err := Install(context.Background(), options(t, t.TempDir(), file, installTime)); err == nil || !strings.Contains(err.Error(), "beneath a link") {
			t.Fatalf("err = %v", err)
		}
	})
	t.Run("case variant of a link", func(t *testing.T) {
		home := t.TempDir()
		if err := os.WriteFile(filepath.Join(home, "probe"), nil, 0o644); err != nil {
			t.Fatal(err)
		}
		if _, err := os.Stat(filepath.Join(home, "PROBE")); err != nil {
			t.Skip("case-sensitive file system")
		}
		file := bundle(t, entry{name: "resources/a", link: ".", typ: tar.TypeSymlink}, entry{name: "resources/A/A/x", link: "../../../..", typ: tar.TypeSymlink})
		if _, err := Install(context.Background(), options(t, home, file, installTime)); err == nil || !strings.Contains(err.Error(), "beneath a link") {
			t.Fatalf("err = %v", err)
		}
	})
	t.Run("damaged gzip trailer", func(t *testing.T) {
		file := bundle(t)
		data, err := os.ReadFile(file)
		if err != nil {
			t.Fatal(err)
		}
		data[len(data)-5] ^= 0xff
		if err := os.WriteFile(file, data, 0o644); err != nil {
			t.Fatal(err)
		}
		if _, err := Install(context.Background(), options(t, t.TempDir(), file, installTime)); err == nil || !strings.Contains(err.Error(), "not a valid .tar.gz") {
			t.Fatalf("err = %v", err)
		}
	})
	t.Run("inside link", func(t *testing.T) {
		file := bundle(t, entry{name: "resources/tmux/bin/t", link: "../../daemon/ao", typ: tar.TypeSymlink})
		if _, err := Install(context.Background(), options(t, t.TempDir(), file, installTime)); err != nil {
			t.Fatal(err)
		}
	})
}

func TestInstallRefusesIncompleteOrBrokenPackage(t *testing.T) {
	var buf bytes.Buffer
	gz := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gz)
	_ = tw.WriteHeader(&tar.Header{Name: "resources/", Typeflag: tar.TypeDir, Mode: 0o755})
	_ = tw.Close()
	_ = gz.Close()
	file := filepath.Join(t.TempDir(), "empty.tar.gz")
	if err := os.WriteFile(file, buf.Bytes(), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := Install(context.Background(), options(t, t.TempDir(), file, installTime)); err == nil || !strings.Contains(err.Error(), "incomplete") {
		t.Fatalf("err = %v", err)
	}

	opts := options(t, t.TempDir(), bundle(t), installTime)
	opts.Run = func(context.Context, string, ...string) (string, error) { return "", errors.New("exec format error") }
	if _, err := Install(context.Background(), opts); err == nil || !strings.Contains(err.Error(), "does not run") {
		t.Fatalf("err = %v", err)
	}
	if _, err := os.Lstat(filepath.Join(Root(opts.Home), "current")); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("a package that does not run became current")
	}

	for _, companion := range []string{"daemon/ao-mcp", "daemon/ao-chat-host"} {
		opts := options(t, t.TempDir(), bundle(t), installTime)
		run := opts.Run
		opts.Run = func(ctx context.Context, name string, args ...string) (string, error) {
			if strings.HasSuffix(name, companion) {
				return "", errors.New("bad CPU type in executable")
			}
			return run(ctx, name, args...)
		}
		if _, err := Install(context.Background(), opts); err == nil || !strings.Contains(err.Error(), companion+" does not run") {
			t.Fatalf("%s: err = %v", companion, err)
		}
		if _, err := Install(context.Background(), options(t, t.TempDir(), bundle(t, entry{name: "resources/" + companion, typ: tar.TypeReg, mode: 0o644}), installTime)); err == nil || !strings.Contains(err.Error(), "not executable") {
			t.Fatalf("%s 0644: err = %v", companion, err)
		}
	}
	js := "resources/acp-runtime/node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js"
	if _, err := Install(context.Background(), options(t, t.TempDir(), bundle(t, entry{name: js, typ: tar.TypeReg, mode: 0o644}), installTime)); err != nil {
		t.Fatal(err)
	}
	for code, ok := range map[int]bool{2: true, 3: false} {
		exitErr := exec.Command("sh", "-c", fmt.Sprintf("exit %d", code)).Run()
		opts = options(t, t.TempDir(), bundle(t), installTime)
		run := opts.Run
		opts.Run = func(ctx context.Context, name string, args ...string) (string, error) {
			if strings.HasSuffix(name, "ao-chat-host") {
				return "", exitErr
			}
			return run(ctx, name, args...)
		}
		if _, err := Install(context.Background(), opts); (err == nil) != ok {
			t.Fatalf("chat host exit %d: err = %v", code, err)
		}
	}
}

func TestInstallRestoresCurrentWhenRecordFails(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root ignores folder permissions")
	}
	home := t.TempDir()
	old := release(t, home, "20261201000000-1")
	if err := os.Symlink(old, filepath.Join(Root(home), "current")); err != nil {
		t.Fatal(err)
	}
	opts := options(t, home, bundle(t), installTime)
	if err := os.MkdirAll(opts.BinDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(filepath.Join(home, ".ao"), 0o555); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(filepath.Join(home, ".ao"), 0o755) })
	if _, err := Install(context.Background(), opts); err == nil || !strings.Contains(err.Error(), "record the install") {
		t.Fatalf("err = %v", err)
	}
	if _, err := os.Lstat(filepath.Join(opts.BinDir, "ao")); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("the launcher written by the failed install was left behind")
	}
	if current, _ := os.Readlink(filepath.Join(Root(home), "current")); current != old {
		t.Fatalf("current = %q, want %q", current, old)
	}
	if names := remaining(t, home); !slices.Equal(names, []string{"20261201000000-1"}) {
		t.Fatalf("releases = %v", names)
	}
}

func TestInstallRefusesWhileAnotherInstallRuns(t *testing.T) {
	home := t.TempDir()
	lock, err := lockHost(context.Background(), Root(home))
	if err != nil {
		t.Fatal(err)
	}
	defer lock.Release()
	if _, err := Install(context.Background(), options(t, home, bundle(t), installTime)); err == nil || !strings.Contains(err.Error(), "another install is running") {
		t.Fatalf("err = %v", err)
	}
}

func TestInstallLeavesForeignLauncherAndReplacesOwnLink(t *testing.T) {
	home := t.TempDir()
	opts := options(t, home, bundle(t), installTime)
	if err := os.MkdirAll(opts.BinDir, 0o755); err != nil {
		t.Fatal(err)
	}
	launcher := filepath.Join(opts.BinDir, "ao")
	if err := os.WriteFile(launcher, []byte("#!/bin/sh\necho mine\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	res, err := Install(context.Background(), opts)
	if err != nil {
		t.Fatal(err)
	}
	if res.LauncherSkipped != launcher || res.Launcher != "" {
		t.Fatalf("result = %+v", res)
	}
	if data, _ := os.ReadFile(launcher); string(data) != "#!/bin/sh\necho mine\n" {
		t.Fatalf("foreign launcher changed: %q", data)
	}

	if err := os.Remove(launcher); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(Root(home), "current", "resources", "daemon", "ao"), launcher); err != nil {
		t.Fatal(err)
	}
	opts.Now = func() time.Time { return installTime.Add(time.Minute) }
	if res, err = Install(context.Background(), opts); err != nil || res.Launcher != launcher {
		t.Fatalf("result = %+v, err = %v", res, err)
	}
	if info, _ := os.Lstat(launcher); info.Mode()&os.ModeSymlink != 0 {
		t.Fatal("the old symlink launcher was not replaced by the script")
	}

	pinned := filepath.Join(Root(home), "pinned-ao")
	if err := os.Remove(launcher); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(pinned, launcher); err != nil {
		t.Fatal(err)
	}
	opts.Now = func() time.Time { return installTime.Add(2 * time.Minute) }
	if res, err = Install(context.Background(), opts); err != nil || res.LauncherSkipped != launcher {
		t.Fatalf("result = %+v, err = %v", res, err)
	}
	if target, _ := os.Readlink(launcher); target != pinned {
		t.Fatalf("a user's link into the host folder was replaced: %q", target)
	}

	kept := remaining(t, home)[0]
	if err := os.Remove(launcher); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(Root(home), "releases", kept, "resources", "daemon", "ao"), launcher); err != nil {
		t.Fatal(err)
	}
	for i := 3; i < 6; i++ {
		opts.Now = func() time.Time { return installTime.Add(time.Duration(i) * time.Minute) }
		if _, err := Install(context.Background(), opts); err != nil {
			t.Fatal(err)
		}
	}
	if !slices.Contains(remaining(t, home), kept) {
		t.Fatalf("removed the release a user's link runs: %v", remaining(t, home))
	}
}

func TestInstallRestoresCurrentWhenLauncherFails(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root ignores folder permissions")
	}
	home := t.TempDir()
	old := release(t, home, "20261201000000-1")
	if err := os.MkdirAll(Root(home), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(old, filepath.Join(Root(home), "current")); err != nil {
		t.Fatal(err)
	}
	opts := options(t, home, bundle(t), installTime)
	if err := os.MkdirAll(opts.BinDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(opts.BinDir, 0o555); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(opts.BinDir, 0o755) })
	if _, err := Install(context.Background(), opts); err == nil {
		t.Fatal("install with an unwritable launcher folder succeeded")
	}
	if current, _ := os.Readlink(filepath.Join(Root(home), "current")); current != old {
		t.Fatalf("current = %q, want %q", current, old)
	}
	if names := remaining(t, home); !slices.Equal(names, []string{"20261201000000-1"}) {
		t.Fatalf("releases = %v", names)
	}
}

func TestInstallRefusesNonLinkCurrent(t *testing.T) {
	home := t.TempDir()
	if err := os.MkdirAll(filepath.Join(Root(home), "current"), 0o755); err != nil {
		t.Fatal(err)
	}
	if _, err := Install(context.Background(), options(t, home, bundle(t), installTime)); err == nil {
		t.Fatal("replaced a current folder")
	}
}

func TestInstallPrunesOnlyUnusedReleases(t *testing.T) {
	names := []string{"20261201000000-1", "20261202000000-1", "20261203000000-1", "20261204000000-1", "20261205000000-1"}
	for name, tc := range map[string]struct {
		mapped func(home string) ([]string, error)
		keep   []string
	}{
		"nothing runs from a release": {
			mapped: func(string) ([]string, error) { return []string{"/usr/bin/login"}, nil },
			keep:   []string{names[4]},
		},
		"processes run from older releases": {
			mapped: func(home string) ([]string, error) {
				resolved, err := filepath.EvalSymlinks(Root(home))
				return []string{
					filepath.Join(Root(home), "releases", names[1], "resources", "acp-runtime", "node", "bin", "node"),
					filepath.Join(resolved, "releases", names[2], "resources", "tmux", "bin", "tmux"),
				}, err
			},
			keep: []string{names[1], names[2], names[4]},
		},
		"the scan fails": {
			mapped: func(string) ([]string, error) { return nil, errors.New("no lsof") },
			keep:   names,
		},
	} {
		t.Run(name, func(t *testing.T) {
			home := t.TempDir()
			for _, n := range names {
				release(t, home, n)
			}
			if err := os.Symlink(filepath.Join(Root(home), "releases", names[4]), filepath.Join(Root(home), "current")); err != nil {
				t.Fatal(err)
			}
			opts := options(t, home, bundle(t), installTime)
			opts.Mapped = func(context.Context) ([]string, error) { return tc.mapped(home) }
			res, err := Install(context.Background(), opts)
			if err != nil {
				t.Fatal(err)
			}
			want := append(slices.Clone(tc.keep), "20261207100000-7")
			if got := remaining(t, home); !slices.Equal(got, want) {
				t.Fatalf("releases = %v, want %v", got, want)
			}
			if res.PruneSkipped != slices.Equal(tc.keep, names) {
				t.Fatalf("PruneSkipped = %v", res.PruneSkipped)
			}
		})
	}
}

func TestInstallRecordsOwnerAndRefusesDowngrade(t *testing.T) {
	home := t.TempDir()
	opts := options(t, home, bundle(t), installTime)
	opts.DaemonExe = filepath.Join(Root(home), "current", "resources", "daemon", "ao")
	res, err := Install(context.Background(), opts)
	if err != nil {
		t.Fatal(err)
	}
	rec, err := ReadRecord(home)
	if err != nil {
		t.Fatal(err)
	}
	want := Record{Owner: OwnerHost, AO: filepath.Join(Root(home), "current", "resources", "daemon", "ao"), Version: "1.2.3", Launchers: []string{res.Launcher}}
	if rec.Owner != want.Owner || rec.AO != want.AO || rec.Version != want.Version || !slices.Equal(rec.Launchers, want.Launchers) || !res.RestartDaemon {
		t.Fatalf("record = %+v, result = %+v", rec, res)
	}

	if err := os.Remove(RecordPath(home)); err != nil {
		t.Fatal(err)
	}
	opts.Now = func() time.Time { return installTime.Add(time.Minute) }
	opts.Run = func(_ context.Context, name string, _ ...string) (string, error) {
		switch {
		case strings.Contains(name, ".stage-") && strings.HasSuffix(name, "/daemon/ao"):
			return "1.2.3-nightly.1", nil
		case strings.HasSuffix(name, "/daemon/ao"):
			return "1.2.3", nil
		}
		return "ok", nil
	}
	if _, err := Install(context.Background(), opts); err == nil || !strings.Contains(err.Error(), "older than the installed ao 1.2.3") {
		t.Fatalf("a host with no record accepted a downgrade: err = %v", err)
	}
	if names := remaining(t, home); len(names) != 1 {
		t.Fatalf("a refused downgrade left releases %v", names)
	}
	opts.AllowDowngrade = true
	if _, err := Install(context.Background(), opts); err != nil {
		t.Fatal(err)
	}

	home = t.TempDir()
	opts = options(t, home, bundle(t), installTime)
	if _, err := Install(context.Background(), opts); err != nil {
		t.Fatal(err)
	}
	opts.Now = func() time.Time { return installTime.Add(time.Minute) }
	opts.Run = func(_ context.Context, name string, _ ...string) (string, error) {
		switch {
		case strings.Contains(name, ".stage-") && strings.HasSuffix(name, "/daemon/ao"):
			return "1.2.2", nil
		case strings.HasSuffix(name, "/daemon/ao"):
			return "", errors.New("killed")
		}
		return "ok", nil
	}
	if _, err := Install(context.Background(), opts); err == nil || !strings.Contains(err.Error(), "older than the installed ao 1.2.3") {
		t.Fatalf("a current ao that does not run let a downgrade through: err = %v", err)
	}
}

func appAO(t *testing.T) string {
	t.Helper()
	ao := filepath.Join(t.TempDir(), "Orchestrator.app", "Contents", "Resources", "daemon", "ao")
	if err := os.MkdirAll(filepath.Dir(ao), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(ao, []byte("#!/bin/sh\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	return ao
}

func TestInstallPointsLauncherAtAppWhenAppOwnsAO(t *testing.T) {
	home := t.TempDir()
	ao := appAO(t)
	if _, err := Adopt(context.Background(), home, ao, "2.0.0", nil); err != nil {
		t.Fatal(err)
	}
	res, err := Install(context.Background(), options(t, home, bundle(t), installTime))
	if err != nil {
		t.Fatal(err)
	}
	if res.AppAO != ao || res.Version != "1.2.3" || res.Release != "" {
		t.Fatalf("result = %+v", res)
	}
	if _, err := os.Stat(filepath.Join(Root(home), "releases")); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("installed a second copy next to the app")
	}
	if script, _ := os.ReadFile(res.Launcher); string(script) != launcherScript(ao) {
		t.Fatalf("launcher = %q", script)
	}
	if rec, _ := ReadRecord(home); rec.Owner != OwnerApp || !slices.Equal(rec.Launchers, []string{res.Launcher}) || res.NewerThanApp != "" {
		t.Fatalf("record = %+v, result = %+v", rec, res)
	}

	opts := options(t, home, bundle(t), installTime)
	opts.Run = func(_ context.Context, name string, _ ...string) (string, error) {
		if strings.HasSuffix(name, "/daemon/ao") {
			return "2.1.0", nil
		}
		return "ok", nil
	}
	if res, err = Install(context.Background(), opts); err != nil || res.NewerThanApp != "" || res.AppAO != ao {
		t.Fatalf("a package as new as the running app was reported newer: result = %+v, err = %v", res, err)
	}
	opts.Run = func(_ context.Context, name string, _ ...string) (string, error) {
		switch {
		case name == ao:
			return "2.0.5", nil
		case strings.HasSuffix(name, "/daemon/ao"):
			return "2.1.0", nil
		}
		return "ok", nil
	}
	if res, err = Install(context.Background(), opts); err != nil || res.NewerThanApp != "2.1.0" || res.Version != "2.0.5" {
		t.Fatalf("result = %+v, err = %v", res, err)
	}
}

func TestInstallDefersToAnAppFoundWithoutARecord(t *testing.T) {
	home := t.TempDir()
	opts := options(t, home, bundle(t), installTime)
	opts.AppAO = appAO(t)
	res, err := Install(context.Background(), opts)
	if err != nil || res.AppAO != opts.AppAO || res.Version != "1.2.3" {
		t.Fatalf("result = %+v, err = %v", res, err)
	}
	if _, err := os.Stat(filepath.Join(Root(home), "releases")); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("installed a second copy next to the app")
	}

	home = t.TempDir()
	opts = options(t, home, bundle(t), installTime)
	if _, err := Install(context.Background(), opts); err != nil {
		t.Fatal(err)
	}
	opts.AppAO = appAO(t)
	opts.Now = func() time.Time { return installTime.Add(time.Minute) }
	if res, err = Install(context.Background(), opts); err != nil || res.AppAO != opts.AppAO {
		t.Fatalf("a host record outranked the installed app: result = %+v, err = %v", res, err)
	}
	if names := remaining(t, home); len(names) != 1 {
		t.Fatalf("installed another host release next to the app: %v", names)
	}
	if script, _ := os.ReadFile(res.Launcher); string(script) != launcherScript(opts.AppAO) {
		t.Fatalf("launcher = %q", script)
	}

	home = t.TempDir()
	opts = options(t, home, bundle(t), installTime)
	if _, err := Install(context.Background(), opts); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(opts.BinDir, "ao"), []byte("#!/bin/sh\necho mine\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	opts.AppAO = appAO(t)
	if res, err = Install(context.Background(), opts); err != nil || res.LauncherSkipped == "" {
		t.Fatalf("result = %+v, err = %v", res, err)
	}
	if rec, _ := ReadRecord(home); rec.Owner != OwnerApp || rec.AO != opts.AppAO {
		t.Fatalf("app ownership was not recorded with a foreign launcher: %+v", rec)
	}

	home = t.TempDir()
	opts = options(t, home, bundle(t), installTime)
	opts.BinDir = filepath.Join(home, "bin")
	first, err := Install(context.Background(), opts)
	if err != nil {
		t.Fatal(err)
	}
	launcher := filepath.Join(opts.BinDir, "ao")
	if err := os.Remove(launcher); err != nil {
		t.Fatal(err)
	}
	if err := writeRecord(home, Record{Owner: OwnerHost}); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(first.Release, "resources", "daemon", "ao"), launcher); err != nil {
		t.Fatal(err)
	}
	opts.AppAO = appAO(t)
	if _, err := Install(context.Background(), opts); err != nil {
		t.Fatal(err)
	}
	if _, err := Adopt(context.Background(), home, opts.AppAO, "1.2.3", func(context.Context) ([]string, error) { return nil, nil }); err != nil {
		t.Fatal(err)
	}
	if !slices.Contains(remaining(t, home), filepath.Base(first.Release)) {
		t.Fatal("removed the release a user's link runs after the app took over")
	}
}

func TestAdoptRepointsOwnLaunchersAndRetiresHost(t *testing.T) {
	home := t.TempDir()
	opts := options(t, home, bundle(t), installTime)
	first, err := Install(context.Background(), opts)
	if err != nil {
		t.Fatal(err)
	}
	opts.Now = func() time.Time { return installTime.Add(time.Minute) }
	if _, err := Install(context.Background(), opts); err != nil {
		t.Fatal(err)
	}
	foreign := filepath.Join(home, "bin", "ao")
	if err := os.MkdirAll(filepath.Dir(foreign), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(foreign, []byte("#!/bin/sh\necho mine\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	rec, _ := ReadRecord(home)
	rec.Launchers = append(rec.Launchers, foreign)
	if err := writeRecord(home, rec); err != nil {
		t.Fatal(err)
	}

	ao := appAO(t)
	live := filepath.Join(first.Release, "resources", "daemon", "ao-chat-host")
	res, err := Adopt(context.Background(), home, ao, "2.0.0", func(context.Context) ([]string, error) { return []string{live}, nil })
	if err != nil {
		t.Fatal(err)
	}
	launcher := filepath.Join(opts.BinDir, "ao")
	if script, _ := os.ReadFile(launcher); string(script) != launcherScript(ao) {
		t.Fatalf("launcher = %q", script)
	}
	if data, _ := os.ReadFile(foreign); string(data) != "#!/bin/sh\necho mine\n" {
		t.Fatalf("foreign launcher changed: %q", data)
	}
	if got := remaining(t, home); !slices.Equal(got, []string{filepath.Base(first.Release)}) || len(res.Removed) != 1 {
		t.Fatalf("releases = %v, removed = %v", got, res.Removed)
	}
	if _, err := os.Lstat(filepath.Join(Root(home), "current")); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("current still points at a removed release")
	}
	if rec, _ := ReadRecord(home); rec.Owner != OwnerApp || rec.AO != ao || !slices.Equal(rec.Launchers, []string{launcher}) {
		t.Fatalf("record = %+v", rec)
	}
}

func TestAdoptRestoresLaunchersWhenRecordFails(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root ignores folder permissions")
	}
	home := t.TempDir()
	res, err := Install(context.Background(), options(t, home, bundle(t), installTime))
	if err != nil {
		t.Fatal(err)
	}
	before, _ := os.ReadFile(res.Launcher)
	if err := os.Chmod(filepath.Join(home, ".ao"), 0o555); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(filepath.Join(home, ".ao"), 0o755) })
	if _, err := Adopt(context.Background(), home, appAO(t), "2.0.0", func(context.Context) ([]string, error) { return nil, nil }); err == nil {
		t.Fatal("adopted without a record")
	}
	if after, _ := os.ReadFile(res.Launcher); string(after) != string(before) {
		t.Fatalf("launcher = %q, want %q", after, before)
	}
}

func TestAdoptKeepsReleasesAServiceOrLauncherUses(t *testing.T) {
	for _, tc := range []struct{ dir, service, text string }{
		{"a&b", "Library/LaunchAgents/dev.aoagents.self-hosted.plist", "<string>%s</string>"},
		{"a&amp;b", ".config/systemd/user/ao-self-hosted.service", "ExecStart=%s\n"},
	} {
		home := filepath.Join(t.TempDir(), tc.dir)
		opts := options(t, home, bundle(t), installTime)
		if _, err := Install(context.Background(), opts); err != nil {
			t.Fatal(err)
		}
		service := filepath.Join(home, tc.service)
		if err := os.MkdirAll(filepath.Dir(service), 0o755); err != nil {
			t.Fatal(err)
		}
		runner := filepath.Join(Root(home), "run-daemon.sh")
		if strings.HasSuffix(service, ".plist") {
			runner = strings.ReplaceAll(runner, "&", "&amp;")
		}
		if err := os.WriteFile(service, []byte(fmt.Sprintf(tc.text, runner)), 0o644); err != nil {
			t.Fatal(err)
		}
		if _, err := Adopt(context.Background(), home, appAO(t), "2.0.0", func(context.Context) ([]string, error) { return nil, nil }); err != nil {
			t.Fatal(err)
		}
		if got := remaining(t, home); len(got) != 1 {
			t.Fatalf("%s: removed the release a service runs: %v", tc.service, got)
		}
	}

	home := t.TempDir()
	opts := options(t, home, bundle(t), installTime)
	opts.BinDir = filepath.Join(home, "bin")
	first, err := Install(context.Background(), opts)
	if err != nil {
		t.Fatal(err)
	}
	opts.Now = func() time.Time { return installTime.Add(time.Minute) }
	if _, err := Install(context.Background(), opts); err != nil {
		t.Fatal(err)
	}
	launcher := filepath.Join(opts.BinDir, "ao")
	pinned := filepath.Join(first.Release, "resources", "daemon", "ao")
	if err := os.Remove(launcher); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(pinned, launcher); err != nil {
		t.Fatal(err)
	}
	ao := appAO(t)
	for range 2 {
		if _, err := Adopt(context.Background(), home, ao, "2.0.0", func(context.Context) ([]string, error) { return nil, nil }); err != nil {
			t.Fatal(err)
		}
	}
	if target, _ := os.Readlink(launcher); target != pinned {
		t.Fatalf("launcher = %q", target)
	}
	if got := remaining(t, home); !slices.Equal(got, []string{filepath.Base(first.Release)}) {
		t.Fatalf("removed the release a user's link runs: %v", got)
	}
}

func TestAdoptWritesNoLauncherForAppOnlyUsers(t *testing.T) {
	home := t.TempDir()
	ao := appAO(t)
	mapped := func(context.Context) ([]string, error) { t.Fatal("scanned without a host install"); return nil, nil }
	for range 2 {
		if _, err := Adopt(context.Background(), home, ao, "2.0.0", mapped); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := os.Lstat(filepath.Join(home, ".local", "bin", "ao")); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("wrote a launcher for an app-only user")
	}
	if rec, _ := ReadRecord(home); rec.Owner != OwnerApp || rec.AO != ao || rec.Version != "2.0.0" {
		t.Fatalf("record = %+v", rec)
	}
}

func TestAdoptRetriesALauncherItCouldNotUpdate(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root ignores folder permissions")
	}
	home := t.TempDir()
	if _, err := Install(context.Background(), options(t, home, bundle(t), installTime)); err != nil {
		t.Fatal(err)
	}
	none := func(context.Context) ([]string, error) { return nil, nil }
	if _, err := Adopt(context.Background(), home, appAO(t), "2.0.0", none); err != nil {
		t.Fatal(err)
	}
	binDir := filepath.Join(home, ".local", "bin")
	if err := os.Chmod(binDir, 0o555); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(binDir, 0o755) })
	moved := appAO(t)
	if _, err := Adopt(context.Background(), home, moved, "2.0.0", none); err == nil {
		t.Fatal("a launcher that could not be updated reported no error")
	}
	if err := os.Chmod(binDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if _, err := Adopt(context.Background(), home, moved, "2.0.0", none); err != nil {
		t.Fatal(err)
	}
	if script, _ := os.ReadFile(filepath.Join(binDir, "ao")); string(script) != launcherScript(moved) {
		t.Fatalf("launcher = %q", script)
	}
}

func TestMappedListsThisProcess(t *testing.T) {
	if runtime.GOOS != "darwin" && runtime.GOOS != "linux" {
		t.Skip("no process scan on " + runtime.GOOS)
	}
	exe, err := os.Executable()
	if err == nil {
		exe, err = filepath.EvalSymlinks(exe)
	}
	if err != nil {
		t.Fatal(err)
	}
	files, err := Mapped(context.Background())
	if err != nil && strings.Contains(err.Error(), "initial PID namespace") {
		t.Skip(err)
	}
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Contains(files, exe) {
		t.Fatalf("scan of %d files misses %s", len(files), exe)
	}
}

func TestInstallKeepsServiceReleasesAndNewerReleases(t *testing.T) {
	home := t.TempDir()
	service := release(t, home, "20261201000000-1")
	release(t, home, "20261202000000-1")
	release(t, home, "20261208000000-1")
	unit := filepath.Join(home, ".config", "systemd", "user", "agent-orchestrator-serve.service")
	if err := os.MkdirAll(filepath.Dir(unit), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(unit, []byte("ExecStart="+service+"/resources/daemon/ao serve --foreground\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := Install(context.Background(), options(t, home, bundle(t), installTime)); err != nil {
		t.Fatal(err)
	}
	want := []string{"20261201000000-1", "20261207100000-7", "20261208000000-1"}
	if got := remaining(t, home); !slices.Equal(got, want) {
		t.Fatalf("releases = %v, want %v", got, want)
	}
}

func TestLinkStaysInside(t *testing.T) {
	for _, tc := range []struct {
		name, target string
		ok           bool
	}{
		{"resources/a", "b", true},
		{"resources/a/l", "../b/c", true},
		{"resources/a/l", "./x", true},
		{"resources/l", "..", false},
		{"resources/a/l", "x/../../..", false},
		{"resources/a/l", "/abs", false},
		{"resources/a/l", "", false},
	} {
		if got := linkStaysInside(tc.name, tc.target); got != tc.ok {
			t.Errorf("linkStaysInside(%q, %q) = %v, want %v", tc.name, tc.target, got, tc.ok)
		}
	}
}
