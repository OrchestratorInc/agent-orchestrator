package cli

import (
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"

	"github.com/spf13/cobra"
)

// newBrowserRecordCommand records the agent's Browser panel tab as a GIF. The
// finished file is saved as a session artifact; --out also copies it.
func newBrowserRecordCommand(ctx *commandContext, jsonOutput *bool) *cobra.Command {
	cmd := &cobra.Command{
		Use:   "record",
		Short: "Record the agent's Browser panel tab as a GIF session artifact",
		Args:  noArgs,
	}

	var fps, maxSeconds, width int
	start := &cobra.Command{
		Use:   "start",
		Short: "Start recording the agent's tab (shows a Recording indicator in the panel)",
		Args:  noArgs,
		PreRunE: func(*cobra.Command, []string) error {
			if fps < 2 || fps > 10 {
				return usageError{errors.New("--fps must be between 2 and 10")}
			}
			if maxSeconds < 1 || maxSeconds > 60 {
				return usageError{errors.New("--max-seconds must be between 1 and 60")}
			}
			if width < 320 || width > 1280 {
				return usageError{errors.New("--width must be between 320 and 1280")}
			}
			return nil
		},
		RunE: func(cmd *cobra.Command, _ []string) error {
			return ctx.runBrowserAction(cmd, "record-start", map[string]any{
				"fps": fps, "maxSeconds": maxSeconds, "width": width,
			}, *jsonOutput)
		},
	}
	start.Flags().IntVar(&fps, "fps", 8, "frames per second (2-10)")
	start.Flags().IntVar(&maxSeconds, "max-seconds", 30, "stop automatically after this many seconds (maximum 60)")
	start.Flags().IntVar(&width, "width", 960, "maximum GIF width in pixels (320-1280)")
	cmd.AddCommand(start)

	var out string
	stop := &cobra.Command{
		Use:   "stop",
		Short: "Stop recording, save the GIF as a session artifact, and print its path",
		Args:  noArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			resp, err := ctx.browserAction(cmd.Context(), "record-stop", nil)
			if err != nil {
				return err
			}
			path, _ := resp.Result["path"].(string)
			if out != "" && path != "" {
				copied, err := copyBrowserRecording(path, out)
				if err != nil {
					// The GIF is already saved and registered; only the copy failed.
					return fmt.Errorf("saved %s, but could not copy it to --out: %w", path, err)
				}
				resp.Result["copiedTo"] = copied
			}
			if *jsonOutput {
				return writeJSON(cmd.OutOrStdout(), resp)
			}
			return writeBrowserRecordResult(cmd.OutOrStdout(), "record-stop", resp.Result)
		},
	}
	stop.Flags().StringVar(&out, "out", "", "also copy the GIF to this path (never overwrites)")
	cmd.AddCommand(stop)

	cmd.AddCommand(&cobra.Command{
		Use:   "status",
		Short: "Show whether the agent's tab is being recorded",
		Args:  noArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			return ctx.runBrowserAction(cmd, "record-status", nil, *jsonOutput)
		},
	})
	return cmd
}

func copyBrowserRecording(src, target string) (string, error) {
	abs, err := filepath.Abs(target)
	if err != nil {
		return "", err
	}
	in, err := os.Open(src)
	if err != nil {
		return "", err
	}
	defer func() { _ = in.Close() }()
	file, err := os.OpenFile(abs, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		if errors.Is(err, os.ErrExist) {
			return "", fmt.Errorf("refusing to overwrite existing file %s", abs)
		}
		return "", err
	}
	_, copyErr := io.Copy(file, in)
	closeErr := file.Close()
	if copyErr != nil {
		return "", copyErr
	}
	return abs, closeErr
}

func writeBrowserRecordResult(w io.Writer, action string, result map[string]any) error {
	if action != "record-stop" {
		if active, _ := result["recording"].(bool); active {
			_, err := fmt.Fprintf(w, "Browser recording: active (%ss elapsed, stops at %ss, %s frames)\n",
				numberString(result["elapsedSeconds"]), numberString(result["maxSeconds"]), numberString(result["frames"]))
			return err
		}
		_, err := fmt.Fprintln(w, "Browser recording: inactive")
		return err
	}
	path, _ := result["path"].(string)
	if path == "" {
		_, err := fmt.Fprintln(w, "No browser recording to save.")
		return err
	}
	line := fmt.Sprintf("Saved %s (%sx%s, %s frames, %s bytes", path,
		numberString(result["width"]), numberString(result["height"]),
		numberString(result["frames"]), numberString(result["bytes"]))
	if redacted := numberInt(result["redactedFrames"]); redacted > 0 {
		line += fmt.Sprintf(", %d frames hidden for sensitive fields", redacted)
	}
	if stoppedBy, _ := result["stoppedBy"].(string); stoppedBy != "" && stoppedBy != "stop" {
		line += ", stopped by " + stoppedBy
	}
	if _, err := fmt.Fprintln(w, line+")"); err != nil {
		return err
	}
	if copied, _ := result["copiedTo"].(string); copied != "" {
		_, err := fmt.Fprintf(w, "Copied to %s\n", copied)
		return err
	}
	return nil
}
