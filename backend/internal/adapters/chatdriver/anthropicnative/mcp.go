package anthropicnative

import (
	"context"
	"encoding/json"
	"errors"
	"strings"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

func SessionWaitTool(ctx context.Context, session *mcp.ClientSession) (Tool, error) {
	if session == nil {
		return Tool{}, errors.New("AO MCP session is required")
	}
	for t, err := range session.Tools(ctx, nil) {
		if err != nil {
			return Tool{}, err
		}
		if t.Name != "session_wait" {
			continue
		}
		schema, err := json.Marshal(t.InputSchema)
		if err != nil {
			return Tool{}, err
		}
		return Tool{Name: t.Name, Description: t.Description, InputSchema: schema, Execute: func(ctx context.Context, c ToolCall) (string, error) {
			if c.Name != "session_wait" {
				return "", errors.New("unexpected AO tool")
			}
			r, err := session.CallTool(ctx, &mcp.CallToolParams{Name: "session_wait", Arguments: c.Input})
			if err != nil {
				return "", err
			}
			if r.IsError {
				return "", errors.New("session_wait refused or failed")
			}
			var out strings.Builder
			for _, v := range r.Content {
				s, ok := v.(*mcp.TextContent)
				if !ok {
					return "", errors.New("unexpected session_wait content")
				}
				out.WriteString(s.Text)
			}
			return out.String(), nil
		}}, nil
	}
	return Tool{}, errors.New("session_wait not offered by AO MCP")
}
