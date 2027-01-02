package cli

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"

	"github.com/spf13/cobra"

	"github.com/aoagents/agent-orchestrator/backend/internal/verify"
)

// previewAPIRequest mirrors the daemon's body for
// POST /api/v1/sessions/{id}/preview. An empty Url asks the daemon to
// autodetect a static entry in the workspace. The CLI keeps its own copy so it
// need not import httpd.
type previewAPIRequest struct {
	Url string `json:"url"`
}

type previewServerStartRequest struct {
	Configuration string `json:"configuration,omitempty"`
}

const previewCapabilityHeader = "X-AO-Preview-Capability"

// These are for the Test suite preview, in which the app of a recipe can be kept running too.
const previewStartShort = "Keep this session's app running and open it in the browser panel"

const previewStartHelp = "Start this session's app, wait until it answers and open it in the browser panel. It\n" +
	"keeps running after the command ends. Run it again to show newer code.\n\n" +
	"It starts a dev server of the repository's .ao/launch.json. Without that file it starts\n" +
	"the app the way `ao verify` does, from " + verify.RecipePath + ", with a port and a Docker\n" +
	"Compose project of its own. That app stops when the session ends, and when its pull\n" +
	"requests are merged or closed. In a workspace where several repos have the file, give\n" +
	"the folder of one.\n\n" +
	"`ao preview forward` opens it from another computer."

// previewStartTimeout leaves the limit to the app's own configuration: a first
// start may build container images.
const previewStartTimeout = 30 * time.Minute

type previewServerStatusDTO struct {
	SessionID     string    `json:"sessionId"`
	State         string    `json:"state"`
	Configuration string    `json:"configuration,omitempty"`
	TargetKind    string    `json:"targetKind,omitempty"`
	URL           string    `json:"url,omitempty"`
	Port          int       `json:"port,omitempty"`
	StartedAt     time.Time `json:"startedAt,omitempty"`
	Error         string    `json:"error,omitempty"`
	Logs          []string  `json:"logs"`
}

func newPreviewCommand(ctx *commandContext) *cobra.Command {
	cmd := &cobra.Command{
		Use:   "preview [url]",
		Short: "Open a URL (or the workspace's index.html) in the desktop browser panel for the current session",
		Long: "Open a URL in the desktop browser panel for the current session.\n\n" +
			"With no argument it opens the workspace's static entry point, falling\n" +
			"back to this session's existing preview target when no entry point exists.\n" +
			"A workspace-root-relative Markdown or HTML path opens through Orchestrator's\n" +
			"isolated file preview. An absolute path in this session's artifact directory\n" +
			"opens the same way. Use `ao preview start` for a configured dev server and\n" +
			"`ao preview clear` to empty the panel.",
		Example: `  ao preview
  ao preview README.md
  ao preview http://localhost:5173
  ao preview start
  ao preview start web
  ao preview status
  ao preview stop
  ao preview clear`,
		Args: atMostOneArg,
		RunE: func(cmd *cobra.Command, args []string) error {
			var target string
			if len(args) == 1 {
				target = args[0]
			}
			if err := ctx.openPreview(cmd.Context(), target); err != nil || !ctx.json {
				return err
			}
			return writeJSON(cmd.OutOrStdout(), map[string]any{"target": target, "opened": true})
		},
	}
	markJSON(cmd)
	cmd.AddCommand(&cobra.Command{
		Use:   "clear",
		Short: "Clear the desktop browser panel for the current session",
		Args:  noArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			if err := ctx.clearPreview(cmd.Context()); err != nil || !ctx.json {
				return err
			}
			return writeJSON(cmd.OutOrStdout(), map[string]bool{"cleared": true})
		},
	})
	var startJSON bool
	startCmd := &cobra.Command{
		Use:   "start [configuration]",
		Short: "Start a session-owned dev server from .ao/launch.json and open its preview",
		Args:  atMostOneArg,
		RunE: func(cmd *cobra.Command, args []string) error {
			configuration := ""
			if len(args) == 1 {
				configuration = args[0]
			}
			status, err := ctx.startPreviewServer(cmd.Context(), configuration)
			if err != nil {
				return err
			}
			return writePreviewServerStatus(cmd.OutOrStdout(), status, startJSON)
		},
	}
	ctx.bindJSON(startCmd, &startJSON)
	cmd.AddCommand(startCmd)

	var statusJSON bool
	statusCmd := &cobra.Command{
		Use:   "status",
		Short: "Show this session's managed preview server status and recent logs",
		Args:  noArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			status, err := ctx.previewServerStatus(cmd.Context())
			if err != nil {
				return err
			}
			return writePreviewServerStatus(cmd.OutOrStdout(), status, statusJSON)
		},
	}
	ctx.bindJSON(statusCmd, &statusJSON)
	cmd.AddCommand(statusCmd)

	var stopJSON bool
	stopCmd := &cobra.Command{
		Use:   "stop",
		Short: "Stop this session's managed preview server",
		Args:  noArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			status, err := ctx.stopPreviewServer(cmd.Context())
			if err != nil {
				return err
			}
			return writePreviewServerStatus(cmd.OutOrStdout(), status, stopJSON)
		},
	}
	ctx.bindJSON(stopCmd, &stopJSON)
	cmd.AddCommand(stopCmd, ctx.testSuiteCommand(newPreviewForwardCommand(ctx), exitRefused))
	ctx.testSuiteHelp = append(ctx.testSuiteHelp,
		testSuiteHelp{of: startCmd.Parent, show: func() {
			cmd.Example += "\n  ao preview forward shop-12 --host build-box"
			startCmd.Short = previewStartShort
		}},
		testSuiteHelp{of: func() *cobra.Command { return startCmd }, show: func() { startCmd.Long = previewStartHelp }},
	)
	return cmd
}

func (c *commandContext) openPreview(ctx context.Context, target string) error {
	path, err := sessionPreviewPath()
	if err != nil {
		return err
	}
	return c.postJSON(ctx, path, previewAPIRequest{Url: target}, nil)
}

// borrowPreview shows target in the session's browser panel for a while.
// giveBack shows what was there before, unless another preview was chosen
// meanwhile. What target's port answers later is not this run's app any more.
func (c *commandContext) borrowPreview(ctx context.Context, target string) (giveBack func(), err error) {
	path, err := sessionPreviewPath()
	if err != nil {
		return nil, err
	}
	type preview struct {
		Session struct {
			URL      string `json:"previewUrl"`
			Revision int64  `json:"previewRevision"`
		} `json:"session"`
	}
	var before, mine preview
	if err := c.getJSON(ctx, strings.TrimSuffix(path, "/preview"), &before); err != nil {
		return nil, err
	}
	if err := c.postJSON(ctx, path, previewAPIRequest{Url: target}, &mine); err != nil {
		return nil, err
	}
	return func() {
		ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
		defer cancel()
		var now preview
		if c.getJSON(ctx, strings.TrimSuffix(path, "/preview"), &now) != nil || now != mine {
			return
		}
		if before.Session.URL == "" || c.openPreview(ctx, before.Session.URL) != nil {
			_ = c.clearPreview(ctx)
		}
	}, nil
}

// clearPreview empties the desktop browser panel for the current session
// (`ao preview clear`) by deleting the session's stored preview target.
func (c *commandContext) clearPreview(ctx context.Context) error {
	path, err := sessionPreviewPath()
	if err != nil {
		return err
	}
	return c.deleteJSON(ctx, path, nil)
}

func sessionPreviewPath() (string, error) {
	sessionID := strings.TrimSpace(os.Getenv("AO_SESSION_ID"))
	if sessionID == "" {
		return "", usageError{errors.New("ao preview must run inside an Orchestrator-managed session (AO_SESSION_ID is not set)")}
	}
	// PathEscape: session ids are already "-"/digit safe, but keep the URL
	// well-formed regardless.
	return "sessions/" + url.PathEscape(sessionID) + "/preview", nil
}

func previewServerPath() (string, error) {
	path, err := sessionPreviewPath()
	if err != nil {
		return "", err
	}
	return path + "/server", nil
}

func (c *commandContext) startPreviewServer(
	ctx context.Context,
	configuration string,
) (previewServerStatusDTO, error) {
	path, err := previewServerPath()
	if err != nil {
		return previewServerStatusDTO{}, err
	}
	var out previewServerStatusDTO
	headers, err := previewServerHeaders()
	if err != nil {
		return previewServerStatusDTO{}, err
	}
	err = c.doJSONPathWithHeadersAndTimeout(
		ctx,
		http.MethodPost,
		"/api/v1/"+path,
		previewServerStartRequest{Configuration: configuration},
		&out,
		headers,
		previewStartTimeout,
	)
	return out, err
}

func (c *commandContext) previewServerStatus(ctx context.Context) (previewServerStatusDTO, error) {
	path, err := previewServerPath()
	if err != nil {
		return previewServerStatusDTO{}, err
	}
	var out previewServerStatusDTO
	headers, err := previewServerHeaders()
	if err != nil {
		return previewServerStatusDTO{}, err
	}
	err = c.doJSONPathWithHeaders(ctx, http.MethodGet, "/api/v1/"+path, nil, &out, headers)
	return out, err
}

func (c *commandContext) stopPreviewServer(ctx context.Context) (previewServerStatusDTO, error) {
	path, err := previewServerPath()
	if err != nil {
		return previewServerStatusDTO{}, err
	}
	var out previewServerStatusDTO
	headers, err := previewServerHeaders()
	if err != nil {
		return previewServerStatusDTO{}, err
	}
	err = c.doJSONPathWithHeaders(ctx, http.MethodDelete, "/api/v1/"+path, nil, &out, headers)
	return out, err
}

func previewServerHeaders() (map[string]string, error) {
	capability := strings.TrimSpace(os.Getenv("AO_BROWSER_CAPABILITY"))
	if capability != "" {
		return map[string]string{browserCapabilityHeader: capability}, nil
	}
	capability = strings.TrimSpace(os.Getenv("AO_PREVIEW_CAPABILITY"))
	if capability != "" {
		return map[string]string{previewCapabilityHeader: capability}, nil
	}
	return nil, usageError{errors.New("ao preview server commands require AO_BROWSER_CAPABILITY or AO_PREVIEW_CAPABILITY")}
}

func writePreviewServerStatus(out io.Writer, status previewServerStatusDTO, jsonOutput bool) error {
	if jsonOutput {
		return writeJSON(out, status)
	}
	summary := status.State
	if status.Configuration != "" {
		summary += " " + status.Configuration
	}
	if status.URL != "" {
		summary += " " + status.URL
	}
	if _, err := fmt.Fprintln(out, summary); err != nil {
		return err
	}
	if status.Error != "" {
		if _, err := fmt.Fprintln(out, "Error:", status.Error); err != nil {
			return err
		}
	}
	for _, line := range status.Logs {
		if _, err := fmt.Fprintln(out, line); err != nil {
			return err
		}
	}
	return nil
}
