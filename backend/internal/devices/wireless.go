package devices

import (
	"context"
	"crypto/rand"
	"strings"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

// PairingState is how far pairing a phone over Wireless debugging got.
type PairingState string

const (
	// PairingWaiting shows the QR code until the phone scans it.
	PairingWaiting PairingState = "waiting"
	// PairingPairing pairs with the phone that scanned it.
	PairingPairing PairingState = "pairing"
	// PairingConnecting waits for the paired phone to connect.
	PairingConnecting PairingState = "connecting"
	// PairingConnected is done: the phone is listed and can be opened.
	PairingConnected PairingState = "connected"
	// PairingFailed ended without a phone: Message says why.
	PairingFailed PairingState = "failed"
	// PairingExpired ended with no phone scanning the code in time.
	PairingExpired PairingState = "expired"
)

// WirelessPairing is one QR code a phone can scan from Developer options >
// Wireless debugging > Pair device with QR code.
type WirelessPairing struct {
	ID string
	// QR is the text to show as a QR code: the pairing service the phone
	// offers once it scans it, and the code to pair with.
	QR        string
	State     PairingState
	Message   string
	ExpiresAt time.Time
	// Device is the phone, once it connected.
	Device *ports.DeviceInfo
}

// The phone has this long to scan the code (finding Wireless debugging in
// Developer options takes a while the first time), and then to connect once
// paired. While adb sees no phone, every pairingWitnessEvery polls the system
// is asked whether it does; seeing it pairingBlockedAfter times means adb is
// cut off from the network. adb failing to look pairingLookFailsAfter polls in
// a row ends the pairing with its error. Variables for tests.
var (
	pairingScanWindow     = 10 * time.Minute
	pairingConnectWindow  = 30 * time.Second
	pairingPollEvery      = time.Second
	pairingWitnessEvery   = 3
	pairingBlockedAfter   = 3
	pairingLookFailsAfter = 5
)

// localNetworkBlocked is what to do when macOS keeps adb off the network: an
// adb server started from Terminal has Terminal's Local Network permission.
const localNetworkBlocked = "macOS is blocking adb from the local network, so it cannot reach the phone. In Terminal, run adb kill-server && adb start-server, then try again."

type pairingRun struct {
	pairing WirelessPairing
	name    string
	code    string
	cancel  context.CancelFunc
}

// StartWirelessPairing makes a new QR code for a phone to scan, and pairs
// with the phone that does. One at a time: a new one ends the last.
func (s *Service) StartWirelessPairing(ctx context.Context) (WirelessPairing, error) {
	// Pairing ends in listing the phone, which needs device support running.
	if err := s.awaitReady(ctx); err != nil {
		return WirelessPairing{}, err
	}
	pairer, ok := s.cfg.Provider.(ports.DeviceWirelessPairer)
	if !ok {
		return WirelessPairing{}, apierr.Conflict("DEVICE_PAIRING_UNSUPPORTED", "This machine cannot pair phones over Wi-Fi.", nil)
	}
	if !adbAvailable(s.cfg.Provider.Platforms(ctx)) {
		return WirelessPairing{}, apierr.Conflict("DEVICE_PAIRING_UNSUPPORTED", "Pairing a phone over Wi-Fi needs the Android SDK's Platform-Tools.", nil)
	}
	name, code := "ao-"+randomText(10), randomText(10)
	run := &pairingRun{
		pairing: WirelessPairing{
			ID:        randomText(16),
			QR:        "WIFI:T:ADB;S:" + name + ";P:" + code + ";;",
			State:     PairingWaiting,
			ExpiresAt: s.cfg.Now().Add(pairingScanWindow),
		},
		name: name,
		code: code,
	}
	runCtx, cancel := context.WithCancel(context.Background())
	run.cancel = cancel
	s.mu.Lock()
	if s.pairing != nil {
		s.pairing.cancel()
	}
	s.pairing = run
	// Copied before the run starts writing it.
	started := run.pairing
	s.background.Add(1)
	s.mu.Unlock()
	go s.pair(runCtx, pairer, run)
	return started, nil
}

// WirelessPairingStatus returns how the pairing with this id is going.
func (s *Service) WirelessPairingStatus(id string) (WirelessPairing, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.pairing == nil || s.pairing.pairing.ID != id {
		return WirelessPairing{}, false
	}
	return s.pairing.pairing, true
}

// CancelWirelessPairing stops waiting for a phone to scan the code (its
// dialog closed). A pairing already done stays done.
func (s *Service) CancelWirelessPairing(id string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.pairing != nil && s.pairing.pairing.ID == id {
		s.pairing.cancel()
		s.pairing = nil
	}
}

func (s *Service) pair(ctx context.Context, pairer ports.DeviceWirelessPairer, run *pairingRun) {
	defer s.background.Done()
	defer run.cancel()
	set := func(state PairingState, message string, device *ports.DeviceInfo) {
		s.mu.Lock()
		defer s.mu.Unlock()
		if ctx.Err() != nil && state != PairingConnected {
			return // cancelled: nobody is asking any more
		}
		run.pairing.State, run.pairing.Message, run.pairing.Device = state, message, device
	}
	tick := time.NewTicker(pairingPollEvery)
	defer tick.Stop()
	wait := func(deadline <-chan struct{}) bool {
		select {
		case <-ctx.Done():
			return false
		case <-deadline:
			return false
		case <-tick.C:
			return true
		}
	}

	// The scan window bounds looking too: adb stuck looking still expires the
	// code. Pairing, once a phone scanned, runs on ctx.
	scanCtx, scanDone := context.WithTimeout(ctx, pairingScanWindow)
	defer scanDone()
	witness, _ := s.cfg.Provider.(ports.DevicePairingWitness)
	var addr string
	for polls, sightings, lookFails := 1, 0, 0; addr == ""; polls++ {
		services, err := pairer.PairingServices(scanCtx)
		switch {
		case err == nil:
			addr, lookFails = services[run.name], 0
		case scanCtx.Err() == nil:
			// One failure can be adb restarting; several in a row is adb broken,
			// not a phone that never scanned.
			lookFails++
			if lookFails >= pairingLookFailsAfter {
				set(PairingFailed, "Could not look for the phone: "+err.Error(), nil)
				return
			}
		}
		if addr != "" {
			break
		}
		if witness != nil && polls%pairingWitnessEvery == 0 && witness.SystemSeesPairing(scanCtx, run.name) {
			sightings++
			if sightings >= pairingBlockedAfter {
				set(PairingFailed, localNetworkBlocked, nil)
				return
			}
		}
		if !wait(scanCtx.Done()) {
			set(PairingExpired, "", nil)
			return
		}
	}
	set(PairingPairing, "", nil)
	guid, err := pairer.Pair(ctx, addr, run.code)
	if errors.Is(err, ports.ErrLocalNetworkBlocked) {
		set(PairingFailed, localNetworkBlocked, nil)
		return
	}
	if err != nil {
		set(PairingFailed, "Pairing failed: "+err.Error(), nil)
		return
	}
	set(PairingConnecting, "", nil)
	// adb connects a paired phone by itself once it sees it on the network.
	connectCtx, connectDone := context.WithTimeout(ctx, pairingConnectWindow)
	defer connectDone()
	for {
		// Bounded by the connect window: adb stuck listing still ends it.
		if listed, err := s.cfg.Provider.List(connectCtx); err == nil {
			for _, d := range listed {
				if !d.Physical || d.Problem != "" || !strings.HasPrefix(d.ID, guid) {
					continue
				}
				s.mu.Lock()
				s.dropListLocked()
				s.mu.Unlock()
				set(PairingConnected, "", &d)
				return
			}
		}
		if !wait(connectCtx.Done()) {
			set(PairingFailed, "Paired, but the phone did not connect. Check that it is on the same Wi-Fi network as this computer.", nil)
			return
		}
	}
}

// phoneSerial is a phone's own serial in its adb serial: Wireless debugging
// names it adb-<serial>-<suffix>._adb-tls-connect._tcp, and over USB it is the
// serial itself. A phone connected by address (adb connect) keeps it.
func phoneSerial(id string) string {
	name, ok := strings.CutSuffix(id, "._adb-tls-connect._tcp")
	if !ok {
		return id
	}
	name, ok = strings.CutPrefix(name, "adb-")
	i := strings.LastIndexByte(name, '-')
	if !ok || i <= 0 {
		return id
	}
	return name[:i]
}

// onePerPhone lists a phone connected over both USB and Wi-Fi once: as the
// connection a session holds it by, else one that works, else USB.
func onePerPhone(devices []ports.DeviceInfo, leases []Lease) []ports.DeviceInfo {
	held := map[string]bool{}
	for _, l := range leases {
		if l.Device.Physical {
			held[l.Device.ID] = true
		}
	}
	better := func(a, b ports.DeviceInfo) bool {
		if held[a.ID] != held[b.ID] {
			return held[a.ID]
		}
		if (a.Problem == "") != (b.Problem == "") {
			return a.Problem == ""
		}
		return !a.Wireless && b.Wireless
	}
	out := make([]ports.DeviceInfo, 0, len(devices))
	at := map[string]int{}
	for _, d := range devices {
		if !d.Physical {
			out = append(out, d)
			continue
		}
		key := deviceKey(d)
		if i, dup := at[key]; dup {
			if better(d, out[i]) {
				out[i] = d
			}
			continue
		}
		at[key] = len(out)
		out = append(out, d)
	}
	return out
}

// adbAvailable says whether adb runs here: Android fully, or its phones only.
func adbAvailable(platforms []ports.DevicePlatformAvailability) bool {
	for _, p := range platforms {
		if p.Platform == ports.DevicePlatformAndroid {
			// Pairing needs adb alone: emulator tools are for emulators.
			return p.Available || p.Phones
		}
	}
	return false
}

// randomText is n random lowercase letters and digits.
func randomText(n int) string {
	const alphabet = "abcdefghijkmnpqrstuvwxyz23456789"
	b := make([]byte, n)
	_, _ = rand.Read(b)
	for i := range b {
		b[i] = alphabet[int(b[i])%len(alphabet)]
	}
	return string(b)
}
