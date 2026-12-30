package claudecode

import (
	"context"
	"fmt"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/pkg/agentcreds"
)

func TestAuthCacheRequiresTheCurrentCredentialAndSupportsInvalidation(t *testing.T) {
	now := time.Date(2026, 9, 16, 0, 0, 0, 0, time.UTC)
	cache := newAuthCache(time.Minute)
	cache.now = func() time.Time { return now }
	credential := agentcreds.Credential{Kind: agentcreds.KindAPIKey, Secret: "working"}
	result := agentcreds.Result{
		State: agentcreds.StateValid, Provider: agentcreds.ProviderFirstParty,
		Fingerprint: credential.Fingerprint(), CheckedAt: now,
	}

	cache.put(result)
	if _, ok := cache.get(credential.Fingerprint(), agentcreds.ProviderFirstParty); !ok {
		t.Fatal("current credential should reuse its cached verdict")
	}
	other := agentcreds.Credential{Kind: agentcreds.KindAPIKey, Secret: "replacement"}
	if _, ok := cache.get(other.Fingerprint(), agentcreds.ProviderFirstParty); ok {
		t.Fatal("a replacement credential must not reuse the previous verdict")
	}
	if _, ok := cache.get(credential.Fingerprint(), agentcreds.ProviderBedrock); ok {
		t.Fatal("a different provider must not reuse the previous verdict")
	}
	cache.invalidate()
	if _, ok := cache.get(credential.Fingerprint(), agentcreds.ProviderFirstParty); ok {
		t.Fatal("runtime rejection must invalidate the cached verdict")
	}
}

func TestAuthCacheUsesShortTTLForNegativeAndInconclusiveResults(t *testing.T) {
	now := time.Date(2026, 9, 16, 0, 0, 0, 0, time.UTC)
	cache := newAuthCache(time.Minute)
	cache.now = func() time.Time { return now }
	credential := agentcreds.Credential{
		Kind: agentcreds.KindAPIKey, Secret: "working", Provider: agentcreds.ProviderFirstParty,
	}
	fingerprint := credential.Fingerprint()

	for _, state := range []agentcreds.State{agentcreds.StateInvalid, agentcreds.StateUnknown} {
		cache.put(agentcreds.Result{State: state, Provider: agentcreds.ProviderFirstParty, Fingerprint: fingerprint})
		if _, ok := cache.get(fingerprint, agentcreds.ProviderFirstParty); !ok {
			t.Fatalf("%s result should be reused briefly", state)
		}
		now = now.Add(30*time.Second + time.Nanosecond)
		if _, ok := cache.get(fingerprint, agentcreds.ProviderFirstParty); ok {
			t.Fatalf("%s result should expire after 30 seconds", state)
		}
	}
	cache.put(agentcreds.Result{State: agentcreds.StateValid, Provider: agentcreds.ProviderFirstParty, Fingerprint: fingerprint})
	now = now.Add(time.Minute + time.Nanosecond)
	if _, ok := cache.get(fingerprint, agentcreds.ProviderFirstParty); ok {
		t.Fatal("expired verdict must not be reused")
	}
}

func TestAuthCacheDoesNotStoreResultsWithoutAStableFingerprint(t *testing.T) {
	cache := newAuthCache(time.Minute)
	cache.put(agentcreds.Result{State: agentcreds.StateInvalid, Provider: agentcreds.ProviderFirstParty})
	if cache.entry != nil {
		t.Fatal("a result without a credential fingerprint must not be cached")
	}
}

func TestAuthCacheDoesNotStoreAProbeItsCallerCanceled(t *testing.T) {
	cache := newAuthCache(time.Minute)
	credential := agentcreds.Credential{Kind: agentcreds.KindAPIKey, Secret: "working"}
	canceled := fmt.Errorf("Get \"https://api.anthropic.com/v1/models\": %w", context.Canceled)
	cache.put(agentcreds.Result{
		State: agentcreds.StateUnknown, Provider: agentcreds.ProviderFirstParty,
		Fingerprint: credential.Fingerprint(), Err: canceled,
	})
	if _, ok := cache.get(credential.Fingerprint(), agentcreds.ProviderFirstParty); ok {
		t.Fatal("an abandoned probe must not answer later callers")
	}
}

// A sign-out changes what `claude auth status` says without changing anything the
// report's cache key covers, so only an invalidation can reveal it.
func TestPluginInvalidationDropsTheCachedCLIReport(t *testing.T) {
	InvalidateAuthCache()
	t.Cleanup(InvalidateAuthCache)
	previous := claudeAuthCommand
	t.Cleanup(func() { claudeAuthCommand = previous })
	loggedIn := "true"
	claudeAuthCommand = func(context.Context, string, string, map[string]string) (claudeCommandOutput, error) {
		return claudeCommandOutput{Stdout: []byte(`{"loggedIn":` + loggedIn + `,"apiProvider":"firstParty"}`)}, nil
	}
	var plugin ports.AgentAuthCacheInvalidator = &Plugin{}
	read := func() ports.AgentAuthStatus {
		t.Helper()
		report, ok := (&Plugin{}).claudeCLIAuthReport(context.Background(), "claude", "", nil, "")
		if !ok {
			t.Fatal("CLI report unavailable")
		}
		return report.status()
	}
	if got := read(); got != ports.AgentAuthStatusConfigured {
		t.Fatalf("before sign-out = %q, want configured", got)
	}
	loggedIn = "false"
	if got := read(); got != ports.AgentAuthStatusConfigured {
		t.Fatalf("within the cache window = %q, want the cached report", got)
	}
	plugin.InvalidateAuthCache()
	if got := read(); got != ports.AgentAuthStatusUnauthorized {
		t.Fatalf("after invalidation = %q, want unauthorized", got)
	}
}

func TestClaudeAuthWaitersRetryCanceledProbeOnce(t *testing.T) {
	previous := claudeAuthCommand
	defer func() { claudeAuthCommand = previous; InvalidateAuthCache() }()
	InvalidateAuthCache()
	synctest.Test(t, func(t *testing.T) {
		var calls atomic.Int32
		release := make(chan struct{})
		claudeAuthCommand = func(ctx context.Context, _ string, _ string, _ map[string]string) (claudeCommandOutput, error) {
			calls.Add(1)
			select {
			case <-ctx.Done():
				return claudeCommandOutput{}, ctx.Err()
			case <-release:
				return claudeCommandOutput{Stdout: []byte(`{"loggedIn":true}`)}, nil
			}
		}
		p := &Plugin{}
		ctx, cancel := context.WithCancel(t.Context())
		go p.claudeCLIAuthReport(ctx, "claude", "", nil, "")
		synctest.Wait()
		for range 8 {
			go func() {
				report, ok := p.claudeCLIAuthReport(t.Context(), "claude", "", nil, "")
				if !ok || report.status() != ports.AgentAuthStatusConfigured {
					t.Error("live caller lost its status check")
				}
			}()
		}
		synctest.Wait()
		if calls.Load() != 1 {
			t.Errorf("started %d cold checks", calls.Load())
		}
		cancel()
		synctest.Wait()
		close(release)
		synctest.Wait()
		if calls.Load() != 2 {
			t.Errorf("expected one shared retry, got %d calls", calls.Load())
		}
	})
}
