package cli

import (
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/spf13/cobra"
)

// appHighlightTargets mirrors the daemon's list (service/browser), which
// validates again; the CLI checks first for a clear usage error.
var appHighlightTargets = []string{"add-project", "new-session", "new-chat", "board", "settings-agents", "mobile-pair", "cloud-sign-in"}

const appHighlightNoteMax = 80

func newAppCommand(ctx *commandContext) *cobra.Command {
	cmd := &cobra.Command{
		Use:   "app",
		Short: "Point at parts of the Orchestrator desktop app",
		Args:  noArgs,
	}
	var note string
	var jsonOutput bool
	highlight := &cobra.Command{
		Use:   "highlight <target>",
		Short: "Outline part of the desktop app until it is clicked or 10 seconds pass",
		Long: "From the active onboarding chat, outline part of the desktop app with an optional note until the\n" +
			"user clicks it or 10 seconds pass. It only draws, so it changes nothing.\n\n" +
			"Targets: " + strings.Join(appHighlightTargets, ", ") + ".\n\n" +
			"Prints `shown`, or `not_visible` when that part of the app is not on\n" +
			"screen; then tell the user where to go instead.",
		Example: `  ao app highlight add-project --note "Click here to add a project"
  ao app highlight mobile-pair`,
		Args: exactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			target := strings.TrimSpace(args[0])
			if !slices.Contains(appHighlightTargets, target) {
				return usageError{fmt.Errorf("unknown target %q; use one of: %s", target, strings.Join(appHighlightTargets, ", "))}
			}
			if utf8.RuneCountInString(note) > appHighlightNoteMax {
				return usageError{fmt.Errorf("--note must be at most %d characters", appHighlightNoteMax)}
			}
			body := map[string]any{"target": target}
			if note = strings.TrimSpace(note); note != "" {
				body["note"] = note
			}
			resp, err := ctx.browserAction(cmd.Context(), "app-highlight", body)
			if err != nil {
				return err
			}
			outcome, _ := resp.Result["outcome"].(string)
			if outcome == "" {
				return errors.New("the desktop app did not answer; it may be older than this command")
			}
			out := cmd.OutOrStdout()
			if jsonOutput {
				return json.NewEncoder(out).Encode(map[string]string{"target": target, "outcome": outcome})
			}
			_, err = fmt.Fprintln(out, outcome)
			return err
		},
	}
	highlight.Flags().StringVar(&note, "note", "", fmt.Sprintf("One line shown beside the outline (at most %d characters)", appHighlightNoteMax))
	highlight.Flags().BoolVar(&jsonOutput, "json", false, "Output the result as JSON")
	cmd.AddCommand(highlight)
	return cmd
}
