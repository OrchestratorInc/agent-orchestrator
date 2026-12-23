//go:build windows

package browserchrome

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"testing"

	"golang.org/x/sys/windows/registry"
)

// realHostEntry reads, and never writes, the entry of the real Chrome key.
func realHostEntry() string {
	key, err := registry.OpenKey(registry.CURRENT_USER, hostKeyPrefix+HostName, registry.QUERY_VALUE)
	if errors.Is(err, registry.ErrNotExist) {
		return "(no entry)"
	}
	if err != nil {
		return fmt.Sprintf("(unreadable: %v)", err)
	}
	defer func() { _ = key.Close() }()
	value, _, err := key.GetStringValue("")
	if err != nil {
		return fmt.Sprintf("(no value: %v)", err)
	}
	return value
}

// TestMain is the guard: no test of this package may change the native host
// entry under Chrome's real key. It reads the entry before and after the tests
// and fails the run when it differs. It never repairs or deletes the entry.
func TestMain(m *testing.M) {
	before := realHostEntry()
	code := m.Run()
	if after := realHostEntry(); after != before {
		fmt.Fprintf(os.Stderr, "FAIL: a test changed the real Chrome native host entry %s\n  before: %s\n  after:  %s\n", HostName, before, after)
		code = 1
	}
	os.Exit(code)
}

// testRegistry returns a registry writer for a key of its own, below
// HKCU\Software\AO-test-<random>, and deletes that key when the test ends.
func testRegistry(t *testing.T) windowsRegistry {
	t.Helper()
	random := make([]byte, 8)
	if _, err := rand.Read(random); err != nil {
		t.Fatal(err)
	}
	root := `Software\AO-test-` + hex.EncodeToString(random)
	t.Cleanup(func() {
		_ = registry.DeleteKey(registry.CURRENT_USER, root+`\NativeMessagingHosts\`+HostName)
		_ = registry.DeleteKey(registry.CURRENT_USER, root+`\NativeMessagingHosts`)
		_ = registry.DeleteKey(registry.CURRENT_USER, root)
	})
	return windowsRegistry{keyPrefix: root + `\NativeMessagingHosts\`}
}

func TestWindowsRegistryRegistersLooksUpAndRemoves(t *testing.T) {
	reg := testRegistry(t)
	if _, err := reg.Lookup(HostName); err == nil {
		t.Fatal("lookup found an entry before register")
	}
	if err := reg.Register(HostName, `C:\data\manifest.json`); err != nil {
		t.Fatal(err)
	}
	if got, err := reg.Lookup(HostName); err != nil || got != `C:\data\manifest.json` {
		t.Fatalf("lookup = %q, %v", got, err)
	}
	if err := reg.Unregister(HostName); err != nil {
		t.Fatal(err)
	}
	if err := reg.Unregister(HostName); err != nil {
		t.Fatalf("unregister of a missing entry = %v, want nil", err)
	}
	if _, err := reg.Lookup(HostName); err == nil {
		t.Fatal("entry survived unregister")
	}
}

func TestWindowsInstallerSetupAndRemoveUseTheInjectedKey(t *testing.T) {
	reg := testRegistry(t)
	installer, _, _ := testInstaller(t)
	installer.noRegistry = false
	installer.registry = reg
	status, err := installer.Setup()
	if err != nil || !status.Enabled {
		t.Fatalf("setup: %+v, %v", status, err)
	}
	if got, err := reg.Lookup(HostName); err != nil || got != installer.Paths.HostManifestCopy() {
		t.Fatalf("test key = %q, %v", got, err)
	}
	if _, err := installer.Remove(); err != nil {
		t.Fatal(err)
	}
	if _, err := reg.Lookup(HostName); err == nil {
		t.Fatal("entry survived remove")
	}
}
