package primeagent

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"log/slog"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/hookutil"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

// daemonKeysFileName holds a salted digest of the provider credentials AO's
// Prime daemon started with, or nothing when they are uncertain.
const daemonKeysFileName = "ao-daemon-keys"

// DaemonCredentialEnvVars names the provider credentials a Prime daemon can pass on.
var DaemonCredentialEnvVars = append(slices.Clone(primeAPIKeyEnvVars),
	"GEMINI_ACCESS_TOKEN", "MOONSHOT_API_KEY", "COPILOT_GITHUB_TOKEN", "GH_TOKEN", "GITHUB_TOKEN",
	"AWS_PROFILE", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN",
	"AWS_ROLE_ARN", "AWS_WEB_IDENTITY_TOKEN_FILE", "AWS_SHARED_CREDENTIALS_FILE", "AWS_CONFIG_FILE",
	"AWS_CONTAINER_CREDENTIALS_RELATIVE_URI", "AWS_CONTAINER_CREDENTIALS_FULL_URI",
	"GOOGLE_APPLICATION_CREDENTIALS", "GOOGLE_OAUTH_ACCESS_TOKEN",
	"GOOGLE_CLOUD_PROJECT", "GCLOUD_PROJECT", "GOOGLE_CLOUD_LOCATION",
)

// daemonStartGrace is how long a launch may take to attach. Until it does, the
// daemon it is about to use looks idle.
const daemonStartGrace = 5 * time.Second

// daemonGate is a lock that a canceled launch can stop waiting for. It is
// package-wide because Chat and terminal launches use separate Plugins.
var daemonGate = make(chan struct{}, 1)

// lastDaemonLaunch is when a launch was last let through; daemonGate guards it.
var lastDaemonLaunch time.Time

// RetireStaleDaemon stops AO's idle Prime daemon when it started with other
// provider keys than this launch has. Prime fills variables missing from a
// client's environment with the daemon's, and a closed Chat's agent stays live
// in it with the keys it was opened with, so either would keep an old key in use.
// Every launch that can start the daemon must call it, to keep the record right.
// A daemon still in use is left alone and checked again at the next launch.
func (p *Plugin) RetireStaleDaemon(ctx context.Context, dataDir string, env map[string]string) {
	dir, err := primeDataDir(dataDir)
	if err != nil {
		return
	}
	credentials, began := launchCredentials(env), time.Now()
	for p.launchMustWait(ctx, dataDir, dir, credentials, began) {
		select {
		case <-ctx.Done():
			return
		case <-time.After(250 * time.Millisecond):
		}
	}
}

// launchMustWait holds the gate for one check only, so that the launch being
// waited for can pass its own.
func (p *Plugin) launchMustWait(ctx context.Context, dataDir, dir string, credentials []byte, began time.Time) bool {
	select {
	case daemonGate <- struct{}{}:
		defer func() { <-daemonGate }()
	case <-ctx.Done():
		return false
	}
	record := filepath.Join(dir, daemonKeysFileName)
	wait, err := p.retireStaleDaemon(ctx, dataDir, dir, record, credentials, began)
	if wait {
		return true
	}
	if err != nil {
		// Without the record the next launch checks the daemon again.
		_ = os.Remove(record)
		slog.Warn("prime-agent: could not retire the background service", "error", err)
	}
	lastDaemonLaunch = time.Now()
	return false
}

func (p *Plugin) retireStaleDaemon(ctx context.Context, dataDir, dir, record string, current []byte, began time.Time) (wait bool, err error) {
	started, readErr := os.ReadFile(record) //nolint:gosec // stable AO-owned path under DataDir
	if salt, _, ok := strings.Cut(string(started), ":"); ok && string(started) == credentialsDigest(salt, current) {
		return false, nil
	}
	socket, err := os.Stat(primeDaemonSocket(dir))
	if err != nil {
		if !errors.Is(err, os.ErrNotExist) {
			return false, err
		}
		if readErr == nil {
			// Another launch may be starting the daemon with its own keys right now.
			return false, writeDaemonKeys(record, "")
		}
		return false, writeDaemonKeys(record, credentialsDigest(rand.Text(), current))
	}
	output, err := p.executePrimeCommand(ctx, dataDir, "list", "--json")
	if err != nil {
		return false, errors.Errorf("list live sessions: %w: %s", err, boundedPrimeOutput(output))
	}
	var live primeListResponse
	if err := json.Unmarshal(output, &live); err != nil {
		return false, errors.Errorf("decode session list: %w", err)
	}
	if slices.ContainsFunc(live.Sessions, primeSessionSummary.inUse) {
		// This launch adds an agent with its own keys to the running daemon.
		return false, writeDaemonKeys(record, "")
	}
	// The socket's time is wall-clock, so began bounds the wait if the clock moved back.
	newDaemon := time.Since(socket.ModTime()) < daemonStartGrace && time.Since(began) < daemonStartGrace
	if newDaemon || time.Since(lastDaemonLaunch) < daemonStartGrace {
		return true, nil
	}
	if output, err := p.executePrimeCommand(ctx, dataDir, "shutdown", "--force", "--json"); err != nil {
		return false, errors.Errorf("stop idle daemon: %w: %s", err, boundedPrimeOutput(output))
	}
	return false, writeDaemonKeys(record, credentialsDigest(rand.Text(), current))
}

func writeDaemonKeys(record, digest string) error {
	if err := os.MkdirAll(filepath.Dir(record), 0o700); err != nil {
		return err
	}
	return hookutil.AtomicWriteFile(record, []byte(digest), 0o600)
}

// inUse reports whether stopping the agent could interrupt someone. A closed
// Chat leaves its agent live but idle, with its transcript saved for resume.
func (s primeSessionSummary) inUse() bool {
	return s.AttachedClients == nil || *s.AttachedClients > 0 || s.Activity != "idle" ||
		s.IsSessionActive || s.HasRegisteredCronJob || s.HasBackgroundWakeWork
}

// launchCredentials lists the provider credentials a daemon started by this launch inherits.
func launchCredentials(env map[string]string) []byte {
	var credentials []byte
	for _, name := range DaemonCredentialEnvVars {
		value, ok := env[name]
		if !ok {
			value = os.Getenv(name)
		}
		if value = strings.TrimSpace(value); value != "" {
			credentials = append(credentials, name+"="+value+"\x00"...)
		}
	}
	return credentials
}

func credentialsDigest(salt string, credentials []byte) string {
	mac := hmac.New(sha256.New, []byte(salt))
	mac.Write(credentials)
	return salt + ":" + hex.EncodeToString(mac.Sum(nil))
}
