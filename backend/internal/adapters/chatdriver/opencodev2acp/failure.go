package opencodev2acp

import (
	"errors"

	acpsdk "github.com/coder/acp-go-sdk"

	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	acpdriver "github.com/aoagents/agent-orchestrator/backend/pkg/chatdriver/acp"
	"github.com/aoagents/agent-orchestrator/backend/pkg/usagelimit"
)

// promptErrorFailure leads with usagelimit.Reached because AO reads the limit back from the saved text.
func promptErrorFailure(err error, _ bool) error {
	switch acpdriver.ProviderErrorName(err) {
	case "provider.free-limit", "provider.go-active", "provider.go-limit",
		"provider.budget-limit", "provider.model-budget-limit":
	default:
		return nil
	}
	var requestErr *acpsdk.RequestError
	if !errors.As(err, &requestErr) {
		return nil
	}
	return ports.NewChatProviderFailure(usagelimit.Reached, usagelimit.StripErrorWrapper(requestErr.Message), err)
}
