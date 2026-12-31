package agentauth

import (
	"context"
	"net/netip"
	"net/url"
)

type remoteBrowserKey struct{}

// unshownBrowserLinks lists harnesses whose sign-in links safeLoginURL refuses,
// so capturing one would only hide it.
var unshownBrowserLinks = []string{"cursor", "grok", "kiro"}

// WithRemoteBrowser marks a sign-in started from another computer. Its login
// page must open there, so the CLI's own browser launch is captured into
// LoginSnapshot.CallbackURL instead of opening a browser on this computer.
func WithRemoteBrowser(ctx context.Context) context.Context {
	return context.WithValue(ctx, remoteBrowserKey{}, true)
}

func hasRemoteBrowser(ctx context.Context) bool {
	remote, _ := ctx.Value(remoteBrowserKey{}).(bool)
	return remote
}

// returnsToThisComputer reports a sign-in link that sends its result to a
// server the CLI runs on this computer's localhost.
func returnsToThisComputer(raw string) bool {
	link, err := url.Parse(raw)
	if err != nil {
		return false
	}
	for _, values := range link.Query() {
		for _, value := range values {
			target, err := url.Parse(value)
			if err != nil || target.Scheme != "http" && target.Scheme != "https" {
				continue
			}
			if target.Hostname() == "localhost" {
				return true
			}
			if addr, err := netip.ParseAddr(target.Hostname()); err == nil && addr.IsLoopback() {
				return true
			}
		}
	}
	return false
}

// publishLink shows an allowed sign-in link to the panel. Claude Code's
// localhost link is never offered as the paste-code one: it shows no code. The
// caller holds s.mu.
func (op *loginOperation) publishLink(link string) {
	if op.snapshot.Status != "running" || op.codeSubmitted || !safeLoginURL(op.snapshot.AgentID, link) {
		return
	}
	local := returnsToThisComputer(link)
	if local {
		op.snapshot.CallbackURL = link
	}
	if op.snapshot.AgentID == "claude-code" {
		if local {
			return
		}
		op.snapshot.AcceptsCode = true
	}
	op.snapshot.LoginURL = link
	op.snapshot.PanelOpensLink = op.snapshot.AgentID == "auggie"
}
