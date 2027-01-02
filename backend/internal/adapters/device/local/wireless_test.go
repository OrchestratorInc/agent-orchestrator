package local

import (
	"context"
	"errors"
	"runtime"
	"slices"
	"strings"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

// adb lists every Wireless debugging service it sees; only phones offering to
// pair count, by the name their QR code gave them.
func TestPairingServicesReadsAdbMdns(t *testing.T) {
	p := New(Config{DataDir: t.TempDir()})
	var asked []string
	p.run = func(_ context.Context, _ string, args ...string) ([]byte, error) {
		asked = args
		return []byte("List of discovered mdns services\n" +
			"adb-69101XEA33V537-AbCdEf\t_adb-tls-connect._tcp\t192.168.29.50:41235\n" +
			"ao-k3m9x2p7qa\t_adb-tls-pairing._tcp\t192.168.29.50:37099\n"), nil
	}
	got, err := p.PairingServices(context.Background())
	if err != nil || len(got) != 1 || got["ao-k3m9x2p7qa"] != "192.168.29.50:37099" {
		t.Fatalf("PairingServices = %v, %v; want only the phone offering to pair", got, err)
	}
	if !slices.Equal(asked, []string{"mdns", "services"}) {
		t.Fatalf("ran adb %v", asked)
	}
}

// Pairing answers with the phone's adb id, which its serial starts with once
// it connects; a wrong code says what adb said.
func TestPairReturnsThePhonesAdbID(t *testing.T) {
	p := New(Config{DataDir: t.TempDir()})
	p.run = func(_ context.Context, _ string, args ...string) ([]byte, error) {
		if args[2] != "right" {
			return []byte("Failed: Wrong password or connection was dropped.\n"), errors.New("exit status 1")
		}
		return []byte("Successfully paired to 192.168.29.50:37099 [guid=adb-69101XEA33V537-AbCdEf]\n"), nil
	}
	guid, err := p.Pair(context.Background(), "192.168.29.50:37099", "right")
	if err != nil || guid != "adb-69101XEA33V537-AbCdEf" {
		t.Fatalf("Pair = %q, %v", guid, err)
	}
	_, err = p.Pair(context.Background(), "192.168.29.50:37099", "wrong")
	if err == nil || !strings.Contains(err.Error(), "Wrong password") || !strings.Contains(err.Error(), "exit status 1") {
		t.Fatalf("wrong code err = %v, want adb's reason and its exit status", err)
	}
}

// On macOS, no route to a phone adb just discovered is the Local Network
// block: said as such, so pairing can say how to fix it.
func TestPairSaysWhenAdbIsBlockedFromTheNetwork(t *testing.T) {
	p := New(Config{DataDir: t.TempDir()})
	p.run = func(context.Context, string, ...string) ([]byte, error) {
		return []byte("error: unable to connect to 192.168.29.50:37099: No route to host\n"), errors.New("exit status 1")
	}
	_, err := p.Pair(context.Background(), "192.168.29.50:37099", "code")
	if got, want := errors.Is(err, ports.ErrLocalNetworkBlocked), runtime.GOOS == "darwin"; got != want {
		t.Fatalf("Pair err = %v; blocked = %v, want %v", err, got, want)
	}
}

// dns-sd prints each service it finds: only an added one with exactly this
// name counts.
func TestBrowsedFindsTheNamedPairingService(t *testing.T) {
	out := "Browsing for _adb-tls-pairing._tcp.local.\n" +
		"DATE: ---Mon 07 Dec 2026---\n" +
		"21:00:47.305  ...STARTING...\n" +
		"Timestamp     A/R    Flags  if Domain               Service Type         Instance Name\n" +
		"21:00:47.306  Add        3  14 local.               _adb-tls-pairing._tcp. ao-someone\n" +
		"21:00:47.306  Rmv        2  14 local.               _adb-tls-pairing._tcp. ao-k3m9x2p7qa\n" +
		"21:00:48.101  Add        2  14 local.               _adb-tls-pairing._tcp. ao-k3m9x2p7qa-2\n"
	if browsed(out, "ao-k3m9x2p7qa") {
		t.Fatal("a removed service, or another name, counted")
	}
	if !browsed(out+"21:00:49.000  Add        2  14 local.               _adb-tls-pairing._tcp. ao-k3m9x2p7qa\n", "ao-k3m9x2p7qa") {
		t.Fatal("the added service was not found")
	}
	added := "21:00:49.000  Add        2  14 local.               _adb-tls-pairing._tcp. ao-k3m9x2p7qa\n"
	removed := "21:00:49.500  Rmv        0  14 local.               _adb-tls-pairing._tcp. ao-k3m9x2p7qa\n"
	if browsed(added+removed, "ao-k3m9x2p7qa") {
		t.Fatal("a service added and removed again counted")
	}
	if !browsed(added+strings.Replace(added, " 14 ", "  4 ", 1)+removed, "ao-k3m9x2p7qa") {
		t.Fatal("a service still offered on another interface was not found")
	}
}

// It asks dns-sd on macOS, and nothing elsewhere.
func TestSystemSeesPairingAsksDnsSd(t *testing.T) {
	p := New(Config{DataDir: t.TempDir()})
	var ran []string
	p.run = func(_ context.Context, name string, args ...string) ([]byte, error) {
		ran = append([]string{name}, args...)
		return []byte("21:00:47.306  Add        2  14 local.               _adb-tls-pairing._tcp. ao-k3m9x2p7qa\n"), errors.New("signal: killed")
	}
	got := p.SystemSeesPairing(context.Background(), "ao-k3m9x2p7qa")
	if runtime.GOOS != "darwin" {
		if got || ran != nil {
			t.Fatalf("SystemSeesPairing = %v after running %v; want false without asking", got, ran)
		}
		return
	}
	if !got || !slices.Equal(ran, []string{"dns-sd", "-B", "_adb-tls-pairing._tcp", "local."}) {
		t.Fatalf("SystemSeesPairing = %v after running %v", got, ran)
	}
}

func TestWirelessSerial(t *testing.T) {
	for serial, want := range map[string]bool{
		"69101XEA33V537": false,
		"emulator-5554":  false,
		"adb-69101XEA33V537-AbCdEf._adb-tls-connect._tcp": true,
		"192.168.29.50:41235":                             true,
	} {
		if got := wirelessSerial(serial); got != want {
			t.Errorf("wirelessSerial(%q) = %v, want %v", serial, got, want)
		}
	}
}
