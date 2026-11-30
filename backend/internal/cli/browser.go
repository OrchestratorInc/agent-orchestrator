package cli

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/spf13/cobra"

	"github.com/aoagents/agent-orchestrator/backend/internal/approval"
)

type browserStatusDTO struct {
	SessionID   string    `json:"sessionId"`
	Connected   bool      `json:"connected"`
	ConnectedAt time.Time `json:"connectedAt,omitempty"`
	Transport   string    `json:"transport"`
	Target      string    `json:"target,omitempty"`
	// Profile is the browser profile this session's browser uses; nil when the
	// desktop app could not report it.
	Profile *browserProfileDTO `json:"profile,omitempty"`
}

type browserProfileDTO struct {
	ProfileID   *string `json:"profileId"`
	ProfileName string  `json:"profileName"`
	Persistent  bool    `json:"persistent"`
}

type browserCommandRequestDTO struct {
	SessionID string         `json:"sessionId"`
	Action    string         `json:"action"`
	Args      map[string]any `json:"args,omitempty"`
}

type browserCommandResponseDTO struct {
	RequestID string         `json:"requestId"`
	SessionID string         `json:"sessionId"`
	Action    string         `json:"action"`
	Result    map[string]any `json:"result"`
}

type browserScreenshotFileResult struct {
	Path        string `json:"path"`
	Size        int64  `json:"size"`
	Width       int    `json:"width"`
	Height      int    `json:"height"`
	Annotations []any  `json:"annotations,omitempty"`
	// True when --annotate was requested but the browser returned no usable
	// annotations, so the image may carry no labels.
	AnnotationsUnavailable bool `json:"annotationsUnavailable,omitempty"`
}

const browserCapabilityHeader = "X-AO-Browser-Capability"
const maxBrowserWaitMillis = 55_000
const (
	browserUntrustedBegin = "<<<BEGIN UNTRUSTED EXTERNAL CONTENT>>>"
	browserUntrustedEnd   = "<<<END UNTRUSTED EXTERNAL CONTENT>>>"
)

func newBrowserCommand(ctx *commandContext) *cobra.Command {
	var jsonOutput bool
	cmd := &cobra.Command{
		Use:   "browser",
		Short: "Inspect and control this Orchestrator-managed session's shared desktop browser",
		Long: "Inspect and control the target-isolated browser owned by the current\n" +
			"Orchestrator-managed session.\n\n" +
			"The desktop app must be open. Commands operate the same live page the user sees,\n" +
			"including while the Browser panel is hidden.",
		Args: noArgs,
	}
	cmd.PersistentFlags().BoolVar(&jsonOutput, "json", false, "print the structured response as JSON")

	cmd.AddCommand(&cobra.Command{
		Use:   "status",
		Short: "Show whether the desktop browser runtime is connected and which profile it uses",
		Args:  noArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			status, err := ctx.browserStatus(cmd.Context())
			if err != nil {
				return err
			}
			if status.Connected {
				status.Profile = ctx.browserProfile(cmd.Context())
			}
			if jsonOutput {
				return writeJSON(cmd.OutOrStdout(), status)
			}
			state := "disconnected"
			if status.Connected {
				state = "connected"
			}
			target := ""
			if status.Target == "chrome" {
				target = ", target: your Chrome"
			}
			_, err = fmt.Fprintf(cmd.OutOrStdout(), "Browser runtime: %s (%s%s)\n", state, status.Transport, target)
			if err == nil && status.Profile != nil {
				_, err = fmt.Fprintln(cmd.OutOrStdout(), browserProfileLine(*status.Profile))
			}
			return err
		},
	})

	cmd.AddCommand(&cobra.Command{
		Use:   "open <url>",
		Short: "Open a URL in this session's browser",
		Args:  exactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			return ctx.runBrowserAction(cmd, "open", map[string]any{"url": args[0]}, jsonOutput)
		},
	})

	var interactiveOnly, snapshotDelta, snapshotFull bool
	snapshot := &cobra.Command{
		Use:   "snapshot",
		Short: "Print a compact accessibility snapshot with actionable element refs",
		Long: "Print a compact accessibility snapshot with actionable element refs.\n\n" +
			"With --delta, the first call returns the full tree and later calls return only\n" +
			"\"unchanged\" or the changes since the snapshot you last received. Use --delta --full\n" +
			"to get the full tree again.",
		Args: noArgs,
		PreRunE: func(*cobra.Command, []string) error {
			if snapshotFull && !snapshotDelta {
				return usageError{errors.New("--full requires --delta")}
			}
			return nil
		},
		RunE: func(cmd *cobra.Command, _ []string) error {
			// The browser host waits briefly for the page to settle before
			// reading it, so agents need no wait of their own first.
			args := map[string]any{"interactive": interactiveOnly, "settle": true}
			if snapshotDelta {
				args["delta"] = true
			}
			if snapshotFull {
				args["full"] = true
			}
			return ctx.runBrowserAction(cmd, "snapshot", args, jsonOutput)
		},
	}
	snapshot.Flags().BoolVar(&interactiveOnly, "interactive", false, "include only actionable elements")
	snapshot.Flags().BoolVar(&snapshotDelta, "delta", false, "return the full tree once, then only unchanged or the changes since your last snapshot")
	snapshot.Flags().BoolVar(&snapshotFull, "full", false, "with --delta, return the full tree and reset the delta baseline")
	cmd.AddCommand(snapshot)

	var actVerb, actValue, actExpectURL, actExpectText string
	var actNth int
	var actNthSet, actExpectDialog, actExpectNavigation, actExpectDOMChange bool
	var actPostconditionTimeout int
	act := &cobra.Command{
		Use:   "act <instruction>",
		Short: "Resolve an element by description and act on it, snapshotting and retrying automatically",
		Long: "Snapshots, finds the best-matching element for <instruction> against role/name/text\n" +
			"(no LLM call — deterministic matching, same as reading a snapshot yourself), and performs\n" +
			"--action on it (default click). Retries once on a stale reference. If the match is\n" +
			"ambiguous or absent, returns the candidates or snapshot instead of guessing — fall back\n" +
			"to a manual snapshot/click, retry with --nth, or refine the instruction.",
		Args: exactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			actArgs := map[string]any{"instruction": args[0], "action": actVerb}
			if cmd.Flags().Changed("value") {
				actArgs["value"] = actValue
			}
			if actNthSet {
				actArgs["nth"] = actNth
			}
			var postcondition map[string]any
			switch {
			case actExpectURL != "":
				postcondition = map[string]any{"kind": "url", "value": actExpectURL}
			case actExpectText != "":
				postcondition = map[string]any{"kind": "text", "value": actExpectText}
			case actExpectDialog:
				postcondition = map[string]any{"kind": "dialog"}
			case actExpectNavigation:
				postcondition = map[string]any{"kind": "navigation"}
			case actExpectDOMChange:
				postcondition = map[string]any{"kind": "dom-change"}
			}
			if postcondition != nil {
				postcondition["timeoutMs"] = actPostconditionTimeout
				actArgs["postcondition"] = postcondition
			}
			return ctx.runBrowserAction(cmd, "act", actArgs, jsonOutput)
		},
	}
	act.Flags().StringVar(&actVerb, "action", "click", "verb to perform on the matched element (click, dblclick, focus, hover, fill, type, check, uncheck)")
	act.Flags().StringVar(&actValue, "value", "", "text to fill/type; required when --action is fill or type")
	act.Flags().IntVar(&actNth, "nth", 0, "0-based index to disambiguate when multiple candidates match equally")
	act.Flags().StringVar(&actExpectURL, "expect-url", "", "wait for a URL containing this value after dispatch")
	act.Flags().StringVar(&actExpectText, "expect-text", "", "wait for this page text after dispatch")
	act.Flags().BoolVar(&actExpectDialog, "expect-dialog", false, "wait for a pending confirm or prompt dialog after dispatch")
	act.Flags().BoolVar(&actExpectNavigation, "expect-navigation", false, "wait for a main-frame or in-page navigation after dispatch")
	act.Flags().BoolVar(&actExpectDOMChange, "expect-dom-change", false, "wait for the accessibility snapshot to change after dispatch")
	act.Flags().IntVar(&actPostconditionTimeout, "postcondition-timeout", 10_000, "postcondition timeout in milliseconds")
	act.PreRunE = func(cmd *cobra.Command, _ []string) error {
		actNthSet = cmd.Flags().Changed("nth")
		selected := 0
		for _, active := range []bool{actExpectURL != "", actExpectText != "", actExpectDialog, actExpectNavigation, actExpectDOMChange} {
			if active {
				selected++
			}
		}
		if selected > 1 {
			return usageError{errors.New("choose at most one action postcondition")}
		}
		if actPostconditionTimeout < 1 || actPostconditionTimeout > maxBrowserWaitMillis {
			return usageError{fmt.Errorf("--postcondition-timeout must be between 1 and %d milliseconds", maxBrowserWaitMillis)}
		}
		return nil
	}
	cmd.AddCommand(act)

	var clickHuman bool
	click := &cobra.Command{
		Use:   "click <ref>",
		Short: "Click an element reference from the latest snapshot",
		Args:  exactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			clickArgs := map[string]any{"ref": args[0]}
			if clickHuman {
				clickArgs["human"] = true
			}
			return ctx.runBrowserAction(cmd, "click", clickArgs, jsonOutput)
		},
	}
	click.Flags().BoolVar(&clickHuman, "human", false, "approach the element along a curved, human-like pointer path")
	cmd.AddCommand(click)

	for _, action := range []struct {
		name  string
		short string
	}{
		{name: "dblclick", short: "Double-click an element reference from the latest snapshot"},
		{name: "focus", short: "Focus an element reference from the latest snapshot"},
		{name: "scrollintoview", short: "Scroll an element reference into view"},
	} {
		cmd.AddCommand(&cobra.Command{
			Use:   action.name + " <ref>",
			Short: action.short,
			Args:  exactArgs(1),
			RunE: func(cmd *cobra.Command, args []string) error {
				return ctx.runBrowserAction(cmd, action.name, map[string]any{"ref": args[0]}, jsonOutput)
			},
		})
	}

	var dragHuman bool
	drag := &cobra.Command{
		Use:   "drag <source-ref> <target-ref>",
		Short: "Drag one element onto another",
		Args:  exactArgs(2),
		RunE: func(cmd *cobra.Command, args []string) error {
			dragArgs := map[string]any{"ref": args[0], "targetRef": args[1]}
			if dragHuman {
				dragArgs["human"] = true
			}
			return ctx.runBrowserAction(cmd, "drag", dragArgs, jsonOutput)
		},
	}
	drag.Flags().BoolVar(&dragHuman, "human", false, "move along a curved, human-like pointer path")
	cmd.AddCommand(drag)

	cmd.AddCommand(&cobra.Command{
		Use:   "fill <ref> <text>",
		Short: "Replace the value of a form control",
		Args:  exactArgs(2),
		RunE: func(cmd *cobra.Command, args []string) error {
			return ctx.runBrowserAction(cmd, "fill", map[string]any{"ref": args[0], "text": args[1]}, jsonOutput)
		},
	})

	var secretItem, secretField string
	var secretTOTP bool
	fillSecret := &cobra.Command{
		Use:   "fill-secret <ref>",
		Short: "Type a saved credential into a field without revealing it",
		Long: "Type a saved credential's username, password, or current TOTP code into\n" +
			"the field at <ref>. Orchestrator types it into the page itself after checking\n" +
			"the page origin; you only ever see ••••. The user approves the first use per site.",
		Args: exactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			if strings.TrimSpace(secretItem) == "" {
				return usageError{errors.New("--item is required; run `ao browser login` to list matching credentials")}
			}
			field := strings.ToLower(strings.TrimSpace(secretField))
			if secretTOTP {
				if cmd.Flags().Changed("field") && field != "totp" {
					return usageError{errors.New("--totp cannot be combined with --field " + field)}
				}
				field = "totp"
			}
			if field != "username" && field != "password" && field != "totp" {
				return usageError{errors.New("--field must be username, password, or totp")}
			}
			return ctx.runBrowserAction(cmd, "fill-secret", map[string]any{
				"ref": args[0], "itemId": strings.TrimSpace(secretItem), "field": field,
			}, jsonOutput)
		},
	}
	fillSecret.Flags().StringVar(&secretItem, "item", "", "saved credential id")
	fillSecret.Flags().StringVar(&secretField, "field", "password", "username, password, or totp")
	fillSecret.Flags().BoolVar(&secretTOTP, "totp", false, "type the current TOTP code (same as --field totp)")
	cmd.AddCommand(fillSecret)

	var loginItem string
	login := &cobra.Command{
		Use:   "login [origin]",
		Short: "Sign in to the current page with a saved credential",
		Long: "Find the sign-in fields on the current page and type the saved credential\n" +
			"for its exact origin: username and password, or the TOTP code on a\n" +
			"second-factor page. Secrets never reach the agent. Submit the form yourself.\n\n" +
			"With [origin], refuse unless the page is exactly on it (a redirect to another\n" +
			"site is refused). The first use per site waits for the user's approval.",
		Args: rangeArgs(0, 1),
		RunE: func(cmd *cobra.Command, positional []string) error {
			args := map[string]any{}
			if len(positional) == 1 {
				args["origin"] = strings.TrimSpace(positional[0])
			}
			if item := strings.TrimSpace(loginItem); item != "" {
				args["itemId"] = item
			}
			return ctx.runBrowserAction(cmd, "login", args, jsonOutput)
		},
	}
	login.Flags().StringVar(&loginItem, "item", "", "saved credential id when several match")
	cmd.AddCommand(login)

	cmd.AddCommand(&cobra.Command{
		Use:   "type <ref> <text>",
		Short: "Type text at the current cursor position in a form control",
		Args:  exactArgs(2),
		RunE: func(cmd *cobra.Command, args []string) error {
			return ctx.runBrowserAction(cmd, "type", map[string]any{"ref": args[0], "text": args[1]}, jsonOutput)
		},
	})

	cmd.AddCommand(&cobra.Command{
		Use:   "press <key>",
		Short: "Press a key or modifier chord such as Enter or Control+A",
		Args:  exactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			return ctx.runBrowserAction(cmd, "press", map[string]any{"key": args[0]}, jsonOutput)
		},
	})

	cmd.AddCommand(&cobra.Command{
		Use:   "hover <ref>",
		Short: "Move the pointer over an element",
		Args:  exactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			return ctx.runBrowserAction(cmd, "hover", map[string]any{"ref": args[0]}, jsonOutput)
		},
	})

	cmd.AddCommand(&cobra.Command{
		Use:   "highlight <ref>",
		Short: "Visually highlight an element without changing page state",
		Args:  exactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			return ctx.runBrowserAction(cmd, "highlight", map[string]any{"ref": args[0]}, jsonOutput)
		},
	})

	cmd.AddCommand(&cobra.Command{
		Use:   "unhighlight",
		Short: "Remove the current element highlight",
		Args:  noArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			return ctx.runBrowserAction(cmd, "unhighlight", nil, jsonOutput)
		},
	})

	cmd.AddCommand(&cobra.Command{
		Use:   "tabs",
		Short: "List this session's browser tabs",
		Args:  noArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			return ctx.runBrowserAction(cmd, "tabs", nil, jsonOutput)
		},
	})

	tabCmd := &cobra.Command{
		Use:   "tab",
		Short: "Create, select, or close a browser tab",
		Args:  noArgs,
	}
	tabCmd.AddCommand(&cobra.Command{
		Use:   "new [url]",
		Short: "Open a new tab, optionally navigating to a URL",
		Args:  atMostOneArg,
		RunE: func(cmd *cobra.Command, args []string) error {
			actionArgs := map[string]any{}
			if len(args) == 1 {
				actionArgs["url"] = args[0]
			}
			return ctx.runBrowserAction(cmd, "tab-new", actionArgs, jsonOutput)
		},
	})
	tabCmd.AddCommand(&cobra.Command{
		Use:   "select <tab-id>",
		Short: "Make a browser tab active",
		Args:  exactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			return ctx.runBrowserAction(cmd, "tab-select", map[string]any{"tabId": args[0]}, jsonOutput)
		},
	})
	tabCmd.AddCommand(&cobra.Command{
		Use:   "close [tab-id]",
		Short: "Close a browser tab, defaulting to the active tab",
		Args:  atMostOneArg,
		RunE: func(cmd *cobra.Command, args []string) error {
			actionArgs := map[string]any{}
			if len(args) == 1 {
				actionArgs["tabId"] = args[0]
			}
			return ctx.runBrowserAction(cmd, "tab-close", actionArgs, jsonOutput)
		},
	})
	cmd.AddCommand(tabCmd)

	devtoolsCmd := &cobra.Command{
		Use:   "devtools",
		Short: "Open and control Chromium's DevTools for the active page",
		Args:  noArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			return ctx.runBrowserAction(cmd, "devtools-open", nil, jsonOutput)
		},
	}
	devtoolsOpen := &cobra.Command{
		Use:   "open",
		Short: "Open the real Chromium DevTools frontend",
		Args:  noArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			return ctx.runBrowserAction(cmd, "devtools-open", nil, jsonOutput)
		},
	}
	devtoolsCmd.AddCommand(devtoolsOpen)
	devtoolsCmd.AddCommand(&cobra.Command{
		Use:   "close",
		Short: "Close Chromium DevTools",
		Args:  noArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			return ctx.runBrowserAction(cmd, "devtools-close", nil, jsonOutput)
		},
	})
	cmd.AddCommand(devtoolsCmd)

	var scrollAmount int
	scroll := &cobra.Command{
		Use:   "scroll <up|down|left|right>",
		Short: "Scroll the page in one direction",
		Args:  exactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			return ctx.runBrowserAction(
				cmd,
				"scroll",
				map[string]any{"direction": args[0], "amount": scrollAmount},
				jsonOutput,
			)
		},
	}
	scroll.Flags().IntVar(&scrollAmount, "amount", 600, "scroll distance in CSS pixels")
	cmd.AddCommand(scroll)

	cmd.AddCommand(&cobra.Command{
		Use:   "select <ref> <value>",
		Short: "Select an option value",
		Args:  exactArgs(2),
		RunE: func(cmd *cobra.Command, args []string) error {
			return ctx.runBrowserAction(cmd, "select", map[string]any{"ref": args[0], "value": args[1]}, jsonOutput)
		},
	})

	for _, checked := range []bool{true, false} {
		action := "check"
		short := "Check a checkbox or switch"
		if !checked {
			action = "uncheck"
			short = "Uncheck a checkbox or switch"
		}
		cmd.AddCommand(&cobra.Command{
			Use:   action + " <ref>",
			Short: short,
			Args:  exactArgs(1),
			RunE: func(cmd *cobra.Command, args []string) error {
				return ctx.runBrowserAction(cmd, action, map[string]any{"ref": args[0]}, jsonOutput)
			},
		})
	}

	cmd.AddCommand(&cobra.Command{
		Use:   "get <property> [ref]",
		Short: "Read a page or element property",
		Long:  "Read url, title, or text from the page, or text, value, or checked from an element reference.",
		Args:  rangeArgs(1, 2),
		RunE: func(cmd *cobra.Command, args []string) error {
			actionArgs := map[string]any{"property": args[0]}
			if len(args) == 2 {
				actionArgs["ref"] = args[1]
			}
			return ctx.runBrowserAction(cmd, "get", actionArgs, jsonOutput)
		},
	})

	var waitText, waitTextGone, waitSelector, waitSelectorGone, waitURL string
	var waitMS, waitStableMS, timeoutMS int
	var waitLoad bool
	waitCmd := &cobra.Command{
		Use:   "wait",
		Short: "Wait for page load, DOM stability, time, text, selector, or URL state",
		Args:  noArgs,
		PreRunE: func(*cobra.Command, []string) error {
			selected := 0
			for _, active := range []bool{
				waitText != "",
				waitTextGone != "",
				waitSelector != "",
				waitSelectorGone != "",
				waitURL != "",
				waitLoad,
				waitStableMS > 0,
				waitMS > 0,
			} {
				if active {
					selected++
				}
			}
			if selected != 1 {
				return usageError{errors.New(
					"choose exactly one of --text, --text-gone, --selector, --selector-gone, --url, --load, --dom-stable, or --ms",
				)}
			}
			if timeoutMS < 1 || timeoutMS > maxBrowserWaitMillis {
				return usageError{fmt.Errorf("--timeout must be between 1 and %d milliseconds", maxBrowserWaitMillis)}
			}
			if waitMS > maxBrowserWaitMillis {
				return usageError{fmt.Errorf("--ms must not exceed %d milliseconds", maxBrowserWaitMillis)}
			}
			if waitStableMS > maxBrowserWaitMillis {
				return usageError{fmt.Errorf("--dom-stable must not exceed %d milliseconds", maxBrowserWaitMillis)}
			}
			if waitStableMS > timeoutMS {
				return usageError{errors.New("--timeout must be at least as long as --dom-stable")}
			}
			return nil
		},
		RunE: func(cmd *cobra.Command, _ []string) error {
			args := map[string]any{"timeoutMs": timeoutMS}
			switch {
			case waitText != "":
				args["text"] = waitText
			case waitTextGone != "":
				args["textGone"] = waitTextGone
			case waitSelector != "":
				args["selector"] = waitSelector
			case waitSelectorGone != "":
				args["selectorGone"] = waitSelectorGone
			case waitURL != "":
				args["url"] = waitURL
			case waitLoad:
				args["load"] = true
			case waitStableMS > 0:
				args["stableMs"] = waitStableMS
			default:
				args["ms"] = waitMS
			}
			return ctx.runBrowserAction(cmd, "wait", args, jsonOutput)
		},
	}
	waitCmd.Flags().StringVar(&waitText, "text", "", "wait until visible page text contains this value")
	waitCmd.Flags().StringVar(&waitTextGone, "text-gone", "", "wait until visible page text no longer contains this value")
	waitCmd.Flags().StringVar(&waitSelector, "selector", "", "wait until this CSS selector exists")
	waitCmd.Flags().StringVar(&waitSelectorGone, "selector-gone", "", "wait until this CSS selector no longer exists")
	waitCmd.Flags().StringVar(&waitURL, "url", "", "wait until the current URL contains this value")
	waitCmd.Flags().BoolVar(&waitLoad, "load", false, "wait until the current page finishes loading")
	waitCmd.Flags().IntVar(&waitStableMS, "dom-stable", 0, "wait until the DOM has not mutated for this many milliseconds")
	waitCmd.Flags().IntVar(&waitMS, "ms", 0, "wait for a fixed number of milliseconds")
	waitCmd.Flags().IntVar(&timeoutMS, "timeout", 10_000, "condition timeout in milliseconds")
	cmd.AddCommand(waitCmd)

	var screenshotBase64, screenshotAnnotate bool
	screenshot := &cobra.Command{
		Use:   "screenshot [path]",
		Short: "Capture the current page to a PNG file",
		Long: "Capture the current page to a PNG file. JSON output writes the file and returns compact metadata.\n" +
			"To return inline base64 image data instead, omit the path and use --base64 with --json.\n" +
			"With --annotate, interactive elements are numbered in the image and the matching\n" +
			"snapshot refs are listed alongside it.",
		Args: atMostOneArg,
		PreRunE: func(_ *cobra.Command, args []string) error {
			if screenshotBase64 && !jsonOutput {
				return usageError{errors.New("--base64 requires --json")}
			}
			if screenshotBase64 && len(args) != 0 {
				return usageError{errors.New("--base64 cannot be combined with a screenshot path")}
			}
			return nil
		},
		RunE: func(cmd *cobra.Command, args []string) error {
			var actionArgs map[string]any
			if screenshotAnnotate {
				actionArgs = map[string]any{"annotate": true}
			}
			resp, err := ctx.browserAction(cmd.Context(), "screenshot", actionArgs)
			if err != nil {
				return err
			}
			if screenshotBase64 {
				return writeJSON(cmd.OutOrStdout(), resp)
			}
			path := "ao-browser-" + ctx.deps.Now().Format("20060102-150405.000") + ".png"
			if len(args) == 1 {
				path = args[0]
			}
			return writeBrowserScreenshot(cmd, resp.Result, path, jsonOutput, screenshotAnnotate)
		},
	}
	screenshot.Flags().BoolVar(&screenshotBase64, "base64", false, "include inline base64 image data in JSON output (cannot be used with a path)")
	screenshot.Flags().BoolVar(&screenshotAnnotate, "annotate", false, "number interactive elements in the image and list their snapshot refs")
	cmd.AddCommand(screenshot)

	var networkDuration int
	networkCmd := &cobra.Command{
		Use:   "network",
		Short: "Temporarily capture sanitized network request metadata",
		Args:  noArgs,
	}
	networkStart := &cobra.Command{
		Use:   "start",
		Short: "Start bounded metadata-only capture on the active tab",
		Args:  noArgs,
		PreRunE: func(*cobra.Command, []string) error {
			if networkDuration < 1 || networkDuration > 300 {
				return usageError{errors.New("--duration must be between 1 and 300 seconds")}
			}
			return nil
		},
		RunE: func(cmd *cobra.Command, _ []string) error {
			return ctx.runBrowserAction(
				cmd,
				"network-start",
				map[string]any{"durationSeconds": networkDuration},
				jsonOutput,
			)
		},
	}
	networkStart.Flags().IntVar(&networkDuration, "duration", 60, "capture duration in seconds (maximum 300)")
	networkCmd.AddCommand(networkStart)
	for _, subcommand := range []struct {
		name  string
		short string
	}{
		{name: "status", short: "Show capture state without enabling it"},
		{name: "list", short: "List captured sanitized request metadata"},
		{name: "stop", short: "Stop capture and list the retained requests"},
		{name: "clear", short: "Clear retained requests without changing capture state"},
	} {
		networkCmd.AddCommand(&cobra.Command{
			Use:   subcommand.name,
			Short: subcommand.short,
			Args:  noArgs,
			RunE: func(cmd *cobra.Command, _ []string) error {
				return ctx.runBrowserAction(cmd, "network-"+subcommand.name, nil, jsonOutput)
			},
		})
	}
	cmd.AddCommand(networkCmd)

	cmd.AddCommand(&cobra.Command{
		Use:   "frame <ref|main>",
		Short: "Switch automation into a frame or back to the main document",
		Args:  exactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			return ctx.runBrowserAction(cmd, "frame", map[string]any{"target": args[0]}, jsonOutput)
		},
	})

	dialogCmd := &cobra.Command{Use: "dialog", Short: "Inspect or handle a page dialog", Args: noArgs}
	dialogCmd.AddCommand(&cobra.Command{
		Use:   "accept [text]",
		Short: "Accept a dialog, optionally supplying prompt text",
		Args:  atMostOneArg,
		RunE: func(cmd *cobra.Command, args []string) error {
			actionArgs := map[string]any{"operation": "accept"}
			if len(args) == 1 {
				actionArgs["text"] = args[0]
			}
			return ctx.runBrowserAction(cmd, "dialog", actionArgs, jsonOutput)
		},
	})
	for _, operation := range []string{"dismiss", "status"} {
		dialogCmd.AddCommand(&cobra.Command{
			Use:   operation,
			Short: operation + " the current page dialog",
			Args:  noArgs,
			RunE: func(cmd *cobra.Command, _ []string) error {
				return ctx.runBrowserAction(cmd, "dialog", map[string]any{"operation": operation}, jsonOutput)
			},
		})
	}
	cmd.AddCommand(dialogCmd)

	cmd.AddCommand(newBrowserTargetCommand(ctx, &jsonOutput))
	cmd.AddCommand(newBrowserChromeCommand(ctx, &jsonOutput))
	cmd.AddCommand(newBrowserBatchCommand(ctx, &jsonOutput))

	for _, action := range []string{"console", "errors"} {
		cmd.AddCommand(&cobra.Command{
			Use:   action,
			Short: "Print captured browser " + action,
			Args:  noArgs,
			RunE: func(cmd *cobra.Command, _ []string) error {
				return ctx.runBrowserAction(cmd, action, nil, jsonOutput)
			},
		})
	}
	return cmd
}

func exactArgs(n int) cobra.PositionalArgs {
	return func(cmd *cobra.Command, args []string) error {
		if err := cobra.ExactArgs(n)(cmd, args); err != nil {
			return usageError{err}
		}
		return nil
	}
}

func rangeArgs(minimum, maximum int) cobra.PositionalArgs {
	return func(cmd *cobra.Command, args []string) error {
		if err := cobra.RangeArgs(minimum, maximum)(cmd, args); err != nil {
			return usageError{err}
		}
		return nil
	}
}

func currentBrowserIdentity() (string, string, error) {
	sessionID := strings.TrimSpace(os.Getenv("AO_SESSION_ID"))
	if sessionID == "" {
		return "", "", usageError{errors.New("ao browser must run inside an Orchestrator-managed session (AO_SESSION_ID is not set)")}
	}
	capability := strings.TrimSpace(os.Getenv("AO_BROWSER_CAPABILITY"))
	if capability == "" {
		return "", "", usageError{errors.New("ao browser requires the owning session capability (AO_BROWSER_CAPABILITY is not set)")}
	}
	return sessionID, capability, nil
}

func (c *commandContext) browserStatus(ctx context.Context) (browserStatusDTO, error) {
	sessionID, capability, err := currentBrowserIdentity()
	if err != nil {
		return browserStatusDTO{}, err
	}
	var out browserStatusDTO
	err = c.doJSONPathWithHeaders(
		ctx,
		http.MethodGet,
		"/api/v1/browser/status?sessionId="+url.QueryEscape(sessionID),
		nil,
		&out,
		map[string]string{browserCapabilityHeader: capability},
	)
	return out, err
}

// browserProfile asks the browser which profile it uses. Older desktop apps do
// not answer, so a failure leaves the profile unreported instead of failing status.
func (c *commandContext) browserProfile(ctx context.Context) *browserProfileDTO {
	resp, err := c.browserAction(ctx, "profile", nil)
	if err != nil {
		return nil
	}
	name, _ := resp.Result["profileName"].(string)
	if name == "" {
		return nil
	}
	persistent, _ := resp.Result["persistent"].(bool)
	profile := &browserProfileDTO{ProfileName: name, Persistent: persistent}
	if id, ok := resp.Result["profileId"].(string); ok && id != "" {
		profile.ProfileID = &id
	}
	return profile
}

func browserProfileLine(profile browserProfileDTO) string {
	if profile.Persistent {
		return "Browser profile: " + profile.ProfileName + " (persistent: sign-ins carry over to other sessions)"
	}
	return "Browser profile: " + profile.ProfileName + " (not persistent: signed out, cleared when this session ends)"
}

func (c *commandContext) browserAction(ctx context.Context, action string, args map[string]any) (browserCommandResponseDTO, error) {
	sessionID, capability, err := currentBrowserIdentity()
	if err != nil {
		return browserCommandResponseDTO{}, err
	}
	var out browserCommandResponseDTO
	err = c.doJSONPathWithHeadersAndTimeout(
		ctx,
		http.MethodPost,
		"/api/v1/browser/commands",
		browserCommandRequestDTO{SessionID: sessionID, Action: action, Args: args},
		&out,
		map[string]string{browserCapabilityHeader: capability},
		browserCommandTimeout,
	)
	return out, err
}

// browserCommandTimeout outlasts the daemon's budget for a browser command,
// which includes waiting for the user to approve a risky action, so a slow
// decision reaches the agent as a clean deny, never as a CLI timeout.
const browserCommandTimeout = approval.BrowserCommandBudget + 10*time.Second

// approvalHintDelay is how long a possibly-gated command runs before the CLI
// says it may be waiting for the user.
var approvalHintDelay = 3 * time.Second

// mayWaitForApproval reports actions the daemon can hold for the user's
// approval, by the same rule its preflight uses.
func mayWaitForApproval(action string, args map[string]any) bool {
	return approval.MayNeedApproval(action, args)
}

// withApprovalHint runs a command that may wait for the user's approval and,
// if it is still running after approvalHintDelay, says why on stderr. The
// hint never writes after the command's own output.
func withApprovalHint(stderr io.Writer, run func() error) error {
	done, finished := make(chan struct{}), make(chan struct{})
	go func() {
		defer close(finished)
		select {
		case <-time.After(approvalHintDelay):
			_, _ = fmt.Fprintln(stderr, "ao browser: still waiting. If this action pays, sends, posts, or deletes, it is waiting for the user's approval in Orchestrator (up to "+approval.BrowserWaitTimeout.String()+"; no answer means deny).")
		case <-done:
		}
	}()
	err := run()
	close(done)
	<-finished
	return err
}

// browserChangeReportingActions are page actions whose result can report what
// they changed on the page. The CLI asks for that report on every one, so an
// agent sees an action's effect without another snapshot.
var browserChangeReportingActions = map[string]bool{
	"click": true, "dblclick": true, "check": true, "uncheck": true, "fill": true,
	"type": true, "select": true, "press": true, "drag": true, "act": true,
}

func (c *commandContext) runBrowserAction(cmd *cobra.Command, action string, args map[string]any, jsonOutput bool) error {
	if browserChangeReportingActions[action] {
		withReport := make(map[string]any, len(args)+1)
		for key, value := range args {
			withReport[key] = value
		}
		withReport["reportChanges"] = true
		args = withReport
	}
	var resp browserCommandResponseDTO
	call := func() (err error) {
		resp, err = c.browserAction(cmd.Context(), action, args)
		return err
	}
	var err error
	if mayWaitForApproval(action, args) {
		err = withApprovalHint(cmd.ErrOrStderr(), call)
	} else {
		err = call()
	}
	if err != nil {
		return err
	}
	if c.browserResultObserver != nil {
		c.browserResultObserver(action, resp.Result)
	}
	if jsonOutput {
		return writeJSON(cmd.OutOrStdout(), resp)
	}
	return writeBrowserResult(cmd, action, resp.Result)
}

func writeBrowserResult(cmd *cobra.Command, action string, result map[string]any) error {
	if action == "fill-secret" || action == "login" {
		return writeBrowserCredentialResult(cmd, action, result)
	}
	if action == "act" {
		return writeBrowserActResult(cmd, result)
	}
	if action == "snapshot" {
		if err := writeBrowserSettleNote(cmd.OutOrStdout(), result); err != nil {
			return err
		}
		if kind, ok := result["kind"].(string); ok {
			return writeBrowserSnapshotDelta(cmd, kind, result)
		}
		if text, ok := result["text"].(string); ok {
			_, err := fmt.Fprintln(cmd.OutOrStdout(), browserUntrustedText(text))
			return err
		}
	}
	if action == "console" || action == "errors" {
		messages, _ := result["messages"].([]any)
		if len(messages) == 0 {
			_, err := fmt.Fprintln(cmd.OutOrStdout(), "No browser "+action+" captured.")
			return err
		}
		for _, message := range messages {
			if item, ok := message.(map[string]any); ok {
				level, _ := item["level"].(string)
				text, _ := item["message"].(string)
				if _, err := fmt.Fprintf(cmd.OutOrStdout(), "[%s] %s\n", level, browserUntrustedText(text)); err != nil {
					return err
				}
			}
		}
		return nil
	}
	if action == "get" {
		if value, ok := result["value"].(string); ok {
			_, err := fmt.Fprintln(cmd.OutOrStdout(), browserUntrustedText(value))
			return err
		}
		if value, ok := result["value"]; ok {
			_, err := fmt.Fprintln(cmd.OutOrStdout(), value)
			return err
		}
	}
	if action == "tabs" {
		tabs, _ := result["tabs"].([]any)
		if len(tabs) == 0 {
			_, err := fmt.Fprintln(cmd.OutOrStdout(), "No browser tabs.")
			return err
		}
		var output strings.Builder
		for _, raw := range tabs {
			tab, _ := raw.(map[string]any)
			id, _ := tab["id"].(string)
			title, _ := tab["title"].(string)
			currentURL, _ := tab["url"].(string)
			marker := " "
			if active, _ := tab["active"].(bool); active {
				marker = "*"
			}
			if _, err := fmt.Fprintf(&output, "%s %s\t%s\t%s\n", marker, id, title, currentURL); err != nil {
				return err
			}
		}
		_, err := fmt.Fprintln(
			cmd.OutOrStdout(),
			browserUntrustedText(strings.TrimSuffix(output.String(), "\n")),
		)
		return err
	}
	if strings.HasPrefix(action, "network-") {
		return writeBrowserNetworkResult(cmd, action, result)
	}
	if change, ok := result["change"].(map[string]any); ok {
		if _, err := fmt.Fprintln(cmd.OutOrStdout(), "Browser "+action+" completed."); err != nil {
			return err
		}
		return writeBrowserChange(cmd.OutOrStdout(), change)
	}
	if currentURL, ok := result["url"].(string); ok && currentURL != "" {
		_, err := fmt.Fprintln(cmd.OutOrStdout(), browserUntrustedText(currentURL))
		return err
	}
	_, err := fmt.Fprintln(cmd.OutOrStdout(), "Browser "+action+" completed.")
	return err
}

// writeBrowserChange prints what an action changed on the page, as the
// browser host reported it. Page text stays inside the untrusted markers.
func writeBrowserChange(w io.Writer, change map[string]any) error {
	status, _ := change["status"].(string)
	currentURL, _ := change["url"].(string)
	var b strings.Builder
	switch status {
	case "changed":
		var counts []string
		for _, key := range []string{"changed", "added", "removed"} {
			if n := numberInt(change[key]); n > 0 {
				counts = append(counts, fmt.Sprintf("%d %s", n, key))
			}
		}
		var lines []string
		for _, raw := range anySlice(change["lines"]) {
			if line, ok := raw.(string); ok {
				lines = append(lines, line)
			}
		}
		fmt.Fprintf(&b, "Page changes (%s):\n%s\n", strings.Join(counts, ", "), browserUntrustedText(strings.Join(lines, "\n")))
		if omitted := numberInt(change["omitted"]); omitted > 0 {
			fmt.Fprintf(&b, "%d more change lines not shown; run `ao browser snapshot` to read the whole page.\n", omitted)
		}
	case "replaced":
		fmt.Fprintf(&b, "Most of the page changed (%d changed, %d added, %d removed); run `ao browser snapshot` to read it.\n",
			numberInt(change["changed"]), numberInt(change["added"]), numberInt(change["removed"]))
	case "unchanged":
		fmt.Fprintf(&b, "No page change seen within %.1f s.\n", browserSeconds(change["waitedMs"]))
	case "navigated":
		b.WriteString("The page navigated; run `ao browser snapshot` to read it:\n" + browserUntrustedText(currentURL) + "\n")
		currentURL = ""
	case "navigating":
		fmt.Fprintf(&b, "A navigation started and was still waiting for the server after %.1f s; "+
			"run `ao browser snapshot`, which waits for the new page.\n", browserSeconds(change["waitedMs"]))
	case "unavailable":
		reason, _ := change["reason"].(string)
		b.WriteString("No change report: " + reason + "\n")
	default:
		return nil
	}
	if stillLoading, _ := change["stillLoading"].(bool); stillLoading {
		fmt.Fprintf(&b, "The page was still loading or changing after %.1f s; "+
			"run `ao browser snapshot` to read it once it settles.\n", browserSeconds(change["waitedMs"]))
	}
	if currentURL != "" {
		b.WriteString("The page URL is now:\n" + browserUntrustedText(currentURL) + "\n")
	}
	_, err := io.WriteString(w, b.String())
	return err
}

// writeBrowserSettleNote warns that a snapshot was read before the page
// settled: the browser host waits for that only so long.
func writeBrowserSettleNote(w io.Writer, result map[string]any) error {
	settle, _ := result["settle"].(map[string]any)
	busy, _ := settle["busy"].(string)
	seconds := browserSeconds(settle["waitedMs"])
	var note string
	switch busy {
	case "navigation":
		note = fmt.Sprintf("A navigation was still waiting for the server after %.1f s; this snapshot shows the page before it.", seconds)
	case "loading":
		note = fmt.Sprintf("The page was still loading after %.1f s; this snapshot may be incomplete.", seconds)
	case "changing":
		note = fmt.Sprintf("The page was still changing after %.1f s; this snapshot may be incomplete.", seconds)
	default:
		return nil
	}
	_, err := fmt.Fprintln(w, note)
	return err
}

func browserSeconds(milliseconds any) float64 {
	return float64(numberInt(milliseconds)) / 1000
}

func browserUntrustedText(value string) string {
	// Page-controlled text must not be able to inject a delimiter that looks
	// like the end of AO's trust boundary. Escape only exact marker collisions;
	// the surrounding fixed markers remain easy for humans and agents to parse.
	value = strings.ReplaceAll(value, browserUntrustedBegin, `\u003c`+browserUntrustedBegin[1:])
	value = strings.ReplaceAll(value, browserUntrustedEnd, `\u003c`+browserUntrustedEnd[1:])
	return browserUntrustedBegin + "\n" + value + "\n" + browserUntrustedEnd
}

func writeBrowserSnapshotDelta(cmd *cobra.Command, kind string, result map[string]any) error {
	revision := numberInt(result["revision"])
	baseRevision := numberInt(result["baseRevision"])
	out := cmd.OutOrStdout()
	switch kind {
	case "full":
		text, _ := result["text"].(string)
		_, err := fmt.Fprintf(out, "Snapshot revision %d (full):\n%s\n", revision, browserUntrustedText(text))
		return err
	case "unchanged":
		_, err := fmt.Fprintf(out, "Snapshot unchanged since revision %d (now revision %d).\n", baseRevision, revision)
		return err
	case "delta":
		var body []string
		changes, _ := result["changes"].([]any)
		for _, raw := range changes {
			change, _ := raw.(map[string]any)
			op, _ := change["op"].(string)
			ref, _ := change["ref"].(string)
			line := op + " " + ref
			if node, ok := change["node"].(map[string]any); ok {
				role, _ := node["role"].(string)
				name, _ := node["name"].(string)
				line += fmt.Sprintf(" %s %q", role, name)
			}
			body = append(body, line)
		}
		if tree, ok := result["treeChange"].(map[string]any); ok {
			lines, _ := tree["lines"].([]any)
			body = append(body, fmt.Sprintf("replace %d line(s) starting at 0-based line %d with %d line(s):",
				numberInt(tree["deleteCount"]), numberInt(tree["startLine"]), len(lines)))
			for _, line := range lines {
				text, _ := line.(string)
				body = append(body, text)
			}
		}
		if len(body) == 0 {
			_, err := fmt.Fprintf(out,
				"Snapshot delta from revision %d to %d reported no element changes (rerun with --delta --full for the whole tree).\n",
				baseRevision, revision)
			return err
		}
		_, err := fmt.Fprintf(out,
			"Snapshot delta from revision %d to %d (apply to the revision %d tree, or rerun with --delta --full):\n%s\n",
			baseRevision, revision, baseRevision, browserUntrustedText(strings.Join(body, "\n")))
		return err
	default:
		encoded, err := json.Marshal(result)
		if err != nil {
			return err
		}
		_, err = fmt.Fprintln(out, browserUntrustedText(string(encoded)))
		return err
	}
}

func writeBrowserActResult(cmd *cobra.Command, result map[string]any) error {
	outcome, _ := result["outcome"].(string)
	switch outcome {
	case "matched":
		candidate, _ := result["candidate"].(map[string]any)
		role, _ := candidate["role"].(string)
		name, _ := candidate["name"].(string)
		ref, _ := result["resolvedRef"].(string)
		retried, _ := result["retried"].(bool)
		suffix := ""
		if retried {
			suffix = " (after retrying a stale reference)"
		}
		if _, err := fmt.Fprintf(cmd.OutOrStdout(), "Element matched; input dispatched: %s [ref=%s]%s\n%s\n", role, ref, suffix, browserUntrustedText(name)); err != nil {
			return err
		}
		change, hasChange := result["change"].(map[string]any)
		if hasChange {
			if err := writeBrowserChange(cmd.OutOrStdout(), change); err != nil {
				return err
			}
		}
		if postcondition, ok := result["postcondition"].(map[string]any); ok {
			status, _ := postcondition["status"].(string)
			kind, _ := postcondition["kind"].(string)
			reason, _ := postcondition["reason"].(string)
			if reason != "" {
				_, err := fmt.Fprintf(cmd.OutOrStdout(), "Postcondition %s: %s (%s)\n", kind, status, reason)
				return err
			}
			_, err := fmt.Fprintf(cmd.OutOrStdout(), "Postcondition %s: %s\n", kind, status)
			return err
		}
		if navigation, ok := result["navigation"].(map[string]any); ok {
			status, _ := navigation["status"].(string)
			reason, _ := navigation["reason"].(string)
			if status == "cancelled" {
				_, err := fmt.Fprintf(cmd.OutOrStdout(), "Navigation: cancelled (%s)\n", reason)
				return err
			}
		}
		// A change report already shows what the action did on the page.
		if hasChange {
			return nil
		}
		_, err := fmt.Fprintln(cmd.OutOrStdout(), "No application postcondition requested; element matching is not proof of application success.")
		return err
	case "ambiguous":
		candidates, _ := result["candidates"].([]any)
		if _, err := fmt.Fprintln(cmd.OutOrStdout(), "Ambiguous — multiple elements matched equally well:"); err != nil {
			return err
		}
		for _, raw := range candidates {
			candidate, _ := raw.(map[string]any)
			role, _ := candidate["role"].(string)
			name, _ := candidate["name"].(string)
			ref, _ := candidate["ref"].(string)
			if _, err := fmt.Fprintf(cmd.OutOrStdout(), "  %s [ref=%s]\n%s\n", role, ref, browserUntrustedText(name)); err != nil {
				return err
			}
		}
		_, err := fmt.Fprintln(cmd.OutOrStdout(), "Pick a ref and act/click directly, retry with --nth, or refine the instruction.")
		return err
	case "no-match":
		if _, err := fmt.Fprintln(cmd.OutOrStdout(), "No element matched that instruction. Latest snapshot:"); err != nil {
			return err
		}
		text, _ := result["snapshot"].(string)
		_, err := fmt.Fprintln(cmd.OutOrStdout(), browserUntrustedText(text))
		return err
	default:
		_, err := fmt.Fprintln(cmd.OutOrStdout(), "Browser act completed.")
		return err
	}
}

func writeBrowserNetworkResult(cmd *cobra.Command, action string, result map[string]any) error {
	if action == "network-clear" {
		_, err := fmt.Fprintln(cmd.OutOrStdout(), "Browser network capture cleared.")
		return err
	}
	active, _ := result["active"].(bool)
	state := "inactive"
	if active {
		state = "active"
	}
	tabID, _ := result["tabId"].(string)
	count := numberString(result["requestCount"])
	maxEntries := numberString(result["maxEntries"])
	if count == "" {
		count = "0"
	}
	if maxEntries == "" {
		maxEntries = "200"
	}
	if action == "network-start" || action == "network-status" {
		_, err := fmt.Fprintf(
			cmd.OutOrStdout(),
			"Browser network capture: %s (tab %s, %s/%s requests, metadata only)\n",
			state,
			tabID,
			count,
			maxEntries,
		)
		return err
	}

	requests, _ := result["requests"].([]any)
	if len(requests) == 0 {
		_, err := fmt.Fprintln(cmd.OutOrStdout(), "No browser network requests captured.")
		return err
	}
	var output strings.Builder
	for _, raw := range requests {
		request, _ := raw.(map[string]any)
		method, _ := request["method"].(string)
		currentURL, _ := request["url"].(string)
		resourceType, _ := request["resourceType"].(string)
		status := numberString(request["status"])
		if failed, _ := request["failed"].(bool); failed {
			status = "FAILED"
		} else if status == "" {
			status = "PENDING"
		}
		duration := numberString(request["durationMs"])
		if duration != "" {
			duration += "ms"
		} else {
			duration = "-"
		}
		if _, err := fmt.Fprintf(
			&output,
			"%s %s %s %s %s\n",
			method,
			status,
			resourceType,
			duration,
			currentURL,
		); err != nil {
			return err
		}
	}
	_, err := fmt.Fprintln(
		cmd.OutOrStdout(),
		browserUntrustedText(strings.TrimSuffix(output.String(), "\n")),
	)
	return err
}

func writeBrowserScreenshot(cmd *cobra.Command, result map[string]any, target string, jsonOutput, annotate bool) error {
	encoded, _ := result["data"].(string)
	if encoded == "" {
		return errors.New("browser returned an empty screenshot")
	}
	data, err := base64.StdEncoding.DecodeString(encoded)
	if err != nil {
		return fmt.Errorf("decode browser screenshot: %w", err)
	}
	abs, err := filepath.Abs(target)
	if err != nil {
		return err
	}
	file, err := os.OpenFile(abs, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		if errors.Is(err, os.ErrExist) {
			return fmt.Errorf("refusing to overwrite existing screenshot %s", abs)
		}
		return err
	}
	written, writeErr := file.Write(data)
	closeErr := file.Close()
	if writeErr != nil {
		return writeErr
	}
	if closeErr != nil {
		return closeErr
	}
	width := numberInt(result["width"])
	height := numberInt(result["height"])
	if jsonOutput {
		annotations, _ := result["annotations"].([]any)
		unavailable := annotationsMissing(result, annotate)
		return writeJSON(cmd.OutOrStdout(), browserScreenshotFileResult{
			Path:                   abs,
			Size:                   int64(written),
			Width:                  width,
			Height:                 height,
			Annotations:            annotations,
			AnnotationsUnavailable: unavailable,
		})
	}
	size := ""
	if width > 0 && height > 0 {
		size = fmt.Sprintf(" (%dx%d)", width, height)
	}
	if _, err = fmt.Fprintf(cmd.OutOrStdout(), "Saved %s%s\n", abs, size); err != nil {
		return err
	}
	return writeBrowserAnnotations(cmd, result, annotate)
}

// An older desktop host ignores an argument it does not know, so a capture that
// came back without annotations is reported rather than passed off as annotated.
func annotationsMissing(result map[string]any, annotate bool) bool {
	if unavailable, _ := result["annotationsUnavailable"].(bool); unavailable {
		return true
	}
	annotations, _ := result["annotations"].([]any)
	return annotate && len(annotations) == 0
}

func writeBrowserAnnotations(cmd *cobra.Command, result map[string]any, annotate bool) error {
	if annotationsMissing(result, annotate) {
		_, err := fmt.Fprintln(cmd.OutOrStdout(),
			"The browser returned no annotations for this capture, so the image may carry no labels.")
		return err
	}
	annotations, _ := result["annotations"].([]any)
	if len(annotations) == 0 {
		return nil
	}
	lines := make([]string, 0, len(annotations))
	for _, raw := range annotations {
		annotation, _ := raw.(map[string]any)
		role, _ := annotation["role"].(string)
		name, _ := annotation["name"].(string)
		ref, _ := annotation["ref"].(string)
		lines = append(lines, fmt.Sprintf("[%d] %s %q (ref=%s)", numberInt(annotation["number"]), role, name, ref))
	}
	_, err := fmt.Fprintf(cmd.OutOrStdout(), "Annotated elements:\n%s\n", browserUntrustedText(strings.Join(lines, "\n")))
	return err
}

func numberInt(v any) int {
	switch n := v.(type) {
	case float64:
		return int(n)
	case int:
		return n
	default:
		return 0
	}
}

func numberString(v any) string {
	switch n := v.(type) {
	case float64:
		return strconv.Itoa(int(n))
	case int:
		return strconv.Itoa(n)
	default:
		return ""
	}
}

// writeBrowserCredentialResult never prints a value: the daemon only ever
// returns a mask, and this writer prints field names and origins.
func writeBrowserCredentialResult(cmd *cobra.Command, action string, result map[string]any) error {
	origin, _ := result["origin"].(string)
	if candidates, ok := result["candidates"].([]any); ok && len(candidates) > 0 {
		var output strings.Builder
		fmt.Fprintf(&output, "Several saved credentials match %s:\n", origin)
		for _, raw := range candidates {
			candidate, _ := raw.(map[string]any)
			id, _ := candidate["id"].(string)
			label, _ := candidate["label"].(string)
			username, _ := candidate["username"].(string)
			fmt.Fprintf(&output, "  %s\t%s\t%s\n", id, label, username)
		}
		output.WriteString("Run `ao browser login --item <id>`.")
		_, err := fmt.Fprintln(cmd.OutOrStdout(), browserUntrustedText(output.String()))
		return err
	}
	if action == "fill-secret" {
		field, _ := result["field"].(string)
		ref := ""
		if args := cmd.Flags().Args(); len(args) > 0 {
			ref = args[0]
		}
		_, err := fmt.Fprintf(cmd.OutOrStdout(), "Filled %s into %s (••••).\n", field, ref)
		return err
	}
	var fields []string
	for _, raw := range anySlice(result["filled"]) {
		if field, ok := raw.(string); ok {
			fields = append(fields, field)
		}
	}
	_, err := fmt.Fprintf(cmd.OutOrStdout(), "Signed in fields %s on %s (••••). Submit the form to continue.\n", strings.Join(fields, ", "), origin)
	return err
}

func anySlice(value any) []any {
	items, _ := value.([]any)
	return items
}
