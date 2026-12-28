package agentlaunch

import (
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

func TestRealGHSkipsAllManagedWrappers(t *testing.T) {
	install, realGH := t.TempDir(), t.TempDir()
	aoName, name := "ao", "gh"
	if runtime.GOOS == "windows" {
		aoName += ".exe"
		name += ".exe"
	}
	exe := filepath.Join(install, aoName)
	for _, file := range []string{exe, filepath.Join(realGH, name)} {
		if err := os.WriteFile(file, []byte("executable"), 0o700); err != nil {
			t.Fatal(err)
		}
	}
	var dirs []string
	for range 2 {
		env := map[string]string{"PATH": realGH}
		if err := PinGH(env, exe, t.TempDir()); err != nil {
			t.Fatal(err)
		}
		dirs = append(dirs, filepath.SplitList(env["PATH"])[0])
	}
	if err := os.WriteFile(filepath.Join(realGH, ".ao-gh-wrapper"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	path := dirs[0] + string(os.PathListSeparator) + dirs[1] + string(os.PathListSeparator) + realGH
	got, err := RealGH(path)
	if err != nil || got != filepath.Join(realGH, name) {
		t.Fatalf("realGH gh=%q err=%v", got, err)
	}
	if _, err := RealGH(dirs[0]); err == nil {
		t.Fatal("wrapper recursively resolved to itself")
	}
}

func TestGHDelegationPreservesAOWithoutReenteringWrapper(t *testing.T) {
	install, data, realGH := t.TempDir(), t.TempDir(), t.TempDir()
	aoName, ghName := "ao", "gh"
	if runtime.GOOS == "windows" {
		aoName += ".exe"
		ghName += ".exe"
	}
	exe := filepath.Join(install, aoName)
	if err := os.WriteFile(exe, []byte("AO"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(realGH, ghName), []byte("gh"), 0o700); err != nil {
		t.Fatal(err)
	}
	path, err := PinnedPATH(func() (string, error) { return exe, nil }, os.Getenv, map[string]string{"PATH": realGH}, data)
	if err != nil {
		t.Fatal(err)
	}
	env := map[string]string{"PATH": install}
	if err := PinGH(env, exe, data); err != nil || env["PATH"] != install {
		t.Fatalf("missing gh should leave PATH alone: %v, %v", env, err)
	}
	relative := "./tools" + string(os.PathListSeparator) + path
	env["PATH"] = relative
	if err := PinGH(env, exe, data); err != nil || env["PATH"] != relative {
		t.Fatalf("relative tools must retain precedence: %v, %v", env, err)
	}
	env["PATH"] = path
	if err := PinGH(env, exe, data); err != nil {
		t.Fatal(err)
	}
	delegated := GHPath(env["PATH"])
	if delegated != path {
		t.Fatalf("delegated PATH = %q, want %q", delegated, path)
	}
	first := filepath.SplitList(delegated)[0]
	if _, err := os.Stat(filepath.Join(first, aoName)); err != nil {
		t.Fatalf("lost pinned ao: %v", err)
	}
	if _, err := os.Stat(filepath.Join(first, ghName)); !os.IsNotExist(err) {
		t.Fatalf("delegation reenters gh: %v", err)
	}
	got, err := RealGH(delegated)
	if err != nil || got != filepath.Join(realGH, ghName) {
		t.Fatalf("gh=%q err=%v", got, err)
	}

	// A login shell can add a relative directory after PinGH has run.
	t.Chdir(install)
	if err := os.Mkdir("bin", 0o700); err != nil {
		t.Fatal(err)
	}
	local := filepath.Join("bin", ghName)
	if err := os.WriteFile(local, []byte("local gh"), 0o700); err != nil {
		t.Fatal(err)
	}
	sep := string(os.PathListSeparator)
	repinned := filepath.SplitList(env["PATH"])[0] + sep + "./bin" + sep + path
	got, err = RealGH(repinned)
	if err != nil || got != filepath.Join(install, local) {
		t.Fatalf("login shell gh=%q err=%v, want local gh", got, err)
	}
}
