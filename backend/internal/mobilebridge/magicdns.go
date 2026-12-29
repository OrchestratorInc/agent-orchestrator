package mobilebridge

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"runtime"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"

	aoprocess "github.com/aoagents/agent-orchestrator/backend/internal/process"
)

// tailscaleTimeout bounds every CLI call. The Connect Mobile status endpoint is
// polled by the modal, so a wedged tailscaled must never stall it.
const tailscaleTimeout = 3 * time.Second

// TailscaleRunner runs the tailscale CLI and returns its stdout. Injected so
// tests never invoke the real binary.
type TailscaleRunner func(ctx context.Context, args ...string) ([]byte, error)

const tailscaleMacApp = "/Applications/Tailscale.app/Contents/MacOS/Tailscale"

// execTailscale is the production TailscaleRunner.
func execTailscale(ctx context.Context, args ...string) ([]byte, error) {
	name := "tailscale"
	if _, err := exec.LookPath(name); err != nil && runtime.GOOS == "darwin" {
		if _, err := os.Stat(tailscaleMacApp); err == nil {
			name = tailscaleMacApp
		}
	}
	cmd := aoprocess.CommandContext(ctx, name, args...)
	// Without it the macOS app's binary opens its GUI when no terminal started it.
	cmd.Env = append(os.Environ(), "TAILSCALE_BE_CLI=1")
	out, err := cmd.Output()
	var exitErr *exec.ExitError
	if errors.As(err, &exitErr) {
		if msg := strings.TrimSpace(string(exitErr.Stderr)); msg != "" {
			err = errors.New(msg)
		}
	}
	return out, err
}

// TailscaleInfo is what the local daemon can tell us about this node.
type TailscaleInfo struct {
	// Name is the MagicDNS name with no trailing dot, or "" when unavailable.
	Name string
	// CertsEnabled reports whether the tailnet can issue HTTPS certificates,
	// which `tailscale serve --https` requires.
	CertsEnabled bool
	Problem      string
}

// Blocker is the first missing prerequisite for Tailscale HTTPS, in the order
// a user fixes them, or "" when the node can serve.
func (i TailscaleInfo) Blocker() string {
	switch {
	case i.Problem != "":
		return i.Problem
	case i.Name == "":
		return "not_installed"
	case !i.CertsEnabled:
		return "no_certs"
	}
	return ""
}

// QueryTailscale reports this node's MagicDNS name and certificate
// availability. Failures never surface as errors: Blocker names what is
// missing, and an empty Name always means Tailscale HTTPS is unavailable.
func QueryTailscale(ctx context.Context) TailscaleInfo {
	return queryTailscale(ctx, execTailscale)
}

func queryTailscale(ctx context.Context, run TailscaleRunner) TailscaleInfo {
	ctx, cancel := context.WithTimeout(ctx, tailscaleTimeout)
	defer cancel()
	out, err := run(ctx, "status", "--json")
	if errors.Is(err, exec.ErrNotFound) {
		return TailscaleInfo{}
	}
	if err != nil {
		return TailscaleInfo{Problem: "not_running"}
	}
	var parsed struct {
		BackendState   string
		Self           *struct{ DNSName string }
		CurrentTailnet *struct{ MagicDNSEnabled bool }
		CertDomains    []string
	}
	if err := json.Unmarshal(out, &parsed); err != nil {
		return TailscaleInfo{}
	}
	if parsed.BackendState != "" && parsed.BackendState != "Running" {
		return TailscaleInfo{Problem: "not_running"}
	}
	name := ""
	if parsed.Self != nil {
		name = strings.TrimSuffix(parsed.Self.DNSName, ".")
	}
	if name == "" || (parsed.CurrentTailnet != nil && !parsed.CurrentTailnet.MagicDNSEnabled) {
		return TailscaleInfo{Problem: "no_magicdns"}
	}
	return TailscaleInfo{Name: name, CertsEnabled: len(parsed.CertDomains) > 0}
}
