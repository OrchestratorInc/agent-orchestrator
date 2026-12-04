package cli

import (
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/spf13/cobra"
)

type cloudArtifact struct {
	Path        string `json:"path"`
	Name        string `json:"name"`
	Kind        string `json:"kind"`
	ContentType string `json:"contentType"`
	Size        int64  `json:"size"`
	SHA256      string `json:"sha256"`
	UpdatedAt   string `json:"updatedAt"`
}

func (cc *cloudCLI) artifactCommand() *cobra.Command {
	return groupCommand("artifact", "A cloud session's artifact files", "", cc.artifactLsCommand(), cc.artifactDownloadCommand())
}

func (cc *cloudCLI) sessionArtifacts(cmd *cobra.Command, sessionID string) ([]cloudArtifact, error) {
	sessionID, err := sessionIDArg(sessionID)
	if err != nil {
		return nil, err
	}
	p, err := cc.orgPath(cmd.Context(), "/sessions/%s/artifacts", sessionID)
	if err != nil {
		return nil, err
	}
	var res struct {
		Artifacts []cloudArtifact `json:"artifacts"`
	}
	err = cc.do(cmd.Context(), http.MethodGet, p, nil, &res)
	if res.Artifacts == nil {
		res.Artifacts = []cloudArtifact{}
	}
	return res.Artifacts, err
}

func (cc *cloudCLI) artifactLsCommand() *cobra.Command {
	return &cobra.Command{
		Use:   "ls <session-id>",
		Short: "List a cloud session's artifact files",
		Args:  usageArgs(cobra.ExactArgs(1)),
		RunE: func(cmd *cobra.Command, args []string) error {
			files, err := cc.sessionArtifacts(cmd, args[0])
			if err != nil {
				return err
			}
			return cc.output(cmd, map[string]any{"artifacts": files}, func(out io.Writer) error {
				if len(files) == 0 {
					_, err := fmt.Fprintln(out, "No artifact files.")
					return err
				}
				rows := make([][]string, 0, len(files))
				for _, f := range files {
					rows = append(rows, []string{f.Path, f.Kind, strconv.FormatInt(f.Size, 10), shortTime(f.UpdatedAt)})
				}
				return table(out, "PATH\tKIND\tBYTES\tUPDATED", rows)
			})
		},
	}
}

func (cc *cloudCLI) artifactDownloadCommand() *cobra.Command {
	var outPath string
	var all bool
	cmd := &cobra.Command{
		Use:   "download <session-id> [path]",
		Short: "Download a cloud session's artifact file (or --all of them)",
		Long: "Download one artifact file to --output (default: its name in the current folder; - for\n" +
			"stdout), or --all of them into the --output folder (default: the current folder).",
		Args: usageArgs(cobra.RangeArgs(1, 2)),
		RunE: func(cmd *cobra.Command, args []string) error {
			if all == (len(args) == 2) {
				return usageError{errors.New("name one file, or pass --all")}
			}
			files, err := cc.sessionArtifacts(cmd, args[0])
			if err != nil {
				return err
			}
			var want []cloudArtifact
			for _, f := range files {
				if all || f.Path == args[1] {
					want = append(want, f)
				}
			}
			if len(want) == 0 {
				if all {
					return errors.New("the session has no artifact files")
				}
				return fmt.Errorf("no artifact file %q; see `ao cloud artifact ls %s`", args[1], args[0])
			}
			accessPath, err := cc.orgPath(cmd.Context(), "/sessions/%s/artifacts/access", strings.TrimSpace(args[0]))
			if err != nil {
				return err
			}
			var access struct {
				FilesPrefix string `json:"filesPrefix"`
			}
			if err := cc.do(cmd.Context(), http.MethodPost, accessPath, nil, &access); err != nil {
				return err
			}
			if !strings.HasPrefix(access.FilesPrefix, "/api/cloud/v1/artifact-files/") {
				return errors.New("Orchestrator Cloud returned an unexpected file address")
			}
			saved := []map[string]any{}
			for _, f := range want {
				target := outPath
				switch {
				case all:
					target = filepath.Join(or(outPath, "."), filepath.FromSlash(safeArtifactPath(f.Path)))
				case target == "":
					target = path.Base(f.Path)
				}
				n, err := cc.fetchArtifact(cmd, access.FilesPrefix, f.Path, target)
				if err != nil {
					return err
				}
				saved = append(saved, map[string]any{"path": f.Path, "savedTo": target, "bytes": n})
			}
			if outPath == "-" {
				return nil
			}
			return cc.output(cmd, map[string]any{"files": saved}, func(out io.Writer) error {
				for _, s := range saved {
					if _, err := fmt.Fprintf(out, "Saved %s to %s.\n", s["path"], s["savedTo"]); err != nil {
						return err
					}
				}
				return nil
			})
		},
	}
	cmd.Flags().StringVarP(&outPath, "output", "o", "", "File to write (- for stdout), or the folder with --all")
	cmd.Flags().BoolVar(&all, "all", false, "Download every artifact file")
	return cmd
}

// safeArtifactPath keeps a downloaded file inside the chosen folder.
func safeArtifactPath(p string) string {
	clean := path.Clean("/" + p)
	return strings.TrimPrefix(clean, "/")
}

// fetchArtifact downloads one file through the short-lived file prefix (the
// prefix is the credential; no bearer is sent).
func (cc *cloudCLI) fetchArtifact(cmd *cobra.Command, prefix, filePath, target string) (int64, error) {
	conn, err := cc.conn(cmd.Context())
	if err != nil {
		return 0, err
	}
	escaped := make([]string, 0)
	for _, part := range strings.Split(filePath, "/") {
		escaped = append(escaped, url.PathEscape(part))
	}
	var w io.Writer
	if target == "-" {
		w = cmd.OutOrStdout()
	} else {
		if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
			return 0, err
		}
		file, err := os.Create(target) // #nosec G304 -- a path the user chose for the download.
		if err != nil {
			return 0, err
		}
		defer func() { _ = file.Close() }()
		w = file
	}
	// The prefix is the credential: Download sends no bearer token.
	n, err := conn.client.Download(cmd.Context(), prefix+strings.Join(escaped, "/"), w)
	return n, cloudCallError(err)
}
