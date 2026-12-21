package cli

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"text/tabwriter"
	"time"

	"github.com/spf13/cobra"
)

// maxListedRootFiles bounds how many unregistered root files one
// ao artifact add names; the rest are counted.
const maxListedRootFiles = 5

type artifactRegisterRequest struct {
	Paths      []string `json:"paths"`
	WorkingDir string   `json:"workingDir,omitempty"`
}

type artifactRegisterResponse struct {
	Registered     []string `json:"registered"`
	OtherFiles     int      `json:"otherFiles"`
	OtherRootFiles []string `json:"otherRootFiles"`
}

func newArtifactCommand(ctx *commandContext) *cobra.Command {
	cmd := &cobra.Command{
		Use:   "artifact",
		Short: "Manage this session's artifacts",
		Args:  cobra.NoArgs,
		RunE:  func(cmd *cobra.Command, _ []string) error { return cmd.Help() },
	}
	var asJSON bool
	add := &cobra.Command{
		Use:   "add <path>...",
		Short: "Register files in the artifact directory as deliverables",
		Long: "Register files or bundle directories in this session's artifact directory as\n" +
			"its deliverables. Only registered files are listed as artifacts. Other files\n" +
			"stay in the directory, so links between them keep working.\n\n" +
			"A path is absolute, or relative to the artifact directory. Run from a folder\n" +
			"inside the artifact directory, a relative path is read from that folder when\n" +
			"the file is there. A leading ~ is your home folder. Run this once per\n" +
			"path, not after every edit. A file renamed or moved inside the directory stays\n" +
			"registered; a copy is a new file.",
		Example: `  ao artifact add report.html
  ao artifact add brand.html icons/app.icon`,
		Args: cobra.MinimumNArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			return ctx.artifactAdd(cmd.Context(), cmd.OutOrStdout(), args, asJSON)
		},
	}
	ctx.bindJSON(add, &asJSON)
	var lsJSON bool
	ls := &cobra.Command{
		Use:   "ls <session>",
		Short: "List a session's artifacts",
		Args:  usageArgs(cobra.ExactArgs(1)),
		RunE: func(cmd *cobra.Command, args []string) error {
			return ctx.artifactList(cmd.Context(), cmd.OutOrStdout(), strings.TrimSpace(args[0]), lsJSON)
		},
	}
	ctx.bindJSON(ls, &lsJSON)
	var output string
	get := &cobra.Command{
		Use:   "get <session> <path>",
		Short: "Download one of a session's artifacts",
		Long: "Download one of a session's artifacts, as `ao artifact ls` lists it. The file is saved\n" +
			"under its own name in the current folder unless -o names another file; -o - writes it\n" +
			"to standard output.",
		Example: `  ao artifact get ao-12 report.html
  ao artifact get ao-12 charts/q3.png -o q3.png --host cloud`,
		Args: usageArgs(cobra.ExactArgs(2)),
		RunE: func(cmd *cobra.Command, args []string) error {
			return ctx.artifactGet(cmd.Context(), cmd.OutOrStdout(), strings.TrimSpace(args[0]), args[1], output)
		},
	}
	get.Flags().StringVarP(&output, "output", "o", "", "File to save to, or - for standard output")
	cmd.AddCommand(add, ls, markJSON(get))
	cmd.AddCommand(newArtifactShareCommands(ctx)...)
	return cmd
}

func (c *commandContext) artifactList(ctx context.Context, out io.Writer, sessionID string, asJSON bool) error {
	var res sessionResponse
	if err := c.getJSON(ctx, "sessions/"+url.PathEscape(sessionID), &res); err != nil {
		return err
	}
	files := res.Session.ArtifactFiles
	if asJSON {
		return writeJSON(out, map[string][]sessionArtifactDTO{"artifacts": append([]sessionArtifactDTO{}, files...)})
	}
	if len(files) == 0 {
		_, err := fmt.Fprintf(out, "%s has no artifacts\n", sessionID)
		return err
	}
	tw := tabwriter.NewWriter(out, 0, 4, 2, ' ', 0)
	_, _ = fmt.Fprintln(tw, "PATH\tKIND\tSIZE\tUPDATED")
	for _, file := range files {
		updated := ""
		if !file.UpdatedAt.IsZero() {
			updated = file.UpdatedAt.UTC().Format(time.RFC3339)
		}
		_, _ = fmt.Fprintf(tw, "%s\t%s\t%d\t%s\n", file.Path, file.Kind, file.Size, updated)
	}
	return tw.Flush()
}

func (c *commandContext) artifactGet(ctx context.Context, out io.Writer, sessionID, artifactPath, output string) error {
	artifactPath = strings.Trim(artifactPath, "/")
	if sessionID == "" || artifactPath == "" {
		return usageError{errors.New("usage: ao artifact get <session> <path>")}
	}
	filePath := "sessions/" + url.PathEscape(sessionID) + "/artifact-files/" + (&url.URL{Path: artifactPath}).EscapedPath()
	if c.dryRun {
		return c.checkAccess(ctx, http.MethodGet, "/api/v1/"+filePath, nil, nil)
	}
	toStdout, implicit := output == "-", output == ""
	if toStdout && c.json {
		return usageError{errors.New("-o - writes the file itself to standard output; leave out --json, or save it to a file")}
	}
	if implicit {
		output = filepath.Base(artifactPath)
		if _, err := os.Lstat(output); err == nil {
			return fmt.Errorf("%s already exists here; pass -o to choose where to save it", output)
		}
	}
	var raw rawResponse
	if err := c.getJSON(ctx, filePath+"?source=1", &raw); err != nil {
		return err
	}
	if toStdout {
		_, err := out.Write(raw.body)
		return err
	}
	flags := os.O_WRONLY | os.O_CREATE | os.O_TRUNC
	if implicit {
		flags = os.O_WRONLY | os.O_CREATE | os.O_EXCL
	}
	file, err := os.OpenFile(output, flags, 0o600)
	if err != nil {
		return err
	}
	if _, err := file.Write(raw.body); err != nil {
		_ = file.Close()
		return err
	}
	if err := file.Close(); err != nil {
		return err
	}
	return c.printResult(out, map[string]any{"sessionId": sessionID, "path": artifactPath, "savedTo": output, "bytes": len(raw.body)}, fmt.Sprintf("Saved %s (%d bytes)", output, len(raw.body)))
}

func (c *commandContext) artifactAdd(ctx context.Context, out io.Writer, paths []string, asJSON bool) error {
	sessionID := strings.TrimSpace(os.Getenv("AO_SESSION_ID"))
	if sessionID == "" {
		return usageError{errors.New("usage: AO_SESSION_ID is required")}
	}
	home, _ := os.UserHomeDir()
	expanded := make([]string, len(paths))
	for i, path := range paths {
		if strings.TrimSpace(path) == "" {
			return usageError{errors.New("usage: paths must be non-empty")}
		}
		expanded[i] = expandHome(path, home)
	}
	// The daemon reads a relative path from here only when this folder is
	// inside the session's artifact directory; elsewhere it ignores it.
	workingDir, _ := os.Getwd()
	var response artifactRegisterResponse
	path := "sessions/" + url.PathEscape(sessionID) + "/artifact-registrations"
	if err := c.postJSON(ctx, path, artifactRegisterRequest{Paths: expanded, WorkingDir: workingDir}, &response); err != nil {
		return err
	}
	if asJSON {
		return writeJSON(out, response)
	}
	_, err := io.WriteString(out, artifactAddSummary(response))
	return err
}

// expandHome replaces a leading ~ with home. A shell expands it, but
// PowerShell does not for a native command's arguments, so there the daemon
// would otherwise look for a folder named ~ in the artifact directory.
func expandHome(path, home string) string {
	if home == "" {
		return path
	}
	if path == "~" {
		return home
	}
	if rest, ok := strings.CutPrefix(path, "~/"); ok {
		return filepath.Join(home, rest)
	}
	if rest, ok := strings.CutPrefix(path, `~\`); ok {
		return filepath.Join(home, rest)
	}
	return path
}

// reviseInPlaceHint is printed after every registration: agents otherwise
// write and register a new file for each feedback round on the same topic.
const reviseInPlaceHint = "For a later round on the same topic, edit, overwrite, or mv the registered file instead of registering a new one.\n"

// artifactAddSummary tells the agent what the user will and won't see. Files
// left unregistered do not appear as artifacts, and nothing else says so.
func artifactAddSummary(r artifactRegisterResponse) string {
	var b strings.Builder
	fmt.Fprintf(&b, "Registered %s.\n", strings.Join(r.Registered, ", "))
	b.WriteString(reviseInPlaceHint)
	if r.OtherFiles > 0 {
		noun := "files stay"
		if r.OtherFiles == 1 {
			noun = "file stays"
		}
		fmt.Fprintf(&b, "%d other %s in the folder but won't be listed as artifacts.\n", r.OtherFiles, noun)
	}
	if len(r.OtherRootFiles) > 0 {
		shown := r.OtherRootFiles[:min(len(r.OtherRootFiles), maxListedRootFiles)]
		names := strings.Join(shown, ", ")
		if extra := len(r.OtherRootFiles) - len(shown); extra > 0 {
			names = fmt.Sprintf("%s and %d more", names, extra)
		}
		fmt.Fprintf(&b, "Not listed at the folder root: %s. Run ao artifact add on any that are deliverables.\n", names)
	}
	return b.String()
}
