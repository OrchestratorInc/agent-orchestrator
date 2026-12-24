package cli

import (
	"errors"
	"fmt"
	"net/url"
	"strconv"
	"strings"

	"github.com/spf13/cobra"
)

// mergePRRequest mirrors the daemon merge action request.
type mergePRRequest struct {
	PRURL           string `json:"prUrl"`
	ExpectedHeadSHA string `json:"expectedHeadSha"`
	Admin           bool   `json:"admin,omitempty"`
}

type mergePRResponse struct {
	OK       bool   `json:"ok"`
	PRNumber int    `json:"prNumber"`
	Method   string `json:"method"`
	// Queue is set when the base branch requires a merge queue: the daemon
	// added the PR to the queue instead of merging it.
	Queue *mergePRQueueEntry `json:"queue,omitempty"`
}

type mergePRQueueEntry struct {
	State    string `json:"state"`
	Position int    `json:"position"`
}

type resolveCommentsRequest struct {
	CommentIDs []string `json:"commentIds,omitempty"`
}

type resolveCommentsResponse struct {
	OK       bool `json:"ok"`
	Resolved int  `json:"resolved"`
}

func newPRCommand(ctx *commandContext) *cobra.Command {
	cmd := &cobra.Command{
		Use:   "pr",
		Short: "Manage pull requests",
	}
	cmd.AddCommand(newPRMergeCommand(ctx))
	cmd.AddCommand(newPRResolveCommentsCommand(ctx))
	return cmd
}

func newPRMergeCommand(ctx *commandContext) *cobra.Command {
	var prURL, expectedHeadSHA string
	var asJSON, admin bool
	cmd := &cobra.Command{
		Use:   "merge <pr-number>",
		Short: "Merge a pull request",
		Long: "Merge a tracked pull request at the exact head you reviewed. Both --url and " +
			"--expected-head-sha are required. The daemon rejects a changed head. By default it checks " +
			"readiness and uses the merge queue where required. With --admin, the CLI first confirms " +
			"admin merge access, then requests a direct merge subject to provider enforcement.",
		Args: usageArgs(cobra.ExactArgs(1)),
		RunE: func(cmd *cobra.Command, args []string) error {
			prNumber, err := normalizePRNumber(args[0])
			if err != nil {
				return err
			}
			req := mergePRRequest{
				PRURL:           strings.TrimSpace(prURL),
				ExpectedHeadSHA: strings.TrimSpace(expectedHeadSHA),
				Admin:           admin,
			}
			if req.PRURL == "" || req.ExpectedHeadSHA == "" {
				return usageError{errors.New("usage: --url and --expected-head-sha are required")}
			}
			path := "prs/" + url.PathEscape(prNumber)
			if admin {
				var access struct {
					CanMergeAsAdmin bool `json:"canMergeAsAdmin"`
				}
				if err := ctx.getJSON(cmd.Context(), path+"/merge-access?prUrl="+url.QueryEscape(req.PRURL), &access); err != nil {
					return err
				}
				if !access.CanMergeAsAdmin {
					return errors.New("could not confirm admin merge access for this pull request")
				}
			}
			var res mergePRResponse
			if err := ctx.postJSON(cmd.Context(), path+"/merge", req, &res); err != nil {
				return err
			}
			if asJSON {
				return writeJSON(cmd.OutOrStdout(), res)
			}
			if res.Queue != nil {
				if res.Queue.Position > 0 {
					_, err = fmt.Fprintf(cmd.OutOrStdout(), "added PR #%d to the merge queue at position %d\n", res.PRNumber, res.Queue.Position)
					return err
				}
				_, err = fmt.Fprintf(cmd.OutOrStdout(), "added PR #%d to the merge queue\n", res.PRNumber)
				return err
			}
			if method := strings.TrimSpace(res.Method); method != "" {
				_, err = fmt.Fprintf(cmd.OutOrStdout(), "merged PR #%d using %s\n", res.PRNumber, method)
				return err
			}
			_, err = fmt.Fprintf(cmd.OutOrStdout(), "merged PR #%d\n", res.PRNumber)
			return err
		},
	}
	cmd.Flags().StringVar(&prURL, "url", "", "Full URL of the tracked pull request (required)")
	cmd.Flags().StringVar(&expectedHeadSHA, "expected-head-sha", "", "Head commit SHA reviewed and approved for merge (required)")
	cmd.Flags().BoolVar(&admin, "admin", false, "Skip readiness checks and the merge queue after confirming admin merge access")
	ctx.bindJSON(cmd, &asJSON)
	return cmd
}

func newPRResolveCommentsCommand(ctx *commandContext) *cobra.Command {
	var asJSON bool
	cmd := &cobra.Command{
		Use:   "resolve-comments <pr-number> [comment-id...]",
		Short: "Resolve review threads on a pull request (by comment or thread id)",
		Args:  usageArgs(cobra.MinimumNArgs(1)),
		RunE: func(cmd *cobra.Command, args []string) error {
			prNumber, err := normalizePRNumber(args[0])
			if err != nil {
				return err
			}
			commentIDs := make([]string, 0, len(args)-1)
			for _, id := range args[1:] {
				id = strings.TrimSpace(id)
				if id == "" {
					return usageError{errors.New("comment id must not be blank")}
				}
				commentIDs = append(commentIDs, id)
			}
			var res resolveCommentsResponse
			if err := ctx.postJSON(
				cmd.Context(),
				"prs/"+url.PathEscape(prNumber)+"/resolve-comments",
				resolveCommentsRequest{CommentIDs: commentIDs},
				&res,
			); err != nil {
				return err
			}
			if asJSON {
				return writeJSON(cmd.OutOrStdout(), res)
			}
			_, err = fmt.Fprintf(cmd.OutOrStdout(), "resolved %d review thread(s) on PR #%s\n", res.Resolved, prNumber)
			return err
		},
	}
	ctx.bindJSON(cmd, &asJSON)
	return cmd
}

func normalizePRNumber(raw string) (string, error) {
	raw = strings.TrimPrefix(strings.TrimSpace(raw), "#")
	n, err := strconv.Atoi(raw)
	if err != nil || n <= 0 {
		return "", usageError{errors.New("PR number must be a positive integer")}
	}
	return strconv.Itoa(n), nil
}
