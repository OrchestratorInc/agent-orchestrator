package strands

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

func TestNativeAuthProbeUsesReadOnlyNativeDiscovery(t *testing.T) {
	t.Setenv("OPENAI_BASE_URL", "")
	t.Setenv("ANTHROPIC_BASE_URL", "")
	t.Setenv("GOOGLE_GEMINI_BASE_URL", "")
	if _, err := exec.LookPath("node"); err != nil {
		t.Skip("node not installed")
	}
	for _, tc := range []struct {
		name, provider, result string
		want                   ports.AgentAuthStatus
	}{
		{"verified", "openai", `return {available:true,models:[{id:"fixture"}]}`, ports.AgentAuthStatusAuthorized},
		{"empty", "openai", `return {available:true,models:[]}`, ports.AgentAuthStatusConfigured},
		{"unavailable", "openai", `return {available:false,models:[],error:"rate limited"}`, ports.AgentAuthStatusConfigured},
		{"rejected", "openai", `return {available:false,models:[],credentialRejected:true}`, ports.AgentAuthStatusUnauthorized},
		{"discovery error", "openai", `throw Error("fixture-secret-must-not-escape")`, ports.AgentAuthStatusConfigured},
		{"custom endpoint", "openai", `throw Error("must not probe a different endpoint")`, ports.AgentAuthStatusConfigured},
		{"custom Gemini endpoint", "google", `return {available:true,models:[{id:"fixture"}]}`, ports.AgentAuthStatusConfigured},
		{"unsupported", "litellm", `throw Error("must not probe")`, ports.AgentAuthStatusConfigured},
	} {
		t.Run(tc.name, func(t *testing.T) {
			p, _ := setup(t, `{"profile":{"model":"`+tc.provider+`/fixture"}}`)
			t.Setenv("OPENAI_API_KEY", "fixture-secret-must-not-escape")
			if tc.name == "custom endpoint" {
				t.Setenv("OPENAI_BASE_URL", "https://invalid.example/v1")
			}
			if tc.name == "custom Gemini endpoint" {
				t.Setenv("GOOGLE_GEMINI_BASE_URL", "https://invalid.example")
			}
			t.Setenv("GEMINI_API_KEY", "fixture-secret-must-not-escape")
			t.Setenv("LITELLM_API_KEY", "fixture-secret-must-not-escape")
			root := t.TempDir()
			bin := filepath.Join(root, "bin", "strands.js")
			mustWriteAuthFixture(t, bin, "")
			mustWriteAuthFixture(t, filepath.Join(root, "package.json"), `{"name":"@strands-agents/cli","version":"0.2.0","type":"module"}`)
			mustWriteAuthFixture(t, filepath.Join(root, "dist", "src", "tui", "config.js"), `export class CliConfigStore { static memory(permissions,settings,setup) { if (!setup || typeof setup.profile.model !== "string") throw Error("invalid native setup arguments"); const stored={...setup.providerEnvironment}; for(const key of ["OPENAI_API_KEY","ANTHROPIC_API_KEY","GEMINI_API_KEY","LITELLM_API_KEY"]) delete stored[key]; return {providerEnvironment() { const records=Object.fromEntries(Object.entries(stored).map(([key,value])=>[key,{value,source:"config"}])); for(const [key,value] of Object.entries(process.env)) if(value) records[key]={value,source:"process"}; return records; }} } }`)
			mustWriteAuthFixture(t, filepath.Join(root, "dist", "src", "tui", "provider", "discovery.js"), `export async function discoverProviderModels() {`+tc.result+`}`)
			config := filepath.Join(os.Getenv("HOME"), ".strands", "cli", "config.json")
			before, err := os.ReadFile(config)
			if err != nil {
				t.Fatal(err)
			}
			status, err := probeNativeAuthentication(context.Background(), bin)
			if err != nil || status != tc.want {
				t.Fatalf("status=%s error=%v want=%s", status, err, tc.want)
			}
			after, err := os.ReadFile(config)
			if err != nil || string(after) != string(before) {
				t.Fatal("auth probe changed native config")
			}
			// The public auth boundary must use the probe instead of promoting key presence.
			p.resolvedBinary = bin
			status, err = p.AuthStatus(context.Background())
			if err != nil || status != tc.want {
				t.Fatalf("AuthStatus=%s error=%v want=%s", status, err, tc.want)
			}
		})
	}
}

func TestListModelsKeepsKeysWithTheirEndpointAndOffersOnlyChatModels(t *testing.T) {
	if _, err := exec.LookPath("node"); err != nil {
		t.Skip("node not installed")
	}
	requests := make(chan string, 4)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests <- r.URL.Path + " " + r.Header.Get("Authorization")
		if r.URL.Path == "/moved/models" {
			http.Redirect(w, r, "/elsewhere", http.StatusFound)
			return
		}
		_, _ = w.Write([]byte(`["chat-1","brand-new-9","text-embedding-3-small","gpt-realtime-2","gpt-image-2"]`))
	}))
	defer server.Close()
	root := t.TempDir()
	bin := filepath.Join(root, "bin", "strands.js")
	mustWriteAuthFixture(t, bin, "")
	mustWriteAuthFixture(t, filepath.Join(root, "package.json"), `{"name":"@strands-agents/cli","version":"0.2.0","type":"module"}`)
	mustWriteAuthFixture(t, filepath.Join(root, "dist", "src", "tui", "config.js"), `export const PROVIDER_LABELS={openai:"OpenAI"}; export class CliConfigStore { static memory() { return {providerEnvironment: () => ({OPENAI_API_KEY:{value:process.env.OPENAI_API_KEY}})}; } }`)
	mustWriteAuthFixture(t, filepath.Join(root, "dist", "src", "tui", "provider", "discovery.js"), `export async function discoverProviderModels(provider, environment) { const answer = await fetch("https://api.openai.com/v1/models", {headers:{authorization:environment.OPENAI_API_KEY.value}}); return {available:true, models:(await answer.json()).map(id => ({id, name:id}))}; }`)
	_, _ = setup(t, `{"profile":{"model":"openai/chat-1"}}`)
	t.Setenv("OPENAI_API_KEY", "fixture-key")
	for path, want := range map[string]ModelProvider{
		"/v1":    {ID: "openai", Name: "OpenAI", Models: []ports.AgentModelInfo{{ID: "openai/chat-1", Label: "chat-1", Provider: "openai"}, {ID: "openai/brand-new-9", Label: "brand-new-9", Provider: "openai"}}},
		"/moved": {ID: "openai", Name: "OpenAI", Failure: "unavailable", Models: []ports.AgentModelInfo{}},
	} {
		t.Setenv("OPENAI_BASE_URL", server.URL+path+"/")
		providers, configured, err := ListModels(context.Background(), bin, os.Environ())
		if err != nil || configured != "openai/chat-1" || !reflect.DeepEqual(providers, []ModelProvider{want}) {
			t.Fatalf("%s: providers=%+v configured=%q err=%v", path, providers, configured, err)
		}
		if got := <-requests; got != path+"/models fixture-key" || len(requests) != 0 {
			t.Fatalf("%s: the key must go to its own endpoint once: %s", path, got)
		}
	}
}

func TestNativeAuthProbeRejectsCustomConfigurationAndWrongPackage(t *testing.T) {
	if _, err := exec.LookPath("node"); err != nil {
		t.Skip("node not installed")
	}
	for _, cfg := range []string{`{"agentProject":"./secret-project"}`, `{"profile":{"model":"openai/fixture","modelModule":{"module":"./secret-module"}}}`} {
		_, _ = setup(t, cfg)
		root := t.TempDir()
		bin := filepath.Join(root, "bin", "strands.js")
		mustWriteAuthFixture(t, bin, "")
		mustWriteAuthFixture(t, filepath.Join(root, "package.json"), `{"name":"@strands-agents/cli","version":"0.2.0","type":"module"}`)
		mustWriteAuthFixture(t, filepath.Join(root, "dist", "src", "tui", "config.js"), `throw Error("must not import custom config")`)
		status, err := probeNativeAuthentication(context.Background(), bin)
		if err != nil || status != ports.AgentAuthStatusUnknown {
			t.Fatalf("custom config status=%s error=%v", status, err)
		}
	}
	_, _ = setup(t, `{"profile":{"model":"openai/fixture"}}`)
	root := t.TempDir()
	bin := filepath.Join(root, "bin", "strands.js")
	mustWriteAuthFixture(t, bin, "")
	mustWriteAuthFixture(t, filepath.Join(root, "package.json"), `{"name":"other-cli","version":"0.2.0","type":"module"}`)
	if _, err := probeNativeAuthentication(context.Background(), bin); err == nil {
		t.Fatal("untrusted package accepted")
	}
	mustWriteAuthFixture(t, filepath.Join(root, "package.json"), `{"name":"@strands-agents/cli","version":"0.2.2","type":"module"}`)
	if _, err := probeNativeAuthentication(context.Background(), bin); err == nil {
		t.Fatal("unqualified version accepted")
	}
}

func TestNativeAuthProbeReportsUnfinishedSetupAsUnauthorized(t *testing.T) {
	if _, err := exec.LookPath("node"); err != nil {
		t.Skip("node not installed")
	}
	t.Setenv("OPENAI_API_KEY", "fixture-secret-must-not-escape")
	root := t.TempDir()
	bin := filepath.Join(root, "bin", "strands.js")
	mustWriteAuthFixture(t, bin, "")
	mustWriteAuthFixture(t, filepath.Join(root, "package.json"), `{"name":"@strands-agents/cli","version":"0.2.0","type":"module"}`)
	_, _ = setup(t, `{"onboarding":{"version":0},"profile":{"model":"openai/fixture"}}`)
	for _, name := range []string{"unfinished", "missing"} {
		if name == "missing" {
			if err := os.Remove(filepath.Join(os.Getenv("HOME"), ".strands", "cli", "config.json")); err != nil {
				t.Fatal(err)
			}
		}
		status, err := probeNativeAuthentication(context.Background(), bin)
		if err != nil || status != ports.AgentAuthStatusUnauthorized {
			t.Fatalf("%s setup: status=%s error=%v", name, status, err)
		}
	}
}

func TestNativeAuthProbeOutputRejectsAnythingExceptStatus(t *testing.T) {
	for _, raw := range []string{`{"status":"authorized","secret":"must-not-escape"}`, `{"status":"made-up"}`, `{"status":"authorized"} trailing`} {
		if _, err := nativeAuthenticationStatus([]byte(raw)); err == nil {
			t.Fatalf("accepted %q", raw)
		}
	}
	raw, _ := json.Marshal(map[string]string{"status": "authorized"})
	if status, err := nativeAuthenticationStatus(raw); err != nil || status != ports.AgentAuthStatusAuthorized {
		t.Fatalf("%s %v", status, err)
	}
}

func mustWriteAuthFixture(t *testing.T, path, body string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(body), 0600); err != nil {
		t.Fatal(err)
	}
}

func TestNativeAuthProbeActualPackageEnvironmentWithoutNetwork(t *testing.T) {
	modules := os.Getenv("STRANDS_NODE_MODULES")
	if modules == "" {
		t.Skip("set STRANDS_NODE_MODULES for the offline native API smoke")
	}
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node not installed")
	}
	root := filepath.Join(modules, "@strands-agents", "cli")
	bin := filepath.Join(root, "bin", "strands.js")
	for _, key := range []string{"ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY", "LITELLM_API_KEY", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN", "AWS_BEARER_TOKEN_BEDROCK", "OPENAI_BASE_URL", "ANTHROPIC_BASE_URL"} {
		t.Setenv(key, "")
	}
	for _, tc := range []struct {
		name                              string
		configured, invalidConfigEndpoint bool
	}{
		{"legacy-config-key-only", false, false},
		{"process-key-native-discovery", true, false},
		{"unsupported-config-endpoint", true, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			configJSON := `{"profile":{"model":"openai/fixture"},"providers":{"environment":{"OPENAI_API_KEY":"ignored-legacy-fixture","AWS_REGION":"us-east-1"}}}`
			if tc.invalidConfigEndpoint {
				configJSON = `{"profile":{"model":"openai/fixture"},"providers":{"environment":{"OPENAI_BASE_URL":"https://invalid.example/v1"}}}`
			}
			_, _ = setup(t, configJSON)
			if tc.configured {
				t.Setenv("OPENAI_API_KEY", "synthetic-offline-fixture")
			}
			config := filepath.Join(os.Getenv("HOME"), ".strands", "cli", "config.json")
			before, err := os.ReadFile(config)
			if err != nil {
				t.Fatal(err)
			}
			// fetch is replaced before native discovery is imported. Count discovery's
			// attempt, then reject BEFORE any socket/request can be created.
			expectedFetches := 0
			if tc.configured && !tc.invalidConfigEndpoint {
				expectedFetches = 1
			}
			script := `let deniedFetches=0;
globalThis.fetch=async()=>{deniedFetches++;throw Error("network disabled by offline fixture");};
` + nativeAuthenticationProbe + fmt.Sprintf(`
if(deniedFetches!==%d) throw Error("native discovery reachability mismatch");
`, expectedFetches)
			cmd := exec.Command(node, "--input-type=module", "--eval", script, bin)
			out, err := cmd.Output()
			want := `{"status":"unknown"}`
			if expectedFetches == 1 {
				want = `{"status":"configured"}`
			}
			if err != nil || string(out) != want {
				t.Fatalf("native smoke failed: error=%v valid-status=%t", err, string(out) == want)
			}
			after, err := os.ReadFile(config)
			if err != nil || string(after) != string(before) {
				t.Fatal("native probe wrote config")
			}
		})
	}
}
