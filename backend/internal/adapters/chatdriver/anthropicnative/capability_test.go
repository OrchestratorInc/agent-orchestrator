package anthropicnative

import (
	"errors"
	"io"
	"net/http"
	"strings"
	"testing"
)

func TestRequireAsyncTools(t *testing.T) {
	const origin = "http://127.0.0.1:20128"
	const yes = `{"async_tools":{"supported":true}}`
	const no = `{"async_tools":{"supported":false}}`
	const alias = "cc/claude-opus-5-5(high)"
	model := func(id, caps string) string { return `{"id":"` + id + `","capabilities":` + caps + `}` }
	list := func(rows ...string) string { return `{"data":[` + strings.Join(rows, ",") + `]}` }
	for _, tc := range []struct {
		name, gateway, id, body, detail string
		want                            error
	}{
		{"first-party", "", "claude-test", model("claude-test", yes), "", nil},
		{"different first-party id", "", "claude-test", model("claude-other", yes), "", ErrAsyncToolsUnknown},
		{"explicit false", "", "claude-test", model("claude-test", no), "", ErrAsyncToolsUnsupported},
		{"gateway list", origin, alias, list(model(alias, yes)), "", nil},
		{"gateway exact detail", origin, alias, list(model(alias, `{"tools":true}`)), model(alias, yes), nil},
		{"alias cannot inherit base", origin, alias, list(model("cc/claude-opus-5-5", yes)), model("cc/claude-opus-5-5", yes), ErrAsyncToolsUnknown},
		{"generic tools only", origin, alias, list(model(alias, `{"tools":true}`)), model(alias, `null`), ErrAsyncToolsUnknown},
		{"ambiguous alias metadata", origin, alias, list(model(alias, yes), model(alias, no)), "", ErrAsyncToolsUnknown},
	} {
		t.Run(tc.name, func(t *testing.T) {
			reads := 0
			client := MessagesClient{Gateway: tc.gateway, Transport: messagesRoundTrip(func(r *http.Request) (*http.Response, error) {
				reads++
				if r.Method != http.MethodGet || r.Header.Get("anthropic-version") == "" {
					t.Fatal("wrong metadata request")
				}
				body := tc.body
				if tc.gateway == "" {
					if r.URL.String() != "https://api.anthropic.com/v1/models/"+tc.id || r.Header.Get("x-api-key") != "fixture" || r.Header.Get("Authorization") != "" {
						t.Fatal("wrong first-party scope")
					}
				} else {
					if r.URL.Scheme+"://"+r.URL.Host != origin || r.Header.Get("Authorization") != "Bearer fixture" || r.Header.Get("x-api-key") != "" {
						t.Fatal("wrong gateway scope")
					}
					if reads == 1 && r.URL.RequestURI() != "/v1/models" {
						t.Fatal("expected gateway catalog")
					}
					if reads == 2 {
						if r.URL.Path != "/v1/models/info" || r.URL.Query().Get("id") != alias {
							t.Fatal("wrong per-model lookup")
						}
						body = tc.detail
					}
				}
				if body == "" || reads > 2 {
					t.Fatal("unexpected lookup")
				}
				return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(body))}, nil
			})}
			if err := client.RequireAsyncTools(t.Context(), "fixture", tc.id); !errors.Is(err, tc.want) {
				t.Fatalf("got %v, want %v", err, tc.want)
			}
		})
	}
}

func TestCapabilityCredentialBoundary(t *testing.T) {
	for _, tc := range []struct{ gateway, model, key string }{
		{"https://api.anthropic.com.evil.invalid", "model", "fixture"},
		{"http://127.0.0.1:20128/user", "cc/model", "fixture"},
		{"http://user@127.0.0.1:20128", "cc/model", "fixture"},
		{"", "..", "fixture"}, {"", "cc/model", "fixture"}, {"", "model", ""},
	} {
		c := MessagesClient{Gateway: tc.gateway, Transport: messagesRoundTrip(func(*http.Request) (*http.Response, error) { t.Fatal("unsafe request sent"); return nil, nil })}
		if err := c.RequireAsyncTools(t.Context(), tc.key, tc.model); !errors.Is(err, ErrAsyncToolsUnknown) {
			t.Fatalf("expected unknown capability, got %v", err)
		}
	}
	c := MessagesClient{Transport: messagesRoundTrip(func(r *http.Request) (*http.Response, error) {
		if r.URL.Host != "api.anthropic.com" {
			t.Fatal("followed credential-bearing redirect")
		}
		return &http.Response{StatusCode: 307, Header: http.Header{"Location": {"https://untrusted.invalid/fixture"}}, Body: io.NopCloser(strings.NewReader("fixture"))}, nil
	})}
	err := c.RequireAsyncTools(t.Context(), "fixture", "model")
	if !errors.Is(err, ErrAsyncToolsUnknown) || strings.Contains(err.Error(), "fixture") {
		t.Fatalf("unsafe or missing error: %v", err)
	}
}
