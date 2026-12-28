package cli

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"strconv"
	"strings"

	"github.com/spf13/cobra"
)

func writeJSON(w io.Writer, v any) error {
	enc := json.NewEncoder(w)
	enc.SetIndent("", "  ")
	return enc.Encode(v)
}

const jsonAnnotation = "ao.json"

const (
	jsonRefusedInternal = "it is an internal process that Orchestrator starts"
	jsonRefusedGroup    = "it only lists its subcommands; run one of them with --json"
)

var jsonRefused = map[string]string{
	"ao help":                    "it prints help text",
	"ao completion":              "it prints a shell completion script",
	"ao mcp":                     "it serves MCP over stdin and stdout",
	"ao update":                  "it runs the installer, which prints its own progress",
	"ao triage":                  "it is interactive",
	"ao artifact":                jsonRefusedGroup,
	"ao cloud agent":             jsonRefusedGroup,
	"ao cloud org":               jsonRefusedGroup,
	"ao cloud session":           jsonRefusedGroup,
	"ao worker":                  jsonRefusedGroup,
	"ao service":                 jsonRefusedGroup,
	"ao task":                    jsonRefusedGroup,
	"ao daemon":                  jsonRefusedInternal,
	"ao pty-host":                jsonRefusedInternal,
	"ao chat-host":               jsonRefusedInternal,
	"ao chat-bridge":             jsonRefusedInternal,
	"ao browser-host":            jsonRefusedInternal,
	"ao unreal-provider":         jsonRefusedInternal,
	"ao agent-process supervise": jsonRefusedInternal,
	"ao launch":                  jsonRefusedInternal,
	"ao hooks":                   jsonRefusedInternal,
	"ao claude-login":            jsonRefusedInternal,
	"ao codex-login":             jsonRefusedInternal,
	"ao opencode-v2-auth":        jsonRefusedInternal,
	"ao review post-github":      jsonRefusedInternal,
}

func markJSON(cmd *cobra.Command) *cobra.Command {
	if cmd.Annotations == nil {
		cmd.Annotations = map[string]string{}
	}
	cmd.Annotations[jsonAnnotation] = "true"
	return cmd
}

func (c *commandContext) bindJSON(cmd *cobra.Command, target *bool) {
	c.jsonTargets = append(c.jsonTargets, target)
	markJSON(cmd)
}

func (c *commandContext) printResult(w io.Writer, v any, text string) error {
	if c.json {
		return writeJSON(w, v)
	}
	_, err := fmt.Fprintln(w, text)
	return err
}

func jsonFlag(cmd *cobra.Command) bool {
	on, _ := cmd.Flags().GetBool("json")
	return on
}

func (c *commandContext) humanOut(cmd *cobra.Command) io.Writer {
	if c.json {
		return cmd.ErrOrStderr()
	}
	return cmd.OutOrStdout()
}

type flagParseError struct{ error }

func (e flagParseError) Unwrap() error { return e.error }

type jsonModeError struct{ err error }

func (e jsonModeError) Error() string { return e.err.Error() }
func (e jsonModeError) Unwrap() error { return e.err }

type cliErrorBody struct {
	Message     string   `json:"message"`
	Code        string   `json:"code,omitempty"`
	RequestID   string   `json:"requestId,omitempty"`
	ExitCode    int      `json:"exitCode"`
	Hint        string   `json:"hint"`
	Suggestions []string `json:"suggestions"`
}

// PrintError writes a failed command's error to w, as one JSON object when the
// command ran with --json.
func PrintError(w io.Writer, err error) {
	if !errors.As(err, new(jsonModeError)) {
		WriteError(w, err)
		return
	}
	body := cliErrorBody{Message: err.Error(), ExitCode: ExitCode(err), Hint: hintFor(err), Suggestions: append([]string{}, suggestionsFor(err)...)}
	var apiErr apiResponseError
	if errors.As(err, &apiErr) {
		body.Code, body.RequestID = apiErr.ErrorBody.Code, apiErr.ErrorBody.RequestID
	}
	line, _ := json.Marshal(map[string]cliErrorBody{"error": body})
	_, _ = fmt.Fprintf(w, "%s\n", line)
}

func jsonRequested(cmd *cobra.Command, args []string, err error) bool {
	if cmd != nil && cmd.Flags().Parsed() && !errors.As(err, new(flagParseError)) {
		return jsonFlag(cmd)
	}
	for _, arg := range args {
		if arg == "--" {
			break
		}
		if arg == "--json" {
			return true
		}
		if value, ok := strings.CutPrefix(arg, "--json="); ok {
			on, _ := strconv.ParseBool(value)
			return on
		}
	}
	return false
}

func writeClaimPRCheckout(w io.Writer, branchChanged bool) error {
	// An unchanged branch does not establish that HEAD matches the PR head.
	checkout := "not performed; workspace unchanged"
	if branchChanged {
		checkout = "switched to PR branch"
	}
	if _, err := fmt.Fprintf(w, "  checkout: %s\n", checkout); err != nil {
		return err
	}
	if !branchChanged {
		_, err := fmt.Fprintln(w, "  Before editing: preserve local changes, fetch the PR, then switch using its verified full head SHA. Do not use FETCH_HEAD as a checkout target: a branch with that name can make Git fail after changing the index/worktree. Verify git status, branch and HEAD after switching, even on failure.")
		return err
	}
	return nil
}
