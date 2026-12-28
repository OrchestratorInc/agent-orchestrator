package cli

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/spf13/cobra"

	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// deviceCallTimeout outlasts the daemon's own limits for a device call (a
// new device made and then its cold boot: up to 8 minutes), so the CLI never
// gives up first and cancels one halfway.
const deviceCallTimeout = 10 * time.Minute

// The CLI mirrors the daemon's device DTOs instead of importing controllers.
type devicePlatformDTO struct {
	Platform  string `json:"platform"`
	Available bool   `json:"available"`
	Reason    string `json:"reason,omitempty"`
	Phones    bool   `json:"phones,omitempty"`
	CanCreate bool   `json:"canCreate,omitempty"`
}

type deviceSummaryDTO struct {
	ID       string `json:"id"`
	Name     string `json:"name"`
	Platform string `json:"platform"`
	Version  string `json:"version,omitempty"`
	Booted   bool   `json:"booted"`
	// Physical is a phone connected to this machine, not a simulator or
	// emulator.
	Physical bool `json:"physical,omitempty"`
	// Problem is why a connected phone cannot be used right now
	// (unauthorized, offline, disconnected).
	Problem string `json:"problem,omitempty"`
}

type deviceLeaseDTO struct {
	SessionID   string           `json:"sessionId"`
	Provider    string           `json:"provider"`
	Device      deviceSummaryDTO `json:"device"`
	Reason      string           `json:"reason"`
	AgentDevice struct {
		Command string   `json:"command"`
		Args    []string `json:"args"`
	} `json:"agentDevice"`
	OpenedAt  time.Time `json:"openedAt"`
	Suspended bool      `json:"suspended,omitempty"`
}

type deviceStatusDTO struct {
	Available bool                `json:"available"`
	Enabled   bool                `json:"enabled"`
	State     string              `json:"state"`
	Error     string              `json:"error,omitempty"`
	Platforms []devicePlatformDTO `json:"platforms"`
	Devices   []deviceSummaryDTO  `json:"devices"`
	Leases    []deviceLeaseDTO    `json:"leases"`
}

type sessionDeviceDTO struct {
	Lease     *deviceLeaseDTO     `json:"lease"`
	Leases    []deviceLeaseDTO    `json:"leases,omitempty"`
	Build     *deviceBuildDTO     `json:"build,omitempty"`
	DevServer *deviceDevServerDTO `json:"devServer,omitempty"`
}

func newDeviceCommand(ctx *commandContext) *cobra.Command {
	var jsonOutput bool
	cmd := &cobra.Command{
		Use:   "device",
		Short: "Open and drive an iOS Simulator or Android Emulator for this Orchestrator session",
		Long: "Open an iOS Simulator or Android Emulator for the current Orchestrator session. The user\n" +
			"watches and taps it in the desktop Device tab and on the Orchestrator phone app.\n\n" +
			"Build the app with the project's own tools, then install it with `ao device install`\n" +
			"(or let `expo run:ios` / `react-native run-android` install it), and drive it with the\n" +
			"agent-device command that `ao device open` prints.\n\n" +
			"A session can hold one iOS and one Android device at once: `ao device open --platform\n" +
			"android` adds an emulator beside a simulator. With both open, name the one you mean\n" +
			"with --platform on install, launch and close.",
		Args: noArgs,
	}
	var platform string
	ctx.bindJSON(cmd, &jsonOutput)
	cmd.PersistentFlags().StringVar(&platform, "platform", "", "ios or android: which of this session's devices (open: default picked from the project and this machine)")
	// withPlatform adds --platform to a request body, refusing any other value.
	withPlatform := func(body map[string]any) (map[string]any, error) {
		if platform != "" && platform != "ios" && platform != "android" {
			return nil, usageError{errors.New("--platform must be ios or android")}
		}
		if platform != "" {
			body["platform"] = platform
		}
		return body, nil
	}

	cmd.AddCommand(&cobra.Command{
		Use:   "setup",
		Short: "Turn device support on: install the pinned device tools and start the device hub",
		Args:  noArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			var status deviceStatusDTO
			if err := ctx.postJSON(cmd.Context(), "devices/setup", nil, &status); err != nil {
				return err
			}
			return writeDeviceStatus(cmd.OutOrStdout(), status, jsonOutput)
		},
	})

	cmd.AddCommand(&cobra.Command{
		Use:   "status",
		Short: "Show device support, platform availability, simulators, emulators and leases",
		Args:  noArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			var status deviceStatusDTO
			if err := ctx.getJSON(cmd.Context(), "devices", &status); err != nil {
				return err
			}
			if err := writeDeviceStatus(cmd.OutOrStdout(), status, jsonOutput); err != nil {
				return err
			}
			// Devices that could not be listed are not an empty machine.
			if status.Error != "" {
				return errors.New("device support reported an error")
			}
			return nil
		},
	})

	var deviceID, model string
	var own bool
	open := &cobra.Command{
		Use:   "open",
		Short: "Pick, boot and lease a device to this session, and print how to drive it",
		Long: "Pick, boot and lease a simulator or emulator to this session. Without flags\n" +
			"Orchestrator picks the platform from the project and this machine. Reopening returns the\n" +
			"session's existing device of that platform; opening the other platform adds a\n" +
			"second device, so the session holds one of each.\n\n" +
			"When none is free, Orchestrator makes one. --own asks for one made for this session, and\n" +
			"--model for one of that model. An agent can open a connected phone only once a\n" +
			"person picked it for the session: in the Device tab, or with --device in their own\n" +
			"terminal. Orchestrator deletes a device it made a few days after the session ends.",
		Args: noArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			body, err := withPlatform(map[string]any{})
			if err != nil {
				return err
			}
			if deviceID != "" {
				if own || model != "" {
					return usageError{errors.New("--device cannot be used with --own or --model")}
				}
				body["deviceId"] = deviceID
			}
			if own || model != "" {
				on := platform
				if on == "" && model != "" {
					on = string(ports.DeviceModelPlatform(model))
				}
				if err := ctx.requireDeviceMaking(cmd.Context(), on); err != nil {
					return err
				}
			}
			if own {
				body["own"] = true
			}
			if model != "" {
				body["model"] = model
			}
			var out sessionDeviceDTO
			if err := ctx.sessionDeviceCall(cmd.Context(), "open", body, &out); err != nil {
				return err
			}
			return writeDeviceLease(cmd.OutOrStdout(), out, jsonOutput, true)
		},
	}
	open.Flags().StringVar(&deviceID, "device", "", "simulator UDID, emulator or connected phone serial, or device name")
	open.Flags().BoolVar(&own, "own", false, "use a simulator or emulator made for this session")
	open.Flags().StringVar(&model, "model", "", "use one of this model made for this session, e.g. \"iPhone 17 Pro\" or \"Pixel 9\"")
	cmd.AddCommand(open)

	var private bool
	install := &cobra.Command{
		Use:   "install [path]",
		Short: "Install a built .app (iOS) or .apk (Android) on this session's device",
		Long: "Install a built .app (iOS) or .apk (Android) on this session's device.\n\n" +
			"Without a path, install a debug app another session of this project already built from\n" +
			"the same native code. Run it in the app's folder. Expo apps only.",
		Args: rangeArgs(0, 1),
		RunE: func(cmd *cobra.Command, args []string) error {
			path := ""
			if len(args) == 1 {
				var err error
				if path, err = filepath.Abs(args[0]); err != nil {
					return usageError{err}
				}
			} else if private {
				return usageError{errors.New("--private needs the path of a build")}
			}
			if _, err := withPlatform(map[string]any{}); err != nil {
				return err
			}
			body, unsaved, err := ctx.installBody(cmd.Context(), platform, path, private)
			if err != nil {
				return err
			}
			if body, err = withPlatform(body); err != nil {
				return err
			}
			var out sessionDeviceDTO
			if err := ctx.sessionDeviceCall(cmd.Context(), "install", body, &out); err != nil {
				return err
			}
			if jsonOutput {
				return writeJSON(cmd.OutOrStdout(), out)
			}
			_, err = fmt.Fprint(cmd.OutOrStdout(), installedMessage(out, path, unsaved, ctx.deps.Now()))
			return err
		},
	}
	install.Flags().BoolVar(&private, "private", false, "do not save this build for the project's other sessions; use it after editing a generated ios or android folder or node_modules by hand")
	cmd.AddCommand(install)

	var devServer int
	launch := &cobra.Command{
		Use:   "launch <app-id>",
		Short: "Launch an installed app by bundle id (iOS) or package name (Android)",
		Args:  exactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			request := map[string]any{"appId": args[0]}
			if cmd.Flags().Changed("dev-server") {
				if devServer < 1 || devServer > 65535 {
					return usageError{errors.New("--dev-server must be a port between 1 and 65535")}
				}
				request["devServerPort"] = devServer
			}
			body, err := withPlatform(request)
			if err != nil {
				return err
			}
			var out sessionDeviceDTO
			if err := ctx.sessionDeviceCall(cmd.Context(), "launch", body, &out); err != nil {
				return err
			}
			if devServer != 0 && out.DevServer == nil {
				return errors.New("the running Orchestrator started the app without pointing it at your dev server. Update Orchestrator and launch it again")
			}
			if jsonOutput {
				return writeJSON(cmd.OutOrStdout(), out)
			}
			message := fmt.Sprintf("Launched %s on %s\n", args[0], deviceName(out))
			if out.DevServer != nil && !out.DevServer.Answering {
				message += fmt.Sprintf("Nothing answers on port %d. Start the dev server there, then launch the app again.\n", devServer)
			}
			_, err = fmt.Fprint(cmd.OutOrStdout(), message)
			return err
		},
	}
	launch.Flags().IntVar(&devServer, "dev-server", 0, "port of this session's dev server, for a debug app; pass it on every launch")
	cmd.AddCommand(launch)

	var shutdown bool
	closeCmd := &cobra.Command{
		Use:   "close",
		Short: "Release this session's device (with --platform, its device of that platform)",
		Args:  noArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			body, err := withPlatform(map[string]any{"shutdown": shutdown})
			if err != nil {
				return err
			}
			// Say so rather than claim a release when there was nothing to release.
			var held sessionDeviceDTO
			if err := ctx.sessionDeviceGet(cmd.Context(), platform, &held); err == nil && held.Lease == nil {
				if platform != "" && !jsonOutput {
					// The session may still hold its device of the other platform.
					_, err := fmt.Fprintf(cmd.OutOrStdout(), "This session has no %s device.\n", map[string]string{"ios": "iOS", "android": "Android"}[platform])
					return err
				}
				return writeDeviceLease(cmd.OutOrStdout(), held, jsonOutput, false)
			}
			var out sessionDeviceDTO
			if err := ctx.sessionDeviceCall(cmd.Context(), "close", body, &out); err != nil {
				return err
			}
			if jsonOutput {
				return writeJSON(cmd.OutOrStdout(), out)
			}
			released := "Released this session's device"
			if held.Lease != nil {
				released = "Released " + held.Lease.Device.Name
			}
			_, err = fmt.Fprintln(cmd.OutOrStdout(), released)
			return err
		},
	}
	closeCmd.Flags().BoolVar(&shutdown, "shutdown", false, "also power the simulator or emulator off")
	cmd.AddCommand(closeCmd)

	cmd.AddCommand(newDeviceTestRequestCommand(ctx, &jsonOutput))
	return cmd
}

func deviceSessionID() (string, error) {
	id := strings.TrimSpace(os.Getenv("AO_SESSION_ID"))
	if id == "" {
		return "", usageError{errors.New("ao device must run inside an AO session (AO_SESSION_ID is not set)")}
	}
	return id, nil
}

// requireDeviceMaking refuses --own and --model unless the daemon says it can
// make a device. One from before it could ignores them, and would open any
// free device or a connected phone.
func (c *commandContext) requireDeviceMaking(ctx context.Context, platform string) error {
	if _, err := deviceSessionID(); err != nil {
		return err
	}
	var status deviceStatusDTO
	if err := c.getJSON(ctx, "devices", &status); err != nil {
		return err
	}
	var reasons []string
	for _, p := range status.Platforms {
		if platform != "" && p.Platform != platform {
			continue
		}
		if p.CanCreate {
			return nil
		}
		if p.Available {
			return errors.New("the running Orchestrator cannot make devices for a session yet. Update Orchestrator, or open one without --own and --model")
		}
		reasons = append(reasons, p.Platform+": "+p.Reason)
	}
	return errors.New("no device can be made on this machine. " + strings.Join(reasons, " "))
}

// sessionDeviceCall posts to this session's device route with its capability.
func (c *commandContext) sessionDeviceCall(ctx context.Context, action string, body, out any) error {
	sessionID, err := deviceSessionID()
	if err != nil {
		return err
	}
	headers := map[string]string{}
	if capability := strings.TrimSpace(os.Getenv("AO_BROWSER_CAPABILITY")); capability != "" {
		headers[browserCapabilityHeader] = capability
	}
	path := "/api/v1/sessions/" + url.PathEscape(sessionID) + "/device/" + action
	return c.doJSONPathWithHeadersAndTimeout(ctx, http.MethodPost, path, body, out, headers, deviceCallTimeout)
}

// sessionDeviceGet reads this session's lease of platform (its only one, or
// the most recently opened, when empty; null when it holds none).
func (c *commandContext) sessionDeviceGet(ctx context.Context, platform string, out *sessionDeviceDTO) error {
	sessionID, err := deviceSessionID()
	if err != nil {
		return err
	}
	headers := map[string]string{}
	if capability := strings.TrimSpace(os.Getenv("AO_BROWSER_CAPABILITY")); capability != "" {
		headers[browserCapabilityHeader] = capability
	}
	path := "/api/v1/sessions/" + url.PathEscape(sessionID) + "/device"
	if platform != "" {
		path += "?platform=" + url.QueryEscape(platform)
	}
	return c.doJSONPathWithHeadersAndTimeout(ctx, http.MethodGet, path, nil, out, headers, commandTimeout)
}

func deviceName(out sessionDeviceDTO) string {
	if out.Lease == nil {
		return "the device"
	}
	return out.Lease.Device.Name
}

func writeDeviceLease(w io.Writer, out sessionDeviceDTO, jsonOutput, howTo bool) error {
	if jsonOutput {
		return writeJSON(w, out)
	}
	if out.Lease == nil {
		_, err := fmt.Fprintln(w, "This session has no device.")
		return err
	}
	l := out.Lease
	version := ""
	if l.Device.Version != "" {
		version = " (" + l.Device.Version + ")"
	}
	if _, err := fmt.Fprintf(w, "Opened %s%s via %s: %s.\nThe user is watching it in the Device tab.\n", l.Device.Name, version, l.Provider, l.Reason); err != nil {
		return err
	}
	if l.Device.Physical {
		// Not a throwaway emulator: the user's own phone, with their apps and data.
		if _, err := fmt.Fprintln(w, "This is the user's own phone, connected to this machine. Install and test your app on it, but do not uninstall other apps, clear their data, or change its settings."); err != nil {
			return err
		}
	}
	// Builds must aim at this device: other sessions' devices may be running.
	aim := "--device " + l.Device.ID + " or -destination id=" + l.Device.ID
	if l.Device.Platform == "android" {
		aim = "ANDROID_SERIAL=" + l.Device.ID + " or --deviceId " + l.Device.ID
	}
	if _, err := fmt.Fprintf(w, "Device id: %s (aim builds at it: %s).\n", l.Device.ID, aim); err != nil {
		return err
	}
	if !howTo || l.AgentDevice.Command == "" {
		return nil
	}
	flags := ""
	if len(l.AgentDevice.Args) > 0 {
		flags = " " + strings.Join(l.AgentDevice.Args, " ")
	}
	_, err := fmt.Fprintf(w, "\nDrive it with agent-device. This command is already bound to this session's device; run it with a subcommand and nothing else:\n"+
		"  %[1]s open <bundle-or-package-id>%[2]s\n"+
		"  %[1]s snapshot -i%[2]s\n"+
		"  %[1]s click @e3%[2]s\n"+
		"  %[1]s screenshot /tmp/device.png%[2]s\n"+
		"Run `%[1]s help workflow` for refs, waits and recovery.\n", l.AgentDevice.Command, flags)
	return err
}

func writeDeviceStatus(w io.Writer, s deviceStatusDTO, jsonOutput bool) error {
	if jsonOutput {
		return writeJSON(w, s)
	}
	state := s.State
	if !s.Enabled {
		state = "off (run `ao device setup` to turn it on)"
	}
	if _, err := fmt.Fprintf(w, "Device support: %s\n", state); err != nil {
		return err
	}
	if s.Error != "" {
		if _, err := fmt.Fprintf(w, "Error: %s\n", s.Error); err != nil {
			return err
		}
	}
	for _, p := range s.Platforms {
		line := "available"
		switch {
		case !p.Available && p.Phones:
			line = "connected phones only (open one with --device <serial>): " + p.Reason
		case !p.Available:
			line = "unavailable: " + p.Reason
		}
		if _, err := fmt.Fprintf(w, "  %-8s %s\n", p.Platform, line); err != nil {
			return err
		}
	}
	if len(s.Devices) > 0 {
		if _, err := fmt.Fprintln(w, "Devices:"); err != nil {
			return err
		}
	}
	// A stopped emulator is listed by its AVD name while its lease still holds
	// the serial it ran under, so Android leases match by name too.
	held := map[string]deviceLeaseDTO{}
	for _, l := range s.Leases {
		held[l.Device.ID] = l
		if l.Device.Platform == "android" && l.Device.Name != "" {
			held["android:"+l.Device.Name] = l
		}
	}
	for _, d := range s.Devices {
		state := "off"
		switch {
		case d.Problem != "":
			state = d.Problem
		case d.Booted:
			state = "booted"
		}
		l, ok := held[d.ID]
		if !ok && d.Platform == "android" {
			l, ok = held["android:"+d.Name]
		}
		if ok {
			if l.Suspended {
				state = "asleep"
			}
			state += ", leased to " + l.SessionID
		}
		if _, err := fmt.Fprintf(w, "  %-8s %s %s [%s] %s\n", d.Platform, d.Name, d.Version, state, d.ID); err != nil {
			return err
		}
	}
	return nil
}
