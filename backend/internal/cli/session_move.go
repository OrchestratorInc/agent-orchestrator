package cli

import (
	"cmp"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"

	"github.com/spf13/cobra"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

type hostMoveStatus struct {
	State       string `json:"state"`
	Step        string `json:"step,omitempty"`
	TransferID  string `json:"transferId,omitempty"`
	Destination struct {
		HostID    string `json:"hostId"`
		Label     string `json:"label"`
		ProjectID string `json:"projectId"`
		SessionID string `json:"sessionId"`
		Resumed   bool   `json:"resumed,omitempty"`
	} `json:"destination"`
	Warnings      []string `json:"warnings,omitempty"`
	CommitError   string   `json:"commitError,omitempty"`
	Error         string   `json:"error,omitempty"`
	Code          string   `json:"code,omitempty"`
	SourceRunning bool     `json:"sourceRunning,omitempty"`
	// URL opens the moved session in Orchestrator; set by the CLI once it runs there.
	URL string `json:"url,omitempty"`
}

type hostMoveResponse struct {
	Move hostMoveStatus `json:"move"`
}

type startHostMoveRequest struct {
	Destination accountHost `json:"destination"`
	ProjectID   string      `json:"projectId"`
	StopTurn    bool        `json:"stopTurn,omitempty"`
	AfterTurn   bool        `json:"afterTurn,omitempty"`
}

// movePoll is how often a waiting `ao session move` reads the move again.
var movePoll = time.Second

func newSessionMoveCommand(ctx *commandContext) *cobra.Command {
	var to, project string
	var afterTurn, stopTurn, noWait, status, cancel, localFiles, asJSON bool
	cmd := &cobra.Command{
		Use:   "move <id> --to <machine>",
		Short: "Move a session to another of your machines",
		Long: "Move a session to another machine on your Orchestrator account, with its branch, uncommitted work and conversation. " +
			"--to takes a name or ID from `ao hosts`. This machine runs the move, so it finishes even if this command stops. " +
			"Moving the session you run in waits for your turn to end; end your turn after the command returns.\n\n" +
			"Run it again to finish a move that did not complete. --cancel stops a move still waiting for its turn, or keeps an unfinished one here.",
		Args: oneSessionIDArg,
		RunE: func(cmd *cobra.Command, args []string) error {
			if ctx.host != "" {
				return usageError{errors.New("usage: ao session move runs on the machine the session is on; drop --host")}
			}
			id, err := normalizeSessionID(args[0])
			if err != nil {
				return err
			}
			out := cmd.OutOrStdout()
			switch {
			case cancel:
				if err := ctx.deleteJSON(cmd.Context(), "sessions/"+url.PathEscape(id)+"/move", nil); err != nil {
					return err
				}
				_, err := fmt.Fprintf(out, "cancelled the move of %s; it stays here\n", id)
				return err
			case localFiles:
				return ctx.listMoveLocalFiles(cmd.Context(), out, id, asJSON)
			case status:
				var res hostMoveResponse
				if err := ctx.getJSON(cmd.Context(), "sessions/"+url.PathEscape(id)+"/move", &res); err != nil {
					return err
				}
				return ctx.reportMove(cmd.Context(), out, id, res.Move, asJSON)
			case to == "":
				return usageError{errors.New("usage: ao session move <id> --to <machine>; `ao hosts` lists your machines")}
			}
			self := id == strings.TrimSpace(os.Getenv("AO_SESSION_ID"))
			return ctx.moveSession(cmd.Context(), out, id, to, project, startHostMoveRequest{
				StopTurn:  stopTurn,
				AfterTurn: afterTurn || self,
			}, noWait || self, asJSON)
		},
	}
	cmd.Flags().StringVar(&to, "to", "", "Machine to move to, by name or ID from `ao hosts`")
	cmd.Flags().StringVarP(&project, "project", "p", "", "Project on that machine, when several have this repository")
	cmd.Flags().BoolVar(&afterTurn, "after-turn", false, "Wait for a turn in progress to end, then move")
	cmd.Flags().BoolVar(&stopTurn, "stop-turn", false, "End a turn in progress and move now")
	cmd.Flags().BoolVar(&noWait, "no-wait", false, "Return once the move starts")
	cmd.Flags().BoolVar(&status, "status", false, "Show where the last move of this session stands")
	cmd.Flags().BoolVar(&cancel, "cancel", false, "Stop a move waiting for its turn, or keep an unfinished one here")
	cmd.Flags().BoolVar(&localFiles, "local-files", false, "List the files outside the worktree a move to Orchestrator Cloud copies, and the ones that stay")
	ctx.bindJSON(cmd, &asJSON)
	cmd.MarkFlagsMutuallyExclusive("after-turn", "stop-turn")
	return cmd
}

func (c *commandContext) moveSession(ctx context.Context, out io.Writer, id, to, project string, req startHostMoveRequest, noWait, asJSON bool) error {
	dest, err := (&commandContext{deps: c.deps, host: to}).resolveHost(ctx, false)
	if err != nil {
		return err
	}
	var sess sessionResponse
	if err := c.getJSON(ctx, "sessions/"+url.PathEscape(id), &sess); err != nil {
		return err
	}
	if project == "" {
		if project, err = c.matchingProject(ctx, dest, sess.Session.ProjectID); err != nil {
			return err
		}
	}
	req.Destination, req.ProjectID = dest, project
	var res hostMoveResponse
	if err := c.postJSON(ctx, "sessions/"+url.PathEscape(id)+"/move", req, &res); err != nil {
		return err
	}
	move := res.Move
	for !noWait && (move.State == "waiting" || move.State == "moving") {
		time.Sleep(movePoll)
		if err := c.getJSON(ctx, "sessions/"+url.PathEscape(id)+"/move", &res); err != nil {
			return err
		}
		move = res.Move
	}
	return c.reportMove(ctx, out, id, move, asJSON)
}

type moveLocalFilesResponse struct {
	Files []struct {
		Path         string `json:"path"`
		DisplayPath  string `json:"displayPath"`
		ArtifactPath string `json:"artifactPath"`
		Size         int64  `json:"size"`
		Use          string `json:"use"`
		Excluded     string `json:"excluded,omitempty"`
	} `json:"files"`
	Omitted int `json:"omitted"`
	Limits  struct {
		FileBytes  int64 `json:"fileBytes"`
		TotalBytes int64 `json:"totalBytes"`
		Files      int   `json:"files"`
	} `json:"limits"`
}

var localFileStays = map[string]string{
	"secret": "a secret", "too_large": "over the size limit", "unreadable": "cannot be read", "invalid_path": "a name Orchestrator Cloud cannot store",
}

func (c *commandContext) listMoveLocalFiles(ctx context.Context, out io.Writer, id string, asJSON bool) error {
	var res moveLocalFilesResponse
	if err := c.getJSON(ctx, "sessions/"+url.PathEscape(id)+"/move/local-files", &res); err != nil {
		return err
	}
	if asJSON {
		return writeJSON(out, res)
	}
	if len(res.Files) == 0 {
		_, err := fmt.Fprintln(out, "no files outside the worktree")
		return err
	}
	var copied, bytes int64
	for _, file := range res.Files {
		line := fmt.Sprintf("%-9s %9s  %s", file.Use, humanBytes(file.Size), file.DisplayPath)
		switch {
		case file.Excluded != "":
			line += "  (stays: " + cmp.Or(localFileStays[file.Excluded], file.Excluded) + ")"
		case copied >= int64(res.Limits.Files) || bytes+file.Size > res.Limits.TotalBytes:
			line += "  (stays: over the total limit)"
		default:
			copied++
			bytes += file.Size
			line += "  -> " + file.ArtifactPath
		}
		if _, err := fmt.Fprintln(out, line); err != nil {
			return err
		}
	}
	_, err := fmt.Fprintf(out, "%d files, %s, would copy to the Cloud session's artifacts (at most %d files, %s each, %s in all); the app's Move dialog chooses which\n",
		copied, humanBytes(bytes), res.Limits.Files, humanBytes(res.Limits.FileBytes), humanBytes(res.Limits.TotalBytes))
	if err == nil && res.Omitted > 0 {
		_, err = fmt.Fprintf(out, "%d more not listed\n", res.Omitted)
	}
	return err
}

// matchingProject is the destination's one project with the repository of projectID here.
type projectRepoList struct {
	Projects []struct {
		ID             string `json:"id"`
		RepoKey        string `json:"repoKey"`
		CurrentRepoKey string `json:"currentRepoKey"`
	} `json:"projects"`
}

// matchingProject is the destination's one project with the repository of projectID here.
func (c *commandContext) matchingProject(ctx context.Context, dest accountHost, projectID string) (string, error) {
	var here projectRepoList
	if err := c.getJSON(ctx, "projects", &here); err != nil {
		return "", err
	}
	repoKey, keys := "", []string(nil)
	for _, p := range here.Projects {
		if p.ID == projectID {
			repoKey, keys = p.RepoKey, []string{p.RepoKey, p.CurrentRepoKey}
		}
	}
	if repoKey == "" {
		return "", errors.Errorf("%s has no repository another machine can match; pass --project", projectID)
	}
	resp, err := c.callHost(ctx, dest, http.MethodGet, "/api/v1/projects", nil, nil, 30*time.Second)
	if err != nil {
		return "", err
	}
	defer func() { _ = resp.Body.Close() }()
	var there projectRepoList
	if resp.StatusCode != http.StatusOK || json.NewDecoder(resp.Body).Decode(&there) != nil {
		return "", errors.Errorf("could not list the projects on %s (HTTP %d)", dest.Label, resp.StatusCode)
	}
	var matches []string
	for _, p := range there.Projects {
		if domain.RepoKeysMatch(keys, []string{p.RepoKey, p.CurrentRepoKey}) {
			matches = append(matches, p.ID)
		}
	}
	switch len(matches) {
	case 0:
		return "", errors.Errorf("no project on %s has %s; add it there first", dest.Label, repoKey)
	case 1:
		return matches[0], nil
	}
	return "", errors.Errorf("several projects on %s have %s (%s); pick one with --project", dest.Label, repoKey, strings.Join(matches, ", "))
}

func (c *commandContext) reportMove(ctx context.Context, out io.Writer, id string, move hostMoveStatus, asJSON bool) error {
	if move.State == "done" {
		if dest, err := (&commandContext{deps: c.deps, host: move.Destination.HostID}).resolveHost(ctx, false); err == nil {
			move.URL = c.remoteSessionURL(ctx, dest, move.Destination.SessionID)
		}
	}
	if asJSON {
		if err := writeJSON(out, move); err != nil {
			return err
		}
	} else {
		var line string
		switch move.State {
		case "waiting":
			line = fmt.Sprintf("%s moves to %s when its turn ends", id, move.Destination.Label)
		case "moving":
			line = fmt.Sprintf("moving %s to %s (%s)", id, move.Destination.Label, move.Step)
		case "done":
			line = fmt.Sprintf("moved %s to %s as %s", id, move.Destination.Label, move.Destination.SessionID)
			if move.URL != "" {
				line += "\n" + move.URL
			}
		}
		for _, warning := range move.Warnings {
			line += "\nwarning: " + warning
		}
		if move.CommitError != "" {
			line += "\nwarning: it runs there, but this session could not be marked moved: " + move.CommitError + "; run the move again"
		}
		if line != "" {
			if _, err := fmt.Fprintln(out, line); err != nil {
				return err
			}
		}
	}
	if move.State != "failed" {
		return nil
	}
	if move.SourceRunning {
		return errors.Errorf("%s did not move: %s; it keeps running here", id, move.Error)
	}
	return errors.Errorf("%s did not move: %s", id, move.Error)
}

// remoteSessionURL is the URL that opens a session on another machine, or empty.
func (c *commandContext) remoteSessionURL(ctx context.Context, host accountHost, id string) string {
	resp, err := c.callHost(ctx, host, http.MethodGet, "/api/v1/sessions/"+url.PathEscape(id), nil, nil, 30*time.Second)
	if err != nil {
		return ""
	}
	defer func() { _ = resp.Body.Close() }()
	var res sessionResponse
	if resp.StatusCode != http.StatusOK || json.NewDecoder(resp.Body).Decode(&res) != nil {
		return ""
	}
	return res.Session.URL
}
