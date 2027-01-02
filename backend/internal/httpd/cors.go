package httpd

import (
	"net"
	"net/http"
	"net/url"
	"strings"

	"github.com/go-chi/chi/v5/middleware"

	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/envelope"
	previewutil "github.com/aoagents/agent-orchestrator/backend/internal/preview"
)

// corsMiddleware grants cross-origin read access to the allowlisted browser
// origins only. The daemon is a no-auth loopback service, so CORS is the one
// boundary between it and hostile browser content running on the same
// machine: the allowlist must never contain "*" or the opaque "null" origin
// (every file:// page and sandboxed iframe on any website presents "null").
// The packaged Electron renderer is served from app://renderer specifically
// so it has a distinct, unforgeable origin this allowlist can name.
//
// Native requests without Origin or browser fetch metadata pass through.
// Requests bearing an Origin outside the allowlist are
// rejected with 403 before any handler runs: merely omitting CORS headers
// would hide the response but NOT the side effect — a hostile page can issue
// "simple" cross-origin POSTs (no-cors mode, text/plain body) that handlers
// would otherwise execute. Same philosophy as localControlRequest on
// /shutdown, applied to the whole surface.
func corsMiddleware(allowedOrigins []string) func(http.Handler) http.Handler {
	allowed := exactAllowedOrigins(allowedOrigins)

	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			origin := r.Header.Get("Origin")
			// Native clients have no browser metadata. A browser cannot turn
			// an omitted Origin into a native-client grant (e.g. same-origin
			// GET, no-cors subresource, or a DNS-rebinding navigation).
			w.Header().Add("Vary", "Origin")
			w.Header().Add("Vary", "Sec-Fetch-Site")
			if !browserRequestAllowed(r, allowed) {
				writeOriginForbidden(w, r)
				return
			}
			if origin == "" {
				next.ServeHTTP(w, r)
				return
			}

			h := w.Header()
			h.Set("Access-Control-Allow-Origin", origin)

			if r.Method == http.MethodOptions && r.Header.Get("Access-Control-Request-Method") != "" {
				h.Set("Access-Control-Allow-Methods", "GET, HEAD, POST, PATCH, PUT, DELETE, OPTIONS")
				if reqHeaders := r.Header.Get("Access-Control-Request-Headers"); reqHeaders != "" {
					h.Set("Access-Control-Allow-Headers", reqHeaders)
				}
				h.Set("Access-Control-Max-Age", "600")
				// Chromium's Private Network Access preflight for requests
				// reaching loopback from a less-private address space.
				if r.Header.Get("Access-Control-Request-Private-Network") == "true" {
					h.Set("Access-Control-Allow-Private-Network", "true")
				}
				w.WriteHeader(http.StatusNoContent)
				return
			}

			next.ServeHTTP(w, r)
		})
	}
}

// rendererOriginMiddleware gives credential-management and desktop-control
// routes a stricter browser boundary, including on authenticated LAN requests.
// Previews may never manage these credentials or drive the desktop through Cua
// Driver; paired mobile clients may manage only the subscription accounts.
// Native clients do not send Origin and remain unauthenticated; browser
// clients must present one of the exact configured renderer origins.
func rendererOriginMiddleware(allowedOrigins []string) func(http.Handler) http.Handler {
	allowed := exactAllowedOrigins(allowedOrigins)
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			origin := r.Header.Get("Origin")
			if area := rendererOnlyArea(r.URL.Path); origin != "" && area != "" {
				w.Header().Add("Vary", "Origin")
				if _, ok := allowed[origin]; !ok && !mobileAgentAccountsRequest(r, area) && !mobileDictationRequest(r, area) {
					envelope.WriteAPIError(w, r, http.StatusForbidden, "forbidden", "ORIGIN_FORBIDDEN",
						"Origin is not allowed to access "+area, nil)
					return
				}
			}
			next.ServeHTTP(w, r)
		})
	}
}

const agentAccountsArea = "agent accounts"
const dictationArea = "dictation"

func mobileAgentAccountsRequest(r *http.Request, area string) bool {
	return area == agentAccountsArea && r.Header.Get("Origin") == "http://localhost" && authenticatedLANBearer(r)
}

func mobileDictationRequest(r *http.Request, area string) bool {
	return area == dictationArea && r.Header.Get("Origin") == "http://localhost" && authenticatedLANBearer(r)
}

func exactAllowedOrigins(origins []string) map[string]struct{} {
	allowed := make(map[string]struct{}, len(origins))
	for _, origin := range origins {
		origin = strings.TrimSpace(origin)
		u, err := url.Parse(origin)
		if err != nil || (u.Scheme != "http" && u.Scheme != "https" && u.Scheme != "app") || u.Host == "" ||
			u.User != nil || u.Path != "" || u.RawQuery != "" || u.Fragment != "" || strings.ContainsAny(origin, " ,\t\r\n") {
			continue
		}
		allowed[origin] = struct{}{}
	}
	return allowed
}

// rendererOnlyArea names the area a path belongs to when only the configured
// renderer origins may reach it from a browser, or "" for ordinary routes.
func rendererOnlyArea(path string) string {
	if path == "/api/v1/dictation" || strings.HasPrefix(path, "/api/v1/dictation/") {
		return dictationArea
	}
	// Generic harness login operations can write native credentials.
	if rest, ok := strings.CutPrefix(path, "/api/v1/agents/"); ok {
		parts := strings.Split(rest, "/")
		if len(parts) >= 3 && parts[0] != "" && parts[1] == "auth" && parts[2] == "operations" {
			return "agent credential management"
		}
	}
	// Moving a session reads its whole conversation, pushes its branch, places
	// a conversation from AO Cloud and archives the session: the desktop app's
	// move dialogs only. A paired phone has no move feature.
	if isSessionMoveRoute(path) {
		return "session moves"
	}
	for _, area := range []struct {
		name     string
		prefixes []string
	}{
		{"Codex account management", []string{
			"/api/v1/agents/codex/accounts",
			"/api/v1/agents/codex/account-switches",
		}},
		{agentAccountsArea, []string{"/api/v1/agents/accounts"}},
		{"agent credential management", []string{
			"/api/v1/agents/codex/auth/operations",
			"/api/v1/agents/claude-code/auth/operations",
			"/api/v1/agents/provider-keys",
		}},
		// Cua Driver operates native apps with the user's OS permissions, and
		// the settings toggle decides whether agents are told to use it. The
		// remote routes drive it for the user's other computers.
		{"computer use", []string{
			"/api/v1/computer-use",
			"/api/v1/settings/computer-use",
			"/api/v1/remote-computer-use",
		}},
		// A received skill holds instructions and scripts that sessions here run.
		{"received skills", []string{"/api/v1/received-skills"}},
		// Claude in Chrome lets Claude Code act in the user's signed-in Chrome.
		{"Claude in Chrome", []string{"/api/v1/settings/claude-in-chrome"}},
		// Installing a Codex plugin or adding a marketplace puts code from the
		// internet into the user's Codex: the desktop app's Plugins tab only.
		{"Codex plugin management", []string{
			"/api/v1/agents/codex/plugins",
			"/api/v1/agents/codex/marketplaces",
		}},
	} {
		for _, prefix := range area.prefixes {
			if path == prefix || strings.HasPrefix(path, prefix+"/") {
				return area.name
			}
		}
	}
	return ""
}

// isSessionMoveRoute matches the move routes that read or change a session:
// /api/v1/sessions/move/{clone,progress,import,cancel} and /api/v1/sessions/{id}/move/{transcript,export,complete,abandon,cancel}.
func isSessionMoveRoute(path string) bool {
	rest, ok := strings.CutPrefix(path, "/api/v1/sessions/")
	if !ok {
		return false
	}
	if rest == "move/clone" || rest == "move/progress" || rest == "move/import" || rest == "move/cancel" {
		return true
	}
	parts := strings.Split(rest, "/")
	return len(parts) == 3 && parts[0] != "" && parts[0] != "move" && parts[1] == "move" &&
		(parts[2] == "transcript" || parts[2] == "export" || parts[2] == "complete" || parts[2] == "abandon" || parts[2] == "cancel")
}

// browserRequestAllowed guards browser access to REST routes. Local HTTP
// origins are not principals: previews and unrelated local servers can serve
// hostile content. Only exact renderer origins grant access to the daemon.
func browserRequestAllowed(r *http.Request, allowed map[string]struct{}) bool {
	origins := r.Header.Values("Origin")
	if len(origins) > 1 || (len(origins) == 1 && origins[0] == "") {
		return false
	}
	origin := r.Header.Get("Origin")
	if previewCookie, _ := r.Context().Value(lanPreviewCookieContextKey{}).(bool); previewCookie && isPreviewFileRequest(r) {
		return true
	}
	if origin == "" {
		return r.Header.Get("Sec-Fetch-Site") == "" || isPreviewHost(r.Host) || isPreviewFileRequest(r) || isRenderDocumentRequest(r) || isMediaFileRequest(r) || isConnectorSignInReturn(r) || authenticatedLANBearer(r)
	}
	if _, ok := allowed[origin]; ok {
		return true
	}
	// React Native pins this Origin. It is not trusted on the primary
	// listener, even if someone supplies an Authorization header there.
	if origin == "http://localhost" && authenticatedLANBearer(r) {
		return true
	}
	// A preview may use its own files, never the API or another preview.
	u, err := url.Parse(origin)
	return err == nil && (u.Scheme == "http" || u.Scheme == "https") && u.User == nil &&
		u.Path == "" && u.RawQuery == "" && u.Fragment == "" &&
		isPreviewHost(r.Host) && strings.EqualFold(u.Host, r.Host)
}

func writeOriginForbidden(w http.ResponseWriter, r *http.Request) {
	envelope.WriteAPIError(w, r, http.StatusForbidden, "forbidden", "ORIGIN_FORBIDDEN",
		"Origin is not allowed to access this daemon", nil)
}

func isPreviewHost(host string) bool {
	if _, ok := previewutil.SessionIDFromHost(host); ok {
		return true
	}
	if _, ok := previewutil.SessionIDFromArtifactHost(host); ok {
		return true
	}
	_, ok := previewutil.SessionIDFromInlineArtifactHost(host)
	return ok
}

// Only document bytes, not session/control endpoints, may load without Origin
// as browser navigations or sandbox subresources on the legacy preview paths.
func isPreviewFileRequest(r *http.Request) bool {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		return false
	}
	rest, ok := strings.CutPrefix(r.URL.Path, "/api/v1/sessions/")
	if !ok {
		return false
	}
	parts := strings.SplitN(rest, "/", 4)
	return len(parts) == 4 && parts[0] != "" && parts[1] == "preview" && (parts[2] == "files" || parts[2] == "artifacts")
}

func isConnectorSignInReturn(r *http.Request) bool {
	return r.Method == http.MethodGet && r.URL.Path == "/oauth/mcp/callback"
}

// Render documents are always served with an opaque-origin CSP sandbox. Allow
// iframe and render-check navigations, never render publication or artifact APIs.
func isRenderDocumentRequest(r *http.Request) bool {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		return false
	}
	rest, ok := strings.CutPrefix(r.URL.Path, "/api/v1/sessions/")
	parts := strings.Split(rest, "/")
	return ok && len(parts) == 3 && parts[0] != "" && parts[1] == "renders" && parts[2] != "" && parts[2] != "check"
}

// Media files are served with a strict sandbox CSP and nosniff. Allow direct
// GET/HEAD loads on loopback hosts (for example, opening a photo or video in a
// tab), never on attacker-controlled DNS-rebinding Host headers, and never for
// media publication or artifact APIs.
func isMediaFileRequest(r *http.Request) bool {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		return false
	}
	if !isLoopbackRequestHost(r.Host) {
		return false
	}
	rest, ok := strings.CutPrefix(r.URL.Path, "/api/v1/sessions/")
	parts := strings.Split(rest, "/")
	return ok && len(parts) == 3 && parts[0] != "" && parts[1] == "media" && parts[2] != ""
}

func isLoopbackRequestHost(rawHost string) bool {
	if rawHost == "" || strings.ContainsAny(rawHost, " \t\r\n/\\?#@") {
		return false
	}
	host := rawHost
	bracketed := false
	if h, port, err := net.SplitHostPort(rawHost); err == nil {
		if !isNumericPort(port) {
			return false
		}
		host = h
		bracketed = strings.HasPrefix(rawHost, "[")
	} else if strings.HasPrefix(rawHost, "[") || strings.HasSuffix(rawHost, "]") {
		if !strings.HasPrefix(rawHost, "[") || !strings.HasSuffix(rawHost, "]") {
			return false
		}
		host = rawHost[1 : len(rawHost)-1]
		bracketed = true
	}
	if ip := net.ParseIP(host); ip != nil {
		return ip.IsLoopback()
	}
	if bracketed {
		return false
	}
	host = strings.TrimSuffix(strings.ToLower(host), ".")
	if host == "localhost" {
		return true
	}
	if !strings.HasSuffix(host, ".localhost") || len(host) > 253 {
		return false
	}
	return validDNSLabels(host)
}

func isNumericPort(port string) bool {
	if port == "" || len(port) > 5 {
		return false
	}
	for i := 0; i < len(port); i++ {
		if port[i] < '0' || port[i] > '9' {
			return false
		}
	}
	return true
}

func validDNSLabels(host string) bool {
	for _, label := range strings.Split(host, ".") {
		if label == "" || len(label) > 63 || label[0] == '-' || label[len(label)-1] == '-' {
			return false
		}
		for i := 0; i < len(label); i++ {
			c := label[i]
			if (c < 'a' || c > 'z') && (c < '0' || c > '9') && c != '-' {
				return false
			}
		}
	}
	return true
}

// loopbackHostGuard stops DNS rebinding: a rebound page's Host still names its own domain.
func loopbackHostGuard(next http.Handler) http.Handler {
	forbidden := middleware.RequestID(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		envelope.WriteAPIError(w, r, http.StatusForbidden, "forbidden", "HOST_FORBIDDEN",
			"This daemon answers only on 127.0.0.1, [::1] and localhost names", nil)
	}))
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !isLoopbackRequestHost(r.Host) {
			forbidden.ServeHTTP(w, r)
			return
		}
		next.ServeHTTP(w, r)
	})
}
