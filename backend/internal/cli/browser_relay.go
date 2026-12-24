package cli

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/spf13/cobra"
)

// The Chrome relay (a draft) lets an AO Cloud session drive its owner's own
// Chrome: commands go to AO Cloud, which hands them to the owner's machine
// over that machine's relay connection. Inside a cloud session, the worker
// environment names the Cloud API and the session's worker token; the relay
// is used only when AO_CLOUD_CHROME_RELAY is on and the session chose
// `ao browser target chrome`.
const (
	envCloudChromeRelay      = "AO_CLOUD_CHROME_RELAY"
	envCloudWorkerAPIURL     = "AO_CLOUD_WORKER_API_URL"
	envCloudWorkerTokenFile  = "AO_CLOUD_WORKER_TOKEN_FILE" //nolint:gosec // Environment variable name, not a credential.
	chromeRelayTargetFile    = "browser-relay-target"
	chromeRelayTransport     = "cloud-chrome-relay"
	chromeRelayMaxResponse   = 256 << 20
	chromeRelayStatusTimeout = 15 * time.Second
)

type chromeRelay struct {
	apiURL     string
	tokenFile  string
	targetPath string
	sessionID  string
	client     *http.Client
}

type chromeRelayStatusDTO struct {
	Available       bool   `json:"available"`
	HostOnline      bool   `json:"hostOnline"`
	ChromeConnected bool   `json:"chromeConnected"`
	HostID          string `json:"hostId,omitempty"`
	ClientVersion   string `json:"clientVersion,omitempty"`
	ProtocolVersion int    `json:"protocolVersion,omitempty"`
}

type chromeRelayCommandDTO struct {
	Action    string         `json:"action"`
	Args      map[string]any `json:"args,omitempty"`
	TimeoutMs int            `json:"timeoutMs,omitempty"`
}

type chromeRelayResultDTO struct {
	RequestID string         `json:"requestId"`
	OK        bool           `json:"ok"`
	Result    map[string]any `json:"result,omitempty"`
	Error     *apiError      `json:"error,omitempty"`
	Timings   struct {
		TotalMs float64 `json:"totalMs"`
		HostMs  float64 `json:"hostMs"`
	} `json:"timings"`
}

type chromeRelayPingDTO struct {
	RelayMs float64 `json:"relayMs"`
	HostID  string  `json:"hostId,omitempty"`
}

// chromeRelayFromEnv returns the relay when this process is a cloud session
// with the relay on, nil when the relay is off or this is not a cloud
// session, and an error when the environment cannot reach it.
func chromeRelayFromEnv(getenv func(string) string) (*chromeRelay, error) {
	raw := strings.ToLower(strings.TrimSpace(getenv(envCloudChromeRelay)))
	switch raw {
	case "", "off", "false", "0", "no":
		return nil, nil
	case "on", "true", "1", "yes":
	default:
		return nil, fmt.Errorf("%s must be off|on", envCloudChromeRelay)
	}
	apiURL := strings.TrimRight(strings.TrimSpace(getenv(envCloudWorkerAPIURL)), "/")
	tokenFile := strings.TrimSpace(getenv(envCloudWorkerTokenFile))
	if apiURL == "" || tokenFile == "" {
		// Not a cloud session. The same variable turns the relay on in the
		// daemon on the user's machine, and its local sessions inherit it:
		// they keep using their own daemon.
		return nil, nil
	}
	dataDir := strings.TrimSpace(getenv("AO_DATA_DIR"))
	if dataDir == "" {
		return nil, errors.New("AO_DATA_DIR must be set in an Orchestrator Cloud session to use the Chrome relay")
	}
	base, err := url.Parse(apiURL)
	localHTTP := err == nil && base.Scheme == "http" && (base.Hostname() == "localhost" || base.Hostname() == "127.0.0.1")
	if err != nil || (base.Scheme != "https" && !localHTTP) {
		// The worker token must never cross the network in clear.
		return nil, fmt.Errorf("%s must be an https URL", envCloudWorkerAPIURL)
	}
	return &chromeRelay{
		apiURL:     apiURL,
		tokenFile:  tokenFile,
		targetPath: filepath.Join(dataDir, chromeRelayTargetFile),
		sessionID:  strings.TrimSpace(getenv("AO_SESSION_ID")),
		client: &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error {
			// A redirect would carry the worker token elsewhere.
			return http.ErrUseLastResponse
		}},
	}, nil
}

// usesChrome reports whether this session chose the user's Chrome.
func (r *chromeRelay) usesChrome() bool {
	b, err := os.ReadFile(r.targetPath)
	return err == nil && strings.TrimSpace(string(b)) == "chrome"
}

func (r *chromeRelay) setTarget(target string) error {
	if target == "chrome" {
		return os.WriteFile(r.targetPath, []byte("chrome\n"), 0o600)
	}
	if err := os.Remove(r.targetPath); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return nil
}

func (r *chromeRelay) call(ctx context.Context, method, path string, body, out any, timeout time.Duration) error {
	token, err := os.ReadFile(r.tokenFile)
	if err != nil {
		return fmt.Errorf("read the worker token: %w", err)
	}
	var payload io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			return err
		}
		payload = bytes.NewReader(b)
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, method, r.apiURL+path, payload)
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Worker "+strings.TrimSpace(string(token)))
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := r.client.Do(req)
	if err != nil {
		return fmt.Errorf("reach Orchestrator Cloud: %w", err)
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		var e apiError
		_ = json.NewDecoder(io.LimitReader(resp.Body, 64<<10)).Decode(&e)
		if resp.StatusCode == http.StatusNotFound && e.Code == "" {
			e = apiError{Code: "chrome_relay_unavailable", Message: "This Orchestrator Cloud has no Chrome relay"}
		}
		return apiResponseError{StatusCode: resp.StatusCode, ErrorBody: e}
	}
	if out == nil {
		return nil
	}
	return json.NewDecoder(io.LimitReader(resp.Body, chromeRelayMaxResponse)).Decode(out)
}

func (r *chromeRelay) status(ctx context.Context) (chromeRelayStatusDTO, error) {
	var status chromeRelayStatusDTO
	err := r.call(ctx, http.MethodGet, "/worker/chrome-relay", nil, &status, chromeRelayStatusTimeout)
	return status, err
}

// run sends one command to the owner's Chrome. A browser failure comes back
// as the browser's own error code, as it would from the local daemon.
func (r *chromeRelay) run(ctx context.Context, action string, args map[string]any) (browserCommandResponseDTO, chromeRelayResultDTO, error) {
	if action == "profile" {
		// The relay drives the user's own Chrome, signed in as they are.
		return browserCommandResponseDTO{SessionID: r.sessionID, Action: action, Result: map[string]any{
			"profileId": nil, "profileName": "your Chrome", "persistent": true,
		}}, chromeRelayResultDTO{}, nil
	}
	var out chromeRelayResultDTO
	err := r.call(ctx, http.MethodPost, "/worker/chrome-relay/commands",
		chromeRelayCommandDTO{Action: action, Args: args, TimeoutMs: int(browserCommandTimeout.Milliseconds())},
		&out, browserCommandTimeout+15*time.Second)
	if err != nil {
		return browserCommandResponseDTO{}, out, err
	}
	if !out.OK {
		failure := apiError{Code: "BROWSER_RELAY_FAILED", Message: "The command failed in the user's Chrome"}
		if out.Error != nil {
			failure = *out.Error
		}
		failure.RequestID = out.RequestID
		return browserCommandResponseDTO{}, out, apiResponseError{StatusCode: http.StatusBadGateway, ErrorBody: failure}
	}
	if out.Result == nil {
		out.Result = map[string]any{}
	}
	return browserCommandResponseDTO{RequestID: out.RequestID, SessionID: r.sessionID, Action: action, Result: out.Result}, out, nil
}

// target reads or changes this session's browser target. It answers only
// for the Chrome relay; ok is false when the panel path should answer.
func (r *chromeRelay) target(ctx context.Context, args map[string]any) (browserCommandResponseDTO, bool, error) {
	selecting := false
	if requested, has := args["target"]; has {
		target, _ := requested.(string)
		target = strings.ToLower(strings.TrimSpace(target))
		if target != "panel" && target != "chrome" {
			return browserCommandResponseDTO{}, true, usageError{errors.New("target must be panel or chrome")}
		}
		if target == "panel" {
			if err := r.setTarget(target); err != nil {
				return browserCommandResponseDTO{}, true, err
			}
			return browserCommandResponseDTO{}, false, nil
		}
		selecting = true
	}
	if !selecting && !r.usesChrome() {
		return browserCommandResponseDTO{}, false, nil
	}
	status, err := r.status(ctx)
	if err != nil {
		return browserCommandResponseDTO{}, true, err
	}
	if selecting {
		if err := r.setTarget("chrome"); err != nil {
			return browserCommandResponseDTO{}, true, err
		}
	}
	return browserCommandResponseDTO{SessionID: r.sessionID, Action: "target", Result: map[string]any{
		"target":        "chrome",
		"transport":     chromeRelayTransport,
		"connected":     status.Available && status.HostOnline && status.ChromeConnected,
		"client":        "ao-chrome-extension",
		"clientVersion": status.ClientVersion,
		"relay":         status,
	}}, true, nil
}

// relayBrowserAction routes a browser action through the Chrome relay when
// this cloud session uses it. handled is false when the action should take
// the usual path.
func (c *commandContext) relayBrowserAction(ctx context.Context, action string, args map[string]any) (resp browserCommandResponseDTO, handled bool, err error) {
	relay, err := chromeRelayFromEnv(os.Getenv)
	if err != nil {
		return browserCommandResponseDTO{}, true, usageError{err}
	}
	if relay == nil {
		return browserCommandResponseDTO{}, false, nil
	}
	if action == "target" {
		// Back on the panel, its own path answers.
		return relay.target(ctx, args)
	}
	if !relay.usesChrome() {
		return browserCommandResponseDTO{}, false, nil
	}
	resp, _, err = relay.run(ctx, action, args)
	return resp, true, err
}

// relayBrowserStatus reports the relay when this cloud session uses it.
func relayBrowserStatus(ctx context.Context) (browserStatusDTO, bool, error) {
	relay, err := chromeRelayFromEnv(os.Getenv)
	if err != nil {
		return browserStatusDTO{}, true, usageError{err}
	}
	if relay == nil || !relay.usesChrome() {
		return browserStatusDTO{}, false, nil
	}
	status, err := relay.status(ctx)
	if err != nil {
		return browserStatusDTO{}, true, err
	}
	return browserStatusDTO{
		SessionID: relay.sessionID,
		Connected: status.Available && status.HostOnline && status.ChromeConnected,
		Transport: chromeRelayTransport,
		Target:    "chrome",
	}, true, nil
}

// newBrowserRelayCommand groups the Chrome relay's own tools.
func newBrowserRelayCommand(jsonOutput *bool) *cobra.Command {
	cmd := &cobra.Command{
		Use:   "relay",
		Short: "Inspect the Chrome relay a cloud session uses to drive its owner's Chrome (draft)",
		Args:  noArgs,
	}
	cmd.AddCommand(newBrowserRelayLatencyCommand(jsonOutput))
	return cmd
}

type relayLatencyReport struct {
	Count int `json:"count"`
	// Relay is the round trip from this session to the owner's machine and
	// back, without Chrome: AO Cloud's ping to the machine plus this
	// session's own trip to AO Cloud.
	Relay latencySummary `json:"relay"`
	// RelayHop is AO Cloud's own ping to the machine, the part of Relay
	// that crosses to the user's network.
	RelayHop latencySummary `json:"relayHop"`
	// Chrome is a full `get url` command in the user's Chrome, when asked
	// for with --chrome.
	Chrome *latencySummary `json:"chrome,omitempty"`
	// ChromeHost is what the machine spent on those commands itself.
	ChromeHost *latencySummary `json:"chromeHost,omitempty"`
}

type latencySummary struct {
	MinMs float64 `json:"minMs"`
	P50Ms float64 `json:"p50Ms"`
	P95Ms float64 `json:"p95Ms"`
	MaxMs float64 `json:"maxMs"`
}

func summarizeMs(samples []float64) latencySummary {
	sorted := slices.Clone(samples)
	slices.Sort(sorted)
	at := func(q float64) float64 { return sorted[int(q*float64(len(sorted)-1))] }
	return latencySummary{MinMs: sorted[0], P50Ms: at(0.5), P95Ms: at(0.95), MaxMs: sorted[len(sorted)-1]}
}

func (s latencySummary) String() string {
	return fmt.Sprintf("min %.1f ms, p50 %.1f ms, p95 %.1f ms, max %.1f ms", s.MinMs, s.P50Ms, s.P95Ms, s.MaxMs)
}

// newBrowserRelayLatencyCommand measures the relay from inside a cloud
// session, to see what driving the owner's Chrome from the cloud costs.
func newBrowserRelayLatencyCommand(jsonOutput *bool) *cobra.Command {
	var count int
	var chrome bool
	cmd := &cobra.Command{
		Use:   "latency",
		Short: "Measure the round trip from this cloud session to its owner's machine (and Chrome)",
		Long: "Pings the owner's machine through AO Cloud --count times and prints the spread.\n" +
			"With --chrome, also runs `get url` in the owner's Chrome that many times, which\n" +
			"includes the extension and the page: the cost of one real browser command.\n" +
			"The first --chrome command may wait for the owner to allow this session in Chrome.",
		Args: noArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			if count < 1 || count > 500 {
				return usageError{errors.New("--count must be between 1 and 500")}
			}
			relay, err := chromeRelayFromEnv(os.Getenv)
			if err != nil {
				return usageError{err}
			}
			if relay == nil {
				return usageError{fmt.Errorf("the Chrome relay is off in this session (%s is not on)", envCloudChromeRelay)}
			}
			report, err := measureRelayLatency(cmd.Context(), relay, count, chrome)
			if err != nil {
				return err
			}
			if *jsonOutput {
				return writeJSON(cmd.OutOrStdout(), report)
			}
			var b strings.Builder
			fmt.Fprintf(&b, "Chrome relay latency over %d round trips:\n", report.Count)
			fmt.Fprintf(&b, "  session -> your machine -> session: %s\n", report.Relay)
			fmt.Fprintf(&b, "  of which AO Cloud <-> your machine: %s\n", report.RelayHop)
			if report.Chrome != nil {
				fmt.Fprintf(&b, "  `get url` in your Chrome, end to end: %s\n", *report.Chrome)
				fmt.Fprintf(&b, "  of which on your machine: %s\n", *report.ChromeHost)
			}
			_, err = io.WriteString(cmd.OutOrStdout(), b.String())
			return err
		},
	}
	cmd.Flags().IntVar(&count, "count", 20, "round trips to measure (1-500)")
	cmd.Flags().BoolVar(&chrome, "chrome", false, "also time a real `get url` command in your Chrome")
	return cmd
}

func measureRelayLatency(ctx context.Context, relay *chromeRelay, count int, chrome bool) (relayLatencyReport, error) {
	report := relayLatencyReport{Count: count}
	trips := make([]float64, 0, count)
	hops := make([]float64, 0, count)
	for range count {
		started := time.Now()
		var ping chromeRelayPingDTO
		if err := relay.call(ctx, http.MethodPost, "/worker/chrome-relay/ping", nil, &ping, chromeRelayStatusTimeout); err != nil {
			return report, err
		}
		trips = append(trips, msSince(started))
		hops = append(hops, ping.RelayMs)
	}
	report.Relay, report.RelayHop = summarizeMs(trips), summarizeMs(hops)
	if !chrome {
		return report, nil
	}
	ends := make([]float64, 0, count)
	hosts := make([]float64, 0, count)
	for range count {
		started := time.Now()
		_, out, err := relay.run(ctx, "get", map[string]any{"property": "url"})
		if err != nil {
			return report, err
		}
		ends = append(ends, msSince(started))
		hosts = append(hosts, out.Timings.HostMs)
	}
	end, host := summarizeMs(ends), summarizeMs(hosts)
	report.Chrome, report.ChromeHost = &end, &host
	return report, nil
}

func msSince(t time.Time) float64 {
	return float64(time.Since(t).Microseconds()) / 1000
}
