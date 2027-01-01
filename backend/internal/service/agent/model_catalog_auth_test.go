package agent

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/claudecode"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/modelcatalog"
	agentregistry "github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/registry"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// A login detected by any readiness check — AO's login terminal, the agent's
// own CLI, or a renewed token — must reach caches built while signed out.
func TestReadinessReportsRecoveredAuthenticationOnce(t *testing.T) {
	t.Parallel()
	var status atomic.Value
	status.Store(ports.AgentAuthStatusUnauthorized)
	agent := &readinessTestAgent{
		resolve: func(context.Context) (string, error) { return "/bin/claude", nil },
		auth: func(context.Context) (ports.AgentAuthStatus, error) {
			return status.Load().(ports.AgentAuthStatus), nil
		},
	}
	recovered := make(chan string, 4)
	coordinator := newReadinessCoordinator(readinessCoordinatorConfig{
		Agents:                    []agentregistry.HarnessAgent{readinessHarness("claude-code", "Claude Code", agent)},
		OnAuthenticationRecovered: func(agentID string) { recovered <- agentID },
	})
	ensure := func() {
		t.Helper()
		if _, err := coordinator.Force(context.Background(), []string{"claude-code"}, domain.AgentReadinessPurposeDisplay); err != nil {
			t.Fatal(err)
		}
	}

	ensure()
	select {
	case id := <-recovered:
		t.Fatalf("first observation (unknown to unauthorized) reported recovery for %s", id)
	case <-time.After(50 * time.Millisecond):
	}

	status.Store(ports.AgentAuthStatusAuthorized)
	ensure()
	select {
	case id := <-recovered:
		if id != "claude-code" {
			t.Fatalf("recovered agent = %q", id)
		}
	case <-time.After(time.Second):
		t.Fatal("signed-out to signed-in transition was not reported")
	}

	ensure()
	select {
	case id := <-recovered:
		t.Fatalf("a repeated authorized observation reported recovery again for %s", id)
	case <-time.After(50 * time.Millisecond):
	}
}

func TestModelCatalogClassifiesAuthFailuresForClients(t *testing.T) {
	for _, tc := range []struct {
		name string
		err  error
		want string
	}{
		{"rejected credential", fmt.Errorf("claude-code model discovery: %w", wrapAuthError(ports.ErrAgentModelDiscoveryCredentialRejected, "Anthropic rejected the credential")), ports.ModelCatalogWarningAuthRequired},
		{"expired stored login", fmt.Errorf("claude-code model discovery: %w", wrapAuthError(ports.ErrAgentModelDiscoveryCredentialExpired, "login token expired")), ports.ModelCatalogWarningAuthExpired},
		{"ordinary failure", errors.New("provider offline"), ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cache := &fakeModelCache{}
			discoverer := &fakeModelDiscoverer{version: "v1", err: tc.err, catalog: ports.AgentModelCatalog{
				SelectionMode: ports.ModelSelectionCatalog,
				Models:        []ports.AgentModelInfo{{ID: "opus", Label: "Opus"}},
				Source:        "catalog",
			}}
			svc := newService([]agentregistry.HarnessAgent{harnessAgent("claude-code", "Claude Code", nil)}, cache, discoverer)
			catalog, err := svc.Models(context.Background(), "claude-code", "", true)
			if err != nil {
				t.Fatal(err)
			}
			if catalog.WarningCode != tc.want {
				t.Fatalf("warningCode = %q, want %q (warning %q)", catalog.WarningCode, tc.want, catalog.Warning)
			}
			if catalog.Warning == "" {
				t.Fatal("the provider's own explanation must stay available as the warning detail")
			}
		})
	}
}

func TestSignInRequiredCatalogCarriesAuthCode(t *testing.T) {
	discoverer := &fakeModelDiscoverer{version: "v1", err: fmt.Errorf("kiro model discovery: %w", ports.ErrAgentModelDiscoverySignInRequired)}
	svc := newService([]agentregistry.HarnessAgent{harnessAgent("kiro", "Kiro", nil)}, &fakeModelCache{}, discoverer)
	catalog, err := svc.Models(context.Background(), "kiro", "", true)
	if err != nil {
		t.Fatal(err)
	}
	if catalog.WarningCode != ports.ModelCatalogWarningAuthRequired {
		t.Fatalf("warningCode = %q, want auth_required", catalog.WarningCode)
	}
}

func queueCachedModels(t *testing.T, svc *Service, catalog ports.AgentModelCatalog) {
	t.Helper()
	svc.modelCallMu.Lock()
	generation := svc.nextModelGeneration()
	svc.modelCallMu.Unlock()
	if err := svc.saveCatalog(t.Context(), "", queuedCatalog(catalog), generation, 0); err != nil {
		t.Fatal(err)
	}
}

func TestSignedOutSavedAccountKeepsCatalogUntilSignIn(t *testing.T) {
	for _, tc := range []struct {
		name      string
		cached    bool
		firstRead bool
	}{
		{name: "queued catalog", cached: true},
		{name: "uncached revalidation"},
		{name: "uncached picker read", firstRead: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx := context.Background()
			cache := &fakeModelCache{}
			svc := newService([]agentregistry.HarnessAgent{harnessAgent("claude-code", "Claude Code", nil)}, cache, successfulModelDiscoverer())
			wantModels := []ports.AgentModelInfo{}
			if tc.cached {
				initial, err := svc.RevalidateModels(ctx, "claude-code", "")
				if err != nil || len(initial.Models) != 1 {
					t.Fatalf("initial catalog = %#v, error = %v", initial, err)
				}
				wantModels = initial.Models
				queueCachedModels(t, svc, initial)
			}
			svc.SetSavedDefaultLaunchEnv(func(context.Context, domain.AgentHarness) (map[string]string, error) {
				return nil, fmt.Errorf("saved account: %w", ports.ErrAgentAccountDefaultUnusable)
			})

			var catalog ports.AgentModelCatalog
			var err error
			if tc.firstRead {
				catalog, err = svc.Models(ctx, "claude-code", "", false)
			} else {
				catalog, err = svc.RevalidateModels(ctx, "claude-code", "")
			}
			if err != nil {
				t.Fatalf("signed-out account returned an error instead of a catalog: %v", err)
			}
			saved, found, readErr := svc.cachedCatalog(ctx, "claude-code", "")
			if readErr != nil || !found || !reflect.DeepEqual(saved.Catalog.Models, wantModels) {
				t.Fatalf("signed out cache = %#v, error = %v", saved, readErr)
			}
			if len(catalog.Models) != 0 || catalog.WarningCode != ports.ModelCatalogWarningAuthRequired || catalog.Warning == "" {
				t.Fatalf("catalog = %#v, want models hidden with a sign-in warning", catalog)
			}
			if catalog.RefreshState != "idle" || catalog.RefreshError != "" || catalog.RetryAt != nil || catalog.RefreshRecommended || catalog.Stale {
				t.Fatalf("signed-out catalog is still loading or retrying: %#v", catalog)
			}
			if !tc.cached && (!catalog.AllowCustom || catalog.SelectionMode != ports.ModelSelectionText) {
				t.Fatalf("uncached catalog lost manual model entry: %#v", catalog)
			}
			assertIdleWithoutRetries(t, cache, "claude-code")
			read, err := svc.Models(ctx, "claude-code", "", false)
			if err != nil || len(read.Models) != 0 || read.WarningCode != ports.ModelCatalogWarningAuthRequired || read.RefreshState != "idle" {
				t.Fatalf("cache-first read = %#v, error = %v; want the persisted sign-in state", read, err)
			}
		})
	}
}

func TestSavedAccountLookupErrorStillFailsModelRevalidation(t *testing.T) {
	want := errors.New("account store unavailable")
	svc := newService([]agentregistry.HarnessAgent{harnessAgent("claude-code", "Claude Code", nil)}, &fakeModelCache{}, successfulModelDiscoverer())
	svc.SetSavedDefaultLaunchEnv(func(context.Context, domain.AgentHarness) (map[string]string, error) {
		return nil, want
	})
	if _, err := svc.RevalidateModels(context.Background(), "claude-code", ""); !errors.Is(err, want) {
		t.Fatalf("account lookup error = %v, want %v", err, want)
	}
}

func TestClaudeCatalogPollsWhileAnExternalLoginIsRediscovered(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		discoverer := successfulModelDiscoverer()
		svc := newService([]agentregistry.HarnessAgent{harnessAgent("claude-code", "Claude Code", nil)}, &fakeModelCache{}, discoverer)
		if _, err := svc.RevalidateModels(t.Context(), "claude-code", ""); err != nil {
			t.Fatal(err)
		}
		discoverer.version = "new-login"
		discoverer.catalog.Models = []ports.AgentModelInfo{{ID: "new-model"}}
		discoverer.delay = 5 * time.Second
		for read := range 2 {
			got, err := svc.ModelCatalog(t.Context(), "claude-code", "", false)
			if err != nil || (read == 0 && (got.RefreshState != "refreshing" || !reflect.DeepEqual(modelIDs(got), []string{"model-one"}))) ||
				(read == 1 && (got.RefreshState != "queued" || len(got.Models) != 0)) {
				t.Errorf("while rediscovering: state=%s models=%v err=%v", got.RefreshState, modelIDs(got), err)
			}
			synctest.Wait()
			time.Sleep(3 * time.Second)
		}
		synctest.Wait()
		got, err := svc.ModelCatalog(t.Context(), "claude-code", "", false)
		if err != nil || got.RefreshState != "idle" || !reflect.DeepEqual(modelIDs(got), []string{"new-model"}) || discoverer.discoverCalls.Load() != 2 {
			t.Fatalf("after rediscovery: state=%s models=%v err=%v discoveries=%d", got.RefreshState, modelIDs(got), err, discoverer.discoverCalls.Load())
		}
	})
}

func TestModelInvalidationCancelsObsoletePass(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		discoverer := successfulModelDiscoverer()
		discoverer.delay = 5 * time.Second
		svc := newService([]agentregistry.HarnessAgent{harnessAgent("cursor", "Cursor", nil)}, &fakeModelCache{}, discoverer)
		ctx := t.Context()
		done := make(chan ports.AgentModelCatalog, 1)
		go func() {
			got, err := svc.ModelCatalog(ctx, "cursor", "", true)
			if err != nil {
				t.Error(err)
			}
			done <- got
		}()
		synctest.Wait()
		discoverer.version = "B"
		svc.InvalidateModelCatalogs("cursor")
		synctest.Wait()
		discoverer.version = "v1"
		discoverer.delay = 100 * time.Millisecond
		discoverer.catalog.Models = []ports.AgentModelInfo{{ID: "new-A"}}
		start := time.Now()
		svc.InvalidateModelCatalogs("cursor")
		got := <-done
		synctest.Wait()
		if elapsed := time.Since(start); elapsed != discoverer.delay {
			t.Errorf("refresh after A-B-A took %v, want %v", elapsed, discoverer.delay)
		}
		if !reflect.DeepEqual(modelIDs(got), []string{"new-A"}) || discoverer.discoverCalls.Load() != 3 || discoverer.successfulCalls.Load() != 1 {
			t.Fatalf("models=%v attempts=%d completions=%d", modelIDs(got), discoverer.discoverCalls.Load(), discoverer.successfulCalls.Load())
		}
	})
}

func TestModelInvalidationDuringDiscovery(t *testing.T) {
	for _, tc := range []struct {
		name string
		warm bool
		err  error
	}{
		{name: "first load"},
		{name: "late auth failure", warm: true, err: ports.ErrAgentModelDiscoveryCredentialRejected},
	} {
		t.Run(tc.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				discoverer := &switchingDiscoverer{binaryAwareDiscoverer: &binaryAwareDiscoverer{
					fakeModelDiscoverer: successfulModelDiscoverer(), configVersion: "before",
				}}
				svc := newService([]agentregistry.HarnessAgent{harnessAgent("cursor", "Cursor", nil)}, &fakeModelCache{}, discoverer)
				ctx := t.Context()
				if tc.warm {
					if _, err := svc.RevalidateModels(ctx, "cursor", ""); err != nil {
						t.Fatal(err)
					}
				}
				blocked, release := make(chan struct{}), make(chan struct{})
				discoverer.err = tc.err
				discoverer.duringDiscover = func() {
					close(blocked)
					<-release
				}
				results := make(chan ports.AgentModelCatalog, 2)
				load := func() {
					catalog, err := svc.ModelCatalog(ctx, "cursor", "", true)
					if err != nil {
						t.Error(err)
					}
					results <- catalog
				}
				go load()
				<-blocked
				discoverer.configVersion = "after"
				discoverer.err = nil
				discoverer.catalog.Models = []ports.AgentModelInfo{{ID: "after", Label: "After"}}
				svc.InvalidateModelCatalogs("cursor")
				go load()
				synctest.Wait()
				if tc.warm {
					queued, ok, err := svc.cachedCatalog(ctx, "cursor", "")
					if err != nil || !ok || queued.RefreshState != "queued" || queued.Generation != svc.modelInvalidatedAt["cursor"] {
						t.Errorf("while obsolete discovery is blocked: saved=%+v ok=%v err=%v", queued, ok, err)
					}
				}
				close(release)
				for range 2 {
					if got := <-results; got.Warning != "" || !reflect.DeepEqual(modelIDs(got), []string{"after"}) {
						t.Errorf("refresh returned obsolete result: %+v", got)
					}
				}
				synctest.Wait()
				saved, ok, err := svc.cachedCatalog(ctx, "cursor", "")
				if err != nil || !ok || saved.RefreshState != "idle" || saved.RetryCount != 0 || !reflect.DeepEqual(modelIDs(saved.Catalog), []string{"after"}) {
					t.Fatalf("after login: saved=%+v ok=%v err=%v", saved, ok, err)
				}
				want := int32(2)
				if tc.warm {
					want++
				}
				if got := discoverer.discoverCalls.Load(); got != want {
					t.Fatalf("discoveries = %d, want %d including one after login", got, want)
				}
			})
		})
	}
}

// After a login, the cached rejection must disappear immediately instead of
// lingering until the background rediscovery finishes.
func TestInvalidateModelCatalogsClearsAuthWarningAndRediscovers(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		cache := &fakeModelCache{}
		discoverer := &fakeModelDiscoverer{version: "v1", err: wrapAuthError(ports.ErrAgentModelDiscoveryCredentialRejected, "Anthropic rejected the credential"), catalog: ports.AgentModelCatalog{
			SelectionMode: ports.ModelSelectionCatalog,
			Models:        []ports.AgentModelInfo{{ID: "opus", Label: "Opus"}},
		}}
		svc := newService([]agentregistry.HarnessAgent{harnessAgent("claude-code", "Claude Code", nil)}, cache, discoverer)
		if catalog, err := svc.Models(t.Context(), "claude-code", "", true); err != nil || catalog.WarningCode == "" {
			t.Fatalf("setup catalog = %+v, err = %v", catalog, err)
		}

		discoverer.delay = time.Second
		discoverer.err = nil
		discoverer.catalog = ports.AgentModelCatalog{
			SelectionMode: ports.ModelSelectionCatalog,
			Models:        []ports.AgentModelInfo{{ID: "claude-opus-5-5", Label: "Claude Opus 5.5"}},
			Source:        "provider",
		}

		svc.InvalidateModelCatalogs("claude-code")

		queued, err := svc.ModelCatalog(t.Context(), "claude-code", "", false)
		if err != nil || queued.Warning != "" || queued.WarningCode != "" || queued.RefreshState != "queued" || queued.RetryAt != nil || len(queued.Models) != 0 {
			t.Fatalf("while rediscovering: catalog = %+v, err = %v", queued, err)
		}
		synctest.Wait()
		picker, err := svc.Models(t.Context(), "claude-code", "", false)
		if err != nil || picker.RefreshState != "queued" || len(picker.Models) != 0 {
			t.Fatalf("persisted queue exposed old choices: %+v, %v", picker, err)
		}
		time.Sleep(discoverer.delay)
		synctest.Wait()
		saved, ok, err := svc.cachedCatalog(t.Context(), "claude-code", "")
		if err != nil || !ok || saved.RefreshState != "idle" || saved.Catalog.Warning != "" || saved.Catalog.WarningCode != "" || !reflect.DeepEqual(modelIDs(saved.Catalog), []string{"claude-opus-5-5"}) {
			t.Fatalf("after rediscovery: saved=%+v ok=%v err=%v", saved, ok, err)
		}
	})
}

// Exercise the real discoverer and shared cache together: a failure supplies
// no replacement list, so the last provider catalog must survive and persist.
func TestClaudeDiscoveryFailureUsesCachedModelsWithoutStaticFallback(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("CLAUDE_CONFIG_DIR", filepath.Join(home, ".claude"))
	t.Setenv("ANTHROPIC_MODEL", "")
	var fail atomic.Bool
	discoverer := modelcatalog.Discoverer{ClaudeModels: func(context.Context, ports.AgentModelDiscoveryRequest) ([]ports.AgentModelInfo, error) {
		if fail.Load() {
			return nil, wrapAuthError(ports.ErrAgentModelDiscoveryCredentialExpired, "login token expired")
		}
		return []ports.AgentModelInfo{{ID: "claude-opus-5-5", Label: "Claude Opus 5.5"}}, nil
	}}
	cache := &fakeModelCache{}
	svc := newService([]agentregistry.HarnessAgent{harnessAgent("claude-code", "Claude Code", nil)}, cache, discoverer)
	fresh, err := svc.Models(context.Background(), "claude-code", "", true)
	if err != nil || len(fresh.Models) != 1 || fresh.Source != "provider" {
		t.Fatalf("initial discovery = %#v, %v", fresh, err)
	}
	fail.Store(true)
	for _, refresh := range []bool{true, false} {
		got, err := svc.Models(context.Background(), "claude-code", "", refresh)
		if err != nil || !reflect.DeepEqual(got.Models, fresh.Models) || !got.Stale || got.WarningCode != ports.ModelCatalogWarningAuthExpired {
			t.Fatalf("refresh=%v: catalog = %#v, %v; want cached provider models and auth warning", refresh, got, err)
		}
	}
	// A scope with no cache remains empty and permits manual entry.
	emptyService := newService([]agentregistry.HarnessAgent{harnessAgent("claude-code", "Claude Code", nil)}, &fakeModelCache{}, discoverer)
	got, err := emptyService.Models(context.Background(), "claude-code", "", true)
	if err != nil || len(got.Models) != 0 || !got.AllowCustom || got.WarningCode != ports.ModelCatalogWarningAuthExpired {
		t.Fatalf("uncached catalog = %#v, %v; want manual entry with the auth warning", got, err)
	}
}

// Claude Code replaces its access token every few hours. With the production
// fingerprint, the saved list must outlive expiry and a renewal AO saw, and must
// never be shown for a token AO cannot tie to it.
func TestExpiredClaudeLoginKeepsOnlyItsOwnSavedModels(t *testing.T) {
	const accountA = `{"oauthAccount":{"accountUuid":"account-a"}}`
	for _, tc := range []struct {
		name, config, token string
		seenWhileValid      bool
		wantModel           string
	}{
		{"token expired", accountA, "token-1", false, "model-token-1"},
		{"renewed token expired", accountA, "token-2", true, "model-token-2"},
		{"login replaced, config names the old account", accountA, "token-b", false, ""},
		{"login replaced, config unreadable", `{"oauthAcc`, "token-b", false, ""},
		{"login replaced and seen, config names the old account", accountA, "token-b", true, "model-token-b"},
		{"another login seen in between", accountA, "token-1", true, "model-token-1"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			home := t.TempDir()
			dir := filepath.Join(home, ".claude")
			for name, value := range map[string]string{
				"HOME": home, "USERPROFILE": home, "CLAUDE_CONFIG_DIR": dir, "CLAUDE_SECURESTORAGE_CONFIG_DIR": dir,
				"CLAUDE_CODE_OAUTH_TOKEN": "", "ANTHROPIC_API_KEY": "", "ANTHROPIC_AUTH_TOKEN": "", "ANTHROPIC_BASE_URL": "",
				"CLAUDE_CODE_USE_BEDROCK": "", "CLAUDE_CODE_USE_VERTEX": "", "CLAUDE_CODE_USE_FOUNDRY": "", "ANTHROPIC_MODEL": "",
			} {
				t.Setenv(name, value)
			}
			if err := os.MkdirAll(dir, 0o700); err != nil {
				t.Fatal(err)
			}
			var listed atomic.Value
			signIn := func(config, token string, expiresAt time.Time) {
				t.Helper()
				for name, content := range map[string]string{
					".claude.json":      config,
					".credentials.json": fmt.Sprintf(`{"claudeAiOauth":{"accessToken":%q,"refreshToken":"refresh","expiresAt":%d}}`, token, expiresAt.UnixMilli()),
				} {
					if err := os.WriteFile(filepath.Join(dir, name), []byte(content), 0o600); err != nil {
						t.Fatal(err)
					}
				}
				model := ""
				if time.Now().Before(expiresAt) {
					model = "model-" + token
				}
				listed.Store(model)
			}
			binary := filepath.Join(home, "claude")
			writeExecutable(t, binary, "#!/bin/sh\necho '{\"loggedIn\":true,\"apiProvider\":\"firstParty\"}'\n")
			discoverer := modelcatalog.Discoverer{
				ClaudeModels: func(context.Context, ports.AgentModelDiscoveryRequest) ([]ports.AgentModelInfo, error) {
					model := listed.Load().(string)
					if model == "" {
						return nil, wrapAuthError(ports.ErrAgentModelDiscoveryCredentialExpired, "login token expired")
					}
					return []ports.AgentModelInfo{{ID: model, Label: model}}, nil
				},
				ClaudeFingerprint: func(ctx context.Context, request ports.AgentModelDiscoveryRequest) string {
					return claudecode.ProviderCatalogFingerprint(ctx, request.Binary, request.WorkingDir, request.Env)
				},
				ClaudeCurrentLogin: func(ctx context.Context, request ports.AgentModelDiscoveryRequest) (string, bool) {
					return claudecode.CurrentStoredLogin(ctx, request.WorkingDir, request.Env)
				},
			}
			svc := newService([]agentregistry.HarnessAgent{{
				Harness:  domain.HarnessClaudeCode,
				Manifest: adapters.Manifest{ID: "claude-code", Name: "Claude Code"},
				Agent:    executableAgent{path: binary},
			}}, &fakeModelCache{}, discoverer)

			signIn(accountA, "token-1", time.Now().Add(time.Hour))
			fresh, err := svc.Models(context.Background(), "claude-code", "", true)
			if err != nil || len(fresh.Models) != 1 {
				t.Fatalf("initial discovery = %#v, %v", fresh, err)
			}
			if tc.name == "another login seen in between" {
				svc.listModelsForRenewedClaudeLogin(context.Background())
				signIn(accountA, "token-b", time.Now().Add(time.Hour))
				svc.listModelsForRenewedClaudeLogin(context.Background())
			}
			if tc.seenWhileValid {
				signIn(tc.config, tc.token, time.Now().Add(time.Hour))
				svc.listModelsForRenewedClaudeLogin(context.Background())
			}
			signIn(tc.config, tc.token, time.Now().Add(-time.Hour))
			saved, ok, err := svc.cachedCatalog(t.Context(), "claude-code", "")
			if err != nil || !ok {
				t.Fatalf("catalog before expiry: %v, %v", ok, err)
			}
			queueCachedModels(t, svc, saved.Catalog)
			got, err := svc.Models(context.Background(), "claude-code", "", true)
			if err != nil || got.WarningCode != ports.ModelCatalogWarningAuthExpired {
				t.Fatalf("after expiry = %#v, %v; want the expired-login code", got, err)
			}
			model := ""
			if len(got.Models) > 0 {
				model = got.Models[0].ID
			}
			if model != tc.wantModel {
				t.Fatalf("models after expiry = %#v, want %q", got.Models, tc.wantModel)
			}
		})
	}
}

// Choosing an account while the default is signed out can run the Claude CLI on
// a login about to expire, so the periodic look must stop before it.
func TestRenewedLoginCheckSkipsASignedOutDefault(t *testing.T) {
	looks := 0
	discoverer := modelcatalog.Discoverer{
		ClaudeModels: func(context.Context, ports.AgentModelDiscoveryRequest) ([]ports.AgentModelInfo, error) {
			return []ports.AgentModelInfo{{ID: "model", Label: "model"}}, nil
		},
		ClaudeCurrentLogin: func(context.Context, ports.AgentModelDiscoveryRequest) (string, bool) {
			looks++
			return "", false
		},
	}
	binary := filepath.Join(t.TempDir(), "claude")
	writeExecutable(t, binary, "#!/bin/sh\n")
	svc := newService([]agentregistry.HarnessAgent{{
		Harness:  domain.HarnessClaudeCode,
		Manifest: adapters.Manifest{ID: "claude-code", Name: "Claude Code"},
		Agent:    executableAgent{path: binary},
	}}, &fakeModelCache{}, discoverer)
	if fresh, err := svc.Models(context.Background(), "claude-code", "", true); err != nil || len(fresh.Models) != 1 {
		t.Fatalf("initial discovery = %#v, %v", fresh, err)
	}
	for _, signedOut := range []bool{false, true} {
		choices := 0
		looks = 0
		svc.SetSavedDefaultLaunchEnv(func(context.Context, domain.AgentHarness) (map[string]string, error) {
			choices++
			return nil, nil
		})
		svc.SetSavedDefaultUnusable(func(context.Context, domain.AgentHarness) bool { return signedOut })
		svc.listModelsForRenewedClaudeLogin(context.Background())
		if ran := choices != 0 || looks != 0; ran == signedOut {
			t.Fatalf("default signed out = %v: account choices = %d, login reads = %d", signedOut, choices, looks)
		}
	}
}

// A failed listing is retried on a timer for up to 21 minutes. A retry that
// falls due close to the token's renewal could run the Claude CLI and race a
// session for the refresh token, so it must not start.
func TestClaudeRetryTimerStaysClearOfARenewal(t *testing.T) {
	previousDelay := modelCatalogRetryDelays[0]
	modelCatalogRetryDelays[0] = 50 * time.Millisecond
	t.Cleanup(func() { modelCatalogRetryDelays[0] = previousDelay })
	for _, renewalDue := range []bool{false, true} {
		t.Run(fmt.Sprintf("renewal due %v", renewalDue), func(t *testing.T) {
			var listings atomic.Int32
			looked, retried := make(chan struct{}, 1), make(chan struct{}, 1)
			discoverer := modelcatalog.Discoverer{
				ClaudeModels: func(context.Context, ports.AgentModelDiscoveryRequest) ([]ports.AgentModelInfo, error) {
					if listings.Add(1) == 1 {
						return nil, errors.New("the provider returned HTTP 500")
					}
					retried <- struct{}{}
					return []ports.AgentModelInfo{{ID: "model", Label: "model"}}, nil
				},
				ClaudeCurrentLogin: func(context.Context, ports.AgentModelDiscoveryRequest) (string, bool) {
					looked <- struct{}{}
					return "", renewalDue
				},
			}
			binary := filepath.Join(t.TempDir(), "claude")
			writeExecutable(t, binary, "#!/bin/sh\n")
			svc := newService([]agentregistry.HarnessAgent{{
				Harness:  domain.HarnessClaudeCode,
				Manifest: adapters.Manifest{ID: "claude-code", Name: "Claude Code"},
				Agent:    executableAgent{path: binary},
			}}, &fakeModelCache{}, discoverer)
			ctx, cancel := context.WithCancel(context.Background())
			t.Cleanup(cancel)
			svc.ctx = ctx
			if _, err := svc.Models(context.Background(), "claude-code", "", true); err != nil {
				t.Fatal(err)
			}
			select {
			case <-looked:
			case <-time.After(5 * time.Second):
				t.Fatal("the retry timer did not look at the login")
			}
			wait := 5 * time.Second
			if renewalDue {
				wait = 200 * time.Millisecond
			}
			select {
			case <-retried:
				if renewalDue {
					t.Fatal("the retry ran while a renewal was due")
				}
			case <-time.After(wait):
				if !renewalDue {
					t.Fatal("the retry did not run")
				}
			}
		})
	}
}

type testAuthError struct {
	kind    error
	message string
}

func (e testAuthError) Error() string { return e.message }
func (e testAuthError) Unwrap() error { return e.kind }

func wrapAuthError(kind error, message string) error {
	return testAuthError{kind: kind, message: message}
}

type delayedInvalidationCache struct {
	*fakeModelCache
	resume chan struct{}
}

func (c *delayedInvalidationCache) ListAgentModelCatalogsByAgent(ctx context.Context, agentID string) ([]ports.CachedAgentModelCatalog, error) {
	<-c.resume
	return c.fakeModelCache.ListAgentModelCatalogsByAgent(ctx, agentID)
}

func TestOpenCodeV2TimedOutRefreshHidesSupersededAuthWarning(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		const agentID = "opencode-v2"
		cache := &delayedInvalidationCache{fakeModelCache: &fakeModelCache{}, resume: make(chan struct{})}
		svc := newService([]agentregistry.HarnessAgent{harnessAgent(agentID, "OpenCode 2", nil)}, cache, successfulModelDiscoverer())
		ctx := t.Context()
		catalog := ports.AgentModelCatalog{AgentID: agentID, Warning: "old login", WarningCode: "auth_required", Models: []ports.AgentModelInfo{{ID: "saved"}}}
		if err := svc.saveCatalog(ctx, "", catalog, svc.nextModelGeneration(), 0); err != nil {
			t.Fatal(err)
		}
		for range cap(svc.discoverySlots) {
			svc.discoverySlots <- struct{}{}
		}
		defer func() {
			close(cache.resume)
			for range cap(svc.discoverySlots) {
				<-svc.discoverySlots
			}
			synctest.Wait()
		}()
		svc.InvalidateModelCatalogs(agentID)
		queued, err := svc.ModelCatalog(ctx, agentID, "", false)
		if err != nil || queued.RefreshState != "queued" || queued.WarningCode != "" {
			t.Fatalf("read returned %+v, %v", queued, err)
		}
		pending, err := svc.RefreshModels(ctx, agentID, "", false, true)
		if err != nil || pending.RefreshState != "refreshing" || pending.WarningCode != "" || pending.Warning != "" || !reflect.DeepEqual(modelIDs(pending), []string{"saved"}) {
			t.Fatalf("refresh restored obsolete state: %+v, %v", pending, err)
		}
	})
}

func TestClaudeRevisionChecksTheWarmCatalogAndLateDiscovery(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	t.Setenv("CLAUDE_CONFIG_DIR", t.TempDir())
	t.Setenv("CLAUDE_SECURESTORAGE_CONFIG_DIR", t.TempDir())
	for _, key := range []string{"ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY"} {
		t.Setenv(key, "")
	}
	synctest.Test(t, func(t *testing.T) {
		ctx := t.Context()
		discoverer := successfulModelDiscoverer()
		cache := &fakeModelCache{}
		agent := string(domain.HarnessClaudeCode)
		var login atomic.Value
		login.Store("A")
		service := func() *Service {
			svc := newService([]agentregistry.HarnessAgent{harnessAgent(agent, "Claude Code", nil)}, cache, discoverer)
			svc.SetSavedDefaultLaunchEnv(func(context.Context, domain.AgentHarness) (map[string]string, error) {
				return map[string]string{"CLAUDE_CODE_OAUTH_TOKEN": login.Load().(string)}, nil
			})
			return svc
		}
		svc := service()
		first, err := svc.RevalidateModels(ctx, agent, "")
		if err != nil || first.ModelLoginRevision == "" {
			t.Fatalf("first: %v, %v", first, err)
		}
		synctest.Wait()
		svc = service()
		login.Store("B")
		discoverer.delay = 5 * time.Second
		discoverer.catalog.Models = []ports.AgentModelInfo{{ID: "only-B"}}
		for range 2 {
			got, err := svc.ModelCatalog(ctx, agent, "", false)
			if err != nil || got.RefreshState != "queued" || len(got.Models) != 0 {
				t.Fatalf("during replacement: %v, %v", got, err)
			}
			synctest.Wait()
		}
		login.Store("A")
		time.Sleep(5 * time.Second)
		synctest.Wait()
		got, err := svc.Models(ctx, agent, "", false)
		if err != nil || len(got.Models) != 0 {
			t.Fatalf("late B published: %v, %v", got, err)
		}
		discoverer.mu.Lock()
		discoverer.catalog.Models = []ports.AgentModelInfo{{ID: "current-A"}}
		discoverer.mu.Unlock()
		time.Sleep(5 * time.Second)
		synctest.Wait()
		got, err = svc.Models(ctx, agent, "", false)
		if err != nil || got.ModelLoginRevision != first.ModelLoginRevision || !reflect.DeepEqual(modelIDs(got), []string{"current-A"}) || discoverer.discoverCalls.Load() != 3 {
			t.Fatalf("recovered A: %v err=%v discoveries=%d", got, err, discoverer.discoverCalls.Load())
		}
		synctest.Wait()
		login.Store("")
		discoverer.signOut()
		got, err = svc.ModelCatalog(ctx, agent, "", false)
		if err != nil || len(got.Models) != 0 || got.RefreshState != "queued" {
			t.Fatalf("logout: %v err=%v", got, err)
		}
		synctest.Wait()
		time.Sleep(5 * time.Second)
		synctest.Wait()
		for range 3 {
			got, err = svc.ModelCatalog(ctx, agent, "", false)
			if err != nil || len(got.Models) != 0 || got.ModelLoginRevision != "" || got.WarningCode != ports.ModelCatalogWarningAuthRequired || got.RefreshState != "idle" || got.RefreshRecommended {
				t.Fatalf("signed out: %v err=%v", got, err)
			}
			synctest.Wait()
		}
		if calls := discoverer.discoverCalls.Load(); calls != 4 {
			t.Fatalf("unexpected logout retries: %d listings", calls)
		}
		login.Store("C")
		discoverer.signIn(ports.AgentModelInfo{ID: "recovered-C"})
		got, err = svc.ModelCatalog(ctx, agent, "", false)
		if err != nil || got.RefreshState != "queued" {
			t.Fatalf("new login: %v err=%v", got, err)
		}
		synctest.Wait()
		time.Sleep(5 * time.Second)
		synctest.Wait()
		got, err = svc.ModelCatalog(ctx, agent, "", false)
		if err != nil || !reflect.DeepEqual(modelIDs(got), []string{"recovered-C"}) || got.ModelLoginRevision == "" || discoverer.discoverCalls.Load() != 5 {
			t.Fatalf("new login: %v err=%v", got, err)
		}
	})
}
