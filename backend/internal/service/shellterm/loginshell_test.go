package shellterm

import (
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"testing"
)

func writeTestExecutable(t *testing.T, path string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatalf("mkdir %s: %v", filepath.Dir(path), err)
	}
	if err := os.WriteFile(path, []byte("test"), 0o755); err != nil {
		t.Fatalf("write executable %s: %v", path, err)
	}
}

func TestResolveWindowsShellHonorsNamedSelections(t *testing.T) {
	dir := t.TempDir()
	for _, name := range []string{"pwsh.exe", "powershell.exe", "cmd.exe"} {
		writeTestExecutable(t, filepath.Join(dir, name))
	}
	t.Setenv("PATH", dir)
	t.Setenv("ComSpec", "")

	tests := []struct {
		preference string
		executable string
		args       []string
	}{
		{preference: "pwsh", executable: "pwsh.exe", args: []string{"-NoLogo"}},
		{preference: "powershell", executable: "powershell.exe", args: []string{"-NoLogo"}},
		{preference: "cmd", executable: "cmd.exe"},
	}
	for _, tt := range tests {
		t.Run(tt.preference, func(t *testing.T) {
			argv, usedFallback := resolveWindowsShell(tt.preference)
			if usedFallback {
				t.Fatal("used automatic fallback for an available named shell")
			}
			want := append([]string{filepath.Join(dir, tt.executable)}, tt.args...)
			if !reflect.DeepEqual(argv, want) {
				t.Fatalf("argv = %#v, want %#v", argv, want)
			}
		})
	}
}

func TestResolveWindowsShellFindsGitBashFromGitInstall(t *testing.T) {
	root := filepath.Join(t.TempDir(), "Git")
	gitPath := filepath.Join(root, "cmd", "git.exe")
	bashPath := filepath.Join(root, "bin", "bash.exe")
	writeTestExecutable(t, gitPath)
	writeTestExecutable(t, bashPath)
	t.Setenv("PATH", filepath.Dir(gitPath))

	argv, usedFallback := resolveWindowsShell("git-bash")

	if usedFallback {
		t.Fatal("used automatic fallback despite Git Bash being installed")
	}
	want := []string{bashPath, "--login", "-i"}
	if !reflect.DeepEqual(argv, want) {
		t.Fatalf("argv = %#v, want %#v", argv, want)
	}
}

func TestCustomShellPathPrefersTheEarlierAbsoluteDirectory(t *testing.T) {
	root := t.TempDir()
	first := filepath.Join(root, "first")
	later := filepath.Join(root, "later")
	cwd := filepath.Join(root, "cwd")
	writeTestExecutable(t, filepath.Join(first, "nu.com"))
	writeTestExecutable(t, filepath.Join(first, "nu.exe"))
	writeTestExecutable(t, filepath.Join(later, "nu.exe"))
	writeTestExecutable(t, filepath.Join(cwd, "nu.com"))
	t.Chdir(cwd)

	pathEnv := strings.Join([]string{first, ".", later}, string(os.PathListSeparator))
	got, err := lookBareShellOnPath("nu", pathEnv, ".COM;.EXE;.BAT;.CMD")
	want := filepath.Join(first, "nu.com")
	if err != nil || got != want {
		t.Fatalf("lookBareShellOnPath = %q, %v; want %q", got, err, want)
	}
	if got, err := lookBareShellOnPath("nu", ".", ".COM;.EXE"); err == nil {
		t.Fatalf("cwd-only PATH = %q, want no implicit current-directory executable", got)
	}
	if got, err := lookBareShellOnPath("..", pathEnv, ".COM;.EXE"); err == nil {
		t.Fatalf("parent reference = %q, want an error", got)
	}
	if got, err := lookBareShellOnPath("nu", pathEnv, `..\..\.EXE`); err == nil {
		t.Fatalf("PATHEXT parent reference = %q, want an error", got)
	}
	embeddedDir := filepath.Join(root, "tools..backup")
	writeTestExecutable(t, filepath.Join(embeddedDir, "nu.exe"))
	if got, err := lookBareShellOnPath("nu", embeddedDir, ".EXE"); err != nil || got != filepath.Join(embeddedDir, "nu.exe") {
		t.Fatalf("embedded dots in directory = %q, %v", got, err)
	}
	embeddedName := filepath.Join(first, "nu..custom.exe")
	writeTestExecutable(t, embeddedName)
	if got, err := lookBareShellOnPath("nu..custom.exe", first, ".COM;.EXE"); err != nil || got != embeddedName {
		t.Fatalf("embedded dots in executable name = %q, %v", got, err)
	}
	plain := filepath.Join(first, "nu")
	writeTestExecutable(t, plain)
	if got, err := lookBareShellOnPath("nu", first, ";"); err != nil || got != plain {
		t.Fatalf("empty PATHEXT = %q, %v; want the extensionless %s", got, err, plain)
	}
	if runtime.GOOS != "windows" {
		return
	}
	if err := os.MkdirAll(filepath.Join(cwd, "nu"), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", pathEnv)
	t.Setenv("PATHEXT", ".COM;.EXE;.BAT;.CMD")
	if got, err := CheckShellPath("nu"); err != nil || got != want {
		t.Fatalf("CheckShellPath = %q, %v; want %q", got, err, want)
	}
	argv, fallback := resolveWindowsShell("nu")
	if fallback || len(argv) != 1 || argv[0] != want {
		t.Fatalf("resolveWindowsShell = %#v fallback %v, want [%s]", argv, fallback, want)
	}
}

func TestResolveWindowsShellSupportsCustomExecutable(t *testing.T) {
	customPath := filepath.Join(t.TempDir(), "bash.exe")
	writeTestExecutable(t, customPath)

	argv, usedFallback := resolveWindowsShell(customPath)

	if usedFallback {
		t.Fatal("used automatic fallback for an available custom executable")
	}
	want := []string{customPath, "--login", "-i"}
	if !reflect.DeepEqual(argv, want) {
		t.Fatalf("argv = %#v, want %#v", argv, want)
	}
}

func TestResolveWindowsShellFallsBackWhenSelectionIsUnavailable(t *testing.T) {
	dir := t.TempDir()
	pwshPath := filepath.Join(dir, "pwsh.exe")
	writeTestExecutable(t, pwshPath)
	t.Setenv("PATH", dir)

	argv, usedFallback := resolveWindowsShell(filepath.Join(dir, "missing.exe"))

	if !usedFallback {
		t.Fatal("did not report the automatic fallback")
	}
	want := []string{pwshPath, "-NoLogo"}
	if !reflect.DeepEqual(argv, want) {
		t.Fatalf("argv = %#v, want %#v", argv, want)
	}
}

func TestResolveWindowsShellCmdHonorsComSpecWhenCmdIsNotOnPath(t *testing.T) {
	dir := t.TempDir()
	pwshPath := filepath.Join(dir, "pwsh.exe")
	comSpecPath := filepath.Join(dir, "custom-cmd.exe")
	writeTestExecutable(t, pwshPath)
	writeTestExecutable(t, comSpecPath)
	t.Setenv("PATH", dir)
	t.Setenv("ComSpec", comSpecPath)

	argv, usedFallback := resolveWindowsShell("cmd")

	if usedFallback {
		t.Fatal("used automatic fallback for Command Prompt with a valid ComSpec")
	}
	want := []string{comSpecPath}
	if !reflect.DeepEqual(argv, want) {
		t.Fatalf("argv = %#v, want %#v", argv, want)
	}
}
