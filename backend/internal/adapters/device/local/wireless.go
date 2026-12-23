package local

import (
	"bytes"
	"context"
	"regexp"
	"runtime"
	"strings"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

// pairTimeout bounds one adb pair: the phone answers within seconds, or the
// code was wrong and it hangs up.
const pairTimeout = 30 * time.Second

// browseFor is how long SystemSeesPairing browses: mDNSResponder answers from
// its cache at once, and a phone that just started offering within a second.
const browseFor = 1500 * time.Millisecond

// PairingServices lists the phones offering to pair over Wireless debugging
// (adb's mDNS discovery of _adb-tls-pairing._tcp), by service name.
func (p *Provider) PairingServices(ctx context.Context) (map[string]string, error) {
	out, err := p.run(ctx, adbPath(), "mdns", "services")
	if err != nil {
		return nil, err
	}
	return parsePairingServices(string(out)), nil
}

// parsePairingServices reads `adb mdns services`: one service per line, as
// name, type and address separated by whitespace.
func parsePairingServices(out string) map[string]string {
	services := map[string]string{}
	for _, line := range strings.Split(out, "\n") {
		fields := strings.Fields(line)
		if len(fields) < 3 || !strings.HasPrefix(fields[1], "_adb-tls-pairing._tcp") {
			continue
		}
		services[fields[0]] = fields[len(fields)-1]
	}
	return services
}

// pairedGUID is the phone's adb id in adb pair's answer:
// "Successfully paired to 192.168.1.5:37099 [guid=adb-69101XEA33V537-AbCdEf]".
var pairedGUID = regexp.MustCompile(`Successfully paired to \S+ \[guid=([^\]\s]+)\]`)

// Pair pairs with the phone offering to pair at addr.
func (p *Provider) Pair(ctx context.Context, addr, code string) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, pairTimeout)
	defer cancel()
	out, err := p.run(ctx, adbPath(), "pair", addr, code)
	if m := pairedGUID.FindSubmatch(out); m != nil {
		return string(m[1]), nil
	}
	// The phone is on the network (it was just discovered there), so on macOS
	// no route to it is the Local Network privacy block, not a missing route.
	if runtime.GOOS == "darwin" && bytes.Contains(out, []byte("No route to host")) {
		return "", errors.Errorf("%w: %s", ports.ErrLocalNetworkBlocked, strings.TrimSpace(string(out)))
	}
	said := strings.TrimSpace(string(out))
	switch {
	case err == nil:
		err = errors.New(said)
	case said != "":
		// adb's exit status alone says nothing: keep what it printed (a wrong
		// code, a dropped connection).
		err = errors.Errorf("%w: %s", err, said)
	}
	return "", err
}

// SystemSeesPairing looks for the pairing service with this name through
// macOS's Bonjour (dns-sd), not adb's own discovery. Elsewhere it never does.
func (p *Provider) SystemSeesPairing(ctx context.Context, name string) bool {
	if runtime.GOOS != "darwin" {
		return false
	}
	ctx, cancel := context.WithTimeout(ctx, browseFor)
	defer cancel()
	// dns-sd browses until stopped: the timeout ends it, and what it printed
	// by then is the answer.
	out, _ := p.run(ctx, "dns-sd", "-B", "_adb-tls-pairing._tcp", "local.")
	return browsed(string(out), name)
}

// browsed reads `dns-sd -B` for a service with this name still offered once
// all of it is read: timestamp, "Add" or "Rmv", flags, interface, domain,
// type, then the name. One removed again was not seen.
func browsed(out, name string) bool {
	offered := map[string]bool{}
	for _, line := range strings.Split(out, "\n") {
		fields := strings.Fields(line)
		if len(fields) <= 6 || strings.Join(fields[6:], " ") != name {
			continue
		}
		switch fields[1] {
		case "Add":
			offered[fields[3]] = true
		case "Rmv":
			delete(offered, fields[3])
		}
	}
	return len(offered) > 0
}

// wirelessSerial reports whether an adb serial is a phone connected over
// Wireless debugging: an mDNS name (adb-<serial>-<suffix>._adb-tls-connect._tcp)
// or an address (192.168.1.5:41235).
func wirelessSerial(serial string) bool {
	return strings.Contains(serial, "._adb-tls-connect.") || strings.Contains(serial, ":")
}
