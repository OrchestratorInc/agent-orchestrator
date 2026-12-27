package modelcatalog

import (
	"context"
	"crypto/sha256"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/strands"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

var strandsModels = strands.ListModels

var strandsFailures = map[string]string{
	"rejected":    "the credential was rejected",
	"signed-out":  "credentials or region not set up",
	"forbidden":   "no permission to list models",
	"unavailable": "no usable answer",
}

// discoverStrandsCatalog lists the providers set up in Strands. One that cannot
// be listed is named in the warning, or in the error when none could be.
func discoverStrandsCatalog(ctx context.Context, request ports.AgentModelDiscoveryRequest) (ports.AgentModelCatalog, error) {
	base := Base(request.AgentID)
	if strings.TrimSpace(request.Binary) == "" {
		return base, errors.New("agent binary is not installed")
	}
	providers, configured, err := strandsModels(ctx, request.Binary, mergedEnvironment(os.Environ(), request.Env))
	if err != nil {
		return base, err
	}
	var failed []string
	failures := map[string]int{}
	for _, provider := range providers {
		base.Providers = append(base.Providers, provider.ID)
		base.Models = append(base.Models, provider.Models...)
		if provider.Failure == "" {
			base.ConfiguredProviders = append(base.ConfiguredProviders, provider.ID)
			continue
		}
		failures[provider.Failure]++
		failed = append(failed, provider.Name+" ("+strandsFailures[provider.Failure]+")")
	}
	warning := "Strands could not list models for " + strings.Join(failed, ", ") + "."
	if len(base.Models) == 0 {
		switch len(failed) {
		case 0:
			return base, errors.New("the providers set up in Strands listed no chat models")
		case failures["signed-out"]:
			return base, ports.ErrAgentModelDiscoverySignInRequired
		case failures["rejected"]:
			return base, errors.Errorf("%s %w", warning, ports.ErrAgentModelDiscoveryCredentialRejected)
		}
		return base, errors.New(warning)
	}
	if len(failed) > 0 {
		base.Warning = warning
	}
	base.Models = applyConfiguredDefault(normalizeModels(base.Models, false), configured)
	base.Source = "provider"
	base.FetchedAt = time.Now().UTC()
	return base, nil
}

// strandsDiscoveryFingerprint changes when the native config, a key or an
// endpoint does, so a new sign-in refreshes the list.
func strandsDiscoveryFingerprint(env map[string]string) string {
	hash := sha256.New()
	for _, name := range []string{
		"ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY", "LITELLM_API_KEY", "AWS_BEARER_TOKEN_BEDROCK",
		"ANTHROPIC_BASE_URL", "OPENAI_BASE_URL", "GOOGLE_GEMINI_BASE_URL", "LITELLM_BASE_URL", "OLLAMA_HOST",
		"AWS_PROFILE", "AWS_REGION", "AWS_DEFAULT_REGION", "AWS_ACCESS_KEY_ID",
	} {
		_, _ = fmt.Fprintf(hash, "%s=%s\x00", name, envValue(env, name))
	}
	config := fingerprintConfigPaths([]string{filepath.Join(catalogHome(env), ".strands", "cli", "config.json")})
	return fmt.Sprintf("provider-models-v1;config=%s;env=%x", config, hash.Sum(nil)[:8])
}
