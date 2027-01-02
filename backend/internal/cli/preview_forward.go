package cli

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"slices"
	"strconv"
	"sync"
	"syscall"
	"time"

	"github.com/spf13/cobra"

	"github.com/aoagents/agent-orchestrator/backend/internal/hostcall"
	"github.com/aoagents/agent-orchestrator/backend/internal/verify"
)

func newPreviewForwardCommand(ctx *commandContext) *cobra.Command {
	cmd := markJSON(&cobra.Command{
		Use:   "forward <session>",
		Short: "Open the app a session shows at an address on this computer",
		Long: "Print the address of the app that a session shows in its Browser panel, such as the\n" +
			"version of its pull request that `ao preview start` keeps running.\n\n" +
			"With --host the session is on another of your account's machines. The address is then\n" +
			"on this computer and works for any program here, until you stop the command. The\n" +
			"connection goes through your signed-in link to that machine: it needs no SSH and no\n" +
			"open port, and other computers cannot use it.",
		Example: `  ao preview forward shop-12 --host build-box
  ao preview forward shop-12`,
		Args: usageArgs(cobra.ExactArgs(1)),
		RunE: func(cmd *cobra.Command, args []string) error {
			runCtx, stop := signal.NotifyContext(cmd.Context(), os.Interrupt, syscall.SIGTERM)
			defer stop()
			return ctx.forwardPreview(runCtx, cmd, args[0])
		},
	})
	cmd.Flags().StringVar(&ctx.host, "host", "", "The machine the session is on, by `NAME` or ID from ao hosts")
	return cmd
}

func (c *commandContext) forwardPreview(ctx context.Context, cmd *cobra.Command, session string) error {
	if c.onCloud() {
		return usageError{errors.New("ao preview forward works for sessions on your own machines, not on Orchestrator Cloud")}
	}
	app, port, err := c.sessionApp(ctx, session)
	if err != nil {
		return err
	}
	// Asked for each connection: once the app stops, its port can be another's.
	dial := func(ctx context.Context) (net.Conn, error) {
		_, port, err := c.sessionApp(ctx, session)
		if err != nil {
			return nil, err
		}
		if c.host == "" {
			return dialLocalPort(ctx, port)
		}
		return c.dialHostLoopback(ctx, port)
	}
	// Say at once when the app does not run, not on its first use.
	first, err := dial(ctx)
	if err != nil {
		var refused *hostcall.RefusedError
		if errors.As(err, &refused) {
			return c.noApp(session, "the app of session "+session+" does not run now")
		}
		return err
	}
	_ = first.Close()
	if c.host == "" {
		return c.printResult(cmd.OutOrStdout(), map[string]string{"url": app.String()}, app.String())
	}
	address, serve, err := forwardPort(ctx, port, dial, cmd.ErrOrStderr())
	if err != nil {
		return err
	}
	app.Host = address
	if err := c.printResult(cmd.OutOrStdout(), map[string]string{"url": app.String()}, app.String()); err != nil {
		return err
	}
	_, _ = fmt.Fprintf(cmd.ErrOrStderr(), "Forwarding to session %s on %s. Press Ctrl-C to stop.\n", session, c.host)
	return serve()
}

// forwardPort opens a port of this computer for the app that dial reaches.
// serve forwards its connections until ctx ends.
func forwardPort(ctx context.Context, port int, dial func(context.Context) (net.Conn, error), problems io.Writer) (address string, serve func() error, err error) {
	// The app's own port, when it is free, keeps addresses in its pages right.
	listener, err := (&net.ListenConfig{}).Listen(ctx, "tcp", net.JoinHostPort("127.0.0.1", strconv.Itoa(port)))
	if err != nil {
		listener, err = (&net.ListenConfig{}).Listen(ctx, "tcp", "127.0.0.1:0")
	}
	if err != nil {
		return "", nil, err
	}
	context.AfterFunc(ctx, func() { _ = listener.Close() })
	return listener.Addr().String(), func() error {
		var open sync.WaitGroup
		for {
			local, err := listener.Accept()
			if errors.Is(err, net.ErrClosed) {
				open.Wait()
				return nil // ctx ended
			}
			if err != nil {
				return err
			}
			open.Go(func() {
				defer func() { _ = local.Close() }()
				remote, err := dial(ctx)
				if err != nil {
					_, _ = fmt.Fprintf(problems, "No connection to the app: %v\n", err)
					return
				}
				defer func() { _ = remote.Close() }()
				ended := make(chan struct{}, 2)
				go func() { _, _ = io.Copy(remote, local); ended <- struct{}{} }()
				go func() { _, _ = io.Copy(local, remote); ended <- struct{}{} }()
				select {
				case <-ended:
				case <-ctx.Done():
				}
			})
		}
	}, nil
}

// sessionApp is the address of the app that the session shows now, and its port.
func (c *commandContext) sessionApp(ctx context.Context, session string) (*url.URL, int, error) {
	var found struct {
		Session struct {
			PreviewURL string `json:"previewUrl"`
		} `json:"session"`
	}
	if err := c.getJSON(ctx, "sessions/"+url.PathEscape(session), &found); err != nil {
		return nil, 0, err
	}
	app, err := url.Parse(found.Session.PreviewURL)
	port := 0
	if err == nil && slices.Contains([]string{"localhost", "127.0.0.1", "::1"}, app.Hostname()) {
		port, _ = strconv.Atoi(app.Port())
	}
	if port == 0 {
		return nil, 0, c.noApp(session, "session "+session+" shows no app now")
	}
	return app, port, nil
}

func (c *commandContext) noApp(session, problem string) error {
	return hintedError{errors.New(problem), c.onHost("its agent starts it: `ao send --session " + session + " --message \"Run ao preview start\"`")}
}

func dialLocalPort(ctx context.Context, port int) (net.Conn, error) {
	dialer := net.Dialer{Timeout: 5 * time.Second}
	for _, host := range []string{"127.0.0.1", "::1"} {
		if conn, err := dialer.DialContext(ctx, "tcp", net.JoinHostPort(host, strconv.Itoa(port))); err == nil {
			return conn, nil
		}
	}
	return nil, &hostcall.RefusedError{Message: fmt.Sprintf("nothing listens on port %d", port)}
}

// dialHostLoopback connects to a port of --host.
func (c *commandContext) dialHostLoopback(ctx context.Context, port int) (conn net.Conn, err error) {
	host, err := c.dialHost(ctx, func(client *http.Client, host hostcall.Host) (err error) {
		conn, err = hostcall.DialLoopback(ctx, client, host, port)
		return err
	})
	var refused *hostcall.RefusedError
	if err != nil && host.Label != "" && !errors.As(err, &refused) {
		err = fmt.Errorf("%s: %w", host.Label, err)
	}
	return conn, err
}

// dialHost connects to --host with dial, and tries once more when the account
// now lists the machine differently.
func (c *commandContext) dialHost(ctx context.Context, dial func(*http.Client, hostcall.Host) error) (accountHost, error) {
	client := *c.deps.HTTPClient
	client.Timeout = 30 * time.Second // to connect; the connection itself has no limit
	client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	host, err := c.pinHost(ctx, false)
	if err != nil {
		return host, err
	}
	err = dial(&client, hostcall.Host(host))
	var refused *hostcall.RefusedError
	if err == nil || errors.As(err, &refused) {
		return host, err
	}
	fresh, refreshErr := c.pinHost(ctx, true)
	if refreshErr != nil || fresh == host {
		return host, err
	}
	return fresh, dial(&client, hostcall.Host(fresh))
}

// newPreviewHostCommand is the process that keeps the app of .ao/verify.json
// running for the daemon that started it.
func newPreviewHostCommand() *cobra.Command {
	return &cobra.Command{
		Use:    "preview-host <lock-dir>",
		Short:  "Internal: keep a session's app running",
		Hidden: true,
		Args:   cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			ctx, stop := signal.NotifyContext(cmd.Context(), os.Interrupt, syscall.SIGTERM, syscall.SIGHUP)
			defer stop()
			root, err := os.Getwd()
			if err != nil {
				return err
			}
			return verify.Host(ctx, root, args[0], cmd.InOrStdin(), cmd.OutOrStdout(), cmd.ErrOrStderr())
		},
	}
}
