package cli

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"slices"
	"strings"
	"text/tabwriter"

	"github.com/spf13/cobra"
)

type sessionFolderDTO struct {
	ID                 string   `json:"id"`
	ProjectID          string   `json:"projectId"`
	Name               string   `json:"name"`
	SessionIDs         []string `json:"sessionIds"`
	CreatedBy          string   `json:"createdBy"`
	CreatedBySessionID string   `json:"createdBySessionId,omitempty"`
	CreatedAt          string   `json:"createdAt"`
}

type sessionFolderList struct {
	Folders []sessionFolderDTO `json:"folders"`
}

type createSessionFolderRequest struct {
	Name       string   `json:"name"`
	SessionIDs []string `json:"sessionIds,omitempty"`
}

type createSessionFolderResult struct {
	Folder  sessionFolderDTO `json:"folder"`
	Created bool             `json:"created"`
}

type assignSessionFolderRequest struct {
	FolderID   string   `json:"folderId,omitempty"`
	SessionIDs []string `json:"sessionIds"`
}

func newFolderCommand(ctx *commandContext) *cobra.Command {
	cmd := &cobra.Command{
		Use:   "folder",
		Short: "Group a project's sessions into folders in the sidebar",
		Long: "A folder groups worker sessions in their project's list. It changes only the list: branches, worktrees and the\n" +
			"sessions stay as they are. A session is in at most one folder, and folders do not nest.\n\n" +
			"Standalone sessions have their own folders: pass --project __standalone__, the default in a standalone session.\n" +
			"Name a folder by its name or id. An agent can change only the folders of its own project.",
	}
	cmd.AddCommand(newFolderListCommand(ctx), newFolderCreateCommand(ctx), newFolderRenameCommand(ctx),
		newFolderDeleteCommand(ctx), newFolderAddCommand(ctx), newFolderRemoveCommand(ctx))
	return cmd
}

func addFolderFlags(ctx *commandContext, cmd *cobra.Command, project *string, asJSON *bool) {
	addSessionProjectFlag(cmd.Flags(), project, "Project of the folder, or __standalone__ for standalone sessions (default: this session's, or the one in the current directory)")
	ctx.bindJSON(cmd, asJSON)
}

func newFolderListCommand(ctx *commandContext) *cobra.Command {
	var project string
	var asJSON bool
	cmd := &cobra.Command{
		Use:     "list",
		Aliases: []string{"ls"},
		Short:   "List a project's folders and the sessions in them",
		Args:    noArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			_, folders, err := ctx.sessionFolders(cmd.Context(), project)
			if err != nil {
				return err
			}
			if asJSON {
				return writeJSON(cmd.OutOrStdout(), sessionFolderList{Folders: folders})
			}
			return writeFolderTable(cmd.OutOrStdout(), folders)
		},
	}
	addFolderFlags(ctx, cmd, &project, &asJSON)
	return cmd
}

func newFolderCreateCommand(ctx *commandContext) *cobra.Command {
	var project string
	var asJSON bool
	cmd := &cobra.Command{
		Use:     "create <name> [session...]",
		Short:   "Create a folder and put sessions in it; a folder that already has the name is used",
		Example: `  ao folder create "Checkout redesign" shop-12 shop-15`,
		Args:    usageArgs(cobra.MinimumNArgs(1)),
		RunE: func(cmd *cobra.Command, args []string) error {
			base, _, err := ctx.folderProject(cmd.Context(), project)
			if err != nil {
				return err
			}
			var res createSessionFolderResult
			if err := ctx.postJSON(cmd.Context(), base, createSessionFolderRequest{Name: args[0], SessionIDs: args[1:]}, &res); err != nil {
				return err
			}
			if asJSON {
				return writeJSON(cmd.OutOrStdout(), res)
			}
			verb := "created"
			if !res.Created {
				verb = "using existing"
			}
			_, err = fmt.Fprintf(cmd.OutOrStdout(), "%s folder %q (%s) with %d session%s\n", verb, res.Folder.Name, res.Folder.ID, len(res.Folder.SessionIDs), pluralS(len(res.Folder.SessionIDs)))
			return err
		},
	}
	addFolderFlags(ctx, cmd, &project, &asJSON)
	return cmd
}

func newFolderRenameCommand(ctx *commandContext) *cobra.Command {
	var project string
	var asJSON bool
	cmd := &cobra.Command{
		Use:   "rename <folder> <new-name>",
		Short: "Rename a folder",
		Args:  usageArgs(cobra.ExactArgs(2)),
		RunE: func(cmd *cobra.Command, args []string) error {
			base, folder, err := ctx.findSessionFolder(cmd.Context(), project, args[0])
			if err != nil {
				return err
			}
			var res struct {
				Folder sessionFolderDTO `json:"folder"`
			}
			if err := ctx.patchJSON(cmd.Context(), base+"/"+url.PathEscape(folder.ID), map[string]string{"name": args[1]}, &res); err != nil {
				return err
			}
			if asJSON {
				return writeJSON(cmd.OutOrStdout(), res)
			}
			_, err = fmt.Fprintf(cmd.OutOrStdout(), "renamed folder %q to %q\n", folder.Name, res.Folder.Name)
			return err
		},
	}
	addFolderFlags(ctx, cmd, &project, &asJSON)
	return cmd
}

func newFolderDeleteCommand(ctx *commandContext) *cobra.Command {
	var project string
	var asJSON bool
	cmd := &cobra.Command{
		Use:     "delete <folder>",
		Aliases: []string{"rm"},
		Short:   "Delete a folder; its sessions stay in the project's list",
		Args:    usageArgs(cobra.ExactArgs(1)),
		RunE: func(cmd *cobra.Command, args []string) error {
			base, folder, err := ctx.findSessionFolder(cmd.Context(), project, args[0])
			if err != nil {
				return err
			}
			if err := ctx.deleteJSON(cmd.Context(), base+"/"+url.PathEscape(folder.ID), nil); err != nil {
				return err
			}
			if asJSON {
				return writeJSON(cmd.OutOrStdout(), map[string]any{"id": folder.ID, "deleted": true})
			}
			_, err = fmt.Fprintf(cmd.OutOrStdout(), "deleted folder %q; its sessions stay\n", folder.Name)
			return err
		},
	}
	addFolderFlags(ctx, cmd, &project, &asJSON)
	return cmd
}

func newFolderAddCommand(ctx *commandContext) *cobra.Command {
	var project string
	var asJSON bool
	cmd := &cobra.Command{
		Use:   "add <folder> <session...>",
		Short: "Move sessions into a folder, out of any other",
		Args:  usageArgs(cobra.MinimumNArgs(2)),
		RunE: func(cmd *cobra.Command, args []string) error {
			base, folder, err := ctx.findSessionFolder(cmd.Context(), project, args[0])
			if err != nil {
				return err
			}
			if err := ctx.postJSON(cmd.Context(), base+"/assign", assignSessionFolderRequest{FolderID: folder.ID, SessionIDs: args[1:]}, nil); err != nil {
				return err
			}
			if asJSON {
				return writeJSON(cmd.OutOrStdout(), assignSessionFolderRequest{FolderID: folder.ID, SessionIDs: args[1:]})
			}
			_, err = fmt.Fprintf(cmd.OutOrStdout(), "moved %d session%s into %q\n", len(args)-1, pluralS(len(args)-1), folder.Name)
			return err
		},
	}
	addFolderFlags(ctx, cmd, &project, &asJSON)
	return cmd
}

func newFolderRemoveCommand(ctx *commandContext) *cobra.Command {
	var project string
	var asJSON bool
	cmd := &cobra.Command{
		Use:   "remove <session...>",
		Short: "Take sessions out of their folder; the folder stays",
		Args:  usageArgs(cobra.MinimumNArgs(1)),
		RunE: func(cmd *cobra.Command, args []string) error {
			base, _, err := ctx.folderProject(cmd.Context(), project)
			if err != nil {
				return err
			}
			if err := ctx.postJSON(cmd.Context(), base+"/assign", assignSessionFolderRequest{SessionIDs: args}, nil); err != nil {
				return err
			}
			if asJSON {
				return writeJSON(cmd.OutOrStdout(), assignSessionFolderRequest{SessionIDs: args})
			}
			_, err = fmt.Fprintf(cmd.OutOrStdout(), "took %d session%s out of folders\n", len(args), pluralS(len(args)))
			return err
		},
	}
	addFolderFlags(ctx, cmd, &project, &asJSON)
	return cmd
}

const standaloneFolders = "__standalone__"

// folderProject returns the project's folder route and id. A standalone session's default is the standalone list.
func (c *commandContext) folderProject(ctx context.Context, explicit string) (base, id string, err error) {
	if c.host != "" && !c.onCloud() {
		return "", "", usageError{errors.New("ao folder takes --host only with cloud; change another machine's folders in Orchestrator on that machine")}
	}
	explicit = strings.TrimSpace(explicit)
	standalone := explicit == standaloneFolders
	if standalone && c.onCloud() {
		return "", "", usageError{errors.New("standalone session folders are not available on Orchestrator Cloud; pass --project with a Cloud project")}
	}
	if !standalone && explicit == "" && !c.onCloud() {
		if standalone, err = c.inStandaloneSession(ctx); err != nil {
			return "", "", err
		}
	}
	if standalone {
		return "projects/" + standaloneFolders + "/session-folders", standaloneFolders, nil
	}
	project, err := c.resolveTaskProject(ctx, explicit)
	if err != nil {
		return "", "", err
	}
	return "projects/" + url.PathEscape(project.ID) + "/session-folders", project.ID, nil
}

// inStandaloneSession reports whether this runs in a standalone session, its agent or a terminal tab the user opened in it.
func (c *commandContext) inStandaloneSession(ctx context.Context) (bool, error) {
	if strings.TrimSpace(os.Getenv("AO_PROJECT_ID")) != "" {
		return false, nil
	}
	if callerSession() != "" {
		return true, nil
	}
	id := strings.TrimSpace(os.Getenv("AO_SESSION_ID"))
	if id == "" {
		return false, nil
	}
	var res sessionResponse
	if err := c.getJSON(ctx, "sessions/"+url.PathEscape(id), &res); err != nil {
		return false, err
	}
	return res.Session.ProjectID == "", nil
}

func (c *commandContext) sessionFolders(ctx context.Context, project string) (base string, folders []sessionFolderDTO, err error) {
	base, id, err := c.folderProject(ctx, project)
	if err != nil {
		return "", nil, err
	}
	var res sessionFolderList
	if err := c.getJSON(ctx, "session-folders?project="+url.QueryEscape(id), &res); err != nil {
		return "", nil, err
	}
	return base, res.Folders, nil
}

func (c *commandContext) findSessionFolder(ctx context.Context, project, nameOrID string) (base string, folder sessionFolderDTO, err error) {
	base, folders, err := c.sessionFolders(ctx, project)
	if err != nil {
		return "", sessionFolderDTO{}, err
	}
	want := strings.Join(strings.Fields(nameOrID), " ")
	if i := slices.IndexFunc(folders, func(f sessionFolderDTO) bool { return f.ID == want }); i >= 0 {
		return base, folders[i], nil
	}
	if i := slices.IndexFunc(folders, func(f sessionFolderDTO) bool { return strings.EqualFold(f.Name, want) }); i >= 0 {
		return base, folders[i], nil
	}
	return "", sessionFolderDTO{}, fmt.Errorf("no folder %q in this project; see `ao folder list`", nameOrID)
}

func writeFolderTable(w io.Writer, folders []sessionFolderDTO) error {
	if len(folders) == 0 {
		_, err := fmt.Fprintln(w, "no folders")
		return err
	}
	tw := tabwriter.NewWriter(w, 0, 0, 2, ' ', 0)
	_, _ = fmt.Fprintln(tw, "ID\tNAME\tSESSIONS\tMADE BY")
	for _, f := range folders {
		sessions := strings.Join(f.SessionIDs, " ")
		if sessions == "" {
			sessions = "-"
		}
		madeBy := f.CreatedBy
		if f.CreatedBySessionID != "" {
			madeBy += " " + f.CreatedBySessionID
		}
		_, _ = fmt.Fprintf(tw, "%s\t%s\t%s\t%s\n", f.ID, f.Name, sessions, madeBy)
	}
	return tw.Flush()
}
