package mcpauth

import (
	"net"
	"net/http"
	"net/url"
	"strings"
)

// MCPPath is the protected resource's path.
const MCPPath = "/api/v1/mcp"

// LoopbackHost reports whether the request addressed the daemon by a loopback
// name. A DNS-rebinding page reaches the daemon under a foreign Host, so every
// route in this package refuses anything else.
func LoopbackHost(r *http.Request) bool {
	return isLoopbackName(hostOnly(r.Host))
}

func hostOnly(hostport string) string {
	if h, _, err := net.SplitHostPort(hostport); err == nil {
		return h
	}
	return strings.Trim(hostport, "[]")
}

func isLoopbackName(host string) bool {
	if strings.EqualFold(host, "localhost") {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

// issuer is the authorization server's URL as this request reached it. The
// daemon serves plain HTTP on loopback.
func issuer(r *http.Request) string {
	return "http://" + r.Host
}

// ResourceURL is the canonical URL of the MCP endpoint as this request
// reached it.
func ResourceURL(r *http.Request) string {
	return issuer(r) + MCPPath
}

// ResourceMetadataURL is where a client reads this resource's metadata.
func ResourceMetadataURL(r *http.Request) string {
	return issuer(r) + "/.well-known/oauth-protected-resource" + MCPPath
}

// sameResource reports whether two resource URLs name this daemon's MCP
// endpoint. Loopback names are interchangeable, but the port and path must
// match.
func sameResource(a, b string) bool {
	ua, errA := url.Parse(a)
	ub, errB := url.Parse(b)
	if errA != nil || errB != nil {
		return false
	}
	return ua.Scheme == ub.Scheme && isLoopbackName(ua.Hostname()) && isLoopbackName(ub.Hostname()) &&
		ua.Port() == ub.Port() && strings.TrimSuffix(ua.Path, "/") == strings.TrimSuffix(ub.Path, "/")
}

// validRedirectURI accepts only loopback http(s) URLs without fragments or
// credentials (RFC 8252 section 7.3): a local MCP client listens on loopback
// for the code.
func validRedirectURI(raw string) bool {
	u, err := url.Parse(raw)
	if err != nil || u.Fragment != "" || u.User != nil || u.Opaque != "" {
		return false
	}
	if u.Scheme != "http" && u.Scheme != "https" {
		return false
	}
	return isLoopbackName(u.Hostname())
}

// redirectMatches compares a requested redirect URI with a registered one.
// Loopback redirects may use any port (RFC 8252 section 7.3); everything else
// must match exactly.
func redirectMatches(registered, requested string) bool {
	if registered == requested {
		return true
	}
	ur, errR := url.Parse(registered)
	uq, errQ := url.Parse(requested)
	if errR != nil || errQ != nil {
		return false
	}
	return ur.Scheme == uq.Scheme && ur.Hostname() == uq.Hostname() && isLoopbackName(uq.Hostname()) &&
		ur.EscapedPath() == uq.EscapedPath() && ur.RawQuery == uq.RawQuery && uq.Fragment == ""
}
