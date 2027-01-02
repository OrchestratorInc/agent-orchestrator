package httpd

import (
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/access"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/requestscope"
	"github.com/aoagents/agent-orchestrator/backend/internal/mobilebridge"
)

func newAuthUnderTest(pw string, now func() time.Time) (http.Handler, *lockout) {
	st := &authState{}
	h := mobilebridge.HashPassword(pw)
	st.setHash(h)
	lock := newLockout(now)
	ok := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusOK) })
	return authMiddleware(st, lock, nil)(ok), lock
}

func req(auth string) *http.Request {
	r := httptest.NewRequest(http.MethodGet, "/api/v1/sessions", nil)
	r.RemoteAddr = "192.168.1.50:5555"
	if auth != "" {
		r.Header.Set("Authorization", auth)
	}
	return r
}

func reqFrom(remoteAddr, auth string) *http.Request {
	r := httptest.NewRequest(http.MethodGet, "/api/v1/sessions", nil)
	r.RemoteAddr = remoteAddr
	if auth != "" {
		r.Header.Set("Authorization", auth)
	}
	return r
}

func TestAccountTokenAuthenticatesWithoutReplacingPairingPassword(t *testing.T) {
	state := &authState{}
	state.setHash(mobilebridge.HashPassword("password"))
	state.setAccountHash(mobilebridge.HashPassword("scoped-token"))
	h := authMiddleware(state, newLockout(time.Now), nil)(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusOK) }))
	for _, token := range []string{"password", "scoped-token"} {
		w := httptest.NewRecorder()
		h.ServeHTTP(w, req("Bearer "+token))
		if w.Code != http.StatusOK {
			t.Fatalf("%s rejected: %d", token, w.Code)
		}
	}
	state.setAccountHash(mobilebridge.HashPassword("replacement"))
	w := httptest.NewRecorder()
	h.ServeHTTP(w, req("Bearer scoped-token"))
	if w.Code != http.StatusUnauthorized {
		t.Fatalf("retired account token accepted: %d", w.Code)
	}
}

func TestAuthLockoutResetsAfterCooldown(t *testing.T) {
	nowP := time.Now()
	h, _ := newAuthUnderTest("secret12", func() time.Time { return nowP })
	// Lock the source with 5 failures.
	for i := 0; i < 5; i++ {
		w := httptest.NewRecorder()
		h.ServeHTTP(w, req("Bearer wrong"))
	}
	// Still within cooldown → 429 even with the right password.
	w := httptest.NewRecorder()
	h.ServeHTTP(w, req("Bearer secret12"))
	if w.Code != http.StatusTooManyRequests {
		t.Fatalf("during cooldown: got %d want 429", w.Code)
	}
	// Advance past the 1-minute cooldown.
	nowP = nowP.Add(time.Minute + time.Second)
	// A single WRONG attempt must NOT immediately re-lock — it starts a fresh
	// window and returns 401, not 429.
	w = httptest.NewRecorder()
	h.ServeHTTP(w, req("Bearer wrong"))
	if w.Code != http.StatusUnauthorized {
		t.Fatalf("first attempt after cooldown: got %d want 401 (fresh window, not re-locked)", w.Code)
	}
	// And the correct password now succeeds.
	w = httptest.NewRecorder()
	h.ServeHTTP(w, req("Bearer secret12"))
	if w.Code != http.StatusOK {
		t.Fatalf("correct password after cooldown: got %d want 200", w.Code)
	}
}

func TestAuthRejectsMissingAndWrong(t *testing.T) {
	h, _ := newAuthUnderTest("secret12", time.Now)
	for _, tc := range []struct {
		name, auth string
		want       int
	}{
		{"missing", "", http.StatusUnauthorized},
		{"wrong", "Bearer nope", http.StatusUnauthorized},
		{"right", "Bearer secret12", http.StatusOK},
	} {
		w := httptest.NewRecorder()
		h.ServeHTTP(w, req(tc.auth))
		if w.Code != tc.want {
			t.Errorf("%s: got %d want %d", tc.name, w.Code, tc.want)
		}
	}
}

func TestAuthLockoutAfterFive(t *testing.T) {
	now := time.Now()
	h, _ := newAuthUnderTest("secret12", func() time.Time { return now })
	for i := 0; i < 5; i++ {
		w := httptest.NewRecorder()
		h.ServeHTTP(w, req("Bearer wrong"))
		if w.Code != http.StatusUnauthorized {
			t.Fatalf("attempt %d: got %d want 401", i, w.Code)
		}
	}
	// 6th attempt — even with the RIGHT password — is locked out.
	w := httptest.NewRecorder()
	h.ServeHTTP(w, req("Bearer secret12"))
	if w.Code != http.StatusTooManyRequests {
		t.Fatalf("locked attempt: got %d want 429", w.Code)
	}
}

// A request that carries no password is not a guess. Opening the tunnel URL in a
// browser fetches the page, its favicon and touch icons without one, and every
// device behind the same public IP shares the visitor's lockout. Counting those
// locked the phone out before it sent the correct password (#7980).
func TestTokenlessRequestsDoNotCountTowardLockout(t *testing.T) {
	h, lock := newAuthUnderTest("secret12", time.Now)
	tunnelReq := func(path, auth string) *http.Request {
		r := reqTo(http.MethodGet, path, auth)
		r.RemoteAddr = "127.0.0.1:5555"
		r.Header.Set("CF-Connecting-IP", "198.51.100.7")
		return r
	}
	for _, path := range []string{"/", "/favicon.ico", "/apple-touch-icon.png", "/apple-touch-icon-precomposed.png", "/", "/", "/"} {
		w := httptest.NewRecorder()
		h.ServeHTTP(w, tunnelReq(path, ""))
		if w.Code != http.StatusUnauthorized {
			t.Fatalf("tokenless %s: got %d want 401", path, w.Code)
		}
	}
	// A preview file with no cookie and an empty bearer carry no password either.
	for _, r := range []*http.Request{
		tunnelReq("/api/v1/sessions/s1/preview/files/index.html", ""),
		tunnelReq("/api/v1/sessions", "Bearer "),
	} {
		h.ServeHTTP(httptest.NewRecorder(), r)
	}
	if lock.blocked("198.51.100.7") {
		t.Fatal("tokenless requests triggered the lockout")
	}
	w := httptest.NewRecorder()
	h.ServeHTTP(w, tunnelReq("/api/v1/sessions", "Bearer secret12"))
	if w.Code != http.StatusOK {
		t.Fatalf("correct password after tokenless requests: got %d want 200", w.Code)
	}

	// Wrong passwords still count, and tokenless requests in between neither
	// add to nor clear the count.
	for i := range 5 {
		h.ServeHTTP(httptest.NewRecorder(), tunnelReq("/api/v1/sessions", fmt.Sprintf("Bearer wrong%d", i)))
		h.ServeHTTP(httptest.NewRecorder(), tunnelReq("/favicon.ico", ""))
	}
	w = httptest.NewRecorder()
	h.ServeHTTP(w, tunnelReq("/api/v1/sessions", "Bearer secret12"))
	if w.Code != http.StatusTooManyRequests {
		t.Fatalf("after five wrong passwords: got %d want 429", w.Code)
	}
}

func TestValidTunnelClientSurvivesAnotherClientsLockout(t *testing.T) {
	h, _ := newAuthUnderTest("secret12", time.Now)
	for range 5 {
		w := httptest.NewRecorder()
		r := reqFrom("127.0.0.1:5555", "Bearer wrong")
		r.Header.Set("CF-Connecting-IP", "198.51.100.1")
		h.ServeHTTP(w, r)
		if w.Code != http.StatusUnauthorized {
			t.Fatalf("bad tunnel request: got %d want 401", w.Code)
		}
	}
	w := httptest.NewRecorder()
	r := reqFrom("127.0.0.1:6666", "Bearer secret12")
	r.Header.Set("CF-Connecting-IP", "203.0.113.2")
	h.ServeHTTP(w, r)
	if w.Code != http.StatusOK {
		t.Fatalf("valid tunnel client sharing connector IP: got %d want 200", w.Code)
	}
	w = httptest.NewRecorder()
	r = reqFrom("127.0.0.1:5555", "Bearer wrong")
	r.Header.Set("CF-Connecting-IP", "198.51.100.1")
	h.ServeHTTP(w, r)
	if w.Code != http.StatusTooManyRequests {
		t.Fatalf("bad tunnel client after valid request: got %d want 429", w.Code)
	}
}

func TestLANClientCannotSpoofTunnelSource(t *testing.T) {
	h, _ := newAuthUnderTest("secret12", time.Now)
	for i := range 5 {
		r := reqFrom("192.168.1.50:5555", "Bearer wrong")
		r.Header.Set("CF-Connecting-IP", fmt.Sprintf("203.0.113.%d", i+1))
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != http.StatusUnauthorized {
			t.Fatalf("bad LAN request %d: got %d want 401", i, w.Code)
		}
	}
	r := reqFrom("192.168.1.50:6666", "Bearer secret12")
	r.Header.Set("CF-Connecting-IP", "203.0.113.99")
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	if w.Code != http.StatusTooManyRequests {
		t.Fatalf("spoofed LAN source: got %d want 429", w.Code)
	}
}

func TestLockoutPrunesAbandonedSources(t *testing.T) {
	now := time.Now()
	lock := newLockout(func() time.Time { return now })
	lock.fail("abandoned")
	now = now.Add(time.Minute + time.Second)
	lock.fail("current")
	if _, ok := lock.attempts["abandoned"]; ok {
		t.Fatal("expired source remains in lockout map")
	}
}

func TestRotatedPasswordCanRecoverFromStaleClientLockout(t *testing.T) {
	state := &authState{}
	state.setHash(mobilebridge.HashPassword("oldpass1"))
	lock := newLockout(time.Now)
	h := authMiddleware(state, lock, nil)(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))

	state.setHash(mobilebridge.HashPassword("newpass1"))
	for range 5 {
		w := httptest.NewRecorder()
		h.ServeHTTP(w, req("Bearer oldpass1"))
		if w.Code != http.StatusUnauthorized {
			t.Fatalf("stale client: got %d want 401", w.Code)
		}
	}
	w := httptest.NewRecorder()
	h.ServeHTTP(w, req("Bearer newpass1"))
	if w.Code != http.StatusOK {
		t.Fatalf("rotated password from same source: got %d want 200", w.Code)
	}
	w = httptest.NewRecorder()
	h.ServeHTTP(w, req("Bearer oldpass1"))
	if w.Code != http.StatusUnauthorized {
		t.Fatalf("old password after recovery: got %d want 401", w.Code)
	}
}

func TestRetiredPasswordDoesNotResetLockout(t *testing.T) {
	state := &authState{}
	state.setHash(mobilebridge.HashPassword("oldpass1"))
	state.setHash(mobilebridge.HashPassword("newpass1"))
	lock := newLockout(time.Now)
	h := authMiddleware(state, lock, nil)(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	for range 5 {
		for _, password := range []string{"oldpass1", "wrong"} {
			w := httptest.NewRecorder()
			h.ServeHTTP(w, req("Bearer "+password))
			if w.Code != http.StatusUnauthorized {
				t.Fatalf("%s attempt: got %d want 401", password, w.Code)
			}
		}
	}
	w := httptest.NewRecorder()
	h.ServeHTTP(w, req("Bearer newpass1"))
	if w.Code != http.StatusTooManyRequests {
		t.Fatalf("new password after five genuinely wrong guesses: got %d want 429", w.Code)
	}
}

func TestLANManagerPasswordRotationClearsPriorLockout(t *testing.T) {
	m := NewMobileLAN(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
	}), "", 0, nil, nil)
	m.SetPasswordHash(mobilebridge.HashPassword("oldpass1"))
	for range 5 {
		w := httptest.NewRecorder()
		m.handler.ServeHTTP(w, req("Bearer wrong"))
		if w.Code != http.StatusUnauthorized {
			t.Fatalf("failed attempt: got %d want 401", w.Code)
		}
	}
	w := httptest.NewRecorder()
	m.handler.ServeHTTP(w, req("Bearer oldpass1"))
	if w.Code != http.StatusTooManyRequests {
		t.Fatalf("before rotation: got %d want 429", w.Code)
	}
	m.SetPasswordHash(mobilebridge.HashPassword("newpass1"))
	w = httptest.NewRecorder()
	m.handler.ServeHTTP(w, req("Bearer newpass1"))
	if w.Code != http.StatusOK {
		t.Fatalf("new password after rotation: got %d want 200", w.Code)
	}
}

// reqPathCookie builds a request to an arbitrary path, optionally carrying the
// Bearer header and/or the preview auth cookie, for the preview-cookie tests.
func reqPathCookie(method, path, auth, cookie string) *http.Request {
	r := httptest.NewRequest(method, path, nil)
	r.RemoteAddr = "192.168.1.50:5555"
	if auth != "" {
		r.Header.Set("Authorization", auth)
	}
	if cookie != "" {
		r.AddCookie(&http.Cookie{Name: authCookieName, Value: cookie})
	}
	return r
}

// A preview subresource (image/CSS/JS) is fetched by the WebView WITHOUT our
// Authorization header, carrying only the cookie the top-level load set. It must
// authenticate on the preview-files path.
func TestPreviewCookieAuthenticatesSubresource(t *testing.T) {
	h, _ := newAuthUnderTest("secret12", time.Now)
	w := httptest.NewRecorder()
	h.ServeHTTP(w, reqPathCookie(http.MethodGet, "/api/v1/sessions/abc/preview/files/logo.png", "", "secret12"))
	if w.Code != http.StatusOK {
		t.Fatalf("preview subresource with cookie: got %d want 200", w.Code)
	}
}

// The top-level preview file load (Bearer header) must set the auth cookie,
// scoped tightly to that session's preview-files directory and HttpOnly.
func TestPreviewFileSetsScopedCookie(t *testing.T) {
	h, _ := newAuthUnderTest("secret12", time.Now)
	w := httptest.NewRecorder()
	h.ServeHTTP(w, reqPathCookie(http.MethodGet, "/api/v1/sessions/abc/preview/files/index.html", "Bearer secret12", ""))
	if w.Code != http.StatusOK {
		t.Fatalf("preview index with bearer: got %d want 200", w.Code)
	}
	var c *http.Cookie
	for _, ck := range w.Result().Cookies() {
		if ck.Name == authCookieName {
			c = ck
		}
	}
	if c == nil {
		t.Fatal("expected auth cookie on preview file response")
		return
	}
	if c.Path != "/api/v1/sessions/abc/preview/files/" { //nolint:staticcheck // SA5011 false positive: t.Fatal above halts the test
		t.Errorf("cookie Path = %q, want /api/v1/sessions/abc/preview/files/", c.Path)
	}
	if !c.HttpOnly {
		t.Error("cookie must be HttpOnly")
	}
}

// After a password regenerate the WebView still holds the cookie minted under the
// OLD password. The top-level load re-authenticates via the Bearer header (the
// mobile app has the new password), so the server must overwrite the stale cookie
// — otherwise the page's subresources keep sending the old token and 401.
func TestPreviewCookieRefreshedAfterPasswordChange(t *testing.T) {
	h, _ := newAuthUnderTest("newpass12", time.Now)
	w := httptest.NewRecorder()
	h.ServeHTTP(w, reqPathCookie(http.MethodGet,
		"/api/v1/sessions/abc/preview/files/index.html", "Bearer newpass12", "oldpass12"))
	if w.Code != http.StatusOK {
		t.Fatalf("preview index with new bearer + stale cookie: got %d want 200", w.Code)
	}
	var c *http.Cookie
	for _, ck := range w.Result().Cookies() {
		if ck.Name == authCookieName {
			c = ck
		}
	}
	if c == nil {
		t.Fatal("expected stale auth cookie to be refreshed")
		return
	}
	if c.Value != "newpass12" { //nolint:staticcheck // SA5011 false positive: t.Fatal above halts the test
		t.Errorf("cookie Value = %q, want the current token newpass12", c.Value)
	}
}

// The cookie must NOT authenticate any non-preview endpoint: a preview page that
// tries POST /kill with only the cookie is rejected. This is the server-side
// half of the guarantee (the cookie's Path already stops the browser sending it
// here at all).
func TestPreviewCookieRejectedOnOtherEndpoints(t *testing.T) {
	h, _ := newAuthUnderTest("secret12", time.Now)
	w := httptest.NewRecorder()
	h.ServeHTTP(w, reqPathCookie(http.MethodPost, "/api/v1/sessions/abc/kill", "", "secret12"))
	if w.Code != http.StatusUnauthorized {
		t.Fatalf("cookie on /kill: got %d want 401", w.Code)
	}
}

// A normal (non-preview) authenticated request must not get an auth cookie set,
// so the cookie only ever exists for the preview flow.
func TestNoCookieSetOnNonPreviewRoutes(t *testing.T) {
	h, _ := newAuthUnderTest("secret12", time.Now)
	w := httptest.NewRecorder()
	h.ServeHTTP(w, req("Bearer secret12")) // path /api/v1/sessions
	if w.Code != http.StatusOK {
		t.Fatalf("got %d want 200", w.Code)
	}
	for _, ck := range w.Result().Cookies() {
		if ck.Name == authCookieName {
			t.Fatal("auth cookie must not be set on a non-preview route")
		}
	}
}

func TestAuthLockoutIsPerSource(t *testing.T) {
	now := time.Now()
	h, _ := newAuthUnderTest("secret12", func() time.Time { return now })

	// Source A: lock with 5 failed attempts from 192.168.1.50
	sourceA := "192.168.1.50:5555"
	for i := 0; i < 5; i++ {
		w := httptest.NewRecorder()
		h.ServeHTTP(w, reqFrom(sourceA, "Bearer wrong"))
		if w.Code != http.StatusUnauthorized {
			t.Fatalf("source A attempt %d: got %d want 401", i, w.Code)
		}
	}
	// Verify source A is now locked
	w := httptest.NewRecorder()
	h.ServeHTTP(w, reqFrom(sourceA, "Bearer secret12"))
	if w.Code != http.StatusTooManyRequests {
		t.Fatalf("source A locked check: got %d want 429", w.Code)
	}

	// Source B: should NOT be locked despite source A being locked
	sourceB := "192.168.1.99:6666"
	// B with correct password should be 200, not 429
	w = httptest.NewRecorder()
	h.ServeHTTP(w, reqFrom(sourceB, "Bearer secret12"))
	if w.Code != http.StatusOK {
		t.Fatalf("source B with correct password: got %d want 200", w.Code)
	}

	// B with wrong password should be 401, not 429
	w = httptest.NewRecorder()
	h.ServeHTTP(w, reqFrom(sourceB, "Bearer wrong"))
	if w.Code != http.StatusUnauthorized {
		t.Fatalf("source B with wrong password: got %d want 401", w.Code)
	}
}

// reqTo builds a request to an arbitrary path so the identity exemption can be
// probed alongside the normal authenticated surface.
func reqTo(method, path, auth string) *http.Request {
	r := httptest.NewRequest(method, path, nil)
	r.RemoteAddr = "192.168.1.50:5555"
	if auth != "" {
		r.Header.Set("Authorization", auth)
	}
	return r
}

// The phone must be able to ask "who are you?" before it presents a
// credential. Without this, verifying an endpoint's identity would require
// sending the bearer token to whatever device happens to hold that private IP
// on the current network — see docs/adr/0003.
func TestAuthExemptsIdentityProbe(t *testing.T) {
	h, _ := newAuthUnderTest("secret12", time.Now)

	w := httptest.NewRecorder()
	h.ServeHTTP(w, reqTo(http.MethodGet, "/api/v1/identity", ""))

	if w.Code != http.StatusOK {
		t.Fatalf("unauthenticated identity probe got %d, want 200", w.Code)
	}
}

// The exemption is one method on one exact path. These are the guards that
// stop it widening into a general hole in the LAN listener.
func TestAuthExemptionIsNarrow(t *testing.T) {
	h, _ := newAuthUnderTest("secret12", time.Now)

	for _, tc := range []struct {
		name, method, path string
		want               int
	}{
		{"exact path, GET", http.MethodGet, "/api/v1/identity", http.StatusOK},
		{"write to the same path", http.MethodPost, "/api/v1/identity", http.StatusUnauthorized},
		{"nested below it", http.MethodGet, "/api/v1/identity/secrets", http.StatusUnauthorized},
		{"prefix collision", http.MethodGet, "/api/v1/identityzzz", http.StatusUnauthorized},
		{"trailing slash", http.MethodGet, "/api/v1/identity/", http.StatusUnauthorized},
		{"unrelated route", http.MethodGet, "/api/v1/sessions", http.StatusUnauthorized},
	} {
		w := httptest.NewRecorder()
		h.ServeHTTP(w, reqTo(tc.method, tc.path, ""))
		if w.Code != tc.want {
			t.Errorf("%s (%s %s): got %d want %d", tc.name, tc.method, tc.path, w.Code, tc.want)
		}
	}
}

// A probe carrying no credential must not count toward the lockout, or an
// unauthenticated phone racing several endpoints would lock itself out.
func TestIdentityProbeDoesNotCountTowardLockout(t *testing.T) {
	h, lock := newAuthUnderTest("secret12", time.Now)

	for range 10 {
		w := httptest.NewRecorder()
		h.ServeHTTP(w, reqTo(http.MethodGet, "/api/v1/identity", ""))
	}

	if lock.blocked("192.168.1.50") {
		t.Fatal("identity probes triggered the lockout")
	}
	w := httptest.NewRecorder()
	h.ServeHTTP(w, req("Bearer secret12"))
	if w.Code != http.StatusOK {
		t.Fatalf("authenticated request after probes got %d, want 200", w.Code)
	}
}

func TestLockoutGroupsIPv6SourcesBySlash64(t *testing.T) {
	h, _ := newAuthUnderTest("secret12", time.Now)
	for i := range 5 {
		w := httptest.NewRecorder()
		h.ServeHTTP(w, reqFrom(fmt.Sprintf("[2001:db8:1:2::%x]:5555", i+1), "Bearer wrong"))
		if w.Code != http.StatusUnauthorized {
			t.Fatalf("attempt %d: got %d want 401", i, w.Code)
		}
	}
	w := httptest.NewRecorder()
	h.ServeHTTP(w, reqFrom("[2001:db8:1:2::ffff]:5555", "Bearer secret12"))
	if w.Code != http.StatusTooManyRequests {
		t.Fatalf("another address in the same /64: got %d want 429", w.Code)
	}
	w = httptest.NewRecorder()
	h.ServeHTTP(w, reqFrom("[2001:db8:1:3::1]:5555", "Bearer secret12"))
	if w.Code != http.StatusOK {
		t.Fatalf("another /64: got %d want 200", w.Code)
	}
}

func TestRetiredHashesAreCapped(t *testing.T) {
	state := &authState{}
	for i := range maxRetiredHashes + 5 {
		state.setHash(mobilebridge.HashPassword(fmt.Sprintf("pass%04d", i)))
	}
	if got := len(state.hashes.Load().retired); got != maxRetiredHashes {
		t.Fatalf("retired hashes: got %d want %d", got, maxRetiredHashes)
	}
	if !state.retiredPasswordMatches(fmt.Sprintf("pass%04d", maxRetiredHashes+3)) {
		t.Fatal("the most recent retired password is no longer recognized")
	}
	if state.retiredPasswordMatches("pass0000") {
		t.Fatal("the oldest retired password is still recognized")
	}
}

// A long-lived request asks again by its own token: retiring the account token
// or turning the password off is seen by a stream already open with it.
func TestCredentialCheckFollowsRetirement(t *testing.T) {
	state := &authState{}
	state.setHash(mobilebridge.HashPassword("password"))
	state.setAccountHash(mobilebridge.HashPassword("scoped-token"))
	checks := map[string]func() bool{}
	var last string
	h := authMiddleware(state, newLockout(time.Now), nil)(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ctx := r.Context()
		checks[last] = func() bool { return requestscope.CredentialStillAccepted(ctx) }
		w.WriteHeader(http.StatusOK)
	}))
	for _, token := range []string{"password", "scoped-token"} {
		last = token
		w := httptest.NewRecorder()
		h.ServeHTTP(w, req("Bearer "+token))
		if w.Code != http.StatusOK || !checks[token]() {
			t.Fatalf("%s: code %d, accepted %v", token, w.Code, checks[token]())
		}
	}
	state.setAccountHash(mobilebridge.HashPassword("replacement"))
	if checks["scoped-token"]() {
		t.Fatal("a stream opened with a retired account token is still accepted")
	}
	if !checks["password"]() {
		t.Fatal("retiring the account token refused the password")
	}
	state.passwordOff.Store(true)
	if checks["password"]() {
		t.Fatal("a stream opened with the password is accepted after password login was turned off")
	}
}

func TestViewOnlyLetsDevicesReadButNotChange(t *testing.T) {
	registry, err := access.LoadRegistry(access.TokensPath(t.TempDir()))
	if err != nil {
		t.Fatal(err)
	}
	grant, _ := access.NewGrant(access.LevelManage, nil, time.Time{})
	_, agentSecret, err := registry.Create("bot", grant, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	state := &authState{agents: registry}
	state.setHash(mobilebridge.HashPassword("password"))
	state.setAccountHash(mobilebridge.HashPassword("account-token"))
	var viewOnly bool
	h := authMiddleware(state, newLockout(time.Now), nil)(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		viewOnly = requestscope.CredentialFrom(r.Context()).ViewOnly
		w.WriteHeader(http.StatusOK)
	}))
	call := func(method, path, token, upgrade string) *httptest.ResponseRecorder {
		r := reqTo(method, path, "Bearer "+token)
		if upgrade != "" {
			r.Header.Set("Connection", "Upgrade")
			r.Header.Set("Upgrade", upgrade)
		}
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		return w
	}
	cases := []struct {
		name, method, path, token string
		upgrade                   string
		want                      int
	}{
		{"read", http.MethodGet, "/api/v1/sessions", "account-token", "", http.StatusOK},
		{"head", http.MethodHead, "/api/v1/sessions", "account-token", "", http.StatusOK},
		{"start", http.MethodPost, "/api/v1/sessions", "account-token", "", http.StatusForbidden},
		{"cloud start", http.MethodPost, "/api/v1/cloud-spawns", "account-token", "", http.StatusForbidden},
		{"delete", http.MethodDelete, "/api/v1/projects/p", "account-token", "", http.StatusForbidden},
		{"password", http.MethodPatch, "/api/v1/settings", "password", "", http.StatusForbidden},
		{"terminal", http.MethodGet, "/mux", "account-token", "websocket", http.StatusOK},
		{"request tunnel", http.MethodGet, "/api/v1/tunnel", "account-token", "websocket", http.StatusOK},
		{"port tunnel", http.MethodGet, "/api/v1/loopback-tunnel?port=3000", "account-token", "websocket", http.StatusForbidden},
		{"lend", http.MethodGet, "/api/v1/lend", "account-token", "websocket", http.StatusForbidden},
		{"lend with a padded upgrade", http.MethodGet, "/api/v1/lend", "account-token", "websocket, x", http.StatusForbidden},
		{"browser", http.MethodGet, "/api/v1/sessions/s/browser/live", "account-token", "websocket", http.StatusForbidden},
		{"agent token keeps its grant", http.MethodPost, "/api/v1/sessions", agentSecret, "", http.StatusOK},
	}
	state.viewOnly.Store(true)
	for _, tc := range cases {
		viewOnly = false
		w := call(tc.method, tc.path, tc.token, tc.upgrade)
		if w.Code != tc.want {
			t.Errorf("%s: got %d, want %d: %s", tc.name, w.Code, tc.want, w.Body)
		}
		if tc.want == http.StatusForbidden && !strings.Contains(w.Body.String(), "VIEW_ONLY") {
			t.Errorf("%s: refusal is not VIEW_ONLY: %s", tc.name, w.Body)
		}
		if tc.want == http.StatusOK && tc.token != agentSecret && !viewOnly {
			t.Errorf("%s: credential not marked view only", tc.name)
		}
	}
	state.viewOnly.Store(false)
	if w := call(http.MethodPost, "/api/v1/sessions", "account-token", ""); w.Code != http.StatusOK || viewOnly {
		t.Fatalf("full access refused a change: %d viewOnly=%v", w.Code, viewOnly)
	}
}

func FuzzPreviewFilesCookiePath(f *testing.F) {
	for _, seed := range []string{
		"/api/v1/sessions/s1/preview/files/index.html",
		"/api/v1/sessions/s1/preview/files/a/b.js",
		"/api/v1/sessions/s1/preview/files/../kill",
		"/api/v1/sessions/s1/kill",
		"/api/v1/projects/p1/preview/files/x",
		"/preview/files/x",
		"/api/v1/sessions//preview/files/x",
		"",
	} {
		f.Add(seed)
	}
	f.Fuzz(func(t *testing.T, rawPath string) {
		got := previewFilesCookiePath(rawPath)
		if got == "" {
			return
		}
		if !strings.HasPrefix(got, "/api/v1/sessions/") || !strings.HasSuffix(got, previewFilesMarker) {
			t.Fatalf("previewFilesCookiePath(%q) = %q, outside session preview files scope", rawPath, got)
		}
		for _, seg := range strings.Split(rawPath, "/") {
			if seg == ".." {
				t.Fatalf("previewFilesCookiePath(%q) = %q, accepted parent traversal", rawPath, got)
			}
		}
		rest := strings.TrimPrefix(got, "/api/v1/sessions/")
		sessionSeg := strings.TrimSuffix(rest, previewFilesMarker)
		if sessionSeg == "" || strings.Contains(sessionSeg, "/") {
			t.Fatalf("previewFilesCookiePath(%q) = %q, invalid session segment %q", rawPath, got, sessionSeg)
		}
	})
}

func FuzzClientSource(f *testing.F) {
	f.Add("192.168.1.50:5555", "203.0.113.9")
	f.Add("127.0.0.1:4444", "203.0.113.9")
	f.Add("[::1]:4444", "2001:db8::1")
	f.Add("10.0.0.5:1234", "127.0.0.1")
	f.Add("127.0.0.1:4444", "not-an-ip")
	f.Fuzz(func(t *testing.T, remoteAddr, cfIP string) {
		r := &http.Request{
			RemoteAddr: remoteAddr,
			URL:        &url.URL{Path: "/api/v1/sessions"},
			Header:     http.Header{},
		}
		if cfIP != "" {
			r.Header.Set("CF-Connecting-IP", cfIP)
		}
		got := clientSource(r)
		direct := sourceKey(r)
		directIP := net.ParseIP(direct)
		if directIP == nil || !directIP.IsLoopback() {
			if got != direct {
				t.Fatalf("non-loopback client %q spoofed source to %q via CF-Connecting-IP %q", remoteAddr, got, cfIP)
			}
		}
	})
}
