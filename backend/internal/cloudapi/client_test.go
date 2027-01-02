package cloudapi

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"gopkg.in/yaml.v3"
)

// Every operation the client calls must still exist in the public contract at
// the same method and path, so a rename fails here rather than for users.
func TestOperationsExistInTheCloudContract(t *testing.T) {
	data, err := os.ReadFile(filepath.Join("..", "..", "..", "contracts", "cloud", "openapi.yaml"))
	if err != nil {
		t.Fatal(err)
	}
	var doc struct {
		Paths map[string]map[string]any `yaml:"paths"`
	}
	if err := yaml.Unmarshal(data, &doc); err != nil {
		t.Fatal(err)
	}
	for _, op := range Operations {
		item, ok := doc.Paths[op.Path]
		if !ok {
			t.Errorf("%s: path %s is not in the contract", op.ID, op.Path)
			continue
		}
		spec, ok := item[strings.ToLower(op.Method)].(map[string]any)
		if !ok {
			t.Errorf("%s: %s %s is not in the contract", op.ID, op.Method, op.Path)
			continue
		}
		if got := spec["operationId"]; got != op.ID {
			t.Errorf("%s %s: operationId = %v, want %s", op.Method, op.Path, got, op.ID)
		}
	}
}

func TestCreateStandaloneAgentSendsTheBodyAndIdempotencyKey(t *testing.T) {
	var gotBody map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/api/cloud/v1/orgs/org-1/standalone-agents" {
			t.Errorf("request = %s %s", r.Method, r.URL.Path)
		}
		if r.Header.Get("Authorization") != "Bearer tok" || r.Header.Get("Idempotency-Key") != "key-1" {
			t.Errorf("headers = %v", r.Header)
		}
		_ = json.NewDecoder(r.Body).Decode(&gotBody)
		w.WriteHeader(http.StatusCreated)
		_, _ = io.WriteString(w, `{"project":{"id":"p1","orgId":"org-1","displayName":"Fix it","standalone":true},"session":{"id":"s1","projectId":"p1","harness":"claude-code","status":"working"}}`)
	}))
	defer srv.Close()
	c := &Client{BaseURL: srv.URL, Token: func(context.Context) (string, error) { return "tok", nil }}
	out, err := c.CreateStandaloneAgent(context.Background(), "org-1", "key-1", StandaloneAgentInput{
		Harness: "claude-code", DisplayName: "Fix it", Prompt: "Fix it", ReasoningEffort: "high",
	})
	if err != nil {
		t.Fatal(err)
	}
	if out.Project.ID != "p1" || out.Session.ID != "s1" {
		t.Fatalf("answer = %+v", out)
	}
	want := map[string]any{"harness": "claude-code", "displayName": "Fix it", "prompt": "Fix it", "reasoningEffort": "high"}
	if len(gotBody) != len(want) {
		t.Fatalf("body = %v, want %v (empty options left out)", gotBody, want)
	}
	for k, v := range want {
		if gotBody[k] != v {
			t.Fatalf("body[%s] = %v, want %v", k, gotBody[k], v)
		}
	}
	// --json prints the session as AO Cloud returned it, unknown fields included.
	raw, _ := json.Marshal(out.Project)
	if !strings.Contains(string(raw), `"standalone":true`) {
		t.Fatalf("project JSON = %s, lost fields", raw)
	}
}

func TestErrorsKeepTheEnvelopeAndRequestID(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusUnprocessableEntity)
		_, _ = io.WriteString(w, `{"error":"x","code":"agent_provider_required","message":"Connect a coding agent first.","requestId":"req_123"}`)
	}))
	defer srv.Close()
	c := &Client{BaseURL: srv.URL, Token: func(context.Context) (string, error) { return "tok", nil }}
	_, err := c.GetSession(context.Background(), "org-1", "s1")
	var apiErr *Error
	if !errors.As(err, &apiErr) || apiErr.Status != 422 || apiErr.Code != "agent_provider_required" {
		t.Fatalf("err = %v", err)
	}
	for _, part := range []string{"422", "agent_provider_required", "Connect a coding agent first.", "request id: req_123"} {
		if !strings.Contains(err.Error(), part) {
			t.Fatalf("error %q missing %q", err, part)
		}
	}
}
