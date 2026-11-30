package mcpauth

import (
	_ "embed"
	"html/template"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

//go:embed approve.html
var approveHTML string

// aoMascot is Orchestrator's brand mark, a copy of frontend/assets/ao-mascot.svg
// (generated from assets/brand/ruto.svg). It is inlined so the page needs no
// image source under its CSP.
//
//go:embed ao-mascot.svg
var aoMascot string

var approveTemplate = template.Must(template.New("approve").Parse(approveHTML))

// pendingAuth is an authorization request waiting on the approval page.
type pendingAuth struct {
	clientID    string
	clientName  string
	redirectURI string
	state       string
	challenge   string
	resource    string
	wantFull    bool
	expires     time.Time
	attempts    int
}

// authCode is an approved request waiting to be exchanged for tokens.
type authCode struct {
	clientID    string
	redirectURI string
	challenge   string
	resource    string
	scope       domain.MCPScope
	expires     time.Time
}

type approvePage struct {
	RequestID string
	App       string
	ReturnTo  string
	WantFull  bool
	Error     string
	Fatal     bool
	Logo      template.HTML
}

// Authorize serves the approval page (GET) and the user's answer (POST).
func (s *Service) Authorize(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodGet:
		s.authorizeGet(w, r)
	case http.MethodPost:
		s.authorizePost(w, r)
	default:
		w.Header().Set("Allow", "GET, POST")
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
	}
}

func (s *Service) authorizeGet(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	client, err := s.store.GetMCPClient(r.Context(), q.Get("client_id"))
	if err != nil {
		s.renderFatal(w, http.StatusBadRequest, "This app is not registered with Orchestrator. Start the sign-in again from the app.")
		return
	}
	redirectURI := q.Get("redirect_uri")
	if !registeredRedirect(client, redirectURI) {
		// Never redirect to a URI the client did not register.
		s.renderFatal(w, http.StatusBadRequest, "The app asked to return to an address it did not register. Start the sign-in again from the app.")
		return
	}
	state := q.Get("state")
	fail := func(code, description string) {
		redirectWithError(w, r, redirectURI, state, code, description)
	}
	if q.Get("response_type") != "code" {
		fail("unsupported_response_type", "only response_type=code is supported")
		return
	}
	challenge := q.Get("code_challenge")
	if q.Get("code_challenge_method") != "S256" || !validChallenge(challenge) {
		fail("invalid_request", "PKCE with code_challenge_method=S256 is required")
		return
	}
	resource := q.Get("resource")
	if resource == "" {
		resource = ResourceURL(r)
	} else if !sameResource(resource, ResourceURL(r)) {
		fail("invalid_target", "resource must be this daemon's MCP endpoint")
		return
	}
	wantFull, ok := parseRequestedScope(q.Get("scope"))
	if !ok {
		fail("invalid_scope", "scope must be read, full, or both")
		return
	}
	id, err := randomToken(24)
	if err != nil {
		s.renderFatal(w, http.StatusInternalServerError, "Orchestrator could not start the approval. Try again.")
		return
	}
	s.mu.Lock()
	s.prunePendingLocked(s.now())
	if len(s.pending) >= maxPending {
		s.mu.Unlock()
		s.renderFatal(w, http.StatusTooManyRequests, "Too many approvals are waiting. Finish one, or wait 10 minutes for unused ones to expire, then try again.")
		return
	}
	s.pending[id] = &pendingAuth{
		clientID: client.ID, clientName: client.Name, redirectURI: redirectURI, state: state,
		challenge: challenge, resource: resource, wantFull: wantFull, expires: s.now().Add(pendingTTL),
	}
	s.mu.Unlock()
	s.render(w, http.StatusOK, redirectURI, approvePage{RequestID: id, App: client.Name, ReturnTo: returnTo(redirectURI), WantFull: wantFull})
}

func (s *Service) authorizePost(w http.ResponseWriter, r *http.Request) {
	// The form is same-origin only: browsers send Origin on every POST, and a
	// page elsewhere cannot forge it. The request id is also unguessable and
	// only ever appears inside this page.
	if r.Header.Get("Origin") != issuer(r) {
		s.renderFatal(w, http.StatusForbidden, "This approval must be submitted from Orchestrator's own approval page.")
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, 8<<10)
	if err := r.ParseForm(); err != nil {
		s.renderFatal(w, http.StatusBadRequest, "The approval form could not be read.")
		return
	}
	id := r.PostForm.Get("request")
	s.mu.Lock()
	s.prunePendingLocked(s.now())
	p, ok := s.pending[id]
	if !ok {
		s.mu.Unlock()
		s.renderFatal(w, http.StatusBadRequest, "This approval expired or was already used. Start the sign-in again from the app.")
		return
	}
	if r.PostForm.Get("decision") != "approve" {
		delete(s.pending, id)
		s.mu.Unlock()
		redirectWithError(w, r, p.redirectURI, p.state, "access_denied", "the user denied access")
		return
	}
	scope := domain.MCPScope(r.PostForm.Get("scope"))
	if !scope.Valid() {
		scope = domain.MCPScopeRead
	}
	// Check for room before spending the pairing code, so a full table does
	// not burn the user's code.
	s.pruneCodesLocked(s.now())
	if len(s.codes) >= maxAuthCodes {
		delete(s.pending, id)
		s.mu.Unlock()
		redirectWithError(w, r, p.redirectURI, p.state, "temporarily_unavailable", "too many sign-ins in progress")
		return
	}
	if !s.pairing.Consume(strings.TrimSpace(r.PostForm.Get("code"))) {
		p.attempts++
		if p.attempts >= maxCodeAttempts {
			delete(s.pending, id)
			s.mu.Unlock()
			s.log.Warn("mcp approval abandoned after wrong codes", "client", p.clientID)
			redirectWithError(w, r, p.redirectURI, p.state, "access_denied", "too many wrong approval codes")
			return
		}
		page := approvePage{RequestID: id, App: p.clientName, ReturnTo: returnTo(p.redirectURI), WantFull: scope == domain.MCPScopeFull,
			Error: "That code is wrong or expired. Get a new one from Settings → Connected apps, or run ao mcp pair."}
		redirectURI := p.redirectURI
		s.mu.Unlock()
		s.render(w, http.StatusOK, redirectURI, page)
		return
	}
	delete(s.pending, id)
	code, err := randomToken(32)
	if err != nil {
		s.mu.Unlock()
		redirectWithError(w, r, p.redirectURI, p.state, "server_error", "could not issue a code")
		return
	}
	s.codes[hashToken(code)] = authCode{
		clientID: p.clientID, redirectURI: p.redirectURI, challenge: p.challenge,
		resource: p.resource, scope: scope, expires: s.now().Add(authCodeTTL),
	}
	s.mu.Unlock()
	s.log.Info("mcp app approved", "client", p.clientID, "name", p.clientName, "scope", scope)
	target, err := url.Parse(p.redirectURI)
	if err != nil {
		s.renderFatal(w, http.StatusInternalServerError, "The app's return address is invalid.")
		return
	}
	values := target.Query()
	values.Set("code", code)
	if p.state != "" {
		values.Set("state", p.state)
	}
	values.Set("iss", issuer(r))
	target.RawQuery = values.Encode()
	http.Redirect(w, r, target.String(), http.StatusSeeOther)
}

// takeCode removes an authorization code and returns it if it is unexpired.
func (s *Service) takeCode(code string) (authCode, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	hash := hashToken(code)
	c, ok := s.codes[hash]
	delete(s.codes, hash)
	if !ok || !s.now().Before(c.expires) {
		return authCode{}, false
	}
	return c, true
}

func (s *Service) prunePendingLocked(now time.Time) {
	for id, p := range s.pending {
		if !now.Before(p.expires) {
			delete(s.pending, id)
		}
	}
}

func (s *Service) pruneCodesLocked(now time.Time) {
	for hash, c := range s.codes {
		if !now.Before(c.expires) {
			delete(s.codes, hash)
		}
	}
}

func registeredRedirect(client domain.MCPClient, requested string) bool {
	if requested == "" || !validRedirectURI(requested) {
		return false
	}
	for _, registered := range client.RedirectURIs {
		if redirectMatches(registered, requested) {
			return true
		}
	}
	return false
}

// parseRequestedScope reads the scope parameter: read, full, or both. It
// reports whether full access was asked for.
func parseRequestedScope(raw string) (wantFull, ok bool) {
	for _, part := range strings.Fields(raw) {
		switch domain.MCPScope(part) {
		case domain.MCPScopeFull:
			wantFull = true
		case domain.MCPScopeRead:
		default:
			return false, false
		}
	}
	return wantFull, true
}

func returnTo(redirectURI string) string {
	u, err := url.Parse(redirectURI)
	if err != nil {
		return ""
	}
	return u.Host
}

func redirectWithError(w http.ResponseWriter, r *http.Request, redirectURI, state, code, description string) {
	target, err := url.Parse(redirectURI)
	if err != nil {
		http.Error(w, description, http.StatusBadRequest)
		return
	}
	values := target.Query()
	values.Set("error", code)
	values.Set("error_description", description)
	if state != "" {
		values.Set("state", state)
	}
	values.Set("iss", issuer(r))
	target.RawQuery = values.Encode()
	http.Redirect(w, r, target.String(), http.StatusSeeOther) //nolint:gosec // only a registered loopback redirect URI reaches here
}

func (s *Service) renderFatal(w http.ResponseWriter, status int, message string) {
	s.render(w, status, "", approvePage{Error: message, Fatal: true})
}

// render writes the approval page with headers that keep it out of frames
// and caches, and allow the form to return only to the app's own address.
func (s *Service) render(w http.ResponseWriter, status int, redirectURI string, page approvePage) {
	formAction := "'self'"
	if u, err := url.Parse(redirectURI); err == nil && u.Host != "" {
		formAction += " " + u.Scheme + "://" + u.Host
	}
	h := w.Header()
	h.Set("Content-Type", "text/html; charset=utf-8")
	h.Set("Cache-Control", "no-store")
	h.Set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; form-action "+formAction+"; frame-ancestors 'none'; base-uri 'none'")
	h.Set("X-Frame-Options", "DENY")
	// same-origin, not no-referrer: under no-referrer browsers send
	// "Origin: null" on the form's POST, which the same-origin check refuses.
	// The page's URL still never reaches the app's redirect target.
	h.Set("Referrer-Policy", "same-origin")
	h.Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(status)
	page.Logo = template.HTML(aoMascot) //nolint:gosec // a trusted, embedded asset with no script or external reference
	if err := approveTemplate.Execute(w, page); err != nil {
		s.log.Warn("render mcp approval page", "err", err)
	}
}
