package cli

import (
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
	var afterTurn, stopTurn, noWait, status, cancel, asJSON bool
	cmd := &cobra.Command{
		Use:   "move <id> --to <machine|cloud>",
		Short: "Move a session to another of your machines, or to Orchestrator Cloud and back",
		Long: "Move a session to another machine on your Orchestrator account, with its branch, uncommitted work and conversation. " +
			"--to takes a name or ID from `ao hosts`. This machine runs the move, so it finishes even if this command stops. " +
			"Moving the session you run in waits for your turn to end; end your turn after the command returns.\n\n" +
			"--to cloud moves it to Orchestrator Cloud; with --host cloud, <id> is a Cloud session and moves to this machine. " +
			"The Orchestrator app on this machine runs those moves, so it must be open and signed in.\n\n" +
			"Run it again to finish a move that did not complete. --cancel stops a move still waiting for its turn, or keeps an unfinished one here.",
		Args: oneSessionIDArg,
		RunE: func(cmd *cobra.Command, args []string) error {
			if ctx.daemonHosted() {
				return cloudRefusal("moving a session is not available in Orchestrator Cloud")
			}
			if ctx.host != "" && !ctx.onCloud() {
				return usageError{errors.New("usage: ao session move runs on the machine the session is on; drop --host")}
			}
			id, err := normalizeSessionID(args[0])
			if err != nil {
				return err
			}
			out := cmd.OutOrStdout()
			if cancel || status {
				move, found, err := ctx.cloudMove(cmd.Context(), "session", id)
				switch {
				case err != nil:
					return err
				case found && status:
					return ctx.reportCloudMove(cmd.Context(), out, id, move, asJSON)
				case found && move.active():
					return ctx.cancelCloudMove(cmd.Context(), out, id, move)
				case ctx.onCloud():
					return errors.Errorf("this machine runs no move of %s", id)
				}
			}
			self := id == strings.TrimSpace(os.Getenv("AO_SESSION_ID"))
			if ctx.onCloud() || toCloud(to) {
				return ctx.moveSessionCloud(cmd.Context(), out, id, to, project, afterTurn || self, stopTurn, noWait || self, asJSON)
			}
			switch {
			case cancel:
				if err := ctx.deleteJSON(cmd.Context(), "sessions/"+url.PathEscape(id)+"/move", nil); err != nil {
					return err
				}
				_, err := fmt.Fprintf(out, "cancelled the move of %s; it stays here\n", id)
				return err
			case status:
				var res hostMoveResponse
				if err := ctx.getJSON(cmd.Context(), "sessions/"+url.PathEscape(id)+"/move", &res); err != nil {
					return err
				}
				return ctx.reportMove(cmd.Context(), out, id, res.Move, asJSON)
			case to == "":
				return usageError{errors.New("usage: ao session move <id> --to <machine|cloud>; `ao hosts` lists your machines")}
			}
			return ctx.moveSession(cmd.Context(), out, id, to, project, startHostMoveRequest{
				StopTurn:  stopTurn,
				AfterTurn: afterTurn || self,
			}, noWait || self, asJSON)
		},
	}
	cmd.Flags().StringVar(&to, "to", "", "Machine to move to, by name or ID from `ao hosts`, or cloud")
	cmd.Flags().StringVarP(&project, "project", "p", "", "Project on the destination machine, when several have this repository")
	cmd.Flags().BoolVar(&afterTurn, "after-turn", false, "Wait for a turn in progress to end, then move")
	cmd.Flags().BoolVar(&stopTurn, "stop-turn", false, "End a turn in progress and move now")
	cmd.Flags().BoolVar(&noWait, "no-wait", false, "Return once the move starts")
	cmd.Flags().BoolVar(&status, "status", false, "Show where the last move of this session stands")
	cmd.Flags().BoolVar(&cancel, "cancel", false, "Stop a move waiting for its turn, or keep an unfinished one here")
	ctx.bindJSON(cmd, &asJSON)
	cmd.MarkFlagsMutuallyExclusive("after-turn", "stop-turn")
	return cmd
}

// moveSessionCloud moves a session to Orchestrator Cloud, or from it to this machine with --host cloud.
func (c *commandContext) moveSessionCloud(ctx context.Context, out io.Writer, id, to, project string, afterTurn, stopTurn, noWait, asJSON bool) error {
	req := startCloudMoveRequest{ProjectID: project}
	if c.onCloud() {
		here, err := c.cloudMoveHere(ctx, to)
		if err != nil {
			return err
		}
		req.CloudOrgID = here.CloudOrgID
	} else if project != "" {
		return usageError{errors.New("usage: --project does not go with --to cloud; the session moves to the Cloud project of its repository")}
	}
	var sess sessionResponse
	if err := c.getJSON(ctx, "sessions/"+url.PathEscape(id), &sess); err != nil {
		return err
	}
	working := sess.Session.Activity.State == "active" || sess.Session.Activity.State == "blocked"
	if working && !afterTurn && !stopTurn {
		return errors.Errorf("%s is in the middle of a turn; pass --after-turn to move it when the turn ends, or --stop-turn to end it now", id)
	}
	if afterTurn {
		req.WaitForSessionID = id
	}
	move, err := c.startCloudMove(ctx, "session", id, req, noWait)
	if err != nil {
		return err
	}
	return c.reportCloudMove(ctx, out, id, move, asJSON)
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
