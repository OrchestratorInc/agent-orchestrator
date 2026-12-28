package cli

import (
	"errors"
	"fmt"
	"net/url"
	"path/filepath"
	"strings"
	"text/tabwriter"

	"github.com/spf13/cobra"
)

// addProjectRepoRequest mirrors the daemon's AddRepoInput body for
// POST /api/v1/projects/{id}/repos.
type addProjectRepoRequest struct {
	Path string `json:"path"`
	Name string `json:"name,omitempty"`
}

type projectRepo struct {
	Name         string `json:"name"`
	RelativePath string `json:"relativePath"`
	Repo         string `json:"repo"`
	GitStatus    string `json:"gitStatus,omitempty"`
	SourcePath   string `json:"sourcePath,omitempty"`
	Origin       string `json:"origin,omitempty"`
}

type projectReposResult struct {
	Repos []projectRepo `json:"repos"`
}

func newProjectRepoCommand(ctx *commandContext) *cobra.Command {
	cmd := &cobra.Command{
		Use:   "repo",
		Short: "List, add and remove a project's repos",
		Long: "A project can hold repos from anywhere on disk. Adding a repo to a project whose " +
			"folder is your own repo moves the project onto a root Orchestrator owns, with your " +
			"repo as one of its folders.",
	}
	cmd.AddCommand(newProjectRepoListCommand(ctx))
	cmd.AddCommand(newProjectRepoAddCommand(ctx))
	cmd.AddCommand(newProjectRepoRemoveCommand(ctx))
	return cmd
}

func projectIDArg(n int) cobra.PositionalArgs {
	return func(cmd *cobra.Command, args []string) error {
		if err := cobra.ExactArgs(n)(cmd, args); err != nil {
			return usageError{err}
		}
		for _, arg := range args {
			if strings.TrimSpace(arg) == "" {
				return usageError{errors.New("usage: arguments must not be empty")}
			}
		}
		return nil
	}
}

func newProjectRepoListCommand(ctx *commandContext) *cobra.Command {
	var asJSON bool
	cmd := &cobra.Command{
		Use:     "ls <project-id>",
		Aliases: []string{"list"},
		Short:   "List a project's repos",
		Args:    projectIDArg(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			var res projectReposResult
			if err := ctx.getJSON(cmd.Context(), "projects/"+url.PathEscape(strings.TrimSpace(args[0]))+"/repos", &res); err != nil {
				return err
			}
			if asJSON {
				return writeJSON(cmd.OutOrStdout(), res)
			}
			tw := tabwriter.NewWriter(cmd.OutOrStdout(), 0, 4, 2, ' ', 0)
			if _, err := fmt.Fprintln(tw, "NAME\tFOLDER\tORIGIN\tSOURCE\tSTATUS"); err != nil {
				return err
			}
			for _, repo := range res.Repos {
				if _, err := fmt.Fprintf(tw, "%s\t%s\t%s\t%s\t%s\n", repo.Name, repo.RelativePath, repo.Origin, dashIfEmpty(repo.SourcePath), dashIfEmpty(repo.GitStatus)); err != nil {
					return err
				}
			}
			return tw.Flush()
		},
	}
	ctx.bindJSON(cmd, &asJSON)
	return cmd
}

func newProjectRepoAddCommand(ctx *commandContext) *cobra.Command {
	var path, name string
	var asJSON bool
	cmd := &cobra.Command{
		Use:   "add <project-id>",
		Short: "Add a git repo from anywhere on disk to a project",
		Long: "Add a git repo to a project. The repo must have at least one commit and an origin " +
			"remote. Its folder name in each session is --name, or the repo folder's own name.",
		Args: projectIDArg(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			if path == "" {
				return usageError{fmt.Errorf("--path is required")}
			}
			if ctx.host == "" && !strings.HasPrefix(path, "~") {
				abs, err := filepath.Abs(path)
				if err != nil {
					return usageError{fmt.Errorf("--path: %w", err)}
				}
				path = abs
			}
			id := strings.TrimSpace(args[0])
			var res projectResult
			if err := ctx.postJSON(cmd.Context(), "projects/"+url.PathEscape(id)+"/repos", addProjectRepoRequest{Path: path, Name: name}, &res); err != nil {
				return err
			}
			if asJSON {
				return writeJSON(cmd.OutOrStdout(), res)
			}
			_, err := fmt.Fprintf(cmd.OutOrStdout(), "added %s to project %s\n", path, res.Project.ID)
			return err
		},
	}
	cmd.Flags().StringVar(&path, "path", "", "Path to the git repo (required; with --host, a path on that machine)")
	cmd.Flags().StringVar(&name, "name", "", "Folder name for the repo in each session (default: the repo folder's name)")
	ctx.bindJSON(cmd, &asJSON)
	return cmd
}

func newProjectRepoRemoveCommand(ctx *commandContext) *cobra.Command {
	var asJSON bool
	cmd := &cobra.Command{
		Use:     "rm <project-id> <repo-name>",
		Aliases: []string{"remove"},
		Short:   "Remove a repo added to a project",
		Long:    "Remove a repo added to a project. Live sessions keep their checkout until they end. Repos found in the project folder follow that folder and cannot be removed here.",
		Args:    projectIDArg(2),
		RunE: func(cmd *cobra.Command, args []string) error {
			id, name := strings.TrimSpace(args[0]), strings.TrimSpace(args[1])
			var res projectResult
			if err := ctx.deleteJSON(cmd.Context(), "projects/"+url.PathEscape(id)+"/repos/"+url.PathEscape(name), &res); err != nil {
				return err
			}
			if asJSON {
				return writeJSON(cmd.OutOrStdout(), res)
			}
			_, err := fmt.Fprintf(cmd.OutOrStdout(), "removed %s from project %s\n", name, id)
			return err
		},
	}
	ctx.bindJSON(cmd, &asJSON)
	return cmd
}

func dashIfEmpty(s string) string {
	if s == "" {
		return "-"
	}
	return s
}
