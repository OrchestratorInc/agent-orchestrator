package grok

import (
	"context"
	"regexp"
)

// ResolveBinary resolves the executable path for the plugin.
func (p *Plugin) ResolveBinary(ctx context.Context) (string, error) {
	return p.grokBinary(ctx)
}

var versionToken = regexp.MustCompile(`(?m)^grok v?([12]\.\d+\.\d+(?:-[\w.-]+)?)(?:\s|$)`)

// BannerVersion reads the installed CLI version before any embedded public release.
func BannerVersion(output string) string {
	if m := versionToken.FindStringSubmatch(output); m != nil {
		return m[1]
	}
	return ""
}
