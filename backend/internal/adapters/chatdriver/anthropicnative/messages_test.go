package anthropicnative

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"testing"
)

type messagesRoundTrip func(*http.Request) (*http.Response, error)

func (f messagesRoundTrip) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestMessagesRoundTrip(t *testing.T) {
	const signed = `{"type":"thinking","signature":"opaque","future_field":9007199254740993}`
	const key = "fixture-key"
	const tool = `{"name":"lookup","input_schema":{"type":"object"}}`
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	client := MessagesClient{Transport: messagesRoundTrip(func(req *http.Request) (*http.Response, error) {
		if req.Context() != ctx || req.Method != http.MethodPost || req.URL.String() != "https://api.anthropic.com/v1/messages" || req.Header.Get("x-api-key") != key || req.Header.Get("content-type") != "application/json" || req.Header.Get("anthropic-version") == "" {
			t.Fatal("wrong request context, endpoint, method, or headers")
		}
		var payload struct {
			MessagesRequest
			Stream *bool `json:"stream"`
		}
		if err := json.NewDecoder(req.Body).Decode(&payload); err != nil || payload.Stream == nil || *payload.Stream || payload.Model != "test-model" || payload.MaxTokens != 512 || len(payload.Messages) != 1 || payload.Messages[0].Role != "assistant" || len(payload.Messages[0].Content) != 1 || string(payload.Messages[0].Content[0]) != signed || len(payload.Tools) != 1 || string(payload.Tools[0]) != tool {
			t.Fatalf("unexpected message payload: %+v (%v)", payload, err)
		}
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(`{"type":"message","role":"assistant","content":[` + signed + `],"stop_reason":"end_turn"}`))}, nil
	})}
	res, err := client.CreateMessage(ctx, key, MessagesRequest{Model: "test-model", MaxTokens: 512, Messages: []Message{{Role: "assistant", Content: []json.RawMessage{json.RawMessage(signed)}}}, Tools: []json.RawMessage{json.RawMessage(tool)}})
	if err != nil || res.StopReason != "end_turn" || len(res.Content) != 1 || string(res.Content[0]) != signed {
		t.Fatalf("did not preserve assistant block: %+v (%v)", res, err)
	}
}

func TestMessagesRejectUnsafeResponses(t *testing.T) {
	const key = "private-test-credential"
	for _, tc := range []struct {
		name   string
		status int
		body   string
	}{
		{"redirect", 307, ""},
		{"http error", 401, key},
		{"transport error", 0, ""},
		{"oversized", 200, `{"type":"message","role":"assistant","content":[],"stop_reason":"end_turn"}` + strings.Repeat(" ", maxMessagesResponseBytes)},
		{"non-message", 200, `{"error":"` + key + `"}`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			client := MessagesClient{Transport: messagesRoundTrip(func(r *http.Request) (*http.Response, error) {
				if r.URL.Host != "api.anthropic.com" {
					t.Fatal("redirect was followed")
				}
				if tc.status == 0 {
					return nil, errors.New(key)
				}
				return &http.Response{StatusCode: tc.status, Header: http.Header{"Location": []string{"https://elsewhere.invalid/" + key}}, Body: io.NopCloser(strings.NewReader(tc.body))}, nil
			})}
			if _, err := client.CreateMessage(t.Context(), key, MessagesRequest{}); err == nil || strings.Contains(err.Error(), key) {
				t.Fatalf("unsafe or missing error: %v", err)
			}
		})
	}
}

func TestMessagesRespectCancellation(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	client := MessagesClient{Transport: messagesRoundTrip(func(r *http.Request) (*http.Response, error) {
		cancel()
		return nil, r.Context().Err()
	})}
	if _, err := client.CreateMessage(ctx, "fixture", MessagesRequest{}); !errors.Is(err, context.Canceled) {
		t.Fatalf("expected caller cancellation, got %v", err)
	}
}
