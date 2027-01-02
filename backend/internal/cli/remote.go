package cli

import (
	"errors"
	"fmt"
	"net"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/spf13/cobra"
)

// remoteHostStatus mirrors the small part of the loopback mobile status API
// needed to pair another client with a headless daemon.
type remoteHostStatus struct {
	Enabled        bool `json:"enabled"`
	LoopbackOnly   bool `json:"loopbackOnly"`
	NoPublicTunnel bool `json:"noPublicTunnel"`
	UseTailscale   bool `json:"useTailscale"`
	AccountLinked  bool `json:"accountLinked"`
	// AccountLinkRefused: AO Cloud refused the machine's address under its
	// account token, so the account's devices may not list it.
	AccountLinkRefused       bool       `json:"accountLinkRefused"`
	HostID                   string     `json:"hostId"`
	Password                 string     `json:"password"`
	RequireDeviceCredentials bool       `json:"requireDeviceCredentials"`
	ViewOnly                 bool       `json:"viewOnly"`
	PasswordLastUsedAt       *time.Time `json:"passwordLastUsedAt"`
	Tunnel                   struct {
		Supported  bool   `json:"supported"`
		Installing bool   `json:"installing"`
		Running    bool   `json:"running"`
		Fixed      bool   `json:"fixed"`
		LastError  string `json:"lastError"`
	} `json:"tunnel"`
	Endpoints []struct {
		Kind   string `json:"kind"`
		Host   string `json:"host"`
		Port   int    `json:"port"`
		Secure bool   `json:"secure"`
	} `json:"endpoints"`
}

type remoteOnOptions struct {
	lan, lanOnly, tunnelOnly, noLink, noQR bool
	label                                  string
}

type remoteStatusView struct {
	on, tunnel, linked, showPassword bool
	name                             string
}

type remoteStatusJSON struct {
	remoteHostStatus
	Name        string                 `json:"name,omitempty"`
	PairingCode *remoteHostPairingCode `json:"pairingCode,omitempty"`
}

func newRemoteCommand(ctx *commandContext) *cobra.Command {
	var showPassword bool
	root := &cobra.Command{
		Use:   "remote",
		Short: "Let your other devices reach this machine",
		Long: "Show how your other devices reach this machine.\n\n" +
			"`ao remote on` turns remote access on and adds this machine to your Orchestrator account, signing you in first when needed. `ao remote off` turns it off.",
		Args: noArgs,
		RunE: func(cmd *cobra.Command, _ []string) error { return ctx.runRemoteStatus(cmd, showPassword) },
	}
	root.Flags().BoolVar(&showPassword, "show-password", false, "Print the pairing password")
	markJSON(root)
	var opts remoteOnOptions
	on := &cobra.Command{
		Use: "on", Args: noArgs,
		Short: "Turn remote access on and add this machine to your Orchestrator account",
		RunE:  func(cmd *cobra.Command, _ []string) error { return ctx.runRemoteOn(cmd, opts) },
	}
	on.Flags().BoolVar(&opts.lan, "lan", false, "Also open this machine on the local network")
	on.Flags().BoolVar(&opts.lanOnly, "lan-only", false, "Open this machine on the local network only; needs no account")
	on.Flags().StringVar(&opts.label, "label", "", "Name your devices show for this machine (default: the name your account has for it, else the hostname)")
	on.Flags().BoolVar(&opts.noQR, "no-qr", false, "Do not print a QR code for the sign-in link")
	on.MarkFlagsMutuallyExclusive("lan", "lan-only")
	on.MarkFlagsMutuallyExclusive("lan-only", "label")
	off := &cobra.Command{
		Use: "off", Args: noArgs,
		Short: "Turn remote access off",
		RunE:  func(cmd *cobra.Command, _ []string) error { return ctx.runRemoteOff(cmd) },
	}
	root.AddCommand(ctx.testSuiteCommand(newRemoteSetupCommand(ctx), exitRefused), on, off, newRemotePairCommand(ctx), newRemoteDevicesCommand(ctx), newRemoteViewOnlyCommand(ctx))
	return root
}

func noteRenamed(cmd *cobra.Command, now string) {
	_, _ = fmt.Fprintf(cmd.ErrOrStderr(), "`%s` is now `%s`. The old name goes away in a later release.\n", cmd.CommandPath(), now)
}

func renameTree(cmd *cobra.Command) *cobra.Command {
	if run := cmd.RunE; run != nil {
		cmd.RunE = func(cmd *cobra.Command, args []string) error {
			noteRenamed(cmd, strings.Replace(cmd.CommandPath(), "remote-host", "remote", 1))
			return run(cmd, args)
		}
	}
	for _, child := range cmd.Commands() {
		renameTree(child)
	}
	return cmd
}

func newRemoteHostAliasCommand(ctx *commandContext) *cobra.Command {
	root := markJSON(&cobra.Command{Use: "remote-host", Short: "Manage this machine's remote listener", Hidden: true})
	var showPassword bool
	status := &cobra.Command{
		Use: "status", Args: noArgs,
		Short: "status this machine's authenticated remote listener",
		RunE: func(cmd *cobra.Command, _ []string) error {
			noteRenamed(cmd, "ao remote")
			return ctx.runRemoteStatus(cmd, showPassword)
		},
	}
	status.Flags().BoolVar(&showPassword, "show-password", false, "Print the pairing password")
	var tunnel, tunnelOnly bool
	enable := &cobra.Command{
		Use: "enable", Args: noArgs,
		Short: "enable this machine's authenticated remote listener",
		RunE: func(cmd *cobra.Command, _ []string) error {
			opts, now := remoteOnOptions{lanOnly: true}, "ao remote on --lan-only"
			switch {
			case tunnel:
				opts, now = remoteOnOptions{lan: true, noLink: true}, "ao remote on --lan"
			case tunnelOnly:
				opts, now = remoteOnOptions{tunnelOnly: true, noLink: true}, "ao remote on"
			}
			noteRenamed(cmd, now)
			return ctx.runRemoteOn(cmd, opts)
		},
	}
	enable.Flags().BoolVar(&tunnel, "tunnel", false, "Start Orchestrator's managed Cloudflare tunnel for access beyond the LAN")
	enable.Flags().BoolVar(&tunnelOnly, "tunnel-only", false, "Bind only to loopback and start Orchestrator's managed Cloudflare tunnel")
	enable.MarkFlagsMutuallyExclusive("tunnel", "tunnel-only")
	disable := &cobra.Command{
		Use: "disable", Args: noArgs,
		Short: "disable this machine's authenticated remote listener",
		RunE: func(cmd *cobra.Command, _ []string) error {
			noteRenamed(cmd, "ao remote off")
			return ctx.runRemoteOff(cmd)
		},
	}
	var linkOpts remoteOnOptions
	link := &cobra.Command{
		Use: "link", Args: noArgs,
		Short: "Link this machine to your Orchestrator account by signing in from another device",
		RunE: func(cmd *cobra.Command, _ []string) error {
			noteRenamed(cmd, "ao remote on")
			return ctx.runRemoteOn(cmd, linkOpts)
		},
	}
	link.Flags().StringVar(&linkOpts.label, "label", "", "Name shown on your devices (default: the name your account has for it, else the hostname)")
	link.Flags().BoolVar(&linkOpts.noQR, "no-qr", false, "Do not print a QR code for the sign-in link")
	root.AddCommand(status, enable, disable, link,
		renameTree(newRemotePairCommand(ctx)), renameTree(newRemoteDevicesCommand(ctx)),
		newRemoteHostRequireCredentialsCommand(ctx))
	return root
}

func (c *commandContext) runRemoteStatus(cmd *cobra.Command, showPassword bool) error {
	var status remoteHostStatus
	if err := c.doJSON(cmd.Context(), http.MethodGet, "mobile/status", nil, &status); err != nil {
		return remoteHostDaemonError(err)
	}
	return c.printRemoteStatus(cmd, status, remoteStatusView{showPassword: showPassword})
}

func (c *commandContext) runRemoteOn(cmd *cobra.Command, opts remoteOnOptions) error {
	ctx, out := cmd.Context(), c.humanOut(cmd)
	var status remoteHostStatus
	if opts.lanOnly {
		if err := c.doJSON(ctx, http.MethodPost, "mobile/enable-lan-only", nil, &status); err != nil {
			return remoteHostDaemonError(err)
		}
		return c.printRemoteStatus(cmd, status, remoteStatusView{on: true})
	}
	if err := c.doJSON(ctx, http.MethodGet, "mobile/status", nil, &status); err != nil {
		return remoteHostDaemonError(err)
	}
	if opts.lan && status.Enabled && status.LoopbackOnly {
		return errors.New("listener is loopback-only; run `ao remote off` before enabling LAN and tunnel access")
	}
	var account accountLink
	link := false
	if !opts.noLink {
		var err error
		account, err = c.savedAccount(ctx)
		link = err == nil
		if errors.Is(err, errNotSignedIn) || errors.Is(err, errSignInExpired) {
			err = nil
			if !status.Enabled || !status.AccountLinked || status.AccountLinkRefused || opts.label != "" {
				account, err = c.signIn(ctx, out, !opts.noQR)
				link = err == nil
			}
		}
		if err != nil {
			return err
		}
	}
	path := "mobile/enable-tunnel-only"
	switch {
	case opts.lan && (!status.Enabled || status.UseTailscale):
		if err := c.doJSON(ctx, http.MethodPost, "mobile/enable-lan-only", nil, &status); err != nil {
			return remoteHostDaemonError(err)
		}
		path = "mobile/remote-access"
	case opts.lan, status.Enabled && !status.LoopbackOnly && !opts.tunnelOnly:
		path = "mobile/remote-access"
	}
	if err := c.doJSON(ctx, http.MethodPost, path, nil, &status); err != nil {
		return remoteHostDaemonError(err)
	}
	view := remoteStatusView{on: true, tunnel: true}
	if link {
		name, err := c.linkThisMachine(ctx, out, account, opts.label)
		if err != nil {
			return err
		}
		if err := c.doJSON(ctx, http.MethodGet, "mobile/status", nil, &status); err != nil {
			return remoteHostDaemonError(err)
		}
		view.linked, view.name = true, name
	}
	return c.printRemoteStatus(cmd, status, view)
}

func (c *commandContext) runRemoteOff(cmd *cobra.Command) error {
	var status remoteHostStatus
	if err := c.doJSON(cmd.Context(), http.MethodPost, "mobile/disable", nil, &status); err != nil {
		return remoteHostDaemonError(err)
	}
	out := cmd.OutOrStdout()
	if c.json {
		return writeJSON(out, map[string]bool{"enabled": false})
	}
	if _, err := fmt.Fprintln(out, "Remote access is off."); err != nil {
		return err
	}
	if login, err := readCLILogin(); err == nil && login != nil {
		_, err := fmt.Fprintln(out, "You are still signed in. `ao logout` signs out.")
		return err
	}
	return nil
}

func (c *commandContext) printRemoteStatus(cmd *cobra.Command, status remoteHostStatus, view remoteStatusView) error {
	out := cmd.OutOrStdout()
	if c.json {
		return c.printRemoteStatusJSON(cmd, status, view)
	}
	if !status.Enabled {
		_, err := fmt.Fprintln(out, "Remote access is off.")
		return err
	}
	heading := "Remote access is on."
	if view.name != "" {
		heading = fmt.Sprintf("Remote access is on (%s).", view.name)
	}
	if _, err := fmt.Fprintf(out, "%s\nHost ID: %s\n", heading, status.HostID); err != nil {
		return err
	}
	if status.ViewOnly {
		if _, err := fmt.Fprintln(out, "View only: your devices can see this machine but not change anything. Run `ao remote view-only off` for full access."); err != nil {
			return err
		}
	}
	if status.AccountLinked && !view.linked {
		message := "Linked to an Orchestrator account: its signed-in devices list this machine."
		if status.AccountLinkRefused {
			message = "Orchestrator Cloud refuses this machine's account link, so your devices may not list it. Run `ao remote on` again."
		}
		if _, err := fmt.Fprintln(out, message); err != nil {
			return err
		}
	}
	publicAddress := false
	for _, endpoint := range status.Endpoints {
		scheme := "http"
		if endpoint.Secure {
			scheme = "https"
		}
		if endpoint.Kind == "tunnel" {
			publicAddress = true
		}
		if _, err := fmt.Fprintf(out, "Address: %s://%s\n", scheme, net.JoinHostPort(endpoint.Host, strconv.Itoa(endpoint.Port))); err != nil {
			return err
		}
	}
	if publicAddress {
		message := "Fixed address: it stays the same after restarts."
		if !status.Tunnel.Fixed {
			message = "Quick tunnel: the address changes on restart and has no uptime guarantee."
			if (!status.AccountLinked || status.AccountLinkRefused) && !view.linked {
				message += " Run `ao remote on` to add this machine to your Orchestrator account, which gives it a fixed address when the account has one free."
			}
		}
		if _, err := fmt.Fprintln(out, message); err != nil {
			return err
		}
	}
	if view.tunnel {
		if _, err := fmt.Fprintln(out, "Cloudflare terminates TLS and can see the connection password and traffic."); err != nil {
			return err
		}
	}
	if !publicAddress && (view.tunnel || status.LoopbackOnly || status.Tunnel.Running || status.Tunnel.LastError != "" || status.Tunnel.Installing) {
		message := "Tunnel: starting; run `ao remote` for the HTTPS address"
		if !status.Tunnel.Supported {
			message = "Tunnel unavailable: install cloudflared, then rerun `ao remote on`"
			// AO downloads its own cloudflared where it has a pinned
			// build; the tunnel starts by itself when it lands.
			if status.Tunnel.Installing {
				message = "Tunnel: downloading cloudflared; run `ao remote` for the HTTPS address"
			}
		} else if status.Tunnel.LastError != "" && !status.Tunnel.Running {
			message = "Tunnel unavailable: " + status.Tunnel.LastError
		}
		if _, err := fmt.Fprintln(out, message); err != nil {
			return err
		}
	}
	if status.RequireDeviceCredentials {
		_, err := fmt.Fprintln(out, "The pairing password is off. Run `ao remote pair` for a code to pair a device.")
		return err
	}
	if view.on {
		// Only a daemon without pairing codes prints the password.
		pairing, err := c.newPairingCode(cmd)
		if err != nil {
			return err
		}
		if pairing != nil {
			return printPairingCode(cmd, *pairing)
		}
	}
	if status.Password != "" && !view.on && !view.showPassword {
		if status.PasswordLastUsedAt != nil {
			if _, err := fmt.Fprintf(out, "Pairing password last used: %s\n", status.PasswordLastUsedAt.Local().Format("2006-01-02 15:04")); err != nil {
				return err
			}
		}
		_, err := fmt.Fprintln(out, "Pairing password hidden; run `ao remote --show-password` to show it, or `ao remote pair` for a one-time code.")
		return err
	}
	if status.Password != "" {
		_, err := fmt.Fprintf(out, "Password: %s\n", status.Password)
		return err
	}
	return nil
}

func (c *commandContext) newPairingCode(cmd *cobra.Command) (*remoteHostPairingCode, error) {
	var pairing remoteHostPairingCode
	err := c.doJSON(cmd.Context(), http.MethodPost, "mobile/pairing-code", nil, &pairing)
	var apiErr apiResponseError
	switch {
	case errors.As(err, &apiErr) && (apiErr.StatusCode == http.StatusNotFound || apiErr.StatusCode == http.StatusNotImplemented):
		return nil, nil
	case err != nil:
		return nil, remoteHostDaemonError(err)
	case pairing.Code == "":
		return nil, errors.New("the daemon returned an empty pairing code; run `ao remote pair`")
	}
	return &pairing, nil
}

func (c *commandContext) printRemoteStatusJSON(cmd *cobra.Command, status remoteHostStatus, view remoteStatusView) error {
	result := remoteStatusJSON{remoteHostStatus: status, Name: view.name}
	if !view.showPassword {
		result.Password = ""
	}
	if view.on && status.Enabled && !status.RequireDeviceCredentials {
		pairing, err := c.newPairingCode(cmd)
		if err != nil {
			return err
		}
		result.PairingCode = pairing
		if pairing == nil {
			result.Password = status.Password
		}
	}
	return writeJSON(cmd.OutOrStdout(), result)
}

func remoteHostDaemonError(err error) error {
	if errors.Is(err, errDaemonNotRunning) {
		return daemonUnavailableError{message: "Orchestrator daemon is not running", cause: errDaemonNotRunning, hint: "run `ao daemon` on this machine"}
	}
	return err
}
