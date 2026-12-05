package cli

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"path/filepath"
	"strings"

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
	add.Flags().BoolVar(&asJSON, "json", false, "Output as JSON")
	cmd.AddCommand(add)
	return cmd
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
