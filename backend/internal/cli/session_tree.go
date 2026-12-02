package cli

import (
	"fmt"
	"io"
	"net/url"
	"os"
	"sort"
	"strings"

	"github.com/spf13/cobra"
)

func newSessionTreeCommand(ctx *commandContext) *cobra.Command {
	var project string
	cmd := &cobra.Command{
		Use:   "tree",
		Short: "Show which session spawned which, terminated sessions included",
		Args:  noArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			params := url.Values{}
			if project != "" {
				params.Set("project", project)
			}
			var res sessionListResponse
			if err := ctx.getJSON(cmd.Context(), apiPath("sessions", params), &res); err != nil {
				return err
			}
			return writeSessionTree(cmd.OutOrStdout(), res.Sessions, strings.TrimSpace(os.Getenv("AO_SESSION_ID")))
		},
	}
	addSessionProjectFlag(cmd.Flags(), &project, "Filter by project ID")
	return cmd
}

// writeSessionTree prints each session under the session that spawned it. A
// session whose parent is not listed (none, deleted, or outside --project) is
// a root.
func writeSessionTree(out io.Writer, sessions []sessionDTO, current string) error {
	listed := make(map[string]bool, len(sessions))
	for _, sess := range sessions {
		listed[sess.ID] = true
	}
	children := make(map[string][]sessionDTO)
	for _, sess := range sessions {
		parent := sess.ParentSessionID
		if !listed[parent] {
			parent = ""
		}
		children[parent] = append(children[parent], sess)
	}
	var walk func(parent, indent string) error
	walk = func(parent, indent string) error {
		kids := children[parent]
		sort.Slice(kids, func(i, j int) bool {
			if !kids[i].CreatedAt.Equal(kids[j].CreatedAt) {
				return kids[i].CreatedAt.Before(kids[j].CreatedAt)
			}
			return kids[i].ID < kids[j].ID
		})
		for i, sess := range kids {
			branch, next := "|-- ", "|   "
			if i == len(kids)-1 {
				branch, next = "`-- ", "    "
			}
			if parent == "" {
				branch, next = "", ""
			}
			line := indent + branch + sess.ID
			if sess.DisplayName != "" {
				line += "  " + sess.DisplayName
			}
			if sess.IsTerminated {
				line += "  (terminated)"
			}
			if sess.ID == current {
				line += "  <- current"
			}
			if _, err := fmt.Fprintln(out, line); err != nil {
				return err
			}
			if err := walk(sess.ID, indent+next); err != nil {
				return err
			}
		}
		return nil
	}
	return walk("", "")
}
