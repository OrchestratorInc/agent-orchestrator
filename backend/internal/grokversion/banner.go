// Package grokversion reads version banners shared by the installer and chat driver.
package grokversion

import "regexp"

var versionToken = regexp.MustCompile(`(?m)^grok v?([12]\.\d+\.\d+(?:-[\w.-]+)?)(?:\s|$)`)

// FromBanner reads the installed CLI version before any embedded public release.
func FromBanner(output string) string {
	if m := versionToken.FindStringSubmatch(output); m != nil {
		return m[1]
	}
	return ""
}
