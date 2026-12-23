//go:build windows

package browserchrome

import (
	"errors"

	"golang.org/x/sys/windows/registry"
)

// Windows Chrome reads native hosts from the registry, so the manifest stays
// under ~/.ao and only a registry value points at it.
func defaultBrowsers(string) []Browser { return []Browser{} }

const hostKeyPrefix = `Software\Google\Chrome\NativeMessagingHosts\`

// windowsRegistry reads and writes the native host entry below keyPrefix, in the
// current user's registry. The prefix is empty in the product, which then uses
// Chrome's own key; a test sets a key of its own.
type windowsRegistry struct{ keyPrefix string }

func platformRegistry() hostRegistry { return windowsRegistry{} }

func (r windowsRegistry) hostKey(name string) string {
	if r.keyPrefix != "" {
		return r.keyPrefix + name
	}
	return hostKeyPrefix + name
}

func (r windowsRegistry) Register(name, manifestPath string) error {
	key, _, err := registry.CreateKey(registry.CURRENT_USER, r.hostKey(name), registry.SET_VALUE)
	if err != nil {
		return err
	}
	defer func() { _ = key.Close() }()
	return key.SetStringValue("", manifestPath)
}

func (r windowsRegistry) Unregister(name string) error {
	err := registry.DeleteKey(registry.CURRENT_USER, r.hostKey(name))
	if errors.Is(err, registry.ErrNotExist) {
		return nil
	}
	return err
}

func (r windowsRegistry) Lookup(name string) (string, error) {
	key, err := registry.OpenKey(registry.CURRENT_USER, r.hostKey(name), registry.QUERY_VALUE)
	if err != nil {
		return "", err
	}
	defer func() { _ = key.Close() }()
	value, _, err := key.GetStringValue("")
	return value, err
}
