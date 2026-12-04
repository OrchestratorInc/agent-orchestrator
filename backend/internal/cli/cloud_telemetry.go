package cli

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/spf13/cobra"

	telemetryadapter "github.com/aoagents/agent-orchestrator/backend/internal/adapters/telemetry"
	"github.com/aoagents/agent-orchestrator/backend/internal/cloudapi"
	"github.com/aoagents/agent-orchestrator/backend/internal/config"
	"github.com/aoagents/agent-orchestrator/backend/internal/telemetrymeta"
)

// CLI usage telemetry for Orchestrator Cloud (docs/telemetry.md). With a
// daemon running the events go through it (POST
// /internal/telemetry/cli-cloud), which applies its opt-out and caps. With no
// daemon (the CLI-only download, CI) they go straight to the same PostHog
// project with the same public key, under the same opt-out rules: the app's
// "Share usage analytics" switch (the telemetry_opt_out marker in the data
// dir), DO_NOT_TRACK, AO_TELEMETRY_REMOTE=off, and never from a dev build.

const cliCloudTelemetryPath = "/internal/telemetry/cli-cloud"

// cliCloudDirectDailyCap bounds the direct path per event name and UTC day on
// one machine; the daemon applies its own cap.
const cliCloudDirectDailyCap = 2000

var (
	// cliTelemetryDirectAllowed is a variable so tests can let a dev build
	// send to a fake PostHog.
	cliTelemetryDirectAllowed = func() bool { return Version != "" && Version != "dev" }
	cliTelemetryPostHogHost   = config.DefaultTelemetryPostHogHost
	cliTelemetryCapMu         sync.Mutex
)

// cliCloudEvent is the body of the daemon route and the source of a direct
// PostHog capture.
type cliCloudEvent struct {
	Event      string         `json:"event"`
	DistinctID string         `json:"distinctId,omitempty"`
	OrgID      string         `json:"orgId,omitempty"`
	Properties map[string]any `json:"properties"`
}

// telemetryAuthKind reads how this command authenticates without a network
// call, for events sent before or without a resolved caller.
func (c *commandContext) telemetryAuthKind() string {
	if c.cloud != nil {
		if c.cloud.serviceKey {
			return authKindServiceKey
		}
		return c.cloud.auth.authKind()
	}
	if strings.HasPrefix(strings.TrimSpace(os.Getenv(cloudAPIKeyEnv)), serviceKeyPrefix) {
		return authKindServiceKey
	}
	auth, err := loadCloudAuth()
	if err != nil {
		return "none"
	}
	return auth.authKind()
}

// telemetryIdentity picks the distinct id and organization of an event: the
// WorkOS user id the app identifies the person by, a hashed service key id,
// or "" for the install id.
func (c *commandContext) telemetryIdentity() (distinctID, orgID, orgKind string) {
	conn := c.cloud
	if conn == nil {
		if os.Getenv(cloudAPIKeyEnv) != "" {
			return "", "", "unknown"
		}
		auth, err := loadCloudAuth()
		if err != nil {
			return "", "", "unknown"
		}
		return auth.UserID, auth.ActiveOrgID, or(auth.ActiveOrgKind, "unknown")
	}
	orgID, orgKind = conn.orgID, or(conn.orgKind, "unknown")
	switch {
	case conn.serviceKey && conn.keyID != "":
		sum := sha256.Sum256([]byte(conn.keyID))
		distinctID = "svckey_" + hex.EncodeToString(sum[:])[:16]
	case !conn.serviceKey:
		distinctID = conn.auth.UserID
	}
	return distinctID, orgID, orgKind
}

func baseTelemetryProps() map[string]any {
	return map[string]any{
		"client_context": currentClientContext(),
		"client_version": Version,
		"os":             runtime.GOOS,
		"arch":           runtime.GOARCH,
	}
}

// emitCLICloudEvent sends one event, best effort and bounded in time.
func (c *commandContext) emitCLICloudEvent(ctx context.Context, name string, props map[string]any) {
	if ctx == nil {
		ctx = context.Background()
	}
	distinctID, orgID, _ := c.telemetryIdentity()
	if !telemetrymeta.ValidCLIDistinctID(distinctID) {
		distinctID = ""
	}
	if !telemetrymeta.ValidCLIOrgID(orgID) {
		orgID = ""
	}
	ev := cliCloudEvent{Event: name, DistinctID: distinctID, OrgID: orgID, Properties: telemetrymeta.SanitizeCLICloudEvent(name, props)}
	send, cancel := context.WithTimeout(context.WithoutCancel(ctx), probeTimeout)
	defer cancel()
	err := (&commandContext{deps: c.deps}).doJSONPath(send, http.MethodPost, cliCloudTelemetryPath, ev, nil)
	if err == nil {
		return
	}
	var apiErr apiResponseError
	if !errors.Is(err, errDaemonUnavailable) && !(errors.As(err, &apiErr) && apiErr.StatusCode == http.StatusNotFound) {
		// The daemon answered: it decided (an opt-out, a cap, a refusal).
		return
	}
	sendCLICloudEventDirect(send, ev)
}

// cliTelemetryOptedOut applies the same rules the daemon and `ao serve` use.
func cliTelemetryOptedOut(dataDir string) bool {
	if doNotTrack(os.Getenv("DO_NOT_TRACK")) {
		return true
	}
	if remote := strings.ToLower(strings.TrimSpace(os.Getenv("AO_TELEMETRY_REMOTE"))); remote == "off" || remote == "false" || remote == "0" {
		return true
	}
	return telemetryOptedOut(dataDir)
}

// sendCLICloudEventDirect captures the event in PostHog without a daemon.
func sendCLICloudEventDirect(ctx context.Context, ev cliCloudEvent) {
	if !cliTelemetryDirectAllowed() {
		return
	}
	cfg, err := config.Load()
	if err != nil || cliTelemetryOptedOut(cfg.DataDir) || !reserveDirectTelemetry(cfg.DataDir, ev.Event, time.Now()) {
		return
	}
	distinctID := ev.DistinctID
	if distinctID == "" {
		if err := os.MkdirAll(cfg.DataDir, 0o700); err != nil {
			return
		}
		if distinctID, err = telemetryadapter.LoadOrCreateInstallID(cfg.DataDir); err != nil {
			return
		}
	}
	props := map[string]any{
		"source":                   "cli",
		"client":                   "cli",
		"telemetry_schema_version": 3,
		"app_version":              Version,
		"version_channel":          telemetryadapter.VersionChannel(Version),
		// Only a signed-in person's events build a person profile, the one
		// the app's identify() made.
		"$process_person_profile": strings.HasPrefix(distinctID, "user_"),
	}
	for k, v := range ev.Properties {
		props[k] = v
	}
	if ev.OrgID != "" {
		props["$groups"] = map[string]string{"organization": ev.OrgID}
	}
	key := strings.TrimSpace(os.Getenv("AO_TELEMETRY_POSTHOG_KEY"))
	if key == "" {
		key = servePostHogKey
	}
	host := strings.TrimRight(cliTelemetryPostHogHost, "/")
	if raw := strings.TrimSpace(os.Getenv("AO_TELEMETRY_POSTHOG_HOST")); raw != "" {
		host = strings.TrimRight(raw, "/")
	}
	body, err := json.Marshal(map[string]any{
		"api_key":     key,
		"event":       ev.Event,
		"distinct_id": distinctID,
		"uuid":        uuid.NewString(),
		"properties":  props,
		"timestamp":   time.Now().UTC().Format(time.RFC3339Nano),
	})
	if err != nil {
		return
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, host+"/capture/", bytes.NewReader(body))
	if err != nil {
		return
	}
	req.Header.Set("Content-Type", "application/json")
	res, err := newCloudHTTPClient(probeTimeout).Do(req)
	if err == nil {
		_ = res.Body.Close()
	}
}

// reserveDirectTelemetry counts direct sends per event name and UTC day in
// <DataDir>/cli-cloud-telemetry.json, refusing past the daily cap.
func reserveDirectTelemetry(dataDir, name string, now time.Time) bool {
	cliTelemetryCapMu.Lock()
	defer cliTelemetryCapMu.Unlock()
	path := filepath.Join(dataDir, "cli-cloud-telemetry.json")
	var state struct {
		Day    string         `json:"day"`
		Counts map[string]int `json:"counts"`
	}
	if data, err := os.ReadFile(path); err == nil { // #nosec G304 -- fixed file under the AO data dir.
		_ = json.Unmarshal(data, &state)
	}
	day := now.UTC().Format("2006-01-02")
	if state.Day != day || state.Counts == nil {
		state.Day, state.Counts = day, map[string]int{}
	}
	if state.Counts[name] >= cliCloudDirectDailyCap {
		return false
	}
	state.Counts[name]++
	data, err := json.Marshal(state)
	if err != nil {
		return false
	}
	if err := os.MkdirAll(dataDir, 0o700); err != nil {
		return false
	}
	return writeFileAtomic(path, data) == nil
}

// telemetryOutcome maps a command's error to the event's outcome and code.
func telemetryOutcome(err error) (outcome, code string) {
	if err == nil {
		return "ok", ""
	}
	var ue usageError
	if errors.As(err, &ue) {
		return "usage_error", ""
	}
	var ce *cloudapi.Error
	if errors.As(err, &ce) {
		code = ce.Code
		if code == "" {
			code = "http_" + strconv.Itoa(ce.Status)
		}
	}
	switch ExitCode(err) {
	case exitNeedsInput:
		return "needs_user", code
	case exitTimedOut:
		return "ok", code
	}
	return "failed", code
}

// instrumentCloudCommands wraps every runnable command under cmd so each run
// sends one ao.cli.cloud_command event.
func (c *commandContext) instrumentCloudCommands(cmd *cobra.Command) {
	for _, child := range cmd.Commands() {
		c.instrumentCloudCommands(child)
	}
	if cmd.RunE == nil {
		return
	}
	run := cmd.RunE
	cmd.RunE = func(cmd *cobra.Command, args []string) error {
		started := c.now()
		err := run(cmd, args)
		c.emitCloudCommand(cmd.Context(), cloudCommandName(cmd), started, err)
		if err != nil {
			return cloudReportedError{err}
		}
		return nil
	}
}

// cloudReportedError marks a command error already sent as telemetry, so the
// entrypoint's usage-error report does not send it twice.
type cloudReportedError struct{ err error }

func (e cloudReportedError) Error() string { return e.err.Error() }
func (e cloudReportedError) Unwrap() error { return e.err }

// cloudCommandName is the command's path without "ao", e.g. "cloud session
// create": the command tokens only, never arguments.
func cloudCommandName(cmd *cobra.Command) string {
	return strings.TrimPrefix(telemetrymeta.NormalizeCommandPath(cmd.CommandPath()), "ao ")
}

func (c *commandContext) emitCloudCommand(ctx context.Context, name string, started time.Time, err error) {
	outcome, code := telemetryOutcome(err)
	_, _, orgKind := c.telemetryIdentity()
	props := baseTelemetryProps()
	props["command"] = name
	props["outcome"] = outcome
	props["error_code"] = code
	props["duration_ms"] = c.now().Sub(started).Milliseconds()
	props["auth_kind"] = c.telemetryAuthKind()
	props["org_kind"] = orgKind
	c.emitCLICloudEvent(ctx, telemetrymeta.CLICloudCommandEvent, props)
}

func (c *commandContext) emitCloudSessionCreated(ctx context.Context, kind, harness, iface, entry string) {
	props := baseTelemetryProps()
	props["kind"] = kind
	props["harness"] = harness
	props["interface"] = or(iface, "unknown")
	props["entry"] = entry
	props["auth_kind"] = c.telemetryAuthKind()
	c.emitCLICloudEvent(ctx, telemetrymeta.CLICloudSessionCreatedEvent, props)
}

func (c *commandContext) emitCloudLogin(ctx context.Context, method string, err error) {
	outcome, code := telemetryOutcome(err)
	props := baseTelemetryProps()
	props["method"] = method
	props["outcome"] = outcome
	props["error_code"] = code
	props["auth_kind"] = c.telemetryAuthKind()
	c.emitCLICloudEvent(ctx, telemetrymeta.CLILoginEvent, props)
}
