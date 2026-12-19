package browser

import (
	"context"
	"encoding/json"
	"net"
	"net/url"
	"strings"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/browserruntime"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/apierr"
)

const vaultDescribeAction = "vault-describe"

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

func (s *Service) credentialPreflight(
	ctx context.Context,
	session domain.Session,
	rt runtime,
	action string,
	args map[string]interface{},
) (map[string]interface{}, *browserruntime.Result, error) {
	stamped := make(map[string]interface{}, len(args)+2)
	for key, value := range args {
		if key != "approvedOrigin" {
			stamped[key] = value
		}
	}
	stamped["projectId"] = string(session.ProjectID)

	describeArgs := make(map[string]interface{}, len(stamped)+1)
	for key, value := range stamped {
		describeArgs[key] = value
	}
	describeArgs["action"] = action
	described, err := rt.Execute(ctx, session.ID, vaultDescribeAction, describeArgs)
	if err != nil {
		return nil, nil, err
	}
	var description vaultDescription
	raw, err := json.Marshal(described.Value)
	if err != nil || json.Unmarshal(raw, &description) != nil {
		return nil, nil, apierr.Invalid("BROWSER_VAULT_UNAVAILABLE", "The browser could not describe the saved credential", nil)
	}
	// Any local process can bind a loopback port and impersonate a saved origin.
	if loopbackOrigin(description.Origin) || loopbackOrigin(description.PageURL) {
		return nil, nil, apierr.Forbidden(
			"BROWSER_VAULT_LOOPBACK_REFUSED",
			"Saved credentials cannot be filled automatically on loopback origins",
		)
	}
	if description.Item == nil {
		if len(description.Candidates) > 0 {
			return nil, &browserruntime.Result{RequestID: described.RequestID, Value: map[string]interface{}{
				"filled": []interface{}{}, "origin": description.Origin, "candidates": description.Candidates,
			}}, nil
		}
		return nil, nil, apierr.Invalid("BROWSER_VAULT_NO_MATCH", "No saved credential matches this page", nil)
	}
	stamped["approvedOrigin"] = description.Origin
	stamped["itemId"] = description.Item.ID
	return stamped, nil, nil
}

func loopbackOrigin(raw string) bool {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") {
		return false
	}
	host := strings.TrimSuffix(strings.ToLower(u.Hostname()), ".")
	if host == "localhost" || strings.HasSuffix(host, ".localhost") {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && (ip.IsLoopback() || ip.IsUnspecified())
}
