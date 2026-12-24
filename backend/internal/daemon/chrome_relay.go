package daemon

import (
	"context"
	"log/slog"

	"github.com/aoagents/agent-orchestrator/backend/internal/chromerelay"
	"github.com/aoagents/agent-orchestrator/backend/internal/config"
	"github.com/aoagents/agent-orchestrator/backend/internal/mobilebridge"
	"github.com/aoagents/agent-orchestrator/backend/internal/observe/sentryobs"
	browsersvc "github.com/aoagents/agent-orchestrator/backend/internal/service/browser"
)

// startChromeRelay opens this machine's outbound Chrome relay to AO Cloud
// when the user turned it on (AO_CLOUD_CHROME_RELAY). It needs Chrome mode:
// relayed commands run in the user's Chrome exactly as a local session's do.
func startChromeRelay(ctx context.Context, cfg config.Config, chrome *chromeMode, browser *browsersvc.Service, hostID, statePath string, log *slog.Logger) {
	if !cfg.CloudChromeRelay {
		return
	}
	if chrome == nil {
		log.Warn("chrome relay: on, but Chrome mode is unavailable on this machine; relay not started")
		return
	}
	if cfg.CloudControlPlaneURL == "" {
		log.Warn("chrome relay: on, but no Orchestrator Cloud is configured; relay not started")
		return
	}
	dialer := chromerelay.HostDialer{ControlPlaneURL: cfg.CloudControlPlaneURL, HostID: hostID, StatePath: statePath}
	client := &chromerelay.Client{
		Dial:   dialer.Dial,
		Exec:   browser,
		Chrome: chrome.broker.Status,
		Link: func() (string, error) {
			state, err := mobilebridge.Load(statePath)
			return state.AccountTokenHash, err
		},
		Log: log.With("component", "chrome-relay"),
	}
	go func() {
		defer sentryobs.RecoverBackground()
		client.Run(ctx)
	}()
}
