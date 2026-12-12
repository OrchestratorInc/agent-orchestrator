package browser

import (
	"context"
	"fmt"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/approval"
	"github.com/aoagents/agent-orchestrator/backend/internal/browserruntime"
)

type siteRuleLister interface {
	SiteRules() []approval.SiteRule
}

// runApprovalCategories are the verdict categories the browser engine may ask
// about; anything else is refused.
var runApprovalCategories = map[string]struct{}{
	approval.CategoryPayment: {}, approval.CategoryMessage: {}, approval.CategoryPublish: {},
	approval.CategoryDelete: {}, approval.CategorySecurity: {}, approval.CategoryAccount: {},
	approval.CategorySubmit: {}, approval.CategoryCredential: {}, approval.CategoryScript: {},
	approval.CategoryUnidentified: {},
}

// HandleRuntimeApprovalCheck answers one approval prompt a v4 browser runtime
// sends during a "run" command. The browser engine has already classified the
// action as needing the user, so this only asks through the approval gate
// (which applies site rules, timeouts, and the audit log). It never dispatches
// a command back over browser.sock, which would deadlock behind the running
// command.
func (s *Service) HandleRuntimeApprovalCheck(
	ctx context.Context,
	req browserruntime.ApprovalCheckRequest,
) (browserruntime.ApprovalCheckReply, error) {
	if s.approvals == nil {
		if s.approvalsErr != nil {
			return browserruntime.ApprovalCheckReply{ //nolint:nilerr // the refusal travels in the reply, not as a transport error
				Approved: false,
				Code:     "BROWSER_APPROVAL_UNAVAILABLE",
				Reason:   "This action may need the user's approval, and approvals could not load on this machine, so it was not run",
			}, nil
		}
		return browserruntime.ApprovalCheckReply{Approved: true}, nil
	}
	if s.approvals.SessionMode(string(req.SessionID)) == approval.ModeOff {
		return browserruntime.ApprovalCheckReply{Approved: true}, nil
	}
	category := strings.ToLower(strings.TrimSpace(req.Category))
	action := strings.TrimSpace(req.Action)
	if _, ok := runApprovalCategories[category]; !ok || action == "" {
		return browserruntime.ApprovalCheckReply{
			Approved: false,
			Code:     "BROWSER_ACTION_DENIED",
			Reason:   fmt.Sprintf("Unsupported browser approval request (category %q, action %q)", req.Category, req.Action),
		}, nil
	}
	url := strings.TrimSpace(req.URL)
	outcome, err := s.approvals.Request(ctx, approval.Request{
		Kind:      approval.KindBrowserAction,
		SessionID: string(req.SessionID),
		Site:      approval.Site(url),
		URL:       url,
		PageTitle: strings.TrimSpace(req.PageTitle),
		Action:    action,
		Category:  category,
		Reason:    strings.TrimSpace(req.Reason),
		Element:   strings.TrimSpace(req.Element),
		Image:     req.Image,
		Timeout:   s.effectiveApprovalTimeout(),
	})
	return s.approvalOutcomeReply(outcome, err, action), nil
}

func (s *Service) effectiveApprovalTimeout() time.Duration {
	if s.approvalTimeout > 0 {
		return s.approvalTimeout
	}
	return DefaultApprovalTimeout
}

func (s *Service) approvalOutcomeReply(outcome approval.Outcome, err error, summary string) browserruntime.ApprovalCheckReply {
	if err != nil {
		return browserruntime.ApprovalCheckReply{
			Approved: false,
			Code:     "BROWSER_APPROVAL_UNAVAILABLE",
			Reason:   err.Error(),
		}
	}
	if outcome.Allowed() {
		return browserruntime.ApprovalCheckReply{Approved: true}
	}
	if outcome.Decision == approval.DecisionCancelled {
		return browserruntime.ApprovalCheckReply{
			Approved: false,
			Code:     "BROWSER_ACTION_DENIED",
			Reason:   fmt.Sprintf("The approval request for %s was cancelled before a decision was made.", summary),
		}
	}
	refusal := approvalRefusal(outcome.Decision, summary, s.effectiveApprovalTimeout())
	return browserruntime.ApprovalCheckReply{
		Approved: false,
		TimedOut: outcome.Decision == approval.DecisionTimeout,
		Code:     refusal.api.Code,
		Reason:   refusal.api.Message,
	}
}
