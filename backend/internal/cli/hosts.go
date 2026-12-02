package cli

import (
	"fmt"
	"net/http"
	"strings"
	"sync"
	"text/tabwriter"
	"time"

	"github.com/spf13/cobra"
)

func newHostsCommand(ctx *commandContext) *cobra.Command {
	return &cobra.Command{
		Use:   "hosts",
		Short: "List your Orchestrator account's machines",
		Long: "List your Orchestrator account's machines and whether each one answers now. Run a command on one with --host NAME, for example `ao session ls --host build-box`.\n\n" +
			"Run `ao login` first. `ao remote on` adds this machine to the list.",
		Args: noArgs,
		RunE: func(cmd *cobra.Command, _ []string) error { return ctx.listAccountHosts(cmd) },
	}
}

func (c *commandContext) listAccountHosts(cmd *cobra.Command) error {
	login, err := c.refreshAccountHosts(cmd.Context())
	if err != nil {
		return err
	}
	out := cmd.OutOrStdout()
	if len(login.Hosts) == 0 {
		_, err := fmt.Fprintln(out, "No machines on your account. On a machine, run `ao remote on`.")
		return err
	}
	var local remoteHostStatus
	_ = c.doJSON(cmd.Context(), http.MethodGet, "mobile/status", nil, &local)
	client := *c.deps.HTTPClient
	client.Timeout = 2 * time.Second
	client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	online := make([]bool, len(login.Hosts))
	var wg sync.WaitGroup
	for i, host := range login.Hosts {
		if host.URL == "" {
			continue
		}
		wg.Go(func() {
			online[i] = c.checkHostIdentity(cmd.Context(), &client, host, strings.TrimRight(host.URL, "/")) == nil
		})
	}
	wg.Wait()
	writer := tabwriter.NewWriter(out, 0, 4, 2, ' ', 0)
	if _, err := fmt.Fprintln(writer, "NAME\tID\tSTATUS\tADDRESS"); err != nil {
		return err
	}
	for i, host := range login.Hosts {
		name := host.Label
		if local.HostID != "" && host.HostID == local.HostID {
			name += " (this machine)"
		}
		status := "offline"
		if online[i] {
			status = "online"
		}
		if _, err := fmt.Fprintf(writer, "%s\t%s\t%s\t%s\n", name, host.HostID, status, host.URL); err != nil {
			return err
		}
	}
	return writer.Flush()
}
