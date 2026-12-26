package cli

import (
	"context"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"text/tabwriter"
	"time"

	"github.com/spf13/cobra"
)

var repoRequestPoll = 15 * time.Second

func (c *commandContext) sessionPath(command string) (string, error) {
	session := strings.TrimSpace(os.Getenv("AO_SESSION_ID"))
	if session == "" || !c.daemonHosted() {
		return "", fmt.Errorf("ao %s works only in an Orchestrator Cloud session", command)
	}
	return "sessions/" + url.PathEscape(session), nil
}

func newSecretsCommand(ctx *commandContext) *cobra.Command {
	var asJSON bool
	cmd := &cobra.Command{
		Use:       "secrets",
		Short:     "List the secrets an Orchestrator Cloud session gets, never their values",
		ValidArgs: []string{"list", "ls"},
		Args:      usageArgs(cobra.MatchAll(cobra.MaximumNArgs(1), cobra.OnlyValidArgs)),
		RunE: func(cmd *cobra.Command, _ []string) error {
			base, err := ctx.sessionPath("secrets")
			if err != nil {
				return err
			}
			var res struct {
				Secrets []struct {
					Name        string `json:"name"`
					Mode        string `json:"mode"`
					Placeholder string `json:"placeholder"`
					Use         string `json:"use"`
				} `json:"secrets"`
				Note     string `json:"note"`
				Withheld string `json:"withheld,omitempty"`
			}
			if err := ctx.getJSON(cmd.Context(), base+"/secrets", &res); err != nil {
				return err
			}
			out := cmd.OutOrStdout()
			if asJSON {
				return writeJSON(out, res)
			}
			if res.Withheld != "" {
				_, err := fmt.Fprintln(out, res.Withheld)
				return err
			}
			if len(res.Secrets) == 0 {
				_, err := fmt.Fprintln(out, "no secrets: add them in the project's or your settings under Secrets")
				return err
			}
			table := tabwriter.NewWriter(out, 0, 4, 2, ' ', 0)
			_, _ = fmt.Fprintln(table, "NAME\tMODE\tPLACEHOLDER\tUSE")
			for _, s := range res.Secrets {
				_, _ = fmt.Fprintf(table, "%s\t%s\t%s\t%s\n", s.Name, s.Mode, s.Placeholder, s.Use)
			}
			if err := table.Flush(); err != nil {
				return err
			}
			_, err = fmt.Fprintln(out, "\n"+res.Note)
			return err
		},
	}
	ctx.bindJSON(cmd, &asJSON)
	return cmd
}

func addPersonalSkillCommands(ctx *commandContext, skills *cobra.Command) {
	var listJSON bool
	list := &cobra.Command{
		Use:   "list",
		Short: "List the personal skills of the person who started this Orchestrator Cloud session",
		Args:  noArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			base, err := ctx.sessionPath("skills list")
			if err != nil {
				return err
			}
			var res struct {
				Skills []struct {
					Folder      string `json:"folder"`
					Preload     bool   `json:"preload"`
					Description string `json:"description"`
				} `json:"skills"`
			}
			if err := ctx.getJSON(cmd.Context(), base+"/personal-skills", &res); err != nil {
				return err
			}
			out := cmd.OutOrStdout()
			if listJSON {
				return writeJSON(out, res)
			}
			if len(res.Skills) == 0 {
				_, err := fmt.Fprintln(out, "no personal skills: the session's owner has none, or has not turned on skills in Cloud")
				return err
			}
			table := tabwriter.NewWriter(out, 0, 4, 2, ' ', 0)
			_, _ = fmt.Fprintln(table, "FOLDER\tPRELOADED\tDESCRIPTION")
			for _, s := range res.Skills {
				preloaded := "no"
				if s.Preload {
					preloaded = "yes"
				}
				_, _ = fmt.Fprintf(table, "%s\t%s\t%s\n", s.Folder, preloaded, strings.Join(strings.Fields(s.Description), " "))
			}
			return table.Flush()
		},
	}
	ctx.bindJSON(list, &listJSON)
	var fetchJSON bool
	fetch := &cobra.Command{
		Use:   "fetch <folder>",
		Short: "Download a personal skill whose stub this session has, and print its folder",
		Args:  usageArgs(cobra.ExactArgs(1)),
		RunE: func(cmd *cobra.Command, args []string) error {
			base, err := ctx.sessionPath("skills fetch")
			if err != nil {
				return err
			}
			var res struct {
				Path string `json:"path"`
			}
			if err := ctx.postJSON(cmd.Context(), base+"/personal-skills/"+url.PathEscape(args[0])+"/fetch", map[string]string{}, &res); err != nil {
				return err
			}
			if fetchJSON {
				return writeJSON(cmd.OutOrStdout(), res)
			}
			_, err = fmt.Fprintln(cmd.OutOrStdout(), res.Path)
			return err
		},
	}
	ctx.bindJSON(fetch, &fetchJSON)
	var folder string
	var saveJSON bool
	save := &cobra.Command{
		Use:   "save <dir>",
		Short: "Keep a skill made in this session in its owner's skill library",
		Args:  usageArgs(cobra.ExactArgs(1)),
		RunE: func(cmd *cobra.Command, args []string) error {
			base, err := ctx.sessionPath("skills save")
			if err != nil {
				return err
			}
			dir, err := filepath.Abs(args[0])
			if err != nil {
				return err
			}
			var res struct {
				Name   string `json:"name"`
				Files  int    `json:"files"`
				Folder string `json:"folder"`
			}
			if err := ctx.postJSON(cmd.Context(), base+"/personal-skills", map[string]string{"dir": dir, "folder": folder}, &res); err != nil {
				return err
			}
			if saveJSON {
				return writeJSON(cmd.OutOrStdout(), res)
			}
			_, err = fmt.Fprintf(cmd.OutOrStdout(), "saved %s (%d files) to your skill library as %q; new sessions get it\n", res.Name, res.Files, res.Folder)
			return err
		},
	}
	ctx.bindJSON(save, &saveJSON)
	save.Flags().StringVar(&folder, "folder", "", "Library folder name (default: the directory's name)")
	skills.AddCommand(list, fetch, save)
}

type repoRequest struct {
	ID         string `json:"id"`
	Repository string `json:"repository"`
	Status     string `json:"status"`
	Message    string `json:"message"`
}

func newRepoRequestCommand(ctx *commandContext) *cobra.Command {
	var action string
	var wait bool
	var timeout time.Duration
	var asJSON bool
	cmd := &cobra.Command{
		Use:   "repo-request <owner/repo>",
		Short: "Check a repository out beside this one in an Orchestrator Cloud session, asking for it when it is outside the project",
		Long: "Checks one of this session's project's repositories out beside this repository\n" +
			"(../REPO), on this session's branch. A repository outside the project is asked\n" +
			"for instead: the project's owner, or an admin of the organization, approves or\n" +
			"declines it, and once approved it is checked out the same way.",
		Args: usageArgs(cobra.ExactArgs(1)),
		RunE: func(cmd *cobra.Command, args []string) error {
			base, err := ctx.sessionPath("repo-request")
			if err != nil {
				return err
			}
			out := cmd.OutOrStdout()
			var res repoRequest
			if err := ctx.postSetupJSON(cmd.Context(), base+"/repo-requests", map[string]string{"repository": args[0], "action": action}, &res); err != nil {
				return err
			}
			if res.Status == "pending" && wait {
				if !asJSON {
					_, _ = fmt.Fprintf(out, "Waiting for the project's owner to decide on %s...\n", res.Repository)
				}
				deadline := time.Now().Add(timeout)
				for res.Status == "pending" {
					remaining := time.Until(deadline)
					if remaining <= 0 {
						if asJSON {
							if err := writeJSON(out, res); err != nil {
								return err
							}
						}
						return exitError{code: exitTimedOut, err: fmt.Errorf("%s is still waiting for a decision; run `ao repo-request %s --wait` again later", res.Repository, res.Repository)}
					}
					select {
					case <-cmd.Context().Done():
						return cmd.Context().Err()
					case <-time.After(min(repoRequestPoll, remaining)):
					}
					getCtx, cancel := context.WithDeadline(cmd.Context(), deadline)
					err := ctx.getJSON(getCtx, base+"/repo-requests/"+url.PathEscape(res.ID), &res)
					expired := getCtx.Err() != nil
					cancel()
					if err != nil && !expired {
						return err
					}
				}
			}
			if asJSON {
				if err := writeJSON(out, res); err != nil {
					return err
				}
			}
			if res.Status == "declined" {
				return errors.New(res.Message)
			}
			if asJSON {
				return nil
			}
			_, err = fmt.Fprintln(out, res.Message)
			return err
		},
	}
	ctx.bindJSON(cmd, &asJSON)
	cmd.Flags().StringVar(&action, "action", "other", "What the session needs to do there (push|pull_request|review|label|edit|other), shown to whoever decides")
	cmd.Flags().BoolVar(&wait, "wait", false, "Wait for the decision")
	cmd.Flags().DurationVar(&timeout, "timeout", 30*time.Minute, "How long --wait waits")
	return cmd
}

func newWorkerCommand(ctx *commandContext) *cobra.Command {
	cmd := &cobra.Command{
		Use:   "worker",
		Short: "Manage an Orchestrator Cloud session's workers",
		Args:  cobra.NoArgs,
		RunE:  func(cmd *cobra.Command, _ []string) error { return cmd.Help() },
	}
	var pauseJSON bool
	pause := &cobra.Command{
		Use:   "pause <worker-session-id>",
		Short: "Pause one of your workers whose task is over; its next message wakes it",
		Long: "Pauses one of your workers whose task is over, as idle pause does: its machine\n" +
			"is paused, its work and conversation are kept, and its next message (ao send),\n" +
			"CI feedback or other automation wakes it. Orchestrator refuses while the worker\n" +
			"is busy, has background work, or was used in the last 10 minutes; on a refusal\n" +
			"leave it running, since a quiet worker is paused on its own. Never wait or poll\n" +
			"to pause one. Pausing is not killing: use it instead of ao session kill for a worker\n" +
			"that is done for now.",
		Args: usageArgs(cobra.ExactArgs(1)),
		RunE: func(cmd *cobra.Command, args []string) error {
			if _, err := ctx.sessionPath("worker pause"); err != nil {
				return err
			}
			id := strings.TrimSpace(args[0])
			if err := ctx.postJSON(cmd.Context(), "sessions/"+url.PathEscape(id)+"/pause", map[string]string{}, nil); err != nil {
				return err
			}
			if pauseJSON {
				return writeJSON(cmd.OutOrStdout(), map[string]string{"session": id, "state": "pausing"})
			}
			_, err := fmt.Fprintf(cmd.OutOrStdout(), "worker %s pausing; its next message (ao send) or automation wakes it\n", id)
			return err
		},
	}
	ctx.bindJSON(pause, &pauseJSON)
	cmd.AddCommand(pause)
	return cmd
}
