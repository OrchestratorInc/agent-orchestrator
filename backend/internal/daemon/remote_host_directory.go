package daemon

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/controllers"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/mobilebridge"
)

// A quick-tunnel address changes on connector restart. The host publishes its
// current address outward; clients still reach the daemon directly, never
// through AO Cloud. A failed publish is retried on the next tick.
func runRemoteHostAddressPublisher(ctx context.Context, bridge *controllers.BridgeService, slack slackOffer, log *slog.Logger) {
	client := newHostClient()
	lastSent, nextAt, refusedWait := "", time.Time{}, refusedRetry
	noteSlack := func(offered bool) {
		if err := slack.note(offered); err != nil {
			log.Warn("remember whether AO Cloud offers Slack", "err", err)
		}
	}
	publish := func() {
		if state, err := mobilebridge.Load(bridge.ConfigPath); err == nil && state.AccountTokenHash == "" {
			noteSlack(false)
		}
		address, hash := accountListingAddress(bridge)
		key := address + "\x00" + hash
		// Sent again now and then: the desktop also writes the listing, so the
		// last address sent is not always the one listed.
		if address == "" || hash == "" || (key == lastSent && time.Now().Before(nextAt)) {
			return
		}
		slackOffered, err := publishRemoteHostAddress(ctx, client, slack.controlPlaneURL, bridge.HostID, address, hash, bridge.ConfigPath)
		if err == nil || errors.Is(err, errAddressRefused) {
			bridge.NoteAccountListing(hash, err == nil)
		}
		if err == nil {
			noteSlack(slackOffered)
		}
		switch {
		case errors.Is(err, errAddressRefused):
			// No account lists this link yet: a device that just took the
			// machine has not listed it, or never could. Asked again soon,
			// then less often, without a warning every tick.
			if key != lastSent {
				refusedWait = refusedRetry
			} else if refusedWait > refusedRetry {
				// Twice in a row: the computer is most likely unlinked.
				noteSlack(false)
			}
			lastSent, nextAt = key, time.Now().Add(refusedWait)
			refusedWait = min(2*refusedWait, maxRefusedRetry)
		case err != nil:
			log.Warn("remote host address publish failed", "err", err)
		default:
			lastSent, nextAt, refusedWait = key, time.Now().Add(republishEvery), refusedRetry
		}
	}
	publish()
	timer := time.NewTimer(30*time.Second + 13*time.Second)
	defer timer.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-timer.C:
			timer.Reset(30 * time.Second)
			publish()
		case <-bridge.ListingNudges():
			// A device just linked the machine: ask again now, even at an
			// unchanged address still in its refusal backoff.
			lastSent = ""
			publish()
		}
	}
}

func newHostClient() *http.Client {
	return &http.Client{Timeout: 8 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
}

// republishEvery spaces publishes of an unchanged address. One AO Cloud
// refused is tried again after refusedRetry, doubling to maxRefusedRetry.
const (
	republishEvery  = 10 * time.Minute
	refusedRetry    = time.Minute
	maxRefusedRetry = 30 * time.Minute
)

// errAddressRefused is AO Cloud refusing the digest: no account lists it.
var errAddressRefused = errors.New("no account lists this machine under its link")

func accountListingAddress(bridge *controllers.BridgeService) (string, string) {
	state, err := mobilebridge.Load(bridge.ConfigPath)
	if err != nil || !state.Enabled || state.AccountTokenHash == "" || !bridge.LAN.Running() {
		return "", ""
	}
	kind := mobilebridge.KindTunnel
	if state.UseTailscale {
		kind = mobilebridge.KindTailscale
	}
	for _, endpoint := range bridge.AdvertisedEndpoints() {
		if endpoint.Kind == kind && endpoint.Secure {
			if kind == mobilebridge.KindTailscale && endpoint.Port == 443 {
				return "https://" + endpoint.Host, state.AccountTokenHash
			}
			return "https://" + net.JoinHostPort(endpoint.Host, fmt.Sprint(endpoint.Port)), state.AccountTokenHash
		}
	}
	return "", ""
}

// publishRemoteHostAddress reports whether AO Cloud, taking the address, offers Slack bots.
func publishRemoteHostAddress(ctx context.Context, client *http.Client, controlPlaneURL, hostID, address, hash, statePath string) (slackOffered bool, err error) {
	target, err := mobilebridge.ControlPlaneTarget(controlPlaneURL, "/api/cloud/v1/remote-hosts/"+url.PathEscape(hostID)+"/address")
	if err != nil {
		return false, err
	}
	body, _ := json.Marshal(map[string]string{"url": address})
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, target, bytes.NewReader(body))
	if err != nil {
		return false, err
	}
	response, err := mobilebridge.DoHostRequest(client, req, body, hash, statePath)
	if err != nil {
		return false, err
	}
	defer func() { _ = response.Body.Close() }()
	switch {
	case response.StatusCode == http.StatusNoContent:
	case mobilebridge.IsHostDigestRefusal(response):
		return false, errAddressRefused
	default:
		return false, errors.Errorf("control plane returned %d", response.StatusCode)
	}
	return response.Header.Get("X-AO-Slack") == "1", nil
}

// botKeyActive asks AO Cloud whether a bot's key still works on this machine.
// Only a clear no stops its events; an AO Cloud that cannot answer does not.
func botKeyActive(ctx context.Context, client *http.Client, controlPlaneURL, hostID, keyID, statePath string) bool {
	state, err := mobilebridge.Load(statePath)
	if err != nil {
		return true
	}
	if state.AccountTokenHash == "" {
		return false
	}
	target, err := mobilebridge.ControlPlaneTarget(controlPlaneURL, "/api/cloud/v1/remote-hosts/"+url.PathEscape(hostID)+"/bots/"+url.PathEscape(keyID))
	if err != nil {
		return true
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, target, bytes.NewReader(nil))
	if err != nil {
		return true
	}
	response, err := mobilebridge.DoHostRequest(client, req, nil, state.AccountTokenHash, statePath)
	if err != nil {
		return true
	}
	defer func() { _ = response.Body.Close() }()
	if response.StatusCode != http.StatusOK {
		return !mobilebridge.IsHostDigestRefusal(response)
	}
	answer := struct {
		Active bool `json:"active"`
	}{Active: true}
	_ = json.NewDecoder(io.LimitReader(response.Body, 64<<10)).Decode(&answer)
	return answer.Active
}
