package browser

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/approval"
	"github.com/aoagents/agent-orchestrator/backend/internal/browserruntime"
)

type siteRuleLister interface {
	SiteRules() []approval.SiteRule
}

// HandleRuntimeApprovalCheck evaluates one mid-script approval-check frame sent
// by a v4 browser runtime during an active "run" command. It never dispatches a
// command back over browser.sock (which would deadlock behind the running
// command's per-session chain); instead it relies on the target facts carried in
// req and requests an element crop via NeedImage only when the user will be
// prompted.
func (s *Service) HandleRuntimeApprovalCheck(
	ctx context.Context,
	req browserruntime.ApprovalCheckRequest,
) (browserruntime.ApprovalCheckReply, error) {
	switch strings.ToLower(strings.TrimSpace(req.Category)) {
	case "dom":
		if s.approvalsDisabled {
			return browserruntime.ApprovalCheckReply{Approved: true}, nil
		}
		return s.handleRuntimeDOMApproval(ctx, req), nil
	case "dialog":
		if s.approvalsDisabled {
			return browserruntime.ApprovalCheckReply{Approved: true}, nil
		}
		return s.handleRuntimeDialogApproval(ctx, req), nil
	case "script":
		if s.approvalsDisabled {
			return browserruntime.ApprovalCheckReply{Approved: true}, nil
		}
		return s.handleRuntimeScriptApproval(ctx, req), nil
	case "vault":
		return s.handleRuntimeVaultApproval(ctx, req), nil
	default:
		return browserruntime.ApprovalCheckReply{
			Approved: false,
			Code:     "BROWSER_ACTION_DENIED",
			Reason:   fmt.Sprintf("Unsupported browser approval category %q", req.Category),
		}, nil
	}
}

func (s *Service) handleRuntimeDOMApproval(
	ctx context.Context,
	req browserruntime.ApprovalCheckRequest,
) browserruntime.ApprovalCheckReply {
	if s.approvals == nil {
		if s.approvalsErr != nil {
			return browserruntime.ApprovalCheckReply{
				Approved: false,
				Code:     "BROWSER_APPROVAL_UNAVAILABLE",
				Reason:   "This action may need the user's approval, and approvals could not load on this machine, so it was not run",
			}
		}
		return browserruntime.ApprovalCheckReply{Approved: true}
	}
	mode := s.approvals.SessionMode(string(req.SessionID))
	if mode == approval.ModeOff {
		return browserruntime.ApprovalCheckReply{Approved: true}
	}

	rawAction := strings.ToLower(strings.TrimSpace(req.Action))
	var (
		normalizedAction string
		verdict          approval.Verdict
		target           approval.Target
	)
	switch rawAction {
	case "locator.clear", "clear",
		"locator.check", "check",
		"locator.uncheck", "uncheck",
		"locator.selectoption", "selectoption", "select":
		// Changing field values or selections is not consequential until submit.
		return browserruntime.ApprovalCheckReply{Approved: true}
	case "locator.press", "keyboard.press", "press":
		if !approval.IsActivationKey(req.Detail) {
			return browserruntime.ApprovalCheckReply{Approved: true}
		}
		normalizedAction = "press"
	case "locator.setinputfiles", "setinputfiles":
		normalizedAction = "setinputfiles"
		target = approvalTargetFromCheck(req, "click")
		verdict = approval.Verdict{
			NeedsApproval: true,
			Category:      approval.CategoryScript,
			Summary:       fileAttachRunSummary(target.Name, target.PageURL),
			Reason:        "Attaching local files shares files from this computer with the web page.",
		}
	case "locator.click", "click", "mouse.click", "locator.tap", "tap":
		normalizedAction = "click"
	case "locator.dblclick", "dblclick", "mouse.dblclick":
		normalizedAction = "dblclick"
	case "locator.dragto", "dragto", "drag":
		normalizedAction = "drag"
	default:
		return browserruntime.ApprovalCheckReply{
			Approved: false,
			Code:     "BROWSER_ACTION_DENIED",
			Reason:   fmt.Sprintf("Unsupported browser DOM approval action %q", req.Action),
		}
	}

	if normalizedAction != "setinputfiles" {
		target = approvalTargetFromCheck(req, normalizedAction)
		judged := target
		if normalizedAction == "drag" {
			// The drop lands on the target as a click would.
			judged.Action = "click"
		}
		verdict = approval.Classify(judged, mode)
		if normalizedAction == "drag" && verdict.NeedsApproval {
			verdict.Summary = dragRunSummary(req.Detail, target.Name, target.PageURL)
		}
		identified := req.Identified && (strings.TrimSpace(target.Role) != "" || strings.TrimSpace(target.Name) != "" || target.IsSubmit)
		if !verdict.NeedsApproval && (!identified || req.Partial) {
			// The element (or its form) could not be read: ask rather than guess.
			// Only an inspected unreadable element (e.g. <canvas>) may be remembered
			// for the site; a failed or partial inspection stays a script and always asks.
			category := approval.CategoryScript
			if !req.Partial && req.Target != nil && strings.TrimSpace(req.Target.Tag) != "" {
				category = approval.CategoryUnidentified
			}
			verdict = approval.Verdict{
				NeedsApproval: true,
				Category:      category,
				Summary:       unidentifiedRunSummary(normalizedAction, req.Detail, target.PageURL),
				Reason:        "Orchestrator could not read what this acts on, so it asks first.",
			}
		}
	}

	if !verdict.NeedsApproval {
		return browserruntime.ApprovalCheckReply{Approved: true}
	}

	site := approval.Site(target.PageURL)
	if req.HasRect && strings.TrimSpace(req.Image) == "" && !s.siteRuleCovers(site, verdict.Category) {
		return browserruntime.ApprovalCheckReply{
			Approved:  false,
			NeedImage: true,
		}
	}

	element := strings.TrimSpace(strings.TrimSpace(target.Role) + " " + quoted(target.Name))
	outcome, err := s.approvals.Request(ctx, approval.Request{
		Kind:      approval.KindBrowserAction,
		SessionID: string(req.SessionID),
		Site:      site,
		URL:       target.PageURL,
		PageTitle: target.PageTitle,
		Action:    verdict.Summary,
		Category:  verdict.Category,
		Reason:    verdict.Reason,
		Element:   element,
		Image:     req.Image,
		Timeout:   s.effectiveApprovalTimeout(),
	})
	return s.approvalOutcomeReply(outcome, err, verdict.Summary)
}

func (s *Service) handleRuntimeDialogApproval(
	ctx context.Context,
	req browserruntime.ApprovalCheckRequest,
) browserruntime.ApprovalCheckReply {
	if s.approvals == nil {
		if s.approvalsErr != nil {
			return browserruntime.ApprovalCheckReply{
				Approved: false,
				Code:     "BROWSER_APPROVAL_UNAVAILABLE",
				Reason:   "This action may need the user's approval, and approvals could not load on this machine, so it was not run",
			}
		}
		return browserruntime.ApprovalCheckReply{Approved: true}
	}
	mode := s.approvals.SessionMode(string(req.SessionID))
	if mode == approval.ModeOff {
		return browserruntime.ApprovalCheckReply{Approved: true}
	}
	kind, message := "", ""
	if req.Dialog != nil {
		kind = req.Dialog.Kind
		message = req.Dialog.Message
	}
	pageURL := firstNonEmpty(req.URL, targetPageURL(req.Target))
	pageTitle := firstNonEmpty(req.PageTitle, targetPageTitle(req.Target))
	verdict := approval.ClassifyDialog(kind, message, mode)
	if host := approval.Host(pageURL); host != "" && verdict.NeedsApproval {
		verdict.Summary += " on " + host
	}
	if !verdict.NeedsApproval {
		return browserruntime.ApprovalCheckReply{Approved: true}
	}
	outcome, err := s.approvals.Request(ctx, approval.Request{
		Kind:      approval.KindBrowserAction,
		SessionID: string(req.SessionID),
		Site:      approval.Site(pageURL),
		URL:       pageURL,
		PageTitle: pageTitle,
		Action:    verdict.Summary,
		Category:  verdict.Category,
		Reason:    verdict.Reason,
		Timeout:   s.effectiveApprovalTimeout(),
	})
	return s.approvalOutcomeReply(outcome, err, verdict.Summary)
}

func (s *Service) handleRuntimeScriptApproval(
	ctx context.Context,
	req browserruntime.ApprovalCheckRequest,
) browserruntime.ApprovalCheckReply {
	action := strings.ToLower(strings.TrimSpace(req.Action))
	if action != "fetch" {
		// Page JS evaluations (page.evaluate, evaluateInFrame, locator.evaluate,
		// waitForFunction) are allowed in both risky and every-submit modes.
		return browserruntime.ApprovalCheckReply{Approved: true}
	}
	method := strings.ToUpper(strings.TrimSpace(req.Method))
	if method == "" || method == "GET" || method == "HEAD" {
		return browserruntime.ApprovalCheckReply{Approved: true}
	}
	if s.approvals == nil {
		if s.approvalsErr != nil {
			return browserruntime.ApprovalCheckReply{
				Approved: false,
				Code:     "BROWSER_APPROVAL_UNAVAILABLE",
				Reason:   "This action may need the user's approval, and approvals could not load on this machine, so it was not run",
			}
		}
		return browserruntime.ApprovalCheckReply{Approved: true}
	}
	mode := s.approvals.SessionMode(string(req.SessionID))
	if mode == approval.ModeOff {
		return browserruntime.ApprovalCheckReply{Approved: true}
	}

	pageURL := firstNonEmpty(req.URL, targetPageURL(req.Target))
	pageTitle := firstNonEmpty(req.PageTitle, targetPageTitle(req.Target))
	summary := fmt.Sprintf("Send %s request", method)
	if host := approval.Host(pageURL); host != "" {
		summary += " to " + host
	}
	reason := fmt.Sprintf("This script wants to send a %s request with the browser session's cookies.", method)

	outcome, err := s.approvals.Request(ctx, approval.Request{
		Kind:      approval.KindBrowserAction,
		SessionID: string(req.SessionID),
		Site:      approval.Site(pageURL),
		URL:       pageURL,
		PageTitle: pageTitle,
		Action:    summary,
		Category:  approval.CategoryScript,
		Reason:    reason,
		Timeout:   s.effectiveApprovalTimeout(),
	})
	return s.approvalOutcomeReply(outcome, err, summary)
}

func (s *Service) handleRuntimeVaultApproval(
	ctx context.Context,
	req browserruntime.ApprovalCheckRequest,
) browserruntime.ApprovalCheckReply {
	if !s.approvalsDisabled && s.approvals == nil {
		return browserruntime.ApprovalCheckReply{
			Approved: false,
			Code:     "BROWSER_VAULT_UNAVAILABLE",
			Reason:   "Saved credentials need the approval prompt, which is unavailable",
		}
	}
	if s.sessions == nil {
		return browserruntime.ApprovalCheckReply{
			Approved: false,
			Code:     "BROWSER_VAULT_UNAVAILABLE",
			Reason:   "Saved credentials require a live session",
		}
	}
	session, err := s.sessions.Get(ctx, req.SessionID)
	if err != nil {
		return browserruntime.ApprovalCheckReply{
			Approved: false,
			Code:     "BROWSER_VAULT_UNAVAILABLE",
			Reason:   "Could not verify the session for saved credentials",
		}
	}
	if session.IsTerminated {
		return browserruntime.ApprovalCheckReply{
			Approved: false,
			Code:     "SESSION_TERMINATED",
			Reason:   "Session is terminated",
		}
	}
	if req.Vault == nil || len(req.Vault.Description) == 0 {
		return browserruntime.ApprovalCheckReply{
			Approved: false,
			Code:     "BROWSER_VAULT_UNAVAILABLE",
			Reason:   "The browser could not describe the saved credential",
		}
	}
	var description vaultDescription
	raw, err := json.Marshal(req.Vault.Description)
	if err != nil || json.Unmarshal(raw, &description) != nil {
		return browserruntime.ApprovalCheckReply{
			Approved: false,
			Code:     "BROWSER_VAULT_UNAVAILABLE",
			Reason:   "The browser could not describe the saved credential",
		}
	}
	if description.Item == nil {
		if len(description.Candidates) > 0 {
			return browserruntime.ApprovalCheckReply{
				Approved: true,
				Vault: &browserruntime.ApprovalCheckVaultReply{
					Origin:     description.Origin,
					ProjectID:  string(session.ProjectID),
					Candidates: description.Candidates,
				},
			}
		}
		return browserruntime.ApprovalCheckReply{
			Approved: false,
			Code:     "BROWSER_VAULT_NO_MATCH",
			Reason:   "No saved credential matches this page",
		}
	}
	if s.approvalsDisabled {
		return browserruntime.ApprovalCheckReply{
			Approved: true,
			Vault: &browserruntime.ApprovalCheckVaultReply{
				ApprovedOrigin: description.Origin,
				Origin:         description.Origin,
				ItemID:         description.Item.ID,
				ProjectID:      string(session.ProjectID),
			},
		}
	}

	vaultAction := strings.ToLower(strings.TrimSpace(req.Vault.Action))
	summary := fmt.Sprintf("Sign in to %s as %s with saved %q", description.Origin, description.Item.Username, description.Item.Label)
	if field := strings.TrimSpace(req.Vault.Field); (vaultAction == "fill-secret" || vaultAction == "fillsecret" || vaultAction == "vault.fillsecret") && field != "" {
		summary = fmt.Sprintf("Fill the saved %s for %s (%q) on %s", field, description.Item.Username, description.Item.Label, description.Origin)
	}
	site := savedLoginSite(description.Origin, description.Item)
	reason := "An agent wants to sign in with a saved password. Orchestrator types it; the agent never sees it."
	if loopbackOrigin(description.Origin) {
		site = ""
		reason = "This site is on this computer, where any local program (including one an agent starts) can answer, so Orchestrator asks every time. The agent never sees the password."
	}

	outcome, err := s.approvals.Request(ctx, approval.Request{
		Kind:      approval.KindSavedLogin,
		SessionID: string(session.ID),
		Site:      site,
		URL:       description.PageURL,
		PageTitle: description.PageTitle,
		Action:    summary,
		Category:  approval.CategoryCredential,
		Reason:    reason,
		Timeout:   s.effectiveApprovalTimeout(),
	})
	if err != nil || !outcome.Allowed() {
		return s.approvalOutcomeReply(outcome, err, summary)
	}
	return browserruntime.ApprovalCheckReply{
		Approved: true,
		Vault: &browserruntime.ApprovalCheckVaultReply{
			ApprovedOrigin: description.Origin,
			Origin:         description.Origin,
			ItemID:         description.Item.ID,
			ProjectID:      string(session.ProjectID),
		},
	}
}

func (s *Service) effectiveApprovalTimeout() time.Duration {
	if s.approvalTimeout > 0 {
		return s.approvalTimeout
	}
	return DefaultApprovalTimeout
}

func (s *Service) siteRuleCovers(site, category string) bool {
	if site == "" || category == "" || category == approval.CategoryScript {
		return false
	}
	lister, ok := s.approvals.(siteRuleLister)
	if !ok {
		return false
	}
	for _, rule := range lister.SiteRules() {
		if rule.Site == site && rule.Category == category {
			return true
		}
	}
	return false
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

func approvalTargetFromCheck(req browserruntime.ApprovalCheckRequest, action string) approval.Target {
	target := approval.Target{
		Action:    action,
		Key:       strings.TrimSpace(req.Detail),
		PageURL:   strings.TrimSpace(req.URL),
		PageTitle: strings.TrimSpace(req.PageTitle),
	}
	if req.Target != nil {
		target.Role = req.Target.Role
		target.Name = req.Target.Name
		target.Tag = req.Target.Tag
		target.InputType = req.Target.InputType
		target.Href = req.Target.Href
		target.IsSubmit = req.Target.IsSubmit
		target.FormAction = req.Target.FormAction
		target.FormMethod = req.Target.FormMethod
		target.FormHasPayment = req.Target.FormHasPayment
		target.FormHasPassword = req.Target.FormHasPassword
		target.FormHasNewPassword = req.Target.FormHasNewPassword
		target.SubmitName = req.Target.SubmitName
		if target.PageURL == "" {
			target.PageURL = strings.TrimSpace(req.Target.PageURL)
		}
		if target.PageTitle == "" {
			target.PageTitle = strings.TrimSpace(req.Target.PageTitle)
		}
	}
	return target
}

func targetPageURL(t *browserruntime.ApprovalCheckTarget) string {
	if t == nil {
		return ""
	}
	return strings.TrimSpace(t.PageURL)
}

func targetPageTitle(t *browserruntime.ApprovalCheckTarget) string {
	if t == nil {
		return ""
	}
	return strings.TrimSpace(t.PageTitle)
}

func firstNonEmpty(values ...string) string {
	for _, value := range values {
		if trimmed := strings.TrimSpace(value); trimmed != "" {
			return trimmed
		}
	}
	return ""
}

func dragRunSummary(source, targetName, pageURL string) string {
	src := strings.TrimSpace(source)
	if src == "" {
		src = "element"
	}
	text := fmt.Sprintf("Drag %s onto %q", src, strings.TrimSpace(targetName))
	if host := approval.Host(pageURL); host != "" {
		text += " on " + host
	}
	return text
}

func fileAttachRunSummary(targetName, pageURL string) string {
	label := strings.TrimSpace(targetName)
	text := "Attach local files"
	if label != "" {
		text = fmt.Sprintf("Attach local files to %q", label)
	}
	if host := approval.Host(pageURL); host != "" {
		text += " on " + host
	}
	return text
}

func unidentifiedRunSummary(action, detail, pageURL string) string {
	detail = strings.TrimSpace(detail)
	var text string
	switch action {
	case "press":
		if detail != "" {
			text = fmt.Sprintf("Press %s", detail)
		} else {
			text = "Press key"
		}
	case "drag":
		if detail != "" {
			text = fmt.Sprintf("Drag %s onto unidentified element", detail)
		} else {
			text = "Drag onto unidentified element"
		}
	default:
		verb := "Click"
		if action == "dblclick" {
			verb = "Double-click"
		}
		if detail != "" {
			text = fmt.Sprintf("%s at %s", verb, detail)
		} else {
			text = fmt.Sprintf("%s unidentified element", verb)
		}
	}
	if host := approval.Host(pageURL); host != "" {
		text += " on " + host
	}
	return text
}
