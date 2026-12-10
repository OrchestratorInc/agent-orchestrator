package anthropicnative

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/harnessendpoint"
)

const maxMessagesResponseBytes = 8 << 20

type MessagesClient struct {
	Gateway   string
	Transport http.RoundTripper
}

type Message struct {
	Role    string            `json:"role"`
	Content []json.RawMessage `json:"content"`
}

type MessagesRequest struct {
	Model     string            `json:"model"`
	MaxTokens int               `json:"max_tokens"`
	System    string            `json:"system,omitempty"`
	Messages  []Message         `json:"messages"`
	Tools     []json.RawMessage `json:"tools,omitempty"`
	Beta      string            `json:"-"`
}

type MessagesResponse struct {
	Type       string            `json:"type"`
	Role       string            `json:"role"`
	Content    []json.RawMessage `json:"content"`
	StopReason string            `json:"stop_reason"`
}

func (c MessagesClient) endpoint() (string, error) {
	if c.Gateway == "" {
		return "https://api.anthropic.com/v1/messages", nil
	}
	if !harnessendpoint.ValidRouterOrigin(c.Gateway) {
		return "", errors.New("Messages gateway must use a loopback address and port")
	}
	return c.Gateway + "/v1/messages", nil
}

func (c MessagesClient) send(ctx context.Context, apiKey string, request MessagesRequest, stream bool) (io.ReadCloser, error) {
	if strings.TrimSpace(apiKey) == "" {
		return nil, errors.New("Anthropic API key is required")
	}
	endpoint, err := c.endpoint()
	if err != nil {
		return nil, err
	}
	payload, err := json.Marshal(struct {
		MessagesRequest
		Stream bool `json:"stream"`
	}{MessagesRequest: request, Stream: stream})
	if err != nil {
		return nil, errors.New("invalid Anthropic Messages request")
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(payload))
	if err != nil {
		return nil, err
	}
	if stream {
		req.Header.Set("Accept", "text/event-stream")
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("anthropic-version", "2023-06-01")
	req.Header.Set("x-api-key", apiKey)
	if request.Beta != "" {
		req.Header.Set("anthropic-beta", request.Beta)
	}
	client := http.Client{Transport: c.Transport, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	resp, err := client.Do(req)
	if err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, errors.New("Anthropic Messages request failed")
	}
	if resp.StatusCode != http.StatusOK {
		resp.Body.Close()
		return nil, fmt.Errorf("Anthropic Messages returned HTTP %d", resp.StatusCode)
	}
	return resp.Body, nil
}

func (c MessagesClient) CreateMessage(ctx context.Context, apiKey string, request MessagesRequest) (MessagesResponse, error) {
	r, err := c.send(ctx, apiKey, request, false)
	if err != nil {
		return MessagesResponse{}, err
	}
	defer r.Close()
	body, err := io.ReadAll(io.LimitReader(r, maxMessagesResponseBytes+1))
	if err != nil {
		if ctx.Err() != nil {
			return MessagesResponse{}, ctx.Err()
		}
		return MessagesResponse{}, errors.New("cannot read Anthropic Messages response")
	}
	if len(body) > maxMessagesResponseBytes {
		return MessagesResponse{}, errors.New("Anthropic Messages response exceeds 8 MiB")
	}
	var result MessagesResponse
	if json.Unmarshal(body, &result) != nil || result.Type != "message" || result.Role != "assistant" || result.Content == nil || result.StopReason == "" {
		return MessagesResponse{}, errors.New("invalid Anthropic Messages response")
	}
	return result, nil
}
