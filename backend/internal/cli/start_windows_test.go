//go:build windows

package cli

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"testing"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
)

func TestResolveApp_WindowsRegistryAndDefaultFolder(t *testing.T) {
	setConfigEnv(t)
	local := t.TempDir()
	t.Setenv("LOCALAPPDATA", local)
	t.Setenv("ProgramFiles", t.TempDir())
	userRoot, machineRoot := newRegistryRoot(t, "user"), newRegistryRoot(t, "machine")
	overrideRegistryRoot(t, registry.CURRENT_USER, userRoot)
	overrideRegistryRoot(t, registry.LOCAL_MACHINE, machineRoot)

	c := &commandContext{deps: Deps{}.withDefaults()}
	expect := func(want string) {
		t.Helper()
		if got := c.resolveApp(); got != want {
			t.Fatalf("resolveApp() = %q, want %q", got, want)
		}
	}
	expect("")
	expect(writeWindowsExe(t, filepath.Join(local, "Programs", "agent-orchestrator")))
	for _, root := range []registry.Key{registry.LOCAL_MACHINE, registry.CURRENT_USER} {
		dir := filepath.Join(t.TempDir(), "Custom Folder")
		k, _, err := registry.CreateKey(root, windowsInstallRegistryKey, registry.SET_VALUE)
		if err != nil {
			t.Fatal(err)
		}
		err = k.SetStringValue("InstallLocation", dir)
		_ = k.Close()
		if err != nil {
			t.Fatal(err)
		}
		expect(writeWindowsExe(t, dir))
	}
}

func writeWindowsExe(t *testing.T, dir string) string {
	t.Helper()
	if err := os.MkdirAll(dir, 0o750); err != nil {
		t.Fatal(err)
	}
	exe := filepath.Join(dir, windowsExeName)
	if err := os.WriteFile(exe, []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	return exe
}

func newRegistryRoot(t *testing.T, name string) registry.Key {
	t.Helper()
	path := fmt.Sprintf(`Software\ao-start-test-%d-%s`, os.Getpid(), name)
	key, _, err := registry.CreateKey(registry.CURRENT_USER, path, registry.ALL_ACCESS)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = key.Close()
		for _, sub := range []string{`\` + windowsInstallRegistryKey, `\Software`, ""} {
			if err := registry.DeleteKey(registry.CURRENT_USER, path+sub); err != nil && !errors.Is(err, registry.ErrNotExist) {
				t.Errorf("delete test registry key: %v", err)
			}
		}
	})
	return key
}

func overrideRegistryRoot(t *testing.T, root, replacement registry.Key) {
	t.Helper()
	proc := windows.NewLazySystemDLL("advapi32.dll").NewProc("RegOverridePredefKey")
	// Win64 defines the predefined handles sign-extended, and this call rejects any other form.
	handle := uintptr(int32(root)) //nolint:gosec // the truncation is what sign-extends the handle
	if code, _, _ := proc.Call(handle, uintptr(replacement)); code != 0 {
		t.Fatalf("redirect registry root: %v", windows.Errno(code))
	}
	t.Cleanup(func() {
		if code, _, _ := proc.Call(handle, 0); code != 0 {
			t.Errorf("restore registry root: %v", windows.Errno(code))
		}
	})
	marker, _, err := registry.CreateKey(replacement, windowsInstallRegistryKey, registry.SET_VALUE)
	if err != nil {
		t.Fatal(err)
	}
	err = marker.SetStringValue("redirected", "yes")
	_ = marker.Close()
	if err != nil {
		t.Fatal(err)
	}
	k, err := registry.OpenKey(root, windowsInstallRegistryKey, registry.QUERY_VALUE)
	if err != nil {
		t.Fatalf("registry root is not redirected: %v", err)
	}
	defer func() { _ = k.Close() }()
	if _, _, err := k.GetStringValue("redirected"); err != nil {
		t.Fatalf("registry root is not redirected: %v", err)
	}
}
