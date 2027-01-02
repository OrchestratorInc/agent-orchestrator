package devices

import (
	"context"
	"encoding/json"
	"net"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

// A debug app keeps the address of its dev server on the device. Sessions run
// their servers on different ports, so a launch sets the address, and it is
// cleared once the device is given back: the next session's app would load
// this one's code. The record is by device and saved, as one that is off can
// only be cleared when it next runs.

const clearDevServerTimeout = 15 * time.Second

// LaunchRequest is an app to start.
type LaunchRequest struct {
	AppID string
	// DevServerPort is where the app's dev server listens on this machine;
	// zero leaves the app's own address alone.
	DevServerPort int
}

// Launched is what a launch did.
type Launched struct {
	Lease         Lease
	DevServerPort int
	// DevServerSilent is a port nothing answered on.
	DevServerSilent bool
}

type devServer struct {
	Session domain.SessionID `json:"sessionId"`
	AppID   string           `json:"appId"`
	Port    int              `json:"port"`
}

func devServersPath(dataDir string) string {
	return filepath.Join(dataDir, "devices", "dev-servers.json")
}

func loadDevServers(dataDir string) map[string][]devServer {
	servers := map[string][]devServer{}
	if raw, err := os.ReadFile(devServersPath(dataDir)); err == nil && json.Unmarshal(raw, &servers) == nil && servers != nil {
		return servers
	}
	return map[string][]devServer{}
}

func (s *Service) saveDevServersLocked() error {
	err := writeFileAtomic(devServersPath(s.cfg.DataDir), s.devServers)
	if err != nil {
		s.log.Warn("save dev server addresses", "err", err)
	}
	return err
}

// forgetDevServersLocked drops the device's records that match. Callers hold
// s.mu.
func (s *Service) forgetDevServersLocked(key string, match func(devServer) bool) {
	left := slices.DeleteFunc(slices.Clone(s.devServers[key]), match)
	if len(left) == len(s.devServers[key]) {
		return
	}
	if s.devServers[key] = left; len(left) == 0 {
		delete(s.devServers, key)
	}
	_ = s.saveDevServersLocked()
}

// launchOnDevServer points the app at the session's dev server and starts it;
// silent reports that nothing answered there. No other session can take the
// device meanwhile, so an address that lands after this one gave the device
// back is cleared again before anyone else has it.
func (s *Service) launchOnDevServer(ctx context.Context, l Lease, req LaunchRequest) (silent bool, err error) {
	setter, ok := s.cfg.Provider.(ports.DeviceDevServer)
	if !ok {
		return false, apierr.Unavailable("DEVICE_DEV_SERVER_FAILED", "This device cannot be pointed at a dev server.")
	}
	key := deviceKey(l.Device)
	server := devServer{Session: l.SessionID, AppID: req.AppID, Port: req.DevServerPort}
	if err := s.beginDevServer(l, server); err != nil {
		return false, err
	}
	defer func() {
		s.mu.Lock()
		delete(s.settingServer, key)
		s.mu.Unlock()
	}()
	err = s.moveDevServer(ctx, setter, l.Device, server)
	s.mu.Lock()
	held := s.holdsLocked(l)
	s.mu.Unlock()
	switch {
	case err != nil:
		err = apierr.Unavailable("DEVICE_DEV_SERVER_FAILED", err.Error())
	case held:
		silent = !devServerAnswers(ctx, req.DevServerPort)
		err = s.launchApp(ctx, l, req.AppID)
	}
	var unsaved error
	s.mu.Lock()
	if held = s.holdsLocked(l); !held {
		// Even a failed one may have forwarded the port.
		unsaved = s.recordDevServerLocked(key, server)
	}
	s.mu.Unlock()
	if !held {
		s.clearDevServers(ctx, l.Device, "")
		if unsaved != nil {
			s.mu.Lock()
			_ = s.saveDevServersLocked()
			s.mu.Unlock()
		}
		return false, errNoLease(l.Device.Platform)
	}
	return silent, err
}

// beginDevServer keeps the device for the launch and records the address
// before it is set: one nobody has a record of would never be cleared.
func (s *Service) beginDevServer(l Lease, server devServer) error {
	key := deviceKey(l.Device)
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.holdsLocked(l) {
		return errNoLease(l.Device.Platform)
	}
	if s.settingServer[key] != "" {
		return apierr.Conflict("DEVICE_DEV_SERVER_BUSY", "Another launch is setting a dev server on "+l.Device.Name+". Try again in a moment.", nil)
	}
	if err := s.recordDevServerLocked(key, server); err != nil {
		return apierr.Unavailable("DEVICE_DEV_SERVER_FAILED", "The dev server address could not be recorded: "+err.Error())
	}
	if s.settingServer == nil {
		s.settingServer = map[string]domain.SessionID{}
	}
	s.settingServer[key] = l.SessionID
	return nil
}

// moveDevServer clears the app's address on another port, then sets this one.
func (s *Service) moveDevServer(ctx context.Context, setter ports.DeviceDevServer, device ports.DeviceInfo, to devServer) error {
	key := deviceKey(device)
	moved := func(old devServer) bool { return old.AppID == to.AppID && old.Port != to.Port }
	s.mu.Lock()
	old := slices.IndexFunc(s.devServers[key], moved)
	var before devServer
	if old >= 0 {
		before = s.devServers[key][old]
	}
	s.mu.Unlock()
	if old >= 0 {
		if err := setter.ClearDevServer(ctx, device, before.AppID, before.Port); err != nil {
			return err
		}
		s.mu.Lock()
		s.forgetDevServersLocked(key, moved)
		s.mu.Unlock()
	}
	return setter.SetDevServer(ctx, device, to.AppID, to.Port)
}

// holdsLocked reports whether the lease is still the one its session has.
// Callers hold s.mu.
func (s *Service) holdsLocked(l Lease) bool {
	now, ok := s.leases[slotOf(l)]
	return ok && now.OpenedAt.Equal(l.OpenedAt) && deviceKey(now.Device) == deviceKey(l.Device)
}

func (s *Service) recordDevServerLocked(key string, server devServer) error {
	if !slices.Contains(s.devServers[key], server) {
		s.devServers[key] = append(s.devServers[key], server)
	}
	return s.saveDevServersLocked()
}

// clearDevServers clears the addresses sessions other than keep left on a
// running device. What fails is tried again when the device is next opened.
func (s *Service) clearDevServers(ctx context.Context, device ports.DeviceInfo, keep domain.SessionID) {
	setter, ok := s.cfg.Provider.(ports.DeviceDevServer)
	if !ok {
		return
	}
	key := deviceKey(device)
	s.mu.Lock()
	servers := slices.DeleteFunc(slices.Clone(s.devServers[key]), func(d devServer) bool { return keep != "" && d.Session == keep })
	s.mu.Unlock()
	if len(servers) == 0 {
		return
	}
	if keep == "" {
		// Given back: it may be off, and an emulator's serial another one's by now.
		listed, found := s.listedDevice(ctx, device)
		if !found || !listed.Booted {
			return
		}
		device = listed
	}
	for _, server := range servers {
		clearCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), clearDevServerTimeout)
		err := setter.ClearDevServer(clearCtx, device, server.AppID, server.Port)
		cancel()
		if err != nil {
			s.log.Warn("clear a dev server address", "device", device.ID, "app", server.AppID, "err", err)
			continue
		}
		s.mu.Lock()
		s.forgetDevServersLocked(key, func(d devServer) bool { return d == server })
		s.mu.Unlock()
	}
}

// devServerAnswers reports whether anything listens on the port of this
// machine. A variable for tests.
var devServerAnswers = func(ctx context.Context, port int) bool {
	dialer := net.Dialer{Timeout: time.Second}
	for _, host := range []string{"127.0.0.1", "::1"} {
		if conn, err := dialer.DialContext(ctx, "tcp", net.JoinHostPort(host, strconv.Itoa(port))); err == nil {
			_ = conn.Close()
			return true
		}
	}
	return false
}

// Launch starts an installed app on the session's device, pointed at its dev
// server when the request names one.
func (s *Service) Launch(ctx context.Context, id domain.SessionID, platform ports.DevicePlatform, req LaunchRequest) (Launched, error) {
	l, err := s.awake(ctx, id, platform)
	if err != nil {
		return Launched{}, err
	}
	if strings.TrimSpace(req.AppID) == "" {
		return Launched{}, apierr.Invalid("APP_ID_REQUIRED", "appId is required", nil)
	}
	if req.DevServerPort < 0 || req.DevServerPort > 65535 {
		return Launched{}, apierr.Invalid("DEV_SERVER_PORT_INVALID", "The dev server port must be between 1 and 65535.", nil)
	}
	out := Launched{Lease: l, DevServerPort: req.DevServerPort}
	if req.DevServerPort != 0 {
		out.DevServerSilent, err = s.launchOnDevServer(ctx, l, req)
	} else {
		err = s.launchApp(ctx, l, req.AppID)
	}
	if err != nil {
		return Launched{}, err
	}
	return out, nil
}

func (s *Service) launchApp(ctx context.Context, l Lease, appID string) error {
	if err := s.cfg.Provider.Launch(ctx, l.Device, appID); err != nil {
		return apierr.Unavailable("DEVICE_LAUNCH_FAILED", err.Error())
	}
	return nil
}
