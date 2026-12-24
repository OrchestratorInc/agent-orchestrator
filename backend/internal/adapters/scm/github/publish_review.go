package github

import (
	"context"
	"encoding/json"
	"net/http"
	"strconv"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

var _ ports.SCMReviewPublisher = (*Provider)(nil)

// PublishReview posts a COMMENT review with inline comments. AO usually posts
// from the PR author's account, where GitHub refuses APPROVE and REQUEST_CHANGES.
func (p *Provider) PublishReview(ctx context.Context, request ports.SCMReviewPostRequest) (ports.SCMReviewPostResult, error) {
	if p == nil || p.client == nil {
		return ports.SCMReviewPostResult{}, errors.Errorf("github scm: review provider is not configured")
	}
	if err := validAttachmentRef(request.PR); err != nil {
		return ports.SCMReviewPostResult{}, err
	}
	if strings.TrimSpace(request.Body) == "" {
		return ports.SCMReviewPostResult{}, errors.Errorf("github scm: review body is required")
	}
	type reviewComment struct {
		Path string `json:"path"`
		Line int    `json:"line"`
		Side string `json:"side"`
		Body string `json:"body"`
	}
	payload := struct {
		CommitID string          `json:"commit_id,omitempty"`
		Body     string          `json:"body"`
		Event    string          `json:"event"`
		Comments []reviewComment `json:"comments,omitempty"`
	}{CommitID: request.CommitID, Body: request.Body, Event: "COMMENT"}
	for _, finding := range request.Findings {
		side := finding.Side
		if side == "" {
			side = "RIGHT"
		}
		payload.Comments = append(payload.Comments, reviewComment{Path: finding.Path, Line: finding.Line, Side: side, Body: finding.Body})
	}
	resp, err := p.client.doREST(ctx, http.MethodPost,
		repoPath(request.PR.Repo.Owner, request.PR.Repo.Name, "pulls", strconv.Itoa(request.PR.Number), "reviews"), nil, payload)
	if err != nil {
		return ports.SCMReviewPostResult{}, reviewPublishStatus(resp.StatusCode, err)
	}
	var result struct {
		ID      int64  `json:"id"`
		HTMLURL string `json:"html_url"`
	}
	if err := json.Unmarshal(resp.Body, &result); err != nil || result.ID <= 0 {
		return ports.SCMReviewPostResult{}, errors.Errorf("%w: github scm: review response has no id", ports.ErrSCMOutcomeUnknown)
	}
	return ports.SCMReviewPostResult{ID: strconv.FormatInt(result.ID, 10), URL: result.HTMLURL}, nil
}

// reviewPublishStatus keeps "maybe posted" apart from "refused": only a
// refusal may be retried without risking a second review.
func reviewPublishStatus(status int, err error) error {
	switch {
	case errors.Is(err, ErrAuthFailed) && status == 0:
		return err
	case status == 0 || status >= http.StatusInternalServerError:
		return errors.Errorf("%w: %w", ports.ErrSCMOutcomeUnknown, err)
	case status == http.StatusForbidden:
		return errors.Errorf("%w: %w", ports.ErrSCMForbidden, err)
	default:
		return mapMutationStatus(status, err)
	}
}
