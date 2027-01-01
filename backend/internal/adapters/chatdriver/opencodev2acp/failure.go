package opencodev2acp

import (
	acpsdk "github.com/coder/acp-go-sdk"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	acpdriver "github.com/aoagents/agent-orchestrator/backend/pkg/chatdriver/acp"
	"github.com/aoagents/agent-orchestrator/backend/pkg/usagelimit"
)

var usageLimitTitles = map[string]string{
	"provider.free-limit":         usagelimit.OpenCodeFreeTier,
	"provider.go-active":          usagelimit.OpenCodeFreeTier,
	"provider.go-limit":           usagelimit.OpenCodeGo,
	"provider.budget-limit":       usagelimit.OpenCodeWorkspace,
	"provider.model-budget-limit": usagelimit.OpenCodeModel,
}

// promptErrorFailure leads with a title because AO reads the limit back from the saved text.
func promptErrorFailure(err error, _ bool) error {
	title, limited := usageLimitTitles[acpdriver.ProviderErrorName(err)]
	var requestErr *acpsdk.RequestError
	if !limited || !errors.As(err, &requestErr) {
		return nil
	}
	return ports.NewChatProviderFailure(title, usagelimit.StripErrorWrapper(requestErr.Message), err)
}
