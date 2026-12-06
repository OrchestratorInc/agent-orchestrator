package telemetry

import (
	"crypto/sha256"
	"encoding/hex"
	"strings"
	"sync/atomic"
)

// machineHashSalt prefixes the OS machine identifier before hashing. The
// desktop app hashes the same way (frontend/src/main/machine-id.ts), so the
// renderer and the daemon on one computer report the same machine_id_hash.
// Changing it re-keys every machine.
const machineHashSalt = "ao-telemetry-machine-v1:"

// hashMachineID turns the OS machine identifier into machine_id_hash: 16 hex
// characters of a salted SHA-256. The raw identifier never leaves the
// computer. Its only job is to show many install IDs minted on one machine,
// such as a script or a person wiping ~/.ao to test first run, so that test
// traffic can be filtered out of new-install and retention numbers.
func hashMachineID(raw string) string {
	id := strings.ToLower(strings.TrimSpace(raw))
	if id == "" {
		return ""
	}
	sum := sha256.Sum256([]byte(machineHashSalt + id))
	return hex.EncodeToString(sum[:8])
}

// parseIOPlatformUUID reads the IOPlatformUUID value out of
// `ioreg -rd1 -c IOPlatformExpertDevice` output.
func parseIOPlatformUUID(out string) string {
	for _, line := range strings.Split(out, "\n") {
		if !strings.Contains(line, `"IOPlatformUUID"`) {
			continue
		}
		_, value, ok := strings.Cut(line, "=")
		if !ok {
			return ""
		}
		return strings.Trim(strings.TrimSpace(value), `"`)
	}
	return ""
}

// readMachineID is machineID, swappable so tests never race a real lookup.
var readMachineID = machineID

// machineKey holds machine_id_hash for one sink. The OS lookup runs in the
// background (on macOS it starts ioreg), so a daemon start never waits on it;
// events sent before it finishes go without the property.
type machineKey struct {
	hash atomic.Pointer[string]
}

// load starts the lookup, unless the process runs in a container: a
// container's machine ID usually comes baked into a shared image, so every
// container from one image would report the same machine.
func (k *machineKey) load(inContainer bool, read func() string) {
	if inContainer {
		return
	}
	go func() {
		if h := hashMachineID(read()); h != "" {
			k.hash.Store(&h)
		}
	}()
}

func (k *machineKey) stamp(props map[string]any) {
	if h := k.hash.Load(); h != nil {
		props["machine_id_hash"] = *h
	}
}
