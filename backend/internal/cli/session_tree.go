package cli

import (
	"errors"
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
		Short: "Show sessions nested by their recorded parent links, terminated sessions included",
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

type sessionSetParentRequest struct {
	ParentSessionID string `json:"parentSessionId"`
}

func newSessionSetParentCommand(ctx *commandContext) *cobra.Command {
	var clearLink, jsonOut bool
	cmd := &cobra.Command{
		Use:   "set-parent <id> [<parent-id>]",
		Short: "Record which session started a session",
		Long: `Record which session started <id>, for a session created before spawns
recorded it. The parent must exist and must not be <id> or a session <id>
started. --clear removes the link.`,
		Args: func(_ *cobra.Command, args []string) error {
			switch {
			case clearLink && len(args) != 1:
				return usageError{errors.New("set-parent --clear takes one session id")}
			case !clearLink && len(args) != 2:
				return usageError{errors.New("set-parent takes a session id and its parent's id, or --clear")}
			}
			return nil
		},
		RunE: func(cmd *cobra.Command, args []string) error {
			id, err := normalizeSessionID(args[0])
			if err != nil {
				return err
			}
			parent := ""
			if !clearLink {
				if parent, err = normalizeSessionID(args[1]); err != nil {
					return err
				}
			}
			var res sessionResponse
			if err := ctx.patchJSON(cmd.Context(), "sessions/"+url.PathEscape(id)+"/parent", sessionSetParentRequest{ParentSessionID: parent}, &res); err != nil {
				return err
			}
			if jsonOut {
				return writeJSON(cmd.OutOrStdout(), res)
			}
			if parent == "" {
				_, err = fmt.Fprintf(cmd.OutOrStdout(), "%s has no parent\n", id)
			} else {
				_, err = fmt.Fprintf(cmd.OutOrStdout(), "%s parent: %s\n", id, parent)
			}
			return err
		},
	}
	f := cmd.Flags()
	f.BoolVar(&clearLink, "clear", false, "Remove the session's parent")
	f.BoolVar(&jsonOut, "json", false, "Output as JSON")
	return cmd
}

func newSessionSetChildrenCommand(ctx *commandContext) *cobra.Command {
	return &cobra.Command{
		Use:   "set-children <parent-id> <child-id>...",
		Short: "Record that one session started several sessions",
		Long: `Make <parent-id> the parent of every <child-id>: set-parent for many
sessions at once. Each child is checked as set-parent checks it; one that is
refused is reported and the others still move.`,
		Args: func(_ *cobra.Command, args []string) error {
			if len(args) < 2 {
				return usageError{errors.New("set-children takes a parent session id and at least one child id")}
			}
			return nil
		},
		RunE: func(cmd *cobra.Command, args []string) error {
			parent, err := normalizeSessionID(args[0])
			if err != nil {
				return err
			}
			var failed []error
			for _, raw := range args[1:] {
				child, err := normalizeSessionID(raw)
				if err == nil {
					err = ctx.patchJSON(cmd.Context(), "sessions/"+url.PathEscape(child)+"/parent", sessionSetParentRequest{ParentSessionID: parent}, nil)
				}
				// --dry-run ends the command at its first change, with the verdict.
				var dry dryRunResult
				if errors.As(err, &dry) {
					return err
				}
				if err != nil {
					failed = append(failed, err)
					if _, werr := fmt.Fprintf(cmd.ErrOrStderr(), "%s: %v\n", raw, err); werr != nil {
						return werr
					}
					continue
				}
				if _, err := fmt.Fprintf(cmd.OutOrStdout(), "%s parent: %s\n", child, parent); err != nil {
					return err
				}
			}
			if len(failed) > 0 {
				return setChildrenError{summary: fmt.Sprintf("%d of %d sessions were not moved", len(failed), len(args)-1), errs: failed}
			}
			return nil
		},
	}
}

// setChildrenError says how many children were not moved. Each child's own
// error was printed as it happened, so only the summary is the message; the
// errors stay reachable, so a usage error still exits 2 and a refused grant 5.
type setChildrenError struct {
	summary string
	errs    []error
}

func (e setChildrenError) Error() string   { return e.summary }
func (e setChildrenError) Unwrap() []error { return e.errs }
