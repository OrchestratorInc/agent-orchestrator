package cli

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"text/tabwriter"
	"time"

	"github.com/spf13/cobra"
	"github.com/spf13/pflag"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	aoprocess "github.com/aoagents/agent-orchestrator/backend/internal/process"
)

const (
	reviewSubmitRetryWindow   = 30 * time.Second
	reviewSubmitRetryInterval = 250 * time.Millisecond
)

// reviewRun mirrors the daemon's domain.ReviewRun for the CLI client.
type reviewRun struct {
	ID             string          `json:"id"`
	ReviewID       string          `json:"reviewId"`
	SessionID      string          `json:"sessionId"`
	BatchID        string          `json:"batchId"`
	Harness        string          `json:"harness"`
	PRURL          string          `json:"prUrl"`
	TargetSHA      string          `json:"targetSha"`
	Status         string          `json:"status"`
	Verdict        string          `json:"verdict"`
	Body           string          `json:"body"`
	GithubReviewID string          `json:"githubReviewId"`
	Findings       []reviewComment `json:"findings,omitempty"`
	PublishState   string          `json:"publishState,omitempty"`
	PublishError   string          `json:"publishError,omitempty"`
	CreatedAt      time.Time       `json:"createdAt"`
	DeliveredAt    *time.Time      `json:"deliveredAt,omitempty"`
	// Worker notice fields mirror domain.ReviewRun: the "review done" message
	// state and its last failed delivery.
	WorkerNotice            string     `json:"workerNotice,omitempty"`
	WorkerNoticeAttempts    int        `json:"workerNoticeAttempts,omitempty"`
	WorkerNoticeError       string     `json:"workerNoticeError,omitempty"`
	WorkerNoticeAttemptedAt *time.Time `json:"workerNoticeAttemptedAt,omitempty"`
	FailureReason           string     `json:"failureReason,omitempty"`
	CancelledBy             string     `json:"cancelledBy,omitempty"`
	// ReviewerModel is nil from a daemon too old to report it.
	ReviewerModel  *string `json:"reviewerModel,omitempty"`
	ReviewerEffort string  `json:"reviewerEffort,omitempty"`
	Instructions   string  `json:"instructions,omitempty"`
}

type reviewState struct {
	PRURL       string     `json:"prUrl"`
	PRNumber    int        `json:"prNumber"`
	Title       string     `json:"title"`
	TargetSHA   string     `json:"targetSha"`
	Status      string     `json:"status"`
	LatestRun   *reviewRun `json:"latestRun,omitempty"`
	PreviousRun *reviewRun `json:"previousRun,omitempty"`
}

type listReviewsResponse struct {
	ReviewerHandleID    string                      `json:"reviewerHandleId"`
	Reviews             []reviewState               `json:"reviews"`
	UnsubmittedMessages *[]unsubmittedReviewMessage `json:"unsubmittedMessages,omitempty"`
}

type unsubmittedReviewMessage struct {
	RunID     string    `json:"runId"`
	PRURL     string    `json:"prUrl"`
	TargetSHA string    `json:"targetSha"`
	Harness   string    `json:"harness"`
	CreatedAt time.Time `json:"createdAt"`
	Message   string    `json:"message"`
}

// triggerReviewResponse mirrors controllers.TriggerReviewResponse: Created
// reports whether a new pass started, and the runs name which reviewer and
// commit it covers.
type triggerReviewResponse struct {
	Created           bool          `json:"created"`
	AutoInjectEnabled bool          `json:"autoInjectEnabled"`
	Runs              []reviewRun   `json:"runs"`
	Reviews           []reviewState `json:"reviews"`
}

// triggerReviewRequest mirrors controllers.TriggerReviewRequest.
type triggerReviewRequest struct {
	Harness            string             `json:"harness,omitempty"`
	AgentConfig        *reviewAgentConfig `json:"agentConfig,omitempty"`
	PRURL              string             `json:"prUrl,omitempty"`
	RequesterSessionID string             `json:"requesterSessionId,omitempty"`
	Source             string             `json:"source,omitempty"`
	RejectReviewedHead bool               `json:"rejectReviewedHead,omitempty"`
	Rerun              bool               `json:"rerun,omitempty"`
	EnableAutoInject   bool               `json:"enableAutoInject,omitempty"`
	Instructions       string             `json:"instructions,omitempty"`
}

// reviewAgentConfig mirrors the model/effort subset of domain.AgentConfig a
// reviewer pass may override.
type reviewAgentConfig struct {
	Model  string `json:"model,omitempty"`
	Effort string `json:"effort,omitempty"`
}

// reviewRunResponse mirrors controllers.ReviewRunResponse.
type reviewRunResponse struct {
	Review           reviewRun   `json:"review"`
	Reviews          []reviewRun `json:"reviews"`
	ReviewerHandleID string      `json:"reviewerHandleId"`
}

// reviewComment mirrors domain.ReviewFinding.
type reviewComment struct {
	Path string `json:"path"`
	Line int    `json:"line"`
	Side string `json:"side,omitempty"`
	Body string `json:"body"`
}

// submitReviewItem mirrors controllers.SubmitReviewItem.
type submitReviewItem struct {
	RunID          string          `json:"runId"`
	Verdict        string          `json:"verdict"`
	Body           string          `json:"body,omitempty"`
	Comments       []reviewComment `json:"comments,omitempty"`
	GithubReviewID string          `json:"githubReviewId,omitempty"`
}

// submitReviewRequest mirrors controllers.SubmitReviewInput.
type submitReviewRequest struct {
	RunID          string             `json:"runId,omitempty"`
	Verdict        string             `json:"verdict,omitempty"`
	Body           string             `json:"body,omitempty"`
	Comments       []reviewComment    `json:"comments,omitempty"`
	GithubReviewID string             `json:"githubReviewId,omitempty"`
	Reviews        []submitReviewItem `json:"reviews,omitempty"`
}

type reviewSubmitOptions struct {
	session       string
	runID         string
	verdict       string
	body          string
	bodyJSON      string
	reviewID      string
	reviews       string
	commentPaths  []string
	commentLines  []string
	commentBodies []string
}

type reviewSessionOptions struct {
	session string
}

type reviewTriggerOptions struct {
	session  string
	prURL    string
	harness  string
	model    string
	effort   string
	rerun    bool
	noInject bool
	json     bool

	instructions string
}

// envReviewSessionID is set only inside reviewer panes (see
// review.agentLauncher.runtimeEnv). Reviewers review; they never start reviews.
const envReviewSessionID = "AO_REVIEW_SESSION_ID"

// reviewTargetSession resolves the worker session a review command acts on:
// the explicit argument or --session, otherwise the calling AO session.
func reviewTargetSession(args []string, flag string) string {
	if len(args) == 1 {
		return strings.TrimSpace(args[0])
	}
	if session := strings.TrimSpace(flag); session != "" {
		return session
	}
	return strings.TrimSpace(os.Getenv("AO_SESSION_ID"))
}

type reviewListOptions struct {
	json        bool
	unsubmitted bool
}

func newReviewCommand(ctx *commandContext) *cobra.Command {
	cmd := &cobra.Command{
		Use:   "review",
		Short: "Manage Orchestrator code reviews of a worker's PR",
	}
	cmd.AddCommand(newReviewListCommand(ctx))
	cmd.AddCommand(newReviewSubmitCommand(ctx))
	cmd.AddCommand(newReviewPostGitHubCommand(ctx))
	cmd.AddCommand(newReviewCancelCommand(ctx))
	cmd.AddCommand(newReviewTriggerCommand(ctx))
	return cmd
}

// OpenCode's shell policy can match a fixed command but cannot validate an
// endpoint inside a wildcard. Read both values as data and invoke gh by argv.
var reviewEndpoint = regexp.MustCompile(`^` + ports.ReviewEndpointPattern + `$`)

func newReviewPostGitHubCommand(ctx *commandContext) *cobra.Command {
	var session string
	cmd := &cobra.Command{
		Use:    "post-github",
		Short:  "Post a GitHub pull request review from JSON on stdin",
		Hidden: true,
		Args:   cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			if err := ctx.refuseReviewerHost("post GitHub review"); err != nil {
				return err
			}
			var request struct {
				Endpoint string          `json:"endpoint"`
				RunID    string          `json:"runId"`
				Review   json.RawMessage `json:"review"`
			}
			if err := json.NewDecoder(cmd.InOrStdin()).Decode(&request); err != nil {
				return fmt.Errorf("read GitHub review: %w", err)
			}
			if !reviewEndpoint.MatchString(request.Endpoint) || strings.Contains(request.Endpoint, "/../") || strings.Contains(request.Endpoint, "/./") {
				return errors.New("expected a GitHub pull request reviews endpoint")
			}
			var fields map[string]json.RawMessage
			if err := json.Unmarshal(request.Review, &fields); err != nil || string(fields["event"]) != `"COMMENT"` {
				return errors.New("expected a GitHub COMMENT review")
			}
			// OpenCode V2 task prompts still use the endpoint-only form.
			// Even an empty explicit flag opts in to the run guard, so Codex
			// and Agy cannot fall back when a shell strips all reviewer environment.
			explicit := cmd.Flags().Changed("session")
			harness := os.Getenv("AO_REVIEW_HARNESS")
			if explicit || request.RunID != "" || harness == string(domain.ReviewerCodex) || harness == string(domain.ReviewerAgy) {
				worker := strings.TrimSpace(os.Getenv("AO_REVIEW_WORKER_SESSION_ID"))
				if explicit {
					requested := strings.TrimSpace(session)
					if worker != "" && requested != "" && requested != worker {
						return errors.New("check review run before posting: --session does not match the reviewer worker")
					}
					worker = requested
				}
				var commitID string
				_ = json.Unmarshal(fields["commit_id"], &commitID)
				if err := ctx.checkReviewPostRun(cmd.Context(), worker, request.RunID, request.Endpoint, commitID); err != nil {
					return fmt.Errorf("check review run before posting: %w", err)
				}
			}
			review, err := markReviewBody(fields, request.RunID)
			if err != nil {
				return fmt.Errorf("read GitHub review: %w", err)
			}
			post := aoprocess.CommandContext(cmd.Context(), "gh", "api", "--method", "POST", request.Endpoint, "--input", "-", "--jq", ".id")
			post.Stdin = bytes.NewReader(review)
			post.Stdout, post.Stderr = cmd.OutOrStdout(), cmd.ErrOrStderr()
			return post.Run()
		},
	}
	cmd.Flags().StringVar(&session, "session", "", "Worker session ID for the review run")
	return cmd
}

// markReviewBody appends AO's reviewer marker to the review body, so the
// worker's feedback relay can tell this review from a person's.
func markReviewBody(fields map[string]json.RawMessage, runID string) ([]byte, error) {
	var body string
	if raw, ok := fields["body"]; ok {
		if err := json.Unmarshal(raw, &body); err != nil {
			return nil, err
		}
	}
	if !domain.HasReviewRunMarker(body) {
		if body != "" {
			body += "\n\n"
		}
		body += domain.ReviewRunMarker(runID)
	}
	encoded, err := json.Marshal(body)
	if err != nil {
		return nil, err
	}
	fields["body"] = encoded
	return json.Marshal(fields)
}

// checkReviewPostRun rejects work left in a persistent reviewer's chat after
// its run became terminal. Submit already checks this, but it runs after gh.
func (c *commandContext) checkReviewPostRun(ctx context.Context, worker, runID, endpoint, commitID string) error {
	if worker == "" || runID == "" || commitID == "" {
		return errors.New("review worker, runId and commit_id are required")
	}
	var res struct {
		Runs []reviewRun `json:"runs"`
	}
	if err := c.getReviewJSON(ctx, "sessions/"+url.PathEscape(worker)+"/reviews", &res); err != nil {
		return err
	}
	for _, run := range res.Runs {
		if run.ID != runID || run.SessionID != worker {
			continue
		}
		switch domain.ReviewRunStatus(run.Status) {
		case domain.ReviewRunLaunching, domain.ReviewRunRunning:
			// The endpoint was already validated; match it and the commit to
			// this run so a stale task cannot borrow a current run's ID.
			parts := strings.Split(endpoint, "/")
			pr, err := url.Parse(run.PRURL)
			if err != nil || !strings.EqualFold(strings.TrimSuffix(pr.Path, "/"), "/"+parts[1]+"/"+parts[2]+"/pull/"+parts[4]) ||
				!strings.EqualFold(run.TargetSHA, commitID) {
				return fmt.Errorf("GitHub review does not match the PR and commit for run %q", runID)
			}
			return nil
		}
		break
	}
	return fmt.Errorf("review run %q is not active; skip this task", runID)
}

func newReviewListCommand(ctx *commandContext) *cobra.Command {
	var opts reviewListOptions
	cmd := &cobra.Command{
		Use:     "ls [worker-session-id]",
		Aliases: []string{"list"},
		Short:   "List reviews for a worker session (default: this session)",
		Args:    atMostOneArg,
		RunE: func(cmd *cobra.Command, args []string) error {
			session := reviewTargetSession(args, "")
			if session == "" {
				return usageError{errors.New("usage: worker session id is required outside an Orchestrator-managed session")}
			}
			var res listReviewsResponse
			path := "sessions/" + url.PathEscape(session) + "/reviews"
			if opts.unsubmitted {
				path += "?unsubmittedMessages=true"
			}
			if err := ctx.getJSON(cmd.Context(), path, &res); err != nil {
				return err
			}
			if opts.unsubmitted && res.UnsubmittedMessages == nil {
				return errors.New("this Orchestrator is older than the ao command and cannot return unsubmitted reviewer messages; update it and try again")
			}
			if opts.json {
				return writeJSON(cmd.OutOrStdout(), res)
			}
			if err := writeReviewList(cmd, session, res); err != nil || !opts.unsubmitted {
				return err
			}
			return writeUnsubmittedReviewMessages(cmd.OutOrStdout(), session, *res.UnsubmittedMessages)
		},
	}
	cmd.Flags().BoolVar(&opts.unsubmitted, "unsubmitted", false, "Also show the full last message of each Chat review that ended without submitting (not a review result)")
	ctx.bindJSON(cmd, &opts.json)
	return cmd
}

func newReviewSubmitCommand(ctx *commandContext) *cobra.Command {
	var opts reviewSubmitOptions
	cmd := &cobra.Command{
		Use:   "submit [worker-session-id]",
		Short: "Record a reviewer's result for a worker's PR",
		Args:  atMostOneArg,
		RunE: func(cmd *cobra.Command, args []string) error {
			return ctx.submitReview(cmd, args, opts)
		},
	}
	// Reviewer agents routinely spell flags with underscores (--review_id) rather
	// than hyphens (--review-id); normalize so both resolve to the same flag.
	cmd.Flags().SetNormalizeFunc(func(_ *pflag.FlagSet, name string) pflag.NormalizedName {
		return pflag.NormalizedName(strings.ReplaceAll(name, "_", "-"))
	})
	cmd.Flags().StringVar(&opts.session, "session", "", "Worker session id (or pass it as the positional argument)")
	cmd.Flags().StringVar(&opts.runID, "run", "", "Review run id (required)")
	cmd.Flags().StringVar(&opts.verdict, "verdict", "", "Review verdict: approved or changes_requested (required)")
	cmd.Flags().StringVar(&opts.body, "body", "", "Review body: a path to a Markdown file, or - to read from stdin (so nothing is written into the worktree)")
	cmd.Flags().StringVar(&opts.bodyJSON, "body-json", "", "Review body as one JSON string (a path, or - to read from stdin), so a shell-restricted reviewer can escape any character")
	cmd.Flags().StringVar(&opts.reviewID, "review-id", "", "Id of the GitHub PR review just posted (the .id from the gh api POST that created the review)")
	cmd.Flags().StringVar(&opts.reviews, "reviews", "", "JSON review results array or object: a path, or - to read from stdin")
	cmd.Flags().StringArrayVar(&opts.commentPaths, "comment-path", nil, "File of one inline comment; repeat with --comment-line and --comment-body for each comment")
	cmd.Flags().StringArrayVar(&opts.commentLines, "comment-line", nil, "Line in the PR's version of the file for the matching --comment-path, or LEFT:<n> for a deleted line")
	cmd.Flags().StringArrayVar(&opts.commentBodies, "comment-body", nil, "Text of the matching inline comment")
	return markJSON(cmd)
}

// refuseReviewerHost rejects --host from a reviewer process. Its worker
// binding (AO_REVIEW_WORKER_SESSION_ID) names a session on this machine, and
// reviewer permission rules match commands by prefix, so an appended --host
// could otherwise post to or record on a same-named worker on another host.
func (c *commandContext) refuseReviewerHost(action string) error {
	if strings.TrimSpace(c.host) == "" || strings.TrimSpace(os.Getenv("AO_REVIEW_WORKER_SESSION_ID")) == "" {
		return nil
	}
	return exitError{code: exitRefused, err: errors.New(action + ": --host is refused for a reviewer bound to a local worker")}
}

func (c *commandContext) submitReview(cmd *cobra.Command, args []string, opts reviewSubmitOptions) error {
	if err := c.refuseReviewerHost("submit review"); err != nil {
		return err
	}
	session := strings.TrimSpace(opts.session)
	if len(args) == 1 {
		session = strings.TrimSpace(args[0])
	}
	if session == "" {
		return usageError{errors.New("usage: worker session id is required (positional or --session)")}
	}
	if reviewerWorker := strings.TrimSpace(os.Getenv("AO_REVIEW_WORKER_SESSION_ID")); reviewerWorker != "" && session != reviewerWorker {
		return errors.New("submit review: target worker does not match the reviewer worker")
	}
	bodyJSONPath := strings.TrimSpace(opts.bodyJSON)
	if cmd.Flags().Changed("body-json") && bodyJSONPath == "" {
		return usageError{errors.New("usage: --body-json requires a non-blank path or - for stdin")}
	}
	if strings.TrimSpace(opts.reviews) != "" {
		return c.submitReviewBatch(cmd, session, opts)
	}
	runID := strings.TrimSpace(opts.runID)
	if runID == "" {
		return usageError{errors.New("usage: --run is required")}
	}
	verdict := strings.TrimSpace(opts.verdict)
	if verdict == "" {
		return usageError{errors.New("usage: --verdict is required (approved or changes_requested)")}
	}
	bodyPath := strings.TrimSpace(opts.body)
	if bodyPath != "" && bodyJSONPath != "" {
		return usageError{errors.New("usage: use either --body or --body-json, not both")}
	}
	var body string
	if path := bodyPath + bodyJSONPath; path != "" {
		var raw []byte
		var err error
		if path == "-" {
			// Read the review from stdin so the reviewer never has to write a file
			// into its checkout (where it could be committed onto the worker branch).
			raw, err = io.ReadAll(cmd.InOrStdin())
		} else {
			raw, err = os.ReadFile(path)
		}
		if err != nil {
			return usageError{fmt.Errorf("read review body: %w", err)}
		}
		body = string(raw)
		// A JSON string lets a reviewer whose shell rejects characters such as
		// $ or | spell them as \u escapes inside a single-quoted printf.
		if bodyJSONPath != "" {
			// Unmarshal leaves a string unchanged for a bare null, so decode
			// through a pointer to tell null apart from the string "null".
			var decoded *string
			if err := json.Unmarshal(raw, &decoded); err != nil {
				return usageError{fmt.Errorf("read review body: --body-json expects one JSON string: %w", err)}
			}
			if decoded == nil {
				return usageError{errors.New("read review body: --body-json expects one JSON string, got null")}
			}
			body = *decoded
		}
	}
	comments, err := reviewComments(opts)
	if err != nil {
		return err
	}
	reviewID := strings.TrimSpace(opts.reviewID)
	path := "sessions/" + url.PathEscape(session) + "/reviews/submit"
	var res reviewRunResponse
	if err := c.postReviewJSON(cmd.Context(), path, submitReviewRequest{RunID: runID, Verdict: verdict, Body: body, Comments: comments, GithubReviewID: reviewID}, &res); err != nil {
		return err
	}
	// A submit response always carries the recorded run's ID and verdict; a
	// structurally valid but half-populated result is a broken contract, not
	// a success to print.
	if strings.TrimSpace(res.Review.ID) == "" || strings.TrimSpace(res.Review.Verdict) == "" {
		return fmt.Errorf("daemon returned empty review result for %s", session)
	}
	recorded, unposted := publishOutcome(fmt.Sprintf("recorded %s review for %s", res.Review.Verdict, session), res.Review)
	if unposted != nil && !c.json {
		return unposted
	}
	if err := c.printResult(cmd.OutOrStdout(), res, recorded); err != nil {
		return err
	}
	return unposted
}

// publishOutcome adds Orchestrator's GitHub post to a recorded-review line. A
// refused post is an error, so the reviewer corrects its comments and resubmits.
func publishOutcome(recorded string, run reviewRun) (string, error) {
	switch run.PublishState {
	case "published":
		return recorded + "; posted GitHub review " + run.GithubReviewID, nil
	case "uncertain":
		return recorded + "; the GitHub post may or may not have gone through, so do not submit again: " + run.PublishError, nil
	case "pending", "publishing":
		return "", fmt.Errorf("%s, but its GitHub post is still in progress. Wait a few seconds and run the same command again", recorded)
	case "failed":
		return "", fmt.Errorf("%s, but GitHub refused the review: %s. If it names an inline comment, fix that comment (its line must be in the PR diff) and run the same command again", recorded, run.PublishError)
	}
	return recorded, nil
}

// reviewComments pairs the repeated --comment-* flags into inline comments.
func reviewComments(opts reviewSubmitOptions) ([]reviewComment, error) {
	n := len(opts.commentPaths)
	if len(opts.commentLines) != n || len(opts.commentBodies) != n {
		return nil, usageError{errors.New("usage: give --comment-path, --comment-line and --comment-body once for each inline comment")}
	}
	comments := make([]reviewComment, 0, n)
	for i := range n {
		comment := reviewComment{Path: opts.commentPaths[i], Body: strings.TrimSpace(opts.commentBodies[i])}
		line, deleted := strings.CutPrefix(strings.TrimSpace(opts.commentLines[i]), "LEFT:")
		if deleted {
			comment.Side = "LEFT"
		}
		comment.Line, _ = strconv.Atoi(line)
		if strings.TrimSpace(comment.Path) == "" || comment.Line <= 0 || comment.Body == "" {
			return nil, usageError{fmt.Errorf("usage: inline comment %d needs a file, a line above 0 and a body", i+1)}
		}
		comments = append(comments, comment)
	}
	return comments, nil
}

func (c *commandContext) submitReviewBatch(cmd *cobra.Command, session string, opts reviewSubmitOptions) error {
	if strings.TrimSpace(opts.runID) != "" || strings.TrimSpace(opts.verdict) != "" || strings.TrimSpace(opts.body) != "" || strings.TrimSpace(opts.bodyJSON) != "" || strings.TrimSpace(opts.reviewID) != "" || len(opts.commentPaths)+len(opts.commentLines)+len(opts.commentBodies) > 0 {
		return usageError{errors.New("usage: --reviews cannot be combined with --run, --verdict, --body, --body-json, --review-id, or --comment-*; put comments in each review's \"comments\"")}
	}
	reviews, err := readReviewItems(cmd, strings.TrimSpace(opts.reviews))
	if err != nil {
		return err
	}
	path := "sessions/" + url.PathEscape(session) + "/reviews/submit"
	var res reviewRunResponse
	if err := c.postReviewJSON(cmd.Context(), path, submitReviewRequest{Reviews: reviews}, &res); err != nil {
		return err
	}
	// Batch success is the recorded runs array: every returned entry must
	// carry its run ID and verdict. An empty array falls back to requiring
	// a fully-populated single review. Anything less is a broken contract,
	// not a success to print.
	if len(res.Reviews) > 0 {
		for _, run := range res.Reviews {
			if strings.TrimSpace(run.ID) == "" || strings.TrimSpace(run.Verdict) == "" {
				return fmt.Errorf("daemon returned empty review result for %s", session)
			}
		}
	} else if strings.TrimSpace(res.Review.ID) == "" || strings.TrimSpace(res.Review.Verdict) == "" {
		return fmt.Errorf("daemon returned empty review result for %s", session)
	}
	count := len(res.Reviews)
	if count == 0 {
		count = len(reviews)
	}
	recorded := fmt.Sprintf("recorded %d review(s) for %s", count, session)
	var unposted []error
	for _, run := range res.Reviews {
		if run.PublishState == "" {
			continue
		}
		outcome, err := publishOutcome(fmt.Sprintf("recorded %s review run %s", run.Verdict, run.ID), run)
		if err != nil {
			unposted = append(unposted, err)
			continue
		}
		recorded += "\n" + outcome
	}
	if err := c.printResult(cmd.OutOrStdout(), res, recorded); err != nil {
		return err
	}
	return errors.Join(unposted...)
}

// getReviewJSON retries transport-level daemon unavailability while checking
// active review run state so a brief daemon restart does not abort GitHub
// posting or discard the reviewer's verdict.
func (c *commandContext) getReviewJSON(ctx context.Context, path string, out any) error {
	return c.retryReviewDaemon(ctx, func(attemptCtx context.Context) error {
		return c.getJSON(attemptCtx, path, out)
	}, func(lastErr error) error {
		return fmt.Errorf("%w; Orchestrator remained temporarily unavailable after retrying for %s", lastErr, reviewSubmitRetryWindow)
	})
}

// postReviewJSON retries only transport-level daemon unavailability. The
// service accepts an identical completed result idempotently, so replay is safe
// even when a connection drops after the daemon committed the first request.
// Validation/API errors still return immediately and are never retried.
func (c *commandContext) postReviewJSON(ctx context.Context, path string, body submitReviewRequest, out *reviewRunResponse) error {
	return c.retryReviewDaemon(ctx, func(attemptCtx context.Context) error {
		return c.postJSON(attemptCtx, path, body, out)
	}, func(lastErr error) error {
		return fmt.Errorf("%w; could not confirm the review result after retrying for %s. It may already be recorded; retry with the same review results", lastErr, reviewSubmitRetryWindow)
	})
}

func (c *commandContext) retryReviewDaemon(ctx context.Context, call func(context.Context) error, onTimeout func(error) error) error {
	retryCtx, cancel := context.WithTimeout(ctx, reviewSubmitRetryWindow)
	defer cancel()

	var lastErr error
	for {
		// The window limits retries, not a submit that is still posting to GitHub.
		err := call(ctx)
		if err == nil {
			return nil
		}
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if !errors.Is(err, errDaemonUnavailable) {
			return err
		}
		lastErr = err
		if retryCtx.Err() != nil {
			return onTimeout(lastErr)
		}

		// Deps.Sleep keeps this loop deterministic in unit tests. The short
		// interval bounds cancellation latency without adding a retry goroutine.
		c.deps.Sleep(reviewSubmitRetryInterval)
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if retryCtx.Err() != nil {
			return onTimeout(lastErr)
		}
	}
}

func newReviewCancelCommand(ctx *commandContext) *cobra.Command {
	var opts reviewSessionOptions
	cmd := &cobra.Command{
		Use:     "cancel [worker-session-id]",
		Aliases: []string{"stop"},
		Short:   "Cancel every running review for a worker's PR (default: this session)",
		Args:    atMostOneArg,
		RunE: func(cmd *cobra.Command, args []string) error {
			return ctx.stopReview(cmd, args, opts)
		},
	}
	cmd.Flags().StringVar(&opts.session, "session", "", "Worker session id (or pass it as the positional argument)")
	return markJSON(cmd)
}

func newReviewTriggerCommand(ctx *commandContext) *cobra.Command {
	var opts reviewTriggerOptions
	cmd := &cobra.Command{
		Use:     "trigger [worker-session-id]",
		Aliases: []string{"execute", "restart"},
		Short:   "Start an Orchestrator review of a worker's PR (default: this session's PR)",
		Long: `Start an independent Orchestrator reviewer on the worker session's open PR heads.

With no session argument the calling Orchestrator-managed session is reviewed, so a
worker can request a review of its own PR. Orchestrator fetches the session's
PRs fresh from the provider first, so the pass reviews the commit really on the
PR. Right after opening a PR, pass --pr <url>: Orchestrator attaches it to the
session if it does not track it yet (never taking it from another active
session) and reviews only it. The reviewer defaults to the session's reviewer
choice, then the project's reviewer config, then the project's default worker
agent and model; --agent, --model, and --effort override it for this pass only.
A pass-only --agent override reviewer retires from the session's pane once its
pass ends. "ao agent models <agent>" lists the models --model takes. A named
agent, model or effort is used exactly or the command fails before anything
starts.

--instructions tells the reviewer what to look at in this pass, for example
"only the recovery and permission logic". The reviewer answers each area with a
conclusion or says it could not verify it. It does not change the reviewer's
rules, how it decides the verdict, or any later review.

A head that is already being reviewed, or already has a review, is not reviewed
again: the command fails and says why. Pass --rerun to review the same commit
again, or to add a different --agent alongside one that is still running.

The worker session's review auto-inject is turned on so the reviewer's inline
review comments are delivered to the worker; pass --no-inject to leave that
setting unchanged. Orchestrator's review is internal: an approval is not a
GitHub approval and does not authorize merging.`,
		Args: atMostOneArg,
		RunE: func(cmd *cobra.Command, args []string) error {
			return ctx.triggerReview(cmd, args, opts)
		},
	}
	f := cmd.Flags()
	f.SetNormalizeFunc(func(_ *pflag.FlagSet, name string) pflag.NormalizedName {
		if name == "agent" {
			name = "harness"
		}
		return pflag.NormalizedName(name)
	})
	f.StringVar(&opts.session, "session", "", "Worker session id (or pass it positionally; default: this Orchestrator-managed session)")
	f.StringVar(&opts.prURL, "pr", "", "Review only this pull request URL, attaching it to the session if Orchestrator does not track it yet (default: every eligible PR on the session)")
	f.StringVar(&opts.harness, "harness", "", "Reviewer agent / --agent for this pass only (e.g. claude-code, codex)")
	f.StringVar(&opts.model, "model", "", "Reviewer model for this pass only")
	f.StringVar(&opts.effort, "effort", "", "Reviewer reasoning effort for this pass only")
	f.StringVar(&opts.instructions, "instructions", "", "What this pass should focus on, or - to read it from stdin (at most 4000 characters)")
	f.BoolVar(&opts.rerun, "rerun", false, "Review heads that already have a review again, or add another reviewer alongside a running one")
	f.BoolVar(&opts.noInject, "no-inject", false, "Leave the session's review auto-inject setting unchanged")
	ctx.bindJSON(cmd, &opts.json)
	return cmd
}

func (c *commandContext) triggerReview(cmd *cobra.Command, args []string, opts reviewTriggerOptions) error {
	if strings.TrimSpace(os.Getenv(envReviewSessionID)) != "" {
		return usageError{errors.New("ao review trigger cannot run inside a reviewer: reviewers review the requested PR and submit with `ao review submit`; they never start reviews")}
	}
	session := reviewTargetSession(args, opts.session)
	if session == "" {
		return usageError{errors.New("usage: worker session id is required (positional or --session) outside an Orchestrator-managed session")}
	}
	req := triggerReviewRequest{
		Harness:            strings.TrimSpace(opts.harness),
		PRURL:              strings.TrimSpace(opts.prURL),
		RejectReviewedHead: !opts.rerun,
		Rerun:              opts.rerun,
		EnableAutoInject:   !opts.noInject,
	}
	if model, effort := strings.TrimSpace(opts.model), strings.TrimSpace(opts.effort); model != "" || effort != "" {
		req.AgentConfig = &reviewAgentConfig{Model: model, Effort: effort}
	}
	if cmd.Flags().Changed("instructions") {
		raw := opts.instructions
		if raw == "-" {
			body, err := io.ReadAll(cmd.InOrStdin())
			if err != nil {
				return usageError{fmt.Errorf("read instructions: %w", err)}
			}
			raw = string(body)
		}
		text, err := domain.NormalizeReviewInstructions(raw)
		if err != nil {
			return usageError{err}
		}
		if text == "" {
			return usageError{errors.New("--instructions is empty; leave it out for a full review")}
		}
		req.Instructions = text
	}
	// A request from inside an AO session (a worker reviewing its own PR, or an
	// orchestrator) is labelled as such, so it is never mistaken for a person.
	if requester := strings.TrimSpace(os.Getenv("AO_SESSION_ID")); requester != "" {
		req.RequesterSessionID = requester
		req.Source = "agent"
	}
	path := "sessions/" + url.PathEscape(session) + "/reviews/trigger"
	var res triggerReviewResponse
	if err := c.postJSON(cmd.Context(), path, req, &res); err != nil {
		return err
	}
	out := cmd.OutOrStdout()
	mismatch := reviewReceiptMismatch(session, req, res)
	if opts.json {
		return errors.Join(writeJSON(out, res), mismatch)
	}
	if mismatch != nil {
		return mismatch
	}
	if !res.Created {
		// Only reachable from an older daemon that ignores the same-commit
		// policy; a current daemon answers 409 instead.
		_, err := fmt.Fprintf(out, "reused the existing review for %s\n", session)
		return err
	}
	if _, err := fmt.Fprintf(out, "started a new review for %s\n", session); err != nil {
		return err
	}
	for _, run := range triggeredRuns(res) {
		if _, err := fmt.Fprintf(out, "  %s reviewing %s at %s (run %s)\n", run.Harness, run.PRURL, shortReviewSHA(run.TargetSHA), run.ID); err != nil {
			return err
		}
		if _, err := fmt.Fprint(out, reviewReceiptDetails(req, run)); err != nil {
			return err
		}
	}
	switch {
	case res.AutoInjectEnabled:
		_, err := fmt.Fprintf(out, "turned on review auto-inject for %s; the reviewer's comments will be delivered to the session, and `ao review ls` shows the verdict\n", session)
		return err
	case opts.noInject:
		_, err := fmt.Fprintf(out, "left review auto-inject unchanged for %s; check results with `ao review ls %s`\n", session, session)
		return err
	}
	return nil
}

// reviewReceiptMismatch reports a started review that is not the one asked
// for. A current daemon refuses before starting anything; an older one ignores
// what it does not know, and that must not read as success.
func reviewReceiptMismatch(session string, req triggerReviewRequest, res triggerReviewResponse) error {
	var wrong []string
	add := func(what, want, got string) {
		if got == "" {
			got = "not confirmed"
		}
		wrong = append(wrong, fmt.Sprintf("%s: asked for %s, got %s", what, want, got))
	}
	runs := triggeredRuns(res)
	if len(runs) == 0 && req.Instructions != "" {
		add("instructions", "a focus", "")
	}
	for _, run := range runs {
		if req.PRURL != "" && !samePullRequest(run.PRURL, req.PRURL) {
			add("pull request", req.PRURL, run.PRURL)
		}
		if req.Harness != "" && run.Harness != req.Harness {
			add("agent", req.Harness, run.Harness)
		}
		if cfg := req.AgentConfig; cfg != nil && run.ReviewerModel != nil {
			agentDefault := strings.EqualFold(cfg.Model, "default") && *run.ReviewerModel == ""
			if cfg.Model != "" && !agentDefault && !strings.EqualFold(*run.ReviewerModel, cfg.Model) {
				add("model", cfg.Model, *run.ReviewerModel)
			}
			if cfg.Effort != "" && !strings.EqualFold(run.ReviewerEffort, cfg.Effort) {
				add("effort", cfg.Effort, run.ReviewerEffort)
			}
		}
		if req.Instructions != "" && run.Instructions != req.Instructions {
			add("instructions", "a focus", "")
		}
	}
	if len(wrong) == 0 {
		return nil
	}
	return fmt.Errorf("a review of %s started, but not as asked (%s). This Orchestrator is probably older than the ao command; stop the review with `ao review cancel %s`, update, and try again",
		session, strings.Join(wrong, "; "), session)
}

var githubPullRequest = regexp.MustCompile(`^https?://(?:api\.)?([^/]+)/(?:api/v3/)?(?:repos/)?([^/]+/[^/]+)/pulls?/(\d+)$`)

// samePullRequest compares two URLs of a pull request, web or GitHub API. Two
// kinds of URL that cannot be compared pass; a missing one does not.
func samePullRequest(got, want string) bool {
	clean := func(raw string) string {
		url := strings.ToLower(strings.TrimRight(strings.TrimSpace(raw), "/"))
		return githubPullRequest.ReplaceAllString(url, "$1/$2#$3")
	}
	got, want = clean(got), clean(want)
	known := func(ref string) bool {
		return strings.Contains(ref, "#") || strings.Contains(ref, "/-/merge_requests/")
	}
	return got == want || (got != "" && (!known(got) || !known(want)))
}

// reviewReceiptDetails names what the pass really runs on.
func reviewReceiptDetails(req triggerReviewRequest, run reviewRun) string {
	model := "not reported by this Orchestrator version"
	if cfg := req.AgentConfig; run.ReviewerModel == nil && cfg != nil {
		if asked := strings.Join(strings.Fields(cfg.Model+" "+cfg.Effort), ", "); asked != "" {
			model = "asked for " + asked + "; not confirmed by this Orchestrator version"
		}
	}
	if run.ReviewerModel != nil {
		model = *run.ReviewerModel
		if model == "" {
			model = "the agent's default"
		}
	}
	details := "    model: " + domain.SanitizeControlChars(model)
	if run.ReviewerEffort != "" {
		details += ", effort: " + domain.SanitizeControlChars(run.ReviewerEffort)
	}
	details += "\n"
	if run.Instructions != "" {
		details += "    focus: " + domain.CapSingleLine(domain.SanitizeControlChars(run.Instructions), 200) + "\n"
	}
	return details
}

// reviewRunActive mirrors domain.ReviewRunStatus.IsActive for the CLI's
// hand-mirrored DTOs.
func reviewRunActive(status string) bool {
	switch status {
	case "queued", "launching", "running", "cancelling":
		return true
	default:
		return false
	}
}

// triggeredRuns returns the passes this trigger started. The daemon lists them
// first, as one batch; without a batch, the active passes stand in.
func triggeredRuns(res triggerReviewResponse) []reviewRun {
	var out []reviewRun
	if res.Created && len(res.Runs) > 0 && res.Runs[0].BatchID != "" {
		for _, run := range res.Runs {
			if run.BatchID == res.Runs[0].BatchID {
				out = append(out, run)
			}
		}
		return out
	}
	for _, review := range res.Reviews {
		if review.LatestRun != nil && reviewRunActive(review.LatestRun.Status) {
			out = append(out, *review.LatestRun)
		}
	}
	return out
}

func shortReviewSHA(sha string) string {
	if len(sha) > 12 {
		return sha[:12]
	}
	return sha
}

func (c *commandContext) stopReview(cmd *cobra.Command, args []string, opts reviewSessionOptions) error {
	session := reviewTargetSession(args, opts.session)
	if session == "" {
		return usageError{errors.New("usage: worker session id is required (positional or --session) outside an Orchestrator-managed session")}
	}
	path := "sessions/" + url.PathEscape(session) + "/reviews/cancel"
	if err := c.postJSON(cmd.Context(), path, struct{}{}, nil); err != nil {
		return err
	}
	return c.printResult(cmd.OutOrStdout(), map[string]any{"sessionId": session, "cancelled": true}, "cancelled review for "+session)
}

func writeReviewList(cmd *cobra.Command, session string, res listReviewsResponse) error {
	out := cmd.OutOrStdout()
	if len(res.Reviews) == 0 {
		_, err := fmt.Fprintf(out, "No reviews found for %s.\n", session)
		return err
	}

	tw := tabwriter.NewWriter(out, 0, 4, 2, ' ', 0)
	if _, err := fmt.Fprintln(tw, "PR\tSTATUS\tRUN\tVERDICT\tTITLE"); err != nil {
		return err
	}
	for _, review := range res.Reviews {
		verdict := "-"
		if review.LatestRun != nil && review.LatestRun.Verdict != "" {
			verdict = review.LatestRun.Verdict
		}
		if _, err := fmt.Fprintf(tw, "#%d\t%s\t%s\t%s\t%s\n", review.PRNumber, review.Status, reviewRunLabel(review.LatestRun), verdict, review.Title); err != nil {
			return err
		}
	}
	if err := tw.Flush(); err != nil {
		return err
	}
	// Surface underlying failure details for failed review passes that ended without submitting.
	for _, review := range res.Reviews {
		run := review.LatestRun
		if run == nil || run.Status != "failed" || run.Body == "" {
			continue
		}
		detail := domain.SanitizeControlChars(strings.TrimSpace(run.Body))
		if detail != "" {
			if _, err := fmt.Fprintf(out, "#%d: review run %s failed: %s\n", review.PRNumber, run.ID, detail); err != nil {
				return err
			}
		}
	}
	if res.UnsubmittedMessages == nil && slices.ContainsFunc(res.Reviews, func(review reviewState) bool {
		return review.LatestRun != nil && review.LatestRun.FailureReason == "turn_ended_without_submit"
	}) {
		if _, err := fmt.Fprintln(out, "If a Chat reviewer left an unsubmitted message, add --unsubmitted to read it all."); err != nil {
			return err
		}
	}
	// A "review done" message the worker has not received yet is easy to
	// miss; name the run and why its last delivery failed.
	for _, review := range res.Reviews {
		run := review.LatestRun
		if run == nil || run.WorkerNoticeError == "" {
			continue
		}
		var state string
		switch run.WorkerNotice {
		case "pending":
			state = "not delivered yet"
		case "failed":
			state = "not delivered, gave up"
		default:
			continue
		}
		// The error comes from the worker's runtime; strip control characters
		// before writing it to the terminal.
		reason := domain.SanitizeControlChars(run.WorkerNoticeError)
		if _, err := fmt.Fprintf(out, "#%d: review done message for run %s %s after %d failed attempt(s): %s\n", review.PRNumber, run.ID, state, run.WorkerNoticeAttempts, reason); err != nil {
			return err
		}
	}
	return nil
}

// Indented so reviewer text cannot pass as the command's own output.
func writeUnsubmittedReviewMessages(out io.Writer, session string, messages []unsubmittedReviewMessage) error {
	if len(messages) == 0 {
		_, err := fmt.Fprintf(out, "No unsubmitted reviewer messages for %s.\n", session)
		return err
	}
	for _, m := range messages {
		text := strings.NewReplacer("\r\n", "\n", "\r", "\n").Replace(domain.SanitizeShownText(m.Message))
		text = "    " + strings.ReplaceAll(strings.Trim(text, "\n"), "\n", "\n    ")
		if _, err := fmt.Fprintf(out, "\nUnsubmitted reviewer message (not a submitted review, no verdict)\nRun: %s (%s, %s)\nPR: %s\nCommit: %s\n\n%s\n",
			m.RunID, m.Harness, m.CreatedAt.UTC().Format(time.RFC3339), domain.SanitizeControlChars(m.PRURL), domain.SanitizeControlChars(m.TargetSHA), text); err != nil {
			return err
		}
	}
	return nil
}

// reviewRunLabel names the latest pass's state, with the daemon's reason code
// for a failed pass so a person can tell a launch problem from a reviewer that
// stopped without submitting.
func reviewRunLabel(run *reviewRun) string {
	switch {
	case run == nil || run.Status == "":
		return "-"
	case run.Status == "failed" && run.FailureReason != "":
		return "failed (" + run.FailureReason + ")"
	default:
		return run.Status
	}
}

func readReviewItems(cmd *cobra.Command, path string) ([]submitReviewItem, error) {
	var raw []byte
	var err error
	if path == "-" {
		raw, err = io.ReadAll(cmd.InOrStdin())
	} else {
		raw, err = os.ReadFile(path)
	}
	if err != nil {
		return nil, usageError{fmt.Errorf("read review results: %w", err)}
	}
	var req submitReviewRequest
	if err := json.Unmarshal(raw, &req); err == nil && len(req.Reviews) > 0 {
		return req.Reviews, nil
	}
	var reviews []submitReviewItem
	if err := json.Unmarshal(raw, &reviews); err != nil {
		return nil, usageError{fmt.Errorf("decode review results JSON: %w", err)}
	}
	if len(reviews) == 0 {
		return nil, usageError{errors.New("usage: --reviews requires at least one review result")}
	}
	return reviews, nil
}
