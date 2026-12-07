package browser

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/url"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/approval"
	"github.com/aoagents/agent-orchestrator/backend/internal/browserruntime"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
)

// vaultDescribeAction asks the panel which saved credential a fill would use,
// without any secret. It is internal: agents cannot call it.
const vaultDescribeAction = "vault-describe"

// A saved-login prompt that follows a login request shares the command's
// budget with it: loginFillReserve is kept back for the fill itself, and with
// less than minSecondPrompt left the user is not asked at all.
const (
	loginFillReserve = 15 * time.Second
	minSecondPrompt  = 10 * time.Second
)

// credentialActions type vault secrets into the page. The browser runtime that
// shows the page resolves the secret itself; only an item id travels here.
var credentialActions = map[string]struct{}{"fill-secret": {}, "login": {}}

type vaultDescription struct {
	Origin     string        `json:"origin"`
	PageURL    string        `json:"pageUrl"`
	PageTitle  string        `json:"pageTitle"`
	Item       *vaultItemRef `json:"item"`
	Candidates []interface{} `json:"candidates"`
}

type vaultItemRef struct {
	ID       string `json:"id"`
	Label    string `json:"label"`
	Username string `json:"username"`
}

// credentialPreflight scopes a credential action to the session's project and
// asks the user before every first use per origin. It returns the arguments to
// dispatch, or a final result (a candidate list) that needs no fill.
func (s *Service) credentialPreflight(
	ctx context.Context,
	session domain.Session,
	rt runtime,
	action string,
	args map[string]interface{},
) (map[string]interface{}, *browserruntime.Result, error) {
	if s.approvals == nil {
		return nil, nil, apierr.Invalid("BROWSER_VAULT_UNAVAILABLE", "Saved credentials need the approval prompt, which is unavailable", nil)
	}
	// The project and the approved origin come from the session record and
	// the user's decision, never from the caller. A standalone session has no
	// project; the panel then allows only items scoped to all projects.
	stamped := make(map[string]interface{}, len(args)+2)
	for key, value := range args {
		if key != "approvedOrigin" {
			stamped[key] = value
		}
	}
	stamped["projectId"] = string(session.ProjectID)

	description, requestID, err := describeCredential(ctx, session, rt, action, stamped)
	if err != nil {
		return nil, nil, err
	}
	// The user saved a login from the login request just now, for this fill:
	// asking again whether to use it would be a second prompt for one
	// decision. Only that exact item on that origin skips the prompt; any
	// other item, or a page that moved, still asks.
	consentedOrigin, consentedItem := "", ""
	if description.Item == nil && len(description.Candidates) == 0 {
		missing := description
		answer, savedItem, err := s.requestMissingLogin(ctx, session, missing)
		if err != nil {
			return nil, nil, err
		}
		if answer == approval.DecisionSignedIn {
			return nil, &browserruntime.Result{RequestID: requestID, Value: map[string]interface{}{
				"filled": []interface{}{}, "origin": missing.Origin, "signedInByUser": true,
			}}, nil
		}
		description, requestID, err = describeCredential(ctx, session, rt, action, stamped)
		if err != nil {
			return nil, nil, err
		}
		if description.Item == nil && len(description.Candidates) == 0 {
			return nil, nil, apierr.Invalid("BROWSER_VAULT_NO_MATCH", fmt.Sprintf("The login the user saved for %s does not match this page now (it may have navigated). Ask the user how to proceed.", missing.Origin), nil)
		}
		consentedOrigin, consentedItem = missing.Origin, savedItem
	}
	if description.Item == nil {
		return nil, &browserruntime.Result{RequestID: requestID, Value: map[string]interface{}{
			"filled": []interface{}{}, "origin": description.Origin, "candidates": description.Candidates,
		}}, nil
	}
	// A site on this computer always asks (see below), even right after a save.
	if consentedItem != "" && description.Origin == consentedOrigin && description.Item.ID == consentedItem && !loopbackOrigin(description.Origin) {
		stamped["approvedOrigin"] = description.Origin
		stamped["itemId"] = description.Item.ID
		return stamped, nil, nil
	}

	summary := fmt.Sprintf("Sign in to %s as %s with saved %q", description.Origin, description.Item.Username, description.Item.Label)
	if field, _ := stamped["field"].(string); action == "fill-secret" && field != "" {
		summary = fmt.Sprintf("Fill the saved %s for %s (%q) on %s", field, description.Item.Username, description.Item.Label, description.Origin)
	}
	// Credentials always need the user's yes for a new origin, whatever the
	// session's approval mode. The rule key is one saved login on one exact
	// origin: "always allow" for alice never covers another port, nor another
	// login saved later for the same site (an admin account, say).
	site := savedLoginSite(description.Origin, description.Item)
	reason := "An agent wants to sign in with a saved password. Orchestrator types it; the agent never sees it."
	// A site on this computer (localhost, 127.0.0.0/8, [::1]) can be served by
	// any local program, including one an agent starts, over HTTP or with a
	// dev certificate. Never offer or honour "always allow" there: an empty
	// site hides the option and the gate never stores or matches a rule.
	if loopbackOrigin(description.Origin) {
		site = ""
		reason = "This site is on this computer, where any local program (including one an agent starts) can answer, so Orchestrator asks every time. The agent never sees the password."
	}
	timeout := s.approvalTimeout
	if consentedOrigin != "" {
		// The login request already spent part of this command's budget
		// (approval.BrowserCommandBudget). Ask for no longer than what is left,
		// less time for the fill, so an unanswered card ends as a clean
		// timeout instead of a cancelled command.
		if deadline, ok := ctx.Deadline(); ok {
			left := time.Until(deadline) - loginFillReserve
			if left < minSecondPrompt {
				return nil, nil, &ApprovalError{Decision: approval.DecisionTimeout, Summary: summary, api: apierr.Forbidden(
					"BROWSER_APPROVAL_TIMEOUT",
					fmt.Sprintf("%s needs the user's approval in Orchestrator, but this command used its time waiting for the login, so it was not performed. Run the login command again; the user will be asked then.", summary),
				)}
			}
			timeout = min(timeout, left)
		}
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
		Timeout:   timeout,
	})
	if err != nil {
		return nil, nil, err
	}
	if !outcome.Allowed() {
		return nil, nil, approvalRefusal(outcome.Decision, summary, timeout)
	}
	stamped["approvedOrigin"] = description.Origin
	stamped["itemId"] = description.Item.ID
	return stamped, nil, nil
}

// describeCredential asks the panel which saved credential a fill would use,
// without any secret.
func describeCredential(ctx context.Context, session domain.Session, rt runtime, action string, stamped map[string]interface{}) (vaultDescription, string, error) {
	describeArgs := make(map[string]interface{}, len(stamped)+1)
	for key, value := range stamped {
		describeArgs[key] = value
	}
	describeArgs["action"] = action
	described, err := rt.Execute(ctx, session.ID, vaultDescribeAction, describeArgs)
	if err != nil {
		return vaultDescription{}, "", err
	}
	var description vaultDescription
	raw, err := json.Marshal(described.Value)
	if err != nil || json.Unmarshal(raw, &description) != nil {
		return vaultDescription{}, "", apierr.Invalid("BROWSER_VAULT_UNAVAILABLE", "The browser could not describe the saved credential", nil)
	}
	return description, described.RequestID, nil
}

// requestMissingLogin asks the user for a login the vault does not have for
// the page. The prompt saves it straight into the desktop vault, or lets the
// user sign in in the Browser panel; the daemon and the agent only learn
// which, and for a save the id of the item saved. It returns
// DecisionLoginSaved or DecisionSignedIn, or the error the agent gets when the
// user declines or does not answer in time.
func (s *Service) requestMissingLogin(ctx context.Context, session domain.Session, description vaultDescription) (approval.Decision, string, error) {
	origin := description.Origin
	noLogin := apierr.Invalid("BROWSER_VAULT_NO_MATCH", "No saved credential matches this page", nil)
	if origin == "" {
		return "", "", noLogin
	}
	outcome, err := s.approvals.Request(ctx, approval.Request{
		Kind:      approval.KindLoginRequest,
		SessionID: string(session.ID),
		// No site: a login request is never "always allowed".
		URL:       description.PageURL,
		PageTitle: description.PageTitle,
		Action:    fmt.Sprintf("Sign in to %s", origin),
		Category:  approval.CategoryCredential,
		Reason:    "An agent needs to sign in and no login is saved for this site. Save one to Orchestrator's vault (the agent never sees it), or sign in yourself in the Browser panel.",
		Origin:    origin,
		ProjectID: string(session.ProjectID),
		Timeout:   s.approvalTimeout,
	})
	if err != nil {
		return "", "", err
	}
	switch outcome.Decision {
	case approval.DecisionLoginSaved, approval.DecisionSignedIn:
		return outcome.Decision, outcome.ItemID, nil
	case approval.DecisionTimeout:
		return "", "", apierr.Invalid("BROWSER_VAULT_NO_MATCH", fmt.Sprintf("No saved credential for %s, and the user did not provide one within %s. Ask the user how to proceed.", origin, s.approvalTimeout), nil)
	default:
		return "", "", apierr.Invalid("BROWSER_VAULT_NO_MATCH", fmt.Sprintf("No saved credential for %s, and the user declined to provide one. Do not retry; ask the user how to proceed.", origin), nil)
	}
}

// savedLoginSite is the approval rule key for one saved login on one origin.
// It reads well in the prompt and the always-allowed list, and the short item
// id keeps two logins with the same name apart.
func savedLoginSite(origin string, item *vaultItemRef) string {
	name := item.Username
	if name == "" {
		name = item.Label
	}
	id := item.ID
	if len(id) > 8 {
		id = id[:8]
	}
	return fmt.Sprintf("%s · %s (%s)", origin, name, id)
}

// loopbackOrigin reports an origin on this computer (localhost, *.localhost,
// 127.0.0.0/8, [::1]), over HTTP or HTTPS: any local process can serve it.
func loopbackOrigin(origin string) bool {
	u, err := url.Parse(origin)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") {
		return false
	}
	host := strings.ToLower(u.Hostname())
	if host == "localhost" || strings.HasSuffix(host, ".localhost") {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}
