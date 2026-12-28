package claudeacp

import (
	"context"
	"encoding/json"
	"time"

	acpsdk "github.com/coder/acp-go-sdk"
)

func claudeMCPSignIn(ctx context.Context, conn *acpsdk.ClientSideConnection, id acpsdk.SessionId, server string) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	raw, err := conn.CallExtension(ctx, "_ao/session/mcp_sign_in", map[string]any{"sessionId": id, "server": server})
	if err != nil {
		return "", err
	}
	var result struct {
		AuthorizationURL string `json:"authorizationUrl"`
	}
	if err := json.Unmarshal(raw, &result); err != nil {
		return "", err
	}
	return result.AuthorizationURL, nil
}

func claudeMCPToggle(ctx context.Context, conn *acpsdk.ClientSideConnection, id acpsdk.SessionId, server string, enabled bool) error {
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	_, err := conn.CallExtension(ctx, "_ao/session/mcp_toggle", map[string]any{"sessionId": id, "server": server, "enabled": enabled})
	return err
}
