package cli

import (
	"errors"
	"fmt"
	"net"
	"net/http"
	"strconv"
	"text/tabwriter"
	"time"

	"github.com/spf13/cobra"
)

// remoteHostStatus mirrors the small part of the loopback mobile status API
// needed to pair another client with a headless daemon.
type remoteHostStatus struct {
	Enabled        bool `json:"enabled"`
	LoopbackOnly   bool `json:"loopbackOnly"`
	NoPublicTunnel bool `json:"noPublicTunnel"`
	AccountLinked  bool `json:"accountLinked"`
	// AccountLinkRefused: AO Cloud refused the machine's address under its
	// account token, so the account's devices may not list it.
	AccountLinkRefused       bool       `json:"accountLinkRefused"`
	HostID                   string     `json:"hostId"`
	Password                 string     `json:"password"`
	RequireDeviceCredentials bool       `json:"requireDeviceCredentials"`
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

func newHostsCommand(ctx *commandContext) *cobra.Command {
	root := &cobra.Command{
		Use:   "hosts",
		Short: "List your Orchestrator account's machines, and share this one with your other devices",
		Long: "List your Orchestrator account's machines. Run a command on one with --host NAME, for example `ao session ls --host build-box`.\n\n" +
			"Run `ao login` first. `ao hosts share on` lets your other devices reach this machine.",
		Args: noArgs,
		RunE: func(cmd *cobra.Command, _ []string) error { return ctx.listAccountHosts(cmd) },
	}
	var showPassword bool
	status := &cobra.Command{
		Use: "status", Args: noArgs,
		Short: "Show how your other devices reach this machine",
		RunE: func(cmd *cobra.Command, _ []string) error {
			return ctx.runRemoteHostAction(cmd, "status", false, false, showPassword)
		},
	}
	status.Flags().BoolVar(&showPassword, "show-password", false, "Print the pairing password")
	var tunnel, tunnelOnly bool
	share := &cobra.Command{
		Use:       "share on|off",
		Short:     "Let your other devices reach this machine, or stop",
		Args:      usageArgs(cobra.MatchAll(cobra.ExactArgs(1), cobra.OnlyValidArgs)),
		ValidArgs: []string{"on", "off"},
		RunE: func(cmd *cobra.Command, args []string) error {
			if args[0] == "off" {
				return ctx.runRemoteHostAction(cmd, "disable", false, false, false)
			}
			return ctx.runRemoteHostAction(cmd, "enable", tunnel, tunnelOnly, false)
		},
	}
	share.Flags().BoolVar(&tunnel, "tunnel", false, "Start Orchestrator's managed Cloudflare tunnel for access beyond the LAN")
	share.Flags().BoolVar(&tunnelOnly, "tunnel-only", false, "Bind only to loopback and start Orchestrator's managed Cloudflare tunnel")
	share.MarkFlagsMutuallyExclusive("tunnel", "tunnel-only")
	root.AddCommand(status, share, newHostsPairCommand(ctx), newHostsDevicesCommand(ctx), newHostsRequireCredentialsCommand(ctx))
	return root
}

func (c *commandContext) listAccountHosts(cmd *cobra.Command) error {
	login, err := c.refreshAccountHosts(cmd.Context())
	if err != nil {
		return err
	}
	out := cmd.OutOrStdout()
	if len(login.Hosts) == 0 {
		_, err := fmt.Fprintln(out, "No machines on your account. On a machine, run `ao hosts share on --tunnel-only`, then `ao login`.")
		return err
	}
	var local remoteHostStatus
	_ = c.doJSON(cmd.Context(), http.MethodGet, "mobile/status", nil, &local)
	writer := tabwriter.NewWriter(out, 0, 4, 2, ' ', 0)
	if _, err := fmt.Fprintln(writer, "NAME\tID\tADDRESS"); err != nil {
		return err
	}
	for _, host := range login.Hosts {
		name := host.Label
		if local.HostID != "" && host.HostID == local.HostID {
			name += " (this machine)"
		}
		if _, err := fmt.Fprintf(writer, "%s\t%s\t%s\n", name, host.HostID, host.URL); err != nil {
			return err
		}
	}
	return writer.Flush()
}

func (c *commandContext) runRemoteHostAction(cmd *cobra.Command, action string, tunnel, tunnelOnly, showPassword bool) error {
	ctx := c
	out := cmd.OutOrStdout()
	path := map[string]string{"status": "mobile/status", "enable": "mobile/enable-lan-only", "disable": "mobile/disable"}[action]
	method := http.MethodPost
	if action == "status" {
		method = http.MethodGet
	}
	var status remoteHostStatus
	if action == "enable" && tunnelOnly {
		path = "mobile/enable-tunnel-only"
	} else if action == "enable" && tunnel {
		if err := ctx.doJSON(cmd.Context(), http.MethodGet, "mobile/status", nil, &status); err != nil {
			return remoteHostDaemonError(err)
		}
		if status.Enabled && status.LoopbackOnly {
			return errors.New("listener is loopback-only; run `ao hosts share off` before enabling LAN and tunnel access")
		}
		if !status.Enabled {
			if err := ctx.doJSON(cmd.Context(), http.MethodPost, "mobile/enable-lan-only", nil, &status); err != nil {
				return remoteHostDaemonError(err)
			}
		}
		path = "mobile/remote-access"
	}
	err := ctx.doJSON(cmd.Context(), method, path, nil, &status)
	if err != nil {
		return remoteHostDaemonError(err)
	}
	if !status.Enabled {
		_, err := fmt.Fprintln(out, "Remote host disabled")
		return err
	}
	if _, err := fmt.Fprintf(out, "Remote host enabled\nHost ID: %s\n", status.HostID); err != nil {
		return err
	}
	linkNow := false
	if action == "enable" && (tunnel || tunnelOnly) && (!status.AccountLinked || status.AccountLinkRefused) {
		login, err := readCLILogin()
		linkNow = err == nil && login != nil
	}
	if status.AccountLinked {
		message := "Linked to an Orchestrator account: its signed-in devices list this machine."
		if status.AccountLinkRefused {
			message = "Orchestrator Cloud refuses this machine's account link, so your devices may not list it. Run `ao login` again."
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
			if (!status.AccountLinked || status.AccountLinkRefused) && !linkNow {
				message += " Run `ao login` to add this machine to your Orchestrator account, which gives it a fixed address when the account has one free."
			}
		}
		if _, err := fmt.Fprintln(out, message); err != nil {
			return err
		}
	}
	if (tunnel || tunnelOnly) && action == "enable" {
		if _, err := fmt.Fprintln(out, "Cloudflare terminates TLS and can see the connection password and traffic."); err != nil {
			return err
		}
	}
	if !publicAddress && ((tunnel || tunnelOnly) && action == "enable" || status.LoopbackOnly || status.Tunnel.Running || status.Tunnel.LastError != "" || status.Tunnel.Installing) {
		message := "Tunnel: starting; run `ao hosts status` for the HTTPS address"
		if !status.Tunnel.Supported {
			flag := "--tunnel"
			if status.LoopbackOnly || tunnelOnly {
				flag = "--tunnel-only"
			}
			message = "Tunnel unavailable: install cloudflared, then rerun `ao hosts share on " + flag + "`"
			// AO downloads its own cloudflared where it has a pinned
			// build; the tunnel starts by itself when it lands.
			if status.Tunnel.Installing {
				message = "Tunnel: downloading cloudflared; run `ao hosts status` for the HTTPS address"
			}
		} else if status.Tunnel.LastError != "" && !status.Tunnel.Running {
			message = "Tunnel unavailable: " + status.Tunnel.LastError
		}
		if _, err := fmt.Fprintln(out, message); err != nil {
			return err
		}
	}
	if linkNow {
		if err := ctx.linkSignedIn(cmd.Context(), out); err != nil {
			return err
		}
	}
	if status.RequireDeviceCredentials {
		_, err := fmt.Fprintln(out, "The pairing password is off. Run `ao hosts pair` for a code to pair a device.")
		return err
	}
	if action == "enable" {
		// Only a daemon without pairing codes prints the password.
		var pairing remoteHostPairingCode
		err := ctx.doJSON(cmd.Context(), http.MethodPost, "mobile/pairing-code", nil, &pairing)
		var apiErr apiResponseError
		unsupported := errors.As(err, &apiErr) && (apiErr.StatusCode == http.StatusNotFound || apiErr.StatusCode == http.StatusNotImplemented)
		switch {
		case unsupported:
		case err != nil:
			return remoteHostDaemonError(err)
		case pairing.Code == "":
			return errors.New("the daemon returned an empty pairing code; run `ao hosts pair`")
		default:
			return printPairingCode(cmd, pairing)
		}
	}
	if status.Password != "" && action == "status" && !showPassword {
		if status.PasswordLastUsedAt != nil {
			if _, err := fmt.Fprintf(out, "Pairing password last used: %s\n", status.PasswordLastUsedAt.Local().Format("2006-01-02 15:04")); err != nil {
				return err
			}
		}
		_, err := fmt.Fprintln(out, "Pairing password hidden; run `ao hosts status --show-password` to show it, or `ao hosts pair` for a one-time code.")
		return err
	}
	if status.Password != "" {
		_, err := fmt.Fprintf(out, "Password: %s\n", status.Password)
		return err
	}
	return nil
}

func remoteHostDaemonError(err error) error {
	if errors.Is(err, errDaemonNotRunning) {
		return daemonUnavailableError{message: "Orchestrator daemon is not running — run `ao daemon` on this machine", cause: errDaemonNotRunning}
	}
	return err
}
