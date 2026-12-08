package cli

import (
	"errors"
	"fmt"
	"io"
	"os"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/spf13/cobra"

	"github.com/aoagents/agent-orchestrator/backend/internal/approval"
)

const (
	defaultBrowserRunTimeoutMS = 120_000
	minBrowserRunTimeoutMS     = 1
	maxBrowserRunTimeoutMS     = 120_000
	maxBrowserRunScriptBytes   = 512 << 10
	maxBrowserRunTitleChars    = 200
	browserRunCommandTimeout   = 10 * time.Minute
)

// browserRunStdinIsTerminal lets tests simulate an interactive TTY without
// allocating a real PTY.
var browserRunStdinIsTerminal = browserBatchStdinIsTerminal

func browserRunHTTPTimeout(requestedTimeoutMS int) time.Duration {
	budget := time.Duration(requestedTimeoutMS)*time.Millisecond + 3*approval.BrowserWaitTimeout + 30*time.Second
	if budget > browserRunCommandTimeout {
		return budget
	}
	return browserRunCommandTimeout
}

func newBrowserRunCommand(ctx *commandContext, jsonOutput *bool) *cobra.Command {
	var inlineCode string
	var title string
	var reset bool
	var timeoutMS int

	cmd := &cobra.Command{
		Use:   "run [file|-]",
		Short: "Run a Playwright-style JavaScript snippet in this session's persistent browser REPL",
		Long: "Run JavaScript inside a sandboxed QuickJS worker bound to this session's\n" +
			"Orchestrator desktop Browser panel. Top-level variables (`const`, `let`, `var`,\n" +
			"`function`) persist across `ao browser run` calls until `--reset` or session end.\n\n" +
			"Pass code via `--code <js>`, a script file path, or piped stdin / `-` (a terminal\n" +
			"with no input is refused). Consequential clicks, confirm/prompt dialogs, file\n" +
			"uploads, sandbox non-GET `fetch()` calls, and saved-credential fills pause cleanly for\n" +
			"Orchestrator's approval prompt. Page scripts (`page.evaluate`, `locator.evaluate`,\n" +
			"`waitForFunction`), including in-page `fetch()` / `XMLHttpRequest` calls inside them, run without prompting.\n\n" +
			"Supports the Orchestrator Browser panel; use `ao browser batch` or single commands\n" +
			"in Chrome mode (`--target chrome`) or on remote browser hosts.",
		Example: "  # Multi-step flow with persistent bindings and auto-diffing snapshot:\n" +
			"  ao browser run <<'EOF'\n" +
			"  await page.goto('https://example.com');\n" +
			"  const s1 = await snapshot(page, { interactive: true });\n" +
			"  console.log(s1);\n" +
			"  EOF\n\n" +
			"  # Reset persistent QuickJS scope:\n" +
			"  ao browser run --reset",
		Args: rangeArgs(0, 1),
		RunE: func(cmd *cobra.Command, args []string) error {
			if timeoutMS < minBrowserRunTimeoutMS || timeoutMS > maxBrowserRunTimeoutMS {
				return usageError{fmt.Errorf("--timeout must be between %d and %d milliseconds", minBrowserRunTimeoutMS, maxBrowserRunTimeoutMS)}
			}
			trimmedTitle := strings.TrimSpace(title)
			if utf8.RuneCountInString(trimmedTitle) > maxBrowserRunTitleChars {
				return usageError{fmt.Errorf("--title must be at most %d characters", maxBrowserRunTitleChars)}
			}
			code, err := readBrowserRunCode(cmd, cmd.Flags().Changed("code"), inlineCode, reset, args)
			if err != nil {
				return err
			}
			if strings.TrimSpace(os.Getenv(envAgentBrowserURL)) != "" {
				return errors.New("ao browser run runs in Orchestrator's desktop Browser panel and is not supported on a remote browser host (AO_AGENT_BROWSER_URL is set); use `ao browser batch` or single commands instead (see commands/browser-remote.md)")
			}

			runArgs := map[string]any{
				"timeoutMs": timeoutMS,
			}
			if trimmedTitle != "" {
				runArgs["title"] = trimmedTitle
			}
			if code != "" {
				runArgs["code"] = code
			}
			if reset {
				runArgs["reset"] = true
			}

			var resp browserCommandResponseDTO
			err = withApprovalHint(cmd.ErrOrStderr(), func() error {
				var callErr error
				resp, callErr = ctx.browserActionWithTimeout(
					cmd.Context(),
					"run",
					runArgs,
					browserRunHTTPTimeout(timeoutMS),
				)
				return callErr
			})
			if err != nil {
				return err
			}
			return writeBrowserRunResult(cmd, resp, code, reset, *jsonOutput)
		},
	}

	cmd.Flags().StringVar(&inlineCode, "code", "", "JavaScript source to run inline instead of a file or stdin")
	cmd.Flags().StringVar(&title, "title", "", "brief user-displayed title describing what the script does")
	cmd.Flags().BoolVar(&reset, "reset", false, "reset this session's persistent QuickJS worker before running (alone clears state without reading stdin; pass '-' to also read stdin)")
	cmd.Flags().IntVar(&timeoutMS, "timeout", defaultBrowserRunTimeoutMS, "script execution timeout in milliseconds (1..120000)")
	return cmd
}

func readBrowserRunCode(cmd *cobra.Command, codeSet bool, inlineCode string, reset bool, args []string) (string, error) {
	if codeSet {
		if len(args) > 0 {
			return "", usageError{errors.New("use either --code or a script file argument, not both")}
		}
		if len(inlineCode) > maxBrowserRunScriptBytes {
			return "", usageError{fmt.Errorf("script exceeds %d KiB limit", maxBrowserRunScriptBytes>>10)}
		}
		if !reset && strings.TrimSpace(inlineCode) == "" {
			return "", usageError{errors.New("--code cannot be empty unless --reset is set")}
		}
		return inlineCode, nil
	}

	if len(args) == 1 && args[0] != "-" {
		code, err := readBoundedScriptFile(args[0])
		if err != nil {
			return "", err
		}
		if !reset && strings.TrimSpace(code) == "" {
			return "", usageError{errors.New("script file is empty")}
		}
		return code, nil
	}

	if len(args) == 0 {
		if reset {
			return "", nil
		}
		if browserRunStdinIsTerminal(cmd.InOrStdin()) {
			return "", usageError{errors.New("no script provided: pass --code '<js>', a file path, --reset, or pipe JavaScript on stdin (ao browser run <<'EOF' ... EOF)")}
		}
	}

	code, err := readBoundedScriptReader(cmd.InOrStdin())
	if err != nil {
		return "", err
	}
	if !reset && strings.TrimSpace(code) == "" {
		return "", usageError{errors.New("no script provided on stdin")}
	}
	return code, nil
}

func readBoundedScriptFile(path string) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", fmt.Errorf("read script file: %w", err)
	}
	defer func() { _ = f.Close() }()
	return readBoundedScriptReader(f)
}

func readBoundedScriptReader(r io.Reader) (string, error) {
	if r == nil {
		return "", nil
	}
	data, err := io.ReadAll(io.LimitReader(r, maxBrowserRunScriptBytes+1))
	if err != nil {
		return "", fmt.Errorf("read script input: %w", err)
	}
	if len(data) > maxBrowserRunScriptBytes {
		return "", usageError{fmt.Errorf("script exceeds %d KiB limit", maxBrowserRunScriptBytes>>10)}
	}
	return string(data), nil
}

func writeBrowserRunResult(cmd *cobra.Command, resp browserCommandResponseDTO, code string, requestedReset, jsonOutput bool) error {
	result := resp.Result
	okVal, hasOK := result["ok"].(bool)
	ok := !hasOK || okVal

	if jsonOutput {
		if err := writeJSON(cmd.OutOrStdout(), resp); err != nil {
			return err
		}
		if !ok {
			return formatBrowserRunScriptError(result)
		}
		return nil
	}

	output, _ := result["output"].(string)
	truncated, _ := result["truncated"].(bool)
	if output != "" {
		if _, err := fmt.Fprintln(cmd.OutOrStdout(), browserUntrustedText(output)); err != nil {
			return err
		}
		if truncated {
			if _, err := fmt.Fprintln(cmd.OutOrStdout(), "Note: output was truncated to fit the REPL output buffer."); err != nil {
				return err
			}
		}
	}

	imageCount, err := writeBrowserRunImageSummaries(cmd.OutOrStdout(), result["images"])
	if err != nil {
		return err
	}

	if !ok {
		return formatBrowserRunScriptError(result)
	}

	if output == "" && imageCount == 0 {
		wasReset, _ := result["reset"].(bool)
		if (wasReset || requestedReset) && strings.TrimSpace(code) == "" {
			_, err := fmt.Fprintln(cmd.OutOrStdout(), "Browser JS session reset.")
			return err
		}
		durationMS := numberInt(result["durationMs"])
		_, err := fmt.Fprintf(cmd.OutOrStdout(), "Browser script completed (%d ms).\n", durationMS)
		return err
	}
	return nil
}

func writeBrowserRunImageSummaries(out io.Writer, raw any) (int, error) {
	items, ok := raw.([]any)
	if !ok || len(items) == 0 {
		return 0, nil
	}
	count := 0
	for _, item := range items {
		rec, ok := item.(map[string]any)
		if !ok {
			continue
		}
		mimeType, _ := rec["mimeType"].(string)
		mimeType = strings.TrimSpace(mimeType)
		if mimeType == "" {
			mimeType = "image"
		}
		width := numberInt(rec["width"])
		height := numberInt(rec["height"])
		note, _ := rec["note"].(string)
		note = strings.TrimSpace(note)

		summary := "[displayed image: " + mimeType
		if width > 0 && height > 0 {
			summary += fmt.Sprintf(" %dx%d", width, height)
		}
		summary += "]"
		if note != "" {
			summary += " " + note
		}
		if _, err := fmt.Fprintln(out, summary); err != nil {
			return count, err
		}
		count++
	}
	return count, nil
}

func formatBrowserRunScriptError(result map[string]any) error {
	errObj, _ := result["error"].(map[string]any)
	name, _ := errObj["name"].(string)
	message, _ := errObj["message"].(string)
	stack, _ := errObj["stack"].(string)
	name = strings.TrimSpace(name)
	message = strings.TrimSpace(message)
	stack = strings.TrimSpace(stack)

	var header string
	switch {
	case name != "" && message != "":
		header = name + ": " + message
	case message != "":
		header = message
	case name != "":
		header = name
	default:
		header = "browser script failed"
	}
	if stack == "" {
		return errors.New(header)
	}
	lines := strings.Split(stack, "\n")
	trimmed := make([]string, 0, len(lines))
	for _, line := range lines {
		line = strings.TrimSpace(line)
		if line == "" || line == header || line == message {
			continue
		}
		trimmed = append(trimmed, "  "+line)
		if len(trimmed) >= 8 {
			break
		}
	}
	if len(trimmed) == 0 {
		return errors.New(header)
	}
	return errors.New(header + "\n" + strings.Join(trimmed, "\n"))
}
