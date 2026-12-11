package autohandacp

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"testing"

	acpdriver "github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/acp"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/nativeacp"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// The adapter beside the resolved `autohand` wins over any `autohand-acp` on
// PATH, so a second Autohand installation cannot be spliced into the session.
func TestResolveAdapterBinaryPrefersTheAdapterBesideAutohand(t *testing.T) {
	dir := t.TempDir()
	autohand := filepath.Join(dir, binaryName("autohand"))
	adapter := filepath.Join(dir, binaryName("autohand-acp"))
	writeExecutable(t, autohand)
	writeExecutable(t, adapter)
	pathDir := t.TempDir()
	writeExecutable(t, filepath.Join(pathDir, binaryName("autohand-acp")))
	t.Setenv("PATH", pathDir)

	got, err := resolveAdapterBinary(context.Background(), fixedPlugin(autohand))
	if err != nil {
		t.Fatalf("resolveAdapterBinary: %v", err)
	}
	if got != adapter {
		t.Fatalf("resolved = %q, want the sibling %q", got, adapter)
	}
}

func TestResolveAdapterBinaryFallsBackToPATH(t *testing.T) {
	dir := t.TempDir()
	autohand := filepath.Join(dir, binaryName("autohand"))
	writeExecutable(t, autohand)
	pathDir := t.TempDir()
	adapter := filepath.Join(pathDir, binaryName("autohand-acp"))
	writeExecutable(t, adapter)
	t.Setenv("PATH", pathDir)

	got, err := resolveAdapterBinary(context.Background(), fixedPlugin(autohand))
	if err != nil {
		t.Fatalf("resolveAdapterBinary: %v", err)
	}
	if got != adapter {
		t.Fatalf("resolved = %q, want %q", got, adapter)
	}
}

// An installed adapter is found even when the plugin cannot resolve `autohand`.
func TestResolveAdapterBinaryDoesNotNeedTheCLI(t *testing.T) {
	pathDir := t.TempDir()
	adapter := filepath.Join(pathDir, binaryName("autohand-acp"))
	writeExecutable(t, adapter)
	t.Setenv("PATH", pathDir)

	got, err := resolveAdapterBinary(context.Background(), missingPlugin{})
	if err != nil {
		t.Fatalf("resolveAdapterBinary: %v", err)
	}
	if got != adapter {
		t.Fatalf("resolved = %q, want %q", got, adapter)
	}
}

// Background tasks ask for a text-only launch. Autohand has no verified way
// to switch its tools off, so the launch is refused instead of run with tools.
func TestConfigureRefusesTextOnlyLaunches(t *testing.T) {
	configure := nativeacp.RefuseDisabledTools("Autohand ACP", configure)
	if _, _, err := configure(context.Background(), acpdriver.LaunchConfig{DisableTools: true}); !errors.Is(err, ports.ErrChatCapabilityUnavailable) {
		t.Fatalf("configure(DisableTools) error = %v, want ErrChatCapabilityUnavailable", err)
	}
	_, env, err := configure(context.Background(), acpdriver.LaunchConfig{})
	if err != nil {
		t.Fatalf("configure: %v", err)
	}
	if env[permissionModeEnvVar] != "external" {
		t.Fatalf("%s = %q, want external", permissionModeEnvVar, env[permissionModeEnvVar])
	}
}

type missingPlugin struct{}

func (missingPlugin) ResolveBinary(context.Context) (string, error) {
	return "", errors.New("autohand: binary not found")
}
func (missingPlugin) AuthStatus(context.Context) (ports.AgentAuthStatus, error) {
	return ports.AgentAuthStatusUnknown, nil
}

type fixedPlugin string

func (p fixedPlugin) ResolveBinary(context.Context) (string, error) { return string(p), nil }
func (fixedPlugin) AuthStatus(context.Context) (ports.AgentAuthStatus, error) {
	return ports.AgentAuthStatusUnknown, nil
}

func binaryName(base string) string {
	if runtime.GOOS == "windows" {
		return base + ".exe"
	}
	return base
}

func writeExecutable(t *testing.T, path string) {
	t.Helper()
	if err := os.WriteFile(path, []byte("#!/bin/sh\n"), 0o755); err != nil {
		t.Fatalf("write %s: %v", path, err)
	}
}
