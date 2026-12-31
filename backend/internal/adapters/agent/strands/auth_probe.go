package strands

import (
	"bytes"
	"context"
	_ "embed"
	"encoding/json"
	"io"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/binaryutil"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	aoprocess "github.com/aoagents/agent-orchestrator/backend/internal/process"
)

//go:embed assets/ao-auth.mjs
var nativeAuthenticationProbe string

var nodeSpec = binaryutil.BinarySpec{Label: "node", Names: []string{"node"}, WinNames: []string{"node.exe"}, UnixHomePaths: binaryutil.NodeManagedUnixHomePaths("node"), NodeManaged: true}

// probeNativeAuthentication uses the same read-only authenticated catalog
// discovery as native setup, without loading an agent or generating a response.
// Inconclusive and unsupported providers never count as authorized.
func probeNativeAuthentication(ctx context.Context, binary string) (ports.AgentAuthStatus, error) {
	node, err := binaryutil.ResolveBinary(ctx, nodeSpec)
	if err != nil {
		return ports.AgentAuthStatusUnknown, err
	}
	probe, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	command := aoprocess.CommandContext(probe, node, "--input-type=module", "--eval", nativeAuthenticationProbe, binary)
	// Native errors may contain credentials or provider details. Never include
	// stdout/stderr in an error returned to callers.
	command.Stderr = io.Discard
	output, err := command.Output()
	if err != nil || len(output) > 512 {
		return ports.AgentAuthStatusUnknown, errors.New("strands: native authentication probe unavailable")
	}
	return nativeAuthenticationStatus(output)
}

// ModelProvider is one provider's answer to Strands' own model listing.
type ModelProvider struct {
	ID      string                 `json:"id"`
	Name    string                 `json:"name"`
	Failure string                 `json:"failure"`
	Models  []ports.AgentModelInfo `json:"models"`
}

// ListModels asks the providers set up in Strands for their models through the
// installed CLI's free catalog requests, and returns the configured model.
func ListModels(ctx context.Context, binary string, env []string) ([]ModelProvider, string, error) {
	cfg, _, err := readNativeConfig(ctx)
	if err != nil {
		return nil, "", err
	}
	if cfg.AgentProject != "" || hasNativeEntries(cfg.Profile.ModelModule) {
		return nil, "", errors.New("strands: a custom agent project or model module chooses its own model")
	}
	if cfg.Onboarding.Version < 1 {
		return nil, "", ports.ErrAgentModelDiscoverySignInRequired
	}
	node, err := binaryutil.ResolveBinary(ctx, nodeSpec)
	if err != nil {
		return nil, "", err
	}
	probe, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	command := aoprocess.CommandContext(probe, node, "--input-type=module", "--eval", nativeAuthenticationProbe, binary, "models")
	command.Env = env
	command.Stderr = io.Discard
	output, err := command.Output()
	if err != nil {
		return nil, "", errors.New("strands: could not run the installed CLI's model listing")
	}
	var providers []ModelProvider
	if err := json.Unmarshal(output, &providers); err != nil {
		return nil, "", errors.New("strands: invalid model listing")
	}
	model := cfg.Profile.Model
	if model != "" && !strings.Contains(model, "/") {
		model = "bedrock/" + model
	}
	return providers, model, nil
}

func nativeAuthenticationStatus(output []byte) (ports.AgentAuthStatus, error) {
	var result struct {
		Status ports.AgentAuthStatus `json:"status"`
	}
	decoder := json.NewDecoder(bytes.NewReader(output))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&result); err != nil {
		return ports.AgentAuthStatusUnknown, errors.New("strands: invalid native authentication result")
	}
	if err := decoder.Decode(new(any)); err != io.EOF {
		return ports.AgentAuthStatusUnknown, errors.New("strands: invalid native authentication result")
	}
	switch result.Status {
	case ports.AgentAuthStatusAuthorized, ports.AgentAuthStatusUnauthorized, ports.AgentAuthStatusConfigured, ports.AgentAuthStatusUnknown:
		return result.Status, nil
	default:
		return ports.AgentAuthStatusUnknown, errors.New("strands: invalid native authentication status")
	}
}
