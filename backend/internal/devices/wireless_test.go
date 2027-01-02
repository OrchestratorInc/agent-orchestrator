package devices

import (
	"context"
	"errors"
	"fmt"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

// pairingProvider is a machine where a phone scans the QR code after a few
// polls, pairs, and then connects over Wi-Fi.
type pairingProvider struct {
	*fakeProvider
	mu      sync.Mutex
	scanned func(polls int) bool
	polls   int
	pairErr error
	// lookErr, when set, is what adb mdns services fails with.
	lookErr error
	// stalls makes adb mdns services hang until it is cancelled.
	stalls bool
	// listStalls makes listing devices hang, once paired, until cancelled.
	listStalls bool
	paired     bool
	// connects, when set, puts the phone on the list once paired.
	connects bool
	name     string
	pairedAt string
	code     string
}

func (p *pairingProvider) PairingServices(ctx context.Context) (map[string]string, error) {
	if p.stalls {
		<-ctx.Done()
		return nil, ctx.Err()
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	p.polls++
	if p.lookErr != nil {
		return nil, p.lookErr
	}
	if p.name == "" || !p.scanned(p.polls) {
		return map[string]string{"someone-else": "192.168.29.9:1"}, nil
	}
	return map[string]string{p.name: "192.168.29.50:37099"}, nil
}

func (p *pairingProvider) Pair(_ context.Context, addr, code string) (string, error) {
	p.mu.Lock()
	p.pairedAt, p.code, p.paired = addr, code, true
	err, connects := p.pairErr, p.connects
	p.mu.Unlock()
	if err != nil {
		return "", err
	}
	if connects {
		p.addDevice(ports.DeviceInfo{ID: "adb-69101XEA33V537-AbCdEf._adb-tls-connect._tcp", Name: "Google Pixel 10a", Platform: ports.DevicePlatformAndroid, Booted: true, Physical: true, Wireless: true})
	}
	return "adb-69101XEA33V537-AbCdEf", nil
}

func (p *pairingProvider) List(ctx context.Context) ([]ports.DeviceInfo, error) {
	p.mu.Lock()
	stalls := p.listStalls && p.paired
	p.mu.Unlock()
	if stalls {
		<-ctx.Done()
		return nil, ctx.Err()
	}
	return p.fakeProvider.List(ctx)
}

func fastPairing(t *testing.T, scan, connect time.Duration) {
	t.Helper()
	oldScan, oldConnect, oldPoll := pairingScanWindow, pairingConnectWindow, pairingPollEvery
	pairingScanWindow, pairingConnectWindow, pairingPollEvery = scan, connect, time.Millisecond
	t.Cleanup(func() { pairingScanWindow, pairingConnectWindow, pairingPollEvery = oldScan, oldConnect, oldPoll })
}

// pairingService is a ready service on the pairing machine.
func pairingService(t *testing.T, p ports.DeviceProvider) *Service {
	t.Helper()
	svc := newAvailable(Config{
		DataDir: t.TempDir(), Provider: p, MemoryBudget: 3 * iosDeviceMemory,
		Sessions: func(context.Context, domain.SessionID) (SessionInfo, error) { return SessionInfo{}, nil },
	})
	t.Cleanup(func() { _ = svc.Shutdown() })
	if _, err := svc.Setup(context.Background()); err != nil {
		t.Fatal(err)
	}
	return svc
}

func startPairing(t *testing.T, p *pairingProvider) (*Service, WirelessPairing) {
	t.Helper()
	svc := pairingService(t, p)
	pairing, err := svc.StartWirelessPairing(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	// The QR code names the service the phone offers once it scans it.
	name, _, _ := strings.Cut(strings.TrimPrefix(pairing.QR, "WIFI:T:ADB;S:"), ";")
	p.mu.Lock()
	p.name = name
	p.mu.Unlock()
	return svc, pairing
}

func waitPairing(t *testing.T, svc *Service, id string, want PairingState) WirelessPairing {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for {
		got, ok := svc.WirelessPairingStatus(id)
		if ok && got.State == want {
			return got
		}
		if time.Now().After(deadline) {
			t.Fatalf("pairing = %+v (found %v), want %s", got, ok, want)
		}
		time.Sleep(time.Millisecond)
	}
}

// The phone scans the code, pairs with its code, connects over Wi-Fi, and is
// listed for the picker.
func TestWirelessPairingPairsAndConnectsThePhone(t *testing.T) {
	fastPairing(t, time.Minute, time.Minute)
	p := &pairingProvider{fakeProvider: phoneFleet(), scanned: func(polls int) bool { return polls > 2 }, connects: true}
	svc, pairing := startPairing(t, p)
	if pairing.State != PairingWaiting || !strings.HasPrefix(pairing.QR, "WIFI:T:ADB;S:ao-") || !strings.HasSuffix(pairing.QR, ";;") {
		t.Fatalf("pairing = %+v, want a QR code waiting for a scan", pairing)
	}
	got := waitPairing(t, svc, pairing.ID, PairingConnected)
	if got.Device == nil || !got.Device.Wireless || got.Device.Name != "Google Pixel 10a" {
		t.Fatalf("connected device = %+v, want the phone over Wi-Fi", got.Device)
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.pairedAt != "192.168.29.50:37099" || !strings.Contains(pairing.QR, ";P:"+p.code+";") {
		t.Fatalf("paired at %s with %q, want the scanning phone with the QR code's code", p.pairedAt, p.code)
	}
}

func TestWirelessPairingExpiresWithoutAScan(t *testing.T) {
	fastPairing(t, 30*time.Millisecond, time.Minute)
	p := &pairingProvider{fakeProvider: phoneFleet(), scanned: func(int) bool { return false }}
	svc, pairing := startPairing(t, p)
	waitPairing(t, svc, pairing.ID, PairingExpired)
}

func TestWirelessPairingSaysWhyPairingFailed(t *testing.T) {
	fastPairing(t, time.Minute, time.Minute)
	p := &pairingProvider{fakeProvider: phoneFleet(), scanned: func(int) bool { return true }, pairErr: errors.New("failed: wrong password or connection was dropped")}
	svc, pairing := startPairing(t, p)
	got := waitPairing(t, svc, pairing.ID, PairingFailed)
	if !strings.Contains(got.Message, "wrong password") {
		t.Fatalf("message = %q, want adb's reason", got.Message)
	}
}

func TestWirelessPairingSaysAPairedPhoneDidNotConnect(t *testing.T) {
	fastPairing(t, time.Minute, 30*time.Millisecond)
	p := &pairingProvider{fakeProvider: phoneFleet(), scanned: func(int) bool { return true }}
	svc, pairing := startPairing(t, p)
	got := waitPairing(t, svc, pairing.ID, PairingFailed)
	if !strings.Contains(got.Message, "same Wi-Fi network") {
		t.Fatalf("message = %q, want the Wi-Fi hint", got.Message)
	}
}

// Closing the dialog stops the wait; a new code ends the last one's.
func TestWirelessPairingCancelAndReplace(t *testing.T) {
	fastPairing(t, time.Minute, time.Minute)
	p := &pairingProvider{fakeProvider: phoneFleet(), scanned: func(int) bool { return false }}
	svc, first := startPairing(t, p)
	second, err := svc.StartWirelessPairing(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := svc.WirelessPairingStatus(first.ID); ok {
		t.Fatal("the replaced pairing is still served")
	}
	svc.CancelWirelessPairing(second.ID)
	if _, ok := svc.WirelessPairingStatus(second.ID); ok {
		t.Fatal("the cancelled pairing is still served")
	}
	done := make(chan struct{})
	go func() { svc.background.Wait(); close(done) }()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("pairing goroutines did not stop")
	}
}

// adb failing to look for phones again and again ends the pairing with its
// error, rather than letting the code expire as if nobody scanned it.
func TestWirelessPairingSaysWhenAdbCannotLook(t *testing.T) {
	fastPairing(t, time.Minute, time.Minute)
	p := &pairingProvider{fakeProvider: phoneFleet(), scanned: func(int) bool { return true }, lookErr: errors.New("adb: mdns is not running")}
	svc, pairing := startPairing(t, p)
	got := waitPairing(t, svc, pairing.ID, PairingFailed)
	if !strings.Contains(got.Message, "mdns is not running") {
		t.Fatalf("pairing = %+v, want it failed with adb's error", got)
	}
}

// adb stuck looking for phones still lets the code expire on time.
func TestWirelessPairingExpiresWhileAdbIsStuck(t *testing.T) {
	fastPairing(t, 30*time.Millisecond, time.Minute)
	p := &pairingProvider{fakeProvider: phoneFleet(), scanned: func(int) bool { return true }, stalls: true}
	svc, pairing := startPairing(t, p)
	waitPairing(t, svc, pairing.ID, PairingExpired)
}

// adb stuck listing devices after pairing still ends the wait on time.
func TestWirelessPairingStopsWaitingWhileAdbIsStuckListing(t *testing.T) {
	fastPairing(t, time.Minute, 30*time.Millisecond)
	p := &pairingProvider{fakeProvider: phoneFleet(), scanned: func(int) bool { return true }, listStalls: true}
	svc, pairing := startPairing(t, p)
	got := waitPairing(t, svc, pairing.ID, PairingFailed)
	if !strings.Contains(got.Message, "did not connect") {
		t.Fatalf("message = %q, want the phone did not connect", got.Message)
	}
}

// A machine without the Android tools has nothing to pair with.
func TestWirelessPairingNeedsAndroid(t *testing.T) {
	p := &pairingProvider{fakeProvider: iosFleet(), scanned: func(int) bool { return true }}
	svc := pairingService(t, p)
	if _, err := svc.StartWirelessPairing(context.Background()); apiCode(err) != "DEVICE_PAIRING_UNSUPPORTED" {
		t.Fatalf("err = %v, want DEVICE_PAIRING_UNSUPPORTED", err)
	}
}

// The Pixel of phoneFleet, connected over Wi-Fi too.
var pixelOverWiFi = ports.DeviceInfo{ID: "adb-69101XEA33V537-AbCdEf._adb-tls-connect._tcp", Name: "Google Pixel 10a", Platform: ports.DevicePlatformAndroid, Booted: true, Physical: true, Wireless: true}

func physicalIDs(devices []ports.DeviceInfo) []string {
	var ids []string
	for _, d := range devices {
		if d.Physical {
			ids = append(ids, d.ID)
		}
	}
	return ids
}

// A phone on USB and Wi-Fi at once is listed once, over USB; held over Wi-Fi,
// it is listed as held. Either way one session holds it.
func TestAPhoneOnUSBAndWiFiIsOnePhone(t *testing.T) {
	p := phoneFleet()
	p.addDevice(pixelOverWiFi)
	svc, _ := budgetService(t, p, 3*iosDeviceMemory)
	ctx := context.Background()
	if err := svc.awaitReady(ctx); err != nil {
		t.Fatal(err)
	}
	if got := physicalIDs(svc.Status(ctx).Devices); len(got) != 1 || got[0] != "69101XEA33V537" {
		t.Fatalf("listed phones %v, want the Pixel once, over USB", got)
	}
	if _, err := svc.Open(AsViewer(ctx), "s-1", OpenRequest{DeviceID: pixelOverWiFi.ID}); err != nil {
		t.Fatal(err)
	}
	if got := physicalIDs(svc.Status(ctx).Devices); len(got) != 1 || got[0] != pixelOverWiFi.ID {
		t.Fatalf("listed phones %v, want the Pixel once, as held", got)
	}
	if _, err := svc.Open(ctx, "s-2", OpenRequest{DeviceID: "69101XEA33V537"}); apiCode(err) != "DEVICE_IN_USE" {
		t.Fatalf("open over USB err = %v, want DEVICE_IN_USE", err)
	}
}

// Moving a held phone from USB to Wi-Fi closes the streams opened over USB.
func TestAPhoneGivenBackDuringAnAgentsOpenStaysGivenBack(t *testing.T) {
	p := phoneFleet()
	p.addDevice(pixelOverWiFi)
	svc, _ := budgetService(t, p, 3*iosDeviceMemory)
	ctx := context.Background()
	if _, err := svc.Open(AsViewer(ctx), "s-1", OpenRequest{DeviceID: "69101XEA33V537"}); err != nil {
		t.Fatal(err)
	}
	p.gateDevice, p.bootEntered, p.bootGate = pixelOverWiFi.ID, make(chan string, 1), make(chan struct{})
	opened := make(chan error, 1)
	go func() {
		_, err := svc.Open(ctx, "s-1", OpenRequest{DeviceID: pixelOverWiFi.ID})
		opened <- err
	}()
	<-p.bootEntered
	if err := svc.Close(AsViewer(ctx), "s-1", ports.DevicePlatformAndroid, false); err != nil {
		t.Fatal(err)
	}
	close(p.bootGate)
	if err := <-opened; apiCode(err) != "PHONE_NOT_PICKED" {
		t.Fatalf("err = %v, want PHONE_NOT_PICKED", err)
	}
	if leases := svc.Leases("s-1"); len(leases) != 0 {
		t.Fatalf("leases = %+v, want none", leases)
	}
}

func TestSwitchingAPhonesConnectionClosesItsStreams(t *testing.T) {
	p := phoneFleet()
	p.addDevice(pixelOverWiFi)
	svc, _ := budgetService(t, p, 3*iosDeviceMemory)
	ctx := context.Background()
	if _, err := svc.Open(AsViewer(ctx), "s-1", OpenRequest{DeviceID: "69101XEA33V537"}); err != nil {
		t.Fatal(err)
	}
	_, _, watch, err := svc.HubTarget(ctx, "s-1", "")
	if err != nil {
		t.Fatal(err)
	}
	lease, err := svc.Open(ctx, "s-1", OpenRequest{DeviceID: pixelOverWiFi.ID})
	if err != nil || lease.Device.ID != pixelOverWiFi.ID {
		t.Fatalf("open over Wi-Fi = %+v, %v", lease.Device, err)
	}
	select {
	case <-watch.Done():
	default:
		t.Fatal("the stream opened over USB is still open")
	}
}

// Another AVD booting under the serial the last one ran under is still
// another device: the streams opened on the last one close.
func TestSwitchingToAnAVDOnTheSameSerialClosesItsStreams(t *testing.T) {
	p := &fakeProvider{
		platforms: []ports.DevicePlatformAvailability{{Platform: ports.DevicePlatformAndroid, Available: true}},
		devices: []ports.DeviceInfo{
			{ID: "emulator-5554", Name: "A", Platform: ports.DevicePlatformAndroid, Booted: true},
			{ID: "B", Name: "B", Platform: ports.DevicePlatformAndroid},
		},
		bootID: func(ports.DeviceInfo) string { return "emulator-5554" },
	}
	svc, clock := budgetService(t, p, 3*iosDeviceMemory)
	ctx := context.Background()
	if _, err := svc.Open(ctx, "s-1", OpenRequest{DeviceID: "emulator-5554"}); err != nil {
		t.Fatal(err)
	}
	_, _, watch, err := svc.HubTarget(ctx, "s-1", "")
	if err != nil {
		t.Fatal(err)
	}
	p.removeDevice("emulator-5554")
	p.addDevice(ports.DeviceInfo{ID: "A", Name: "A", Platform: ports.DevicePlatformAndroid})
	clock.advance(liveListTTL + time.Second)
	lease, err := svc.Open(ctx, "s-1", OpenRequest{DeviceID: "B"})
	if err != nil || lease.Device.Name != "B" || lease.Device.ID != "emulator-5554" {
		t.Fatalf("open B = %+v, %v; want B on emulator-5554", lease.Device, err)
	}
	select {
	case <-watch.Done():
	default:
		t.Fatal("the stream opened on A is still open")
	}
}

// Pairing needs device support on: off, it says so rather than pair a phone
// it could not list.
func TestWirelessPairingNeedsDeviceSupportOn(t *testing.T) {
	p := &pairingProvider{fakeProvider: phoneFleet(), scanned: func(int) bool { return true }}
	svc := pairingService(t, p)
	if err := os.Remove(markerPath(svc.cfg.DataDir)); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.StartWirelessPairing(context.Background()); apiCode(err) != "DEVICES_DISABLED" {
		t.Fatalf("err = %v, want DEVICES_DISABLED", err)
	}
}

// A phone USB cannot use yet (not allowed on the phone) is listed over the
// Wi-Fi connection that works.
func TestAPhoneIsListedOverTheConnectionThatWorks(t *testing.T) {
	p := phoneFleet()
	p.setProblem("69101XEA33V537", ports.DeviceProblemUnauthorized)
	p.addDevice(pixelOverWiFi)
	svc, _ := budgetService(t, p, 3*iosDeviceMemory)
	if err := svc.awaitReady(context.Background()); err != nil {
		t.Fatal(err)
	}
	if got := physicalIDs(svc.Status(context.Background()).Devices); len(got) != 1 || got[0] != pixelOverWiFi.ID {
		t.Fatalf("listed phones %v, want the Pixel over Wi-Fi", got)
	}
}

// Held over Wi-Fi, the phone is disconnected once Wi-Fi drops, though it is
// still plugged in: its device calls go over Wi-Fi.
func TestAPhoneHeldOverWiFiIsDisconnectedWithoutIt(t *testing.T) {
	p := phoneFleet()
	p.addDevice(pixelOverWiFi)
	svc, clock := budgetService(t, p, 3*iosDeviceMemory)
	ctx := context.Background()
	if _, err := svc.Open(AsViewer(ctx), "s-1", OpenRequest{DeviceID: pixelOverWiFi.ID}); err != nil {
		t.Fatal(err)
	}
	p.removeDevice(pixelOverWiFi.ID)
	clock.advance(liveListTTL + time.Second)
	live := svc.LiveLeases(ctx, "s-1")
	if len(live) != 1 || live[0].Device.ID != pixelOverWiFi.ID || live[0].Device.Problem != ports.DeviceProblemDisconnected {
		t.Fatalf("live leases = %+v, want the Wi-Fi phone disconnected", live)
	}
}

func TestPhoneSerial(t *testing.T) {
	for id, want := range map[string]string{
		"69101XEA33V537": "69101XEA33V537",
		"adb-69101XEA33V537-AbCdEf._adb-tls-connect._tcp": "69101XEA33V537",
		"192.168.29.50:41235":                             "192.168.29.50:41235",
		"adb-._adb-tls-connect._tcp":                      "adb-._adb-tls-connect._tcp",
		"emulator-5554":                                   "emulator-5554",
	} {
		if got := phoneSerial(id); got != want {
			t.Errorf("phoneSerial(%q) = %q, want %q", id, got, want)
		}
	}
}

// witnessProvider is a pairing machine whose system sees the phone offering
// to pair (or not) whatever adb sees.
type witnessProvider struct {
	*pairingProvider
	sees  bool
	asked int
}

func (w *witnessProvider) SystemSeesPairing(_ context.Context, name string) bool {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.asked++
	return w.sees && name == w.name
}

// The phone scanned the code and offers to pair, but adb sees nothing: adb
// is blocked from the network, and pairing says how to fix that instead of
// waiting out the code.
func TestWirelessPairingSaysWhenAdbIsBlockedFromTheNetwork(t *testing.T) {
	fastPairing(t, time.Minute, time.Minute)
	w := &witnessProvider{pairingProvider: &pairingProvider{fakeProvider: phoneFleet(), scanned: func(int) bool { return false }}, sees: true}
	svc := pairingService(t, w)
	pairing, err := svc.StartWirelessPairing(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	name, _, _ := strings.Cut(strings.TrimPrefix(pairing.QR, "WIFI:T:ADB;S:"), ";")
	w.mu.Lock()
	w.name = name
	w.mu.Unlock()
	got := waitPairing(t, svc, pairing.ID, PairingFailed)
	if got.Message != localNetworkBlocked {
		t.Fatalf("message = %q, want the Local Network fix", got.Message)
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.asked < pairingBlockedAfter || w.polls < pairingBlockedAfter*pairingWitnessEvery {
		t.Fatalf("asked the system %d times over %d polls", w.asked, w.polls)
	}
}

// Nobody scanning, the system sees nothing either: the code just expires.
func TestWirelessPairingWithoutAScanIsNotABlock(t *testing.T) {
	fastPairing(t, 50*time.Millisecond, time.Minute)
	w := &witnessProvider{pairingProvider: &pairingProvider{fakeProvider: phoneFleet(), scanned: func(int) bool { return false }}}
	svc := pairingService(t, w)
	pairing, err := svc.StartWirelessPairing(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	waitPairing(t, svc, pairing.ID, PairingExpired)
}

// adb sees the phone but cannot reach it to pair: the same fix.
func TestWirelessPairingSaysWhenPairingIsBlocked(t *testing.T) {
	fastPairing(t, time.Minute, time.Minute)
	p := &pairingProvider{fakeProvider: phoneFleet(), scanned: func(int) bool { return true }, pairErr: fmt.Errorf("%w: No route to host", ports.ErrLocalNetworkBlocked)}
	svc, pairing := startPairing(t, p)
	if got := waitPairing(t, svc, pairing.ID, PairingFailed); got.Message != localNetworkBlocked {
		t.Fatalf("message = %q, want the Local Network fix", got.Message)
	}
}

// Finding Wireless debugging in Developer options takes a while the first
// time: the code lasts ten minutes.
func TestWirelessPairingCodeLastsTenMinutes(t *testing.T) {
	p := &pairingProvider{fakeProvider: phoneFleet(), scanned: func(int) bool { return false }}
	svc := pairingService(t, p)
	before := time.Now()
	pairing, err := svc.StartWirelessPairing(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { svc.CancelWirelessPairing(pairing.ID) })
	if left := pairing.ExpiresAt.Sub(before); left < 10*time.Minute || left > 10*time.Minute+time.Minute {
		t.Fatalf("code lasts %v, want ten minutes", left)
	}
}

// adb without the emulator tools still pairs a phone: pairing needs adb alone.
func TestWirelessPairingNeedsOnlyAdb(t *testing.T) {
	fleet := phoneFleet()
	fleet.platforms = []ports.DevicePlatformAvailability{{Platform: ports.DevicePlatformIOS}, {Platform: ports.DevicePlatformAndroid, Reason: "missing avdmanager", Phones: true}}
	svc := pairingService(t, &pairingProvider{fakeProvider: fleet, scanned: func(int) bool { return false }})
	pairing, err := svc.StartWirelessPairing(context.Background())
	if err != nil {
		t.Fatalf("start pairing: %v", err)
	}
	if pairing.State != PairingWaiting {
		t.Fatalf("pairing = %+v, want waiting for a scan", pairing)
	}

	fleet.platforms = []ports.DevicePlatformAvailability{{Platform: ports.DevicePlatformAndroid, Reason: "no adb"}}
	if _, err := svc.StartWirelessPairing(context.Background()); apiCode(err) != "DEVICE_PAIRING_UNSUPPORTED" {
		t.Fatalf("without adb err = %v, want DEVICE_PAIRING_UNSUPPORTED", err)
	}
}
