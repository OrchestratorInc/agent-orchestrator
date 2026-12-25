package connectors

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"
	"golang.org/x/oauth2"
)

const testBaseURL = "http://127.0.0.1:3001"

type echoInput struct {
	Text string `json:"text"`
}

type fakeServer struct {
	*httptest.Server
	needToken   bool
	minToken    atomic.Int32
	tokenCalls  atomic.Int32
	tokenError  atomic.Value
	down        atomic.Bool
	lateSignIn  atomic.Bool
	registered  atomic.Int32
	lastRefresh atomic.Value
}

func newFakeServer(t *testing.T, needToken bool) *fakeServer {
	t.Helper()
	fake := &fakeServer{needToken: needToken}
	server := mcp.NewServer(&mcp.Implementation{Name: "fake", Version: "1"}, nil)
	mcp.AddTool(server, &mcp.Tool{Name: "echo", Description: "Echo the text"},
		func(_ context.Context, _ *mcp.CallToolRequest, in echoInput) (*mcp.CallToolResult, any, error) {
			return &mcp.CallToolResult{Content: []mcp.Content{&mcp.TextContent{Text: in.Text}}}, nil, nil
		})
	streamable := mcp.NewStreamableHTTPHandler(func(*http.Request) *mcp.Server { return server }, nil)
	writeJSON := func(w http.ResponseWriter, status int, body any) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		_ = json.NewEncoder(w).Encode(body)
	}
	mux := http.NewServeMux()
	mux.HandleFunc("/mcp", func(w http.ResponseWriter, r *http.Request) {
		if fake.down.Load() {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		if fake.lateSignIn.Load() && r.Header.Get("Authorization") == "" {
			body, _ := io.ReadAll(r.Body)
			r.Body = io.NopCloser(bytes.NewReader(body))
			if strings.Contains(string(body), `"initialize"`) || strings.Contains(string(body), `"notifications/initialized"`) || r.Method != http.MethodPost {
				streamable.ServeHTTP(w, r)
				return
			}
		}
		number, _ := strconv.Atoi(strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer access-"))
		if fake.needToken && (!strings.HasPrefix(r.Header.Get("Authorization"), "Bearer access-") || int32(number) < fake.minToken.Load()) {
			w.Header().Set("WWW-Authenticate", `Bearer resource_metadata="`+fake.URL+`/.well-known/oauth-protected-resource"`)
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		streamable.ServeHTTP(w, r)
	})
	mux.HandleFunc("/.well-known/oauth-protected-resource", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{"resource": fake.URL + "/mcp", "authorization_servers": []string{fake.URL}})
	})
	mux.HandleFunc("/.well-known/oauth-authorization-server", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{
			"issuer": fake.URL, "authorization_endpoint": fake.URL + "/authorize", "token_endpoint": fake.URL + "/token",
			"registration_endpoint": fake.URL + "/register", "response_types_supported": []string{"code"},
			"grant_types_supported": []string{"authorization_code", "refresh_token"}, "code_challenge_methods_supported": []string{"S256"},
			"token_endpoint_auth_methods_supported": []string{"none"},
		})
	})
	mux.HandleFunc("/register", func(w http.ResponseWriter, r *http.Request) {
		fake.registered.Add(1)
		var meta map[string]any
		_ = json.NewDecoder(r.Body).Decode(&meta)
		meta["client_id"] = "client-1"
		writeJSON(w, http.StatusCreated, meta)
	})
	mux.HandleFunc("/token", func(w http.ResponseWriter, r *http.Request) {
		_ = r.ParseForm()
		fake.lastRefresh.Store(r.Form.Get("refresh_token"))
		if code, _ := fake.tokenError.Load().(string); code != "" {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": code})
			return
		}
		n := fake.tokenCalls.Add(1)
		writeJSON(w, http.StatusOK, map[string]any{
			"access_token": "access-" + strconv.Itoa(int(n)), "token_type": "Bearer", "refresh_token": "refresh-" + strconv.Itoa(int(n)), "expires_in": 3600,
		})
	})
	fake.Server = httptest.NewServer(mux)
	t.Cleanup(fake.Close)
	return fake
}

func signInState(t *testing.T, page string) string {
	t.Helper()
	parsed, err := url.Parse(page)
	if err != nil || parsed.Query().Get("state") == "" || parsed.Query().Get("code_challenge") == "" {
		t.Fatalf("sign-in page = %q, %v", page, err)
	}
	if got := parsed.Query().Get("redirect_uri"); got != testBaseURL+callbackPath {
		t.Fatalf("redirect_uri = %q", got)
	}
	return parsed.Query().Get("state")
}

func TestSignInSavesTheTokenAndConnects(t *testing.T) {
	fake := newFakeServer(t, true)
	dir := t.TempDir()
	svc := New(dir, testBaseURL)
	ctx := context.Background()
	created, err := svc.Create(ctx, Input{Name: "fake", Transport: TransportHTTP, URL: fake.URL + "/mcp", Auth: AuthOAuth})
	if err != nil {
		t.Fatal(err)
	}
	if tested, err := svc.Test(ctx, created.ID); err != nil || tested.Status != StatusNeedsSignIn || tested.StatusStep != "sign-in" {
		t.Fatalf("test before sign-in = %+v, %v", tested, err)
	}
	page, err := svc.StartSignIn(ctx, created.ID)
	if err != nil || !strings.HasPrefix(page, fake.URL+"/authorize?") {
		t.Fatalf("page = %q, %v", page, err)
	}
	done, err := svc.CompleteSignIn(ctx, signInState(t, page), "code-1", "", "")
	if err != nil {
		t.Fatal(err)
	}
	if done.Status != StatusConnected || !done.SignedIn || len(done.Tools) != 1 || done.Tools[0] != "echo" {
		t.Fatalf("after sign-in = %+v", done)
	}
	raw, err := os.ReadFile(filepath.Join(dir, fileName))
	if err != nil || !strings.Contains(string(raw), "refresh-1") || !strings.Contains(string(raw), "client-1") {
		t.Fatalf("the token is not in the file: %v", err)
	}
	reopened, err := New(dir, testBaseURL).Test(ctx, created.Key)
	if err != nil || reopened.Status != StatusConnected {
		t.Fatalf("after a restart = %+v, %v", reopened, err)
	}
	if out, err := svc.SignOut(ctx, created.ID); err != nil || out.SignedIn || out.Status != StatusNeedsSignIn {
		t.Fatalf("sign out = %+v, %v", out, err)
	}
}

func TestSignInFinishesFromAPastedAddress(t *testing.T) {
	fake := newFakeServer(t, true)
	svc := New(t.TempDir(), testBaseURL)
	ctx := context.Background()
	created, err := svc.Create(ctx, Input{Name: "fake", Transport: TransportHTTP, URL: fake.URL + "/mcp", Auth: AuthOAuth})
	if err != nil {
		t.Fatal(err)
	}
	other, err := svc.Create(ctx, Input{Name: "other", Transport: TransportHTTP, URL: "https://other.example.com/mcp", Auth: AuthOAuth})
	if err != nil {
		t.Fatal(err)
	}
	page, err := svc.StartSignIn(ctx, created.ID)
	if err != nil {
		t.Fatal(err)
	}
	state := signInState(t, page)
	for name, address := range map[string]string{
		"another host":       "http://evil.example.com/oauth/mcp/callback?code=c&state=" + state,
		"another path":       "http://127.0.0.1:3001/other?code=c&state=" + state,
		"another state":      "http://127.0.0.1:3001/oauth/mcp/callback?code=c&state=nope",
		"two codes":          "http://127.0.0.1:3001/oauth/mcp/callback?code=c&code=d&state=" + state,
		"a login in the url": "http://u:p@127.0.0.1:3001/oauth/mcp/callback?code=c&state=" + state,
		"not an address":     "://",
	} {
		if _, err := svc.FinishFromAddress(ctx, created.ID, address); errCode(err) != "CONNECTOR_SIGNIN_ADDRESS" {
			t.Errorf("%s: err = %v", name, err)
		}
	}
	if _, err := svc.FinishFromAddress(ctx, other.ID, "127.0.0.1:3001/oauth/mcp/callback?code=c&state="+state); errCode(err) != "CONNECTOR_SIGNIN_ADDRESS" {
		t.Errorf("another connector: err = %v", err)
	}
	done, err := svc.FinishFromAddress(ctx, created.Key, " 127.0.0.1:3001/oauth/mcp/callback?code=code-1&state="+state+" ")
	if err != nil || done.Status != StatusConnected {
		t.Fatalf("pasted address = %+v, %v", done, err)
	}
	if _, err := svc.CompleteSignIn(ctx, state, "code-1", "", ""); errCode(err) != "CONNECTOR_SIGNIN_NOT_FOUND" {
		t.Fatalf("a state works one time: %v", err)
	}
}

func TestSignInRefusalAndServersWithoutSignIn(t *testing.T) {
	ctx := context.Background()
	svc := New(t.TempDir(), testBaseURL)
	open := newFakeServer(t, false)
	plain, err := svc.Create(ctx, Input{Name: "plain", Transport: TransportHTTP, URL: open.URL + "/mcp", Auth: AuthOAuth})
	if err != nil {
		t.Fatal(err)
	}
	if page, err := svc.StartSignIn(ctx, plain.ID); err != nil || page != "" {
		t.Fatalf("page = %q, %v", page, err)
	}
	if got, _ := svc.Get(ctx, plain.ID); got.Status != StatusConnected || got.SignedIn {
		t.Fatalf("plain = %+v", got)
	}

	locked := newFakeServer(t, true)
	guarded, err := svc.Create(ctx, Input{Name: "guarded", Transport: TransportHTTP, URL: locked.URL + "/mcp", Auth: AuthOAuth})
	if err != nil {
		t.Fatal(err)
	}
	page, err := svc.StartSignIn(ctx, guarded.ID)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := svc.CompleteSignIn(ctx, signInState(t, page), "", "", "access_denied"); errCode(err) != "CONNECTOR_SIGNIN_REFUSED" {
		t.Fatalf("refusal: %v", err)
	}
	if got, _ := svc.Get(ctx, guarded.ID); got.Status != StatusNeedsSignIn || got.SignedIn {
		t.Fatalf("after a refusal = %+v", got)
	}

	command, err := svc.Create(ctx, Input{Name: "missing", Transport: TransportStdio, Command: filepath.Join(t.TempDir(), "no-such-command")})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := svc.StartSignIn(ctx, command.ID); errCode(err) != "CONNECTOR_SIGNIN_NOT_SUPPORTED" {
		t.Fatalf("command sign-in: %v", err)
	}
	if tested, err := svc.Test(ctx, command.ID); err != nil || tested.Status != StatusUnavailable || tested.StatusStep != "start" {
		t.Fatalf("missing command = %+v, %v", tested, err)
	}
}

func TestAnExpiredTokenIsRenewedAndSaved(t *testing.T) {
	fake := newFakeServer(t, true)
	dir := t.TempDir()
	svc := New(dir, testBaseURL)
	ctx := context.Background()
	created, err := svc.Create(ctx, Input{Name: "fake", Transport: TransportHTTP, URL: fake.URL + "/mcp", Auth: AuthOAuth})
	if err != nil {
		t.Fatal(err)
	}
	page, err := svc.StartSignIn(ctx, created.ID)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := svc.CompleteSignIn(ctx, signInState(t, page), "code-1", "", ""); err != nil {
		t.Fatal(err)
	}
	svc.mu.Lock()
	svc.records[0].OAuth.Expiry = svc.now().Add(-time.Hour)
	delete(svc.sources, created.ID)
	svc.mu.Unlock()
	if tested, err := svc.Test(ctx, created.ID); err != nil || tested.Status != StatusConnected {
		t.Fatalf("after renewal = %+v, %v", tested, err)
	}
	raw, err := os.ReadFile(filepath.Join(dir, fileName))
	if err != nil || !strings.Contains(string(raw), "access-2") || !strings.Contains(string(raw), "refresh-2") {
		t.Fatalf("the renewed token is not in the file: %v", err)
	}
	if got := fake.lastRefresh.Load(); got != "refresh-1" || fake.registered.Load() != 1 {
		t.Fatalf("refresh used %v, registrations = %d", got, fake.registered.Load())
	}
}

func mustParse(t *testing.T, raw string) *url.URL {
	t.Helper()
	parsed, err := url.Parse(raw)
	if err != nil {
		t.Fatal(err)
	}
	return parsed
}

func TestSignInAgainOnlyWhenTheServerRefusesTheSavedToken(t *testing.T) {
	fake := newFakeServer(t, true)
	svc := New(t.TempDir(), testBaseURL)
	ctx := context.Background()
	created, err := svc.Create(ctx, Input{Name: "fake", Transport: TransportHTTP, URL: fake.URL + "/mcp", Auth: AuthOAuth})
	if err != nil {
		t.Fatal(err)
	}
	page, err := svc.StartSignIn(ctx, created.ID)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := svc.CompleteSignIn(ctx, signInState(t, page), "code-1", "", ""); err != nil {
		t.Fatal(err)
	}
	if page, err := svc.StartSignIn(ctx, created.ID); err != nil || page != "" {
		t.Fatalf("a start with a working sign-in = %q, %v", page, err)
	}
	if got, _ := svc.Get(ctx, created.ID); !got.SignedIn || got.Status != StatusConnected || fake.registered.Load() != 1 {
		t.Fatalf("after a start with a working sign-in = %+v, registrations %d", got, fake.registered.Load())
	}

	fake.minToken.Store(5)
	page, err = svc.StartSignIn(ctx, created.ID)
	if err != nil || page == "" {
		t.Fatalf("a start after the server refused the token = %q, %v", page, err)
	}
	if got, _ := svc.Get(ctx, created.ID); got.SignedIn || got.Status != StatusNeedsSignIn {
		t.Fatalf("while the new sign-in is open = %+v", got)
	}
	fake.minToken.Store(0)
	done, err := svc.CompleteSignIn(ctx, signInState(t, page), "code-2", "", "")
	if err != nil || !done.SignedIn || done.Status != StatusConnected {
		t.Fatalf("after the new sign-in = %+v, %v", done, err)
	}
}

func TestAnEditOfTheAddressCancelsAnOpenSignIn(t *testing.T) {
	first, second := newFakeServer(t, true), newFakeServer(t, true)
	svc := New(t.TempDir(), testBaseURL)
	ctx := context.Background()
	created, err := svc.Create(ctx, Input{Name: "fake", Transport: TransportHTTP, URL: first.URL + "/mcp", Auth: AuthOAuth})
	if err != nil {
		t.Fatal(err)
	}
	page, err := svc.StartSignIn(ctx, created.ID)
	if err != nil || page == "" {
		t.Fatalf("start = %q, %v", page, err)
	}
	if _, err := svc.Update(ctx, created.ID, Input{Name: "fake", Transport: TransportHTTP, URL: second.URL + "/mcp", Auth: AuthOAuth}); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.CompleteSignIn(ctx, signInState(t, page), "code-1", "", ""); err == nil {
		t.Fatal("a sign-in for the old address completed on the new one")
	}
	records, err := readFile(svc.path)
	if err != nil || len(records) != 1 || records[0].OAuth != nil || records[0].URL != second.URL+"/mcp" ||
		records[0].Status != StatusUnchecked || records[0].StatusStep != "" {
		t.Fatalf("records = %+v, %v", records, err)
	}
}

func TestAStatusErrorDoesNotShowTheHiddenPartOfTheAddress(t *testing.T) {
	svc := New(t.TempDir(), testBaseURL)
	ctx := context.Background()
	created, err := svc.Create(ctx, Input{Name: "down", Transport: TransportHTTP, URL: "http://127.0.0.1:1/mcp?api_key=SECRET-VALUE", Auth: AuthOAuth})
	if err != nil {
		t.Fatal(err)
	}
	tested, err := svc.Test(ctx, created.ID)
	if err != nil || tested.Status != StatusUnavailable || tested.StatusError == "" || strings.Contains(tested.StatusError, "SECRET-VALUE") {
		t.Fatalf("test = %+v, %v", tested, err)
	}
	if _, err := svc.StartSignIn(ctx, created.ID); err == nil || strings.Contains(err.Error(), "SECRET-VALUE") {
		t.Fatalf("start = %v", err)
	}
	if got, _ := svc.Get(ctx, created.ID); strings.Contains(got.StatusError, "SECRET-VALUE") {
		t.Fatalf("status after a start = %+v", got)
	}
}

func TestARefusalWithoutASignInChallengeIsNotReportedAsNoSignInNeeded(t *testing.T) {
	refuses := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		http.Error(w, "forbidden", http.StatusForbidden)
	}))
	defer refuses.Close()
	svc := New(t.TempDir(), testBaseURL)
	ctx := context.Background()
	created, err := svc.Create(ctx, Input{Name: "closed", Transport: TransportHTTP, URL: refuses.URL + "/mcp", Auth: AuthOAuth})
	if err != nil {
		t.Fatal(err)
	}
	page, err := svc.StartSignIn(ctx, created.ID)
	if err == nil || page != "" {
		t.Fatalf("start = %q, %v", page, err)
	}
	if got, _ := svc.Get(ctx, created.ID); got.Status != StatusUnavailable || got.SignedIn {
		t.Fatalf("after the refusal = %+v", got)
	}
}

func TestAServerThatDoesNotAnswerKeepsItsSignIn(t *testing.T) {
	fake := newFakeServer(t, true)
	svc := New(t.TempDir(), testBaseURL)
	ctx := context.Background()
	created, err := svc.Create(ctx, Input{Name: "fake", Transport: TransportHTTP, URL: fake.URL + "/mcp", Auth: AuthOAuth})
	if err != nil {
		t.Fatal(err)
	}
	page, err := svc.StartSignIn(ctx, created.ID)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := svc.CompleteSignIn(ctx, signInState(t, page), "code-1", "", ""); err != nil {
		t.Fatal(err)
	}
	expire := func() {
		svc.mu.Lock()
		svc.records[0].OAuth.Expiry = svc.now().Add(-time.Hour)
		delete(svc.sources, created.ID)
		svc.mu.Unlock()
	}
	kept := func(when string) {
		t.Helper()
		page, err := svc.StartSignIn(ctx, created.ID)
		if page != "" || errCode(err) != "CONNECTOR_UNAVAILABLE" {
			t.Fatalf("%s: start = %q, %v", when, page, err)
		}
		if got, _ := svc.Get(ctx, created.ID); !got.SignedIn || got.Status != StatusUnavailable {
			t.Fatalf("%s: connector = %+v", when, got)
		}
	}

	fake.down.Store(true)
	kept("server down")
	fake.down.Store(false)

	expire()
	fake.tokenError.Store("temporarily_unavailable")
	kept("renewal not possible now")

	fake.tokenError.Store("invalid_grant")
	if tested, err := svc.Test(ctx, created.ID); err != nil || tested.Status != StatusNeedsSignIn || tested.SignedIn {
		t.Fatalf("a refused renewal = %+v, %v", tested, err)
	}
	fake.tokenError.Store("")
	if page, err := svc.StartSignIn(ctx, created.ID); err != nil || page == "" {
		t.Fatalf("a start after a refused renewal = %q, %v", page, err)
	}
}

func TestATokenIsNotSavedOnAnAddressTheSignInDidNotStartFor(t *testing.T) {
	svc := New(t.TempDir(), testBaseURL)
	ctx := context.Background()
	created, err := svc.Create(ctx, httpInput("fake"))
	if err != nil {
		t.Fatal(err)
	}
	started, _ := svc.snapshot(created.ID)
	started.URL = "https://older.example.com/mcp"
	err = svc.saveToken(&started, &oauth2.Config{ClientID: "client-1"}, &oauth2.Token{AccessToken: "access-1"})
	if errCode(err) != "CONNECTOR_SIGNIN_STALE" {
		t.Fatalf("save on a changed address = %v", err)
	}
	if got, _ := svc.Get(ctx, created.ID); got.SignedIn {
		t.Fatalf("connector = %+v", got)
	}
}

func TestARenewalOfAReplacedSignInIsNotSaved(t *testing.T) {
	fake := newFakeServer(t, true)
	svc := New(t.TempDir(), testBaseURL)
	created := signInFake(t, svc, fake, Input{Name: "fake"})
	svc.mu.Lock()
	svc.records[0].OAuth.Expiry = svc.now().Add(-time.Hour)
	delete(svc.sources, created.ID)
	svc.mu.Unlock()
	old := svc.tokenSource(created.ID)
	svc.mu.Lock()
	next := *svc.records[0].OAuth
	next.AccessToken, next.RefreshToken, next.Expiry = "access-new", "refresh-new", svc.now().Add(time.Hour)
	svc.records[0].OAuth = &next
	delete(svc.sources, created.ID)
	svc.mu.Unlock()
	if svc.tokenSource(created.ID) == old {
		t.Fatal("the new sign-in did not get its own source")
	}
	if _, err := old.Token(); err != nil {
		t.Fatal(err)
	}
	if got := svc.records[0].OAuth; got.AccessToken != "access-new" || got.RefreshToken != "refresh-new" {
		t.Fatalf("the late renewal replaced the new sign-in: %+v", got)
	}
	svc.mu.Lock()
	svc.records[0].OAuth.Expiry = svc.now().Add(-time.Hour)
	delete(svc.sources, created.ID)
	svc.mu.Unlock()
	late := svc.tokenSource(created.ID)
	svc.mu.Lock()
	svc.records[0].OAuth.Expiry = svc.now().Add(time.Hour)
	delete(svc.sources, created.ID)
	svc.mu.Unlock()
	svc.tokenSource(created.ID)
	fake.tokenError.Store("invalid_grant")
	if _, err := late.Token(); err == nil {
		t.Fatal("the refused renewal gave a token")
	}
	if svc.records[0].OAuth == nil {
		t.Fatal("a refused renewal of a replaced sign-in signed the new one out")
	}
}

func TestARefusedTokenIsRenewedOnceBeforeTheUserIsAsked(t *testing.T) {
	fake := newFakeServer(t, true)
	svc, _ := newProxiedService(t)
	ctx := context.Background()
	signInFake(t, svc, fake, Input{Name: "fake"})
	entry := svc.ForSession(ctx, SessionInput{SessionID: "ao-12"})[0]
	call := `{"jsonrpc":"2.0","id":7,"method":"tools/list"}`

	fake.minToken.Store(2)
	status, body := proxyPost(t, entry.URL, entry.Headers["Authorization"], call)
	if status != http.StatusOK || strings.Contains(body, "needs sign-in") {
		t.Fatalf("a call after the server dropped the token = %d %s", status, body)
	}
	if got := svc.records[0].OAuth; got == nil || got.AccessToken != "access-2" || fake.lastRefresh.Load() != "refresh-1" {
		t.Fatalf("the token was not renewed: %+v, refresh %v", got, fake.lastRefresh.Load())
	}
	if tested, err := svc.Test(ctx, "fake"); err != nil || tested.Status != StatusConnected {
		t.Fatalf("test after the renewal = %+v, %v", tested, err)
	}

	fake.minToken.Store(9)
	if _, body := proxyPost(t, entry.URL, entry.Headers["Authorization"], call); !strings.Contains(body, "needs sign-in") {
		t.Fatalf("a call the server refuses with a new token too = %s", body)
	}
	if got, _ := svc.Get(ctx, "fake"); got.Status != StatusNeedsSignIn {
		t.Fatalf("status = %s", got.Status)
	}
}

func TestOnlyAnAutomaticSignInCanBeSignedOut(t *testing.T) {
	svc := New(t.TempDir(), testBaseURL)
	ctx := context.Background()
	if _, err := svc.Create(ctx, Input{Name: "files", Transport: TransportStdio, Command: "npx"}); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.SignOut(ctx, "files"); errCode(err) != "CONNECTOR_SIGNIN_NOT_SUPPORTED" {
		t.Fatalf("sign out of a command = %v", err)
	}
	if got, _ := svc.Get(ctx, "files"); got.Status != StatusUnchecked {
		t.Fatalf("status = %s", got.Status)
	}
}

func TestTwoCallsThatAreRefusedTogetherRenewTheTokenOnce(t *testing.T) {
	fake := newFakeServer(t, true)
	svc := New(t.TempDir(), testBaseURL)
	created := signInFake(t, svc, fake, Input{Name: "fake"})
	if !svc.renew(created.ID, "Bearer access-1") {
		t.Fatal("the first refused call did not start a renewal")
	}
	renewing := svc.tokenSource(created.ID)
	if !svc.renew(created.ID, "Bearer access-1") || svc.tokenSource(created.ID) != renewing {
		t.Fatal("the second refused call replaced the renewal of the first")
	}
	if _, err := renewing.Token(); err != nil || svc.records[0].OAuth.AccessToken != "access-2" || fake.tokenCalls.Load() != 2 {
		t.Fatalf("after the renewal = %+v, %v, token calls %d", svc.records[0].OAuth, err, fake.tokenCalls.Load())
	}
	if !svc.renew(created.ID, "Bearer access-1") || svc.records[0].OAuth.AccessToken != "access-2" || svc.tokenSource(created.ID) != renewing {
		t.Fatal("a late refused call with the old token started another renewal")
	}
}

func TestARefusedSignInSaysWhyAndAPastedAddressNeedsNoScheme(t *testing.T) {
	fake := newFakeServer(t, true)
	svc := New(t.TempDir(), testBaseURL)
	ctx := context.Background()
	created, err := svc.Create(ctx, Input{Name: "fake", Transport: TransportHTTP, URL: fake.URL + "/mcp", Auth: AuthOAuth})
	if err != nil {
		t.Fatal(err)
	}
	page, err := svc.StartSignIn(ctx, created.ID)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := svc.CompleteSignIn(ctx, signInState(t, page), "", "", "access_denied"); errCode(err) != "CONNECTOR_SIGNIN_REFUSED" {
		t.Fatalf("a refused sign-in = %v", err)
	}
	if got, _ := svc.Get(ctx, created.ID); got.StatusStep != "sign-in" || !strings.Contains(got.StatusError, "access_denied") {
		t.Fatalf("status after a refusal = %+v", got)
	}

	page, err = svc.StartSignIn(ctx, created.ID)
	if err != nil {
		t.Fatal(err)
	}
	pasted := strings.TrimPrefix(testBaseURL, "http://") + callbackPath + "?code=code-1&state=" + signInState(t, page) + "&iss=" + fake.URL
	if done, err := svc.FinishFromAddress(ctx, created.ID, pasted); err != nil || !done.SignedIn {
		t.Fatalf("a pasted address without a scheme = %+v, %v", done, err)
	}
}

func TestAServerThatAsksForSignInAfterInitializeGetsASignIn(t *testing.T) {
	fake := newFakeServer(t, true)
	fake.lateSignIn.Store(true)
	svc := New(t.TempDir(), testBaseURL)
	ctx := context.Background()
	created, err := svc.Create(ctx, Input{Name: "fake", Transport: TransportHTTP, URL: fake.URL + "/mcp", Auth: AuthOAuth})
	if err != nil {
		t.Fatal(err)
	}
	page, err := svc.StartSignIn(ctx, created.ID)
	if err != nil || page == "" {
		t.Fatalf("start = %q, %v", page, err)
	}
	done, err := svc.CompleteSignIn(ctx, signInState(t, page), "code-1", "", "")
	if err != nil || !done.SignedIn || done.Status != StatusConnected {
		t.Fatalf("after the sign-in = %+v, %v", done, err)
	}
}

// newRootServer serves MCP at "/" and names signIn as its sign-in server and itself as advertised, like
// a server whose address is a bare host. With hint "" its refusal does not say where the metadata is, so
// only the default location finds it; "bearer" names it in the Bearer challenge; "basic first" also sends
// an earlier Basic challenge that names a wrong location. It also repeats the sign-in server's metadata at its own host, so a
// sign-in that ignores its resource metadata fails the issuer check instead of passing by chance.
func newRootServer(t *testing.T, signIn *fakeServer, advertised func(root string) string, hint string) *httptest.Server {
	t.Helper()
	server := mcp.NewServer(&mcp.Implementation{Name: "root", Version: "1"}, nil)
	mcp.AddTool(server, &mcp.Tool{Name: "echo", Description: "Echo the text"},
		func(_ context.Context, _ *mcp.CallToolRequest, in echoInput) (*mcp.CallToolResult, any, error) {
			return &mcp.CallToolResult{Content: []mcp.Content{&mcp.TextContent{Text: in.Text}}}, nil, nil
		})
	streamable := mcp.NewStreamableHTTPHandler(func(*http.Request) *mcp.Server { return server }, nil)
	var root *httptest.Server
	mux := http.NewServeMux()
	mux.HandleFunc("/{$}", func(w http.ResponseWriter, r *http.Request) {
		if !strings.HasPrefix(r.Header.Get("Authorization"), "Bearer access-") {
			if hint == "basic first" {
				w.Header().Add("WWW-Authenticate", `Basic realm="root", resource_metadata="`+root.URL+`/wrong-metadata"`)
			}
			if hint == "" {
				w.Header().Add("WWW-Authenticate", "Bearer")
			} else {
				w.Header().Add("WWW-Authenticate", `Bearer resource_metadata="`+root.URL+`/.well-known/oauth-protected-resource"`)
			}
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		streamable.ServeHTTP(w, r)
	})
	mux.HandleFunc("/.well-known/oauth-protected-resource", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"resource": advertised(root.URL), "authorization_servers": []string{signIn.URL}})
	})
	mux.HandleFunc("/.well-known/oauth-authorization-server", func(w http.ResponseWriter, r *http.Request) {
		resp, err := http.Get(signIn.URL + r.URL.Path)
		if err != nil {
			w.WriteHeader(http.StatusBadGateway)
			return
		}
		defer resp.Body.Close()
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.Copy(w, resp.Body)
	})
	root = httptest.NewServer(mux)
	t.Cleanup(root.Close)
	return root
}

func TestABareHostSignsInWhereItsMetadataSaysWithOrWithoutTheSlash(t *testing.T) {
	withSlash := func(root string) string { return root + "/" }
	withoutSlash := func(root string) string { return root }
	for _, tc := range []struct {
		name              string
		saved, advertised func(root string) string
		hint              string
	}{
		{"saved without, advertised with", withoutSlash, withSlash, "bearer"},
		{"saved without, advertised with, no hint", withoutSlash, withSlash, ""},
		{"saved without, advertised with, Basic hint first", withoutSlash, withSlash, "basic first"},
		{"saved with, advertised without", withSlash, withoutSlash, "bearer"},
		{"saved and advertised without", withoutSlash, withoutSlash, "bearer"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			signIn := newFakeServer(t, true)
			root := newRootServer(t, signIn, tc.advertised, tc.hint)
			svc := New(t.TempDir(), testBaseURL)
			ctx := context.Background()
			created, err := svc.Create(ctx, Input{Name: "root", Transport: TransportHTTP, URL: tc.saved(root.URL), Auth: AuthOAuth})
			if err != nil {
				t.Fatal(err)
			}
			page, err := svc.StartSignIn(ctx, created.ID)
			if err != nil || !strings.HasPrefix(page, signIn.URL+"/authorize?") {
				t.Fatalf("page = %q, %v", page, err)
			}
			if got := mustParse(t, page).Query().Get("resource"); got != tc.advertised(root.URL) {
				t.Fatalf("resource = %q, want %q", got, tc.advertised(root.URL))
			}
			done, err := svc.CompleteSignIn(ctx, signInState(t, page), "code-1", "", "")
			if err != nil || done.Status != StatusConnected || len(done.Tools) != 1 || done.Tools[0] != "echo" {
				t.Fatalf("after the sign-in = %+v, %v", done, err)
			}
			if done.URL != tc.saved(root.URL) {
				t.Fatalf("the saved address changed to %q", done.URL)
			}
		})
	}
}

func TestCallsAtTheSameTimeRenewAnExpiredTokenOnce(t *testing.T) {
	fake := newFakeServer(t, true)
	svc := New(t.TempDir(), testBaseURL)
	created := signInFake(t, svc, fake, Input{Name: "fake"})
	if !svc.renew(created.ID, "Bearer access-1") {
		t.Fatal("no renewal was started")
	}
	var calls sync.WaitGroup
	tokens := make([]string, 8)
	for i := range tokens {
		calls.Go(func() {
			if i%2 == 0 {
				svc.renew(created.ID, "Bearer access-1")
			}
			if token, err := svc.tokenSource(created.ID).Token(); err == nil {
				tokens[i] = token.AccessToken
			}
		})
	}
	calls.Wait()
	for _, token := range tokens {
		if token != "access-2" {
			t.Fatalf("tokens = %v", tokens)
		}
	}
	if got := svc.records[0].OAuth; fake.tokenCalls.Load() != 2 || got.AccessToken != "access-2" || got.RefreshToken != "refresh-2" {
		t.Fatalf("token calls %d, saved %+v", fake.tokenCalls.Load(), got)
	}
}

func TestARenewedTokenSurvivesAFailedSaveOfTheFile(t *testing.T) {
	fake := newFakeServer(t, true)
	svc := New(t.TempDir(), testBaseURL)
	created := signInFake(t, svc, fake, Input{Name: "fake"})
	if !svc.renew(created.ID, "Bearer access-1") {
		t.Fatal("no renewal was started")
	}
	blocked := filepath.Join(t.TempDir(), "a-file")
	if err := os.WriteFile(blocked, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	svc.mu.Lock()
	good := svc.path
	svc.path = filepath.Join(blocked, "connectors.json")
	svc.mu.Unlock()
	if token, err := svc.tokenSource(created.ID).Token(); err != nil || token.AccessToken != "access-2" {
		t.Fatalf("token while the file cannot be written = %+v, %v", token, err)
	}
	if got := svc.records[0].OAuth; got.RefreshToken != "refresh-1" {
		t.Fatalf("the file state changed while it could not be written: %+v", got)
	}
	svc.mu.Lock()
	svc.path = good
	svc.mu.Unlock()
	if token, err := svc.tokenSource(created.ID).Token(); err != nil || token.AccessToken != "access-2" {
		t.Fatalf("token after the file can be written again = %+v, %v", token, err)
	}
	if got := svc.records[0].OAuth; fake.tokenCalls.Load() != 2 || got.AccessToken != "access-2" || got.RefreshToken != "refresh-2" {
		t.Fatalf("token calls %d, saved %+v: the next call must save the renewed token and renew nothing", fake.tokenCalls.Load(), got)
	}
}

func TestACallbackPageThatLoadsAgainStillKnowsItsSignIn(t *testing.T) {
	fake := newFakeServer(t, true)
	svc := New(t.TempDir(), testBaseURL)
	ctx := context.Background()
	created, err := svc.Create(ctx, Input{Name: "fake", Transport: TransportHTTP, URL: fake.URL + "/mcp", Auth: AuthOAuth})
	if err != nil {
		t.Fatal(err)
	}
	page, err := svc.StartSignIn(ctx, created.ID)
	if err != nil {
		t.Fatal(err)
	}
	state := signInState(t, page)
	if _, ok := svc.SignedInBy(ctx, state); ok {
		t.Fatal("a sign-in that is still open reads as done")
	}
	if _, err := svc.CompleteSignIn(ctx, state, "code-1", "", ""); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.CompleteSignIn(ctx, state, "code-1", "", ""); err == nil {
		t.Fatal("a state completed a sign-in two times")
	}
	if done, ok := svc.SignedInBy(ctx, state); !ok || done.ID != created.ID {
		t.Fatalf("the finished sign-in = %+v, %v", done, ok)
	}
	if _, ok := svc.SignedInBy(ctx, "other"); ok {
		t.Fatal("an unknown state reads as done")
	}
}

func TestASignOutEndsASignInThatIsStillOpen(t *testing.T) {
	fake := newFakeServer(t, true)
	svc := New(t.TempDir(), testBaseURL)
	ctx := context.Background()
	created := signInFake(t, svc, fake, Input{Name: "fake"})
	fake.minToken.Store(9)
	page, err := svc.StartSignIn(ctx, created.ID)
	if err != nil || page == "" {
		t.Fatalf("start = %q, %v", page, err)
	}
	fake.minToken.Store(0)
	if _, err := svc.SignOut(ctx, created.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.CompleteSignIn(ctx, signInState(t, page), "code-2", "", ""); err == nil {
		t.Fatal("a sign-in completed after the sign-out")
	}
	if got, _ := svc.Get(ctx, created.ID); got.SignedIn {
		t.Fatalf("connector = %+v", got)
	}
}

func TestASignInReachesItsOwnServerAndPublicAddressesOnly(t *testing.T) {
	var localCalls atomic.Int32
	local := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		localCalls.Add(1)
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusCreated)
		_, _ = io.WriteString(w, `{"client_id":"client-1","access_token":"access-1","token_type":"Bearer"}`)
	}))
	t.Cleanup(local.Close)
	const own = "https://example.com"
	for _, tc := range []struct {
		name, named string
		refused     bool
	}{
		{"its own server", own, false},
		{"a local address", local.URL, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			localCalls.Store(0)
			var named atomic.Value
			named.Store(tc.named)
			writeJSON := func(w http.ResponseWriter, status int, body any) {
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(status)
				_ = json.NewEncoder(w).Encode(body)
			}
			mux := http.NewServeMux()
			mux.HandleFunc("/mcp", func(w http.ResponseWriter, _ *http.Request) {
				w.Header().Set("WWW-Authenticate", `Bearer resource_metadata="`+own+`/.well-known/oauth-protected-resource"`)
				w.WriteHeader(http.StatusUnauthorized)
			})
			mux.HandleFunc("/.well-known/oauth-protected-resource", func(w http.ResponseWriter, _ *http.Request) {
				writeJSON(w, http.StatusOK, map[string]any{"resource": own + "/mcp", "authorization_servers": []string{own}})
			})
			mux.HandleFunc("/.well-known/oauth-authorization-server", func(w http.ResponseWriter, _ *http.Request) {
				writeJSON(w, http.StatusOK, map[string]any{
					"issuer": own, "authorization_endpoint": own + "/authorize", "token_endpoint": own + "/token",
					"registration_endpoint": named.Load().(string) + "/register", "response_types_supported": []string{"code"},
					"grant_types_supported": []string{"authorization_code", "refresh_token"}, "code_challenge_methods_supported": []string{"S256"},
					"token_endpoint_auth_methods_supported": []string{"none"},
				})
			})
			mux.HandleFunc("/register", func(w http.ResponseWriter, _ *http.Request) {
				writeJSON(w, http.StatusCreated, map[string]any{"client_id": "client-1"})
			})
			mux.HandleFunc("/token", func(w http.ResponseWriter, _ *http.Request) {
				writeJSON(w, http.StatusOK, map[string]any{"access_token": "access-2", "token_type": "Bearer"})
			})
			server := httptest.NewTLSServer(mux)
			t.Cleanup(server.Close)
			transport := server.Client().Transport.(*http.Transport).Clone()
			transport.DialContext = func(ctx context.Context, network, address string) (net.Conn, error) {
				if address == "example.com:443" {
					address = server.Listener.Addr().String()
				}
				return (&net.Dialer{}).DialContext(ctx, network, address)
			}
			svc := New(t.TempDir(), testBaseURL)
			svc.http = &http.Client{Transport: transport, Timeout: 10 * time.Second}
			ctx := context.Background()
			created, err := svc.Create(ctx, Input{Name: "remote", Transport: TransportHTTP, URL: own + "/mcp", Auth: AuthOAuth})
			if err != nil {
				t.Fatal(err)
			}
			page, err := svc.StartSignIn(ctx, created.ID)
			if tc.refused && err == nil || !tc.refused && !strings.HasPrefix(page, own+"/authorize?") {
				t.Errorf("sign-in page = %q, %v", page, err)
			}
			if _, err := svc.SignOut(ctx, created.ID); err != nil {
				t.Fatal(err)
			}
			svc.mu.Lock()
			svc.records[0].OAuth = &oauthToken{TokenURL: tc.named + "/token", RefreshToken: "refresh-1", Expiry: svc.now().Add(-time.Hour)}
			svc.mu.Unlock()
			token, err := svc.tokenSource(created.ID).Token()
			if tc.refused && err == nil || !tc.refused && (err != nil || token.AccessToken != "access-2") {
				t.Errorf("renewed token = %+v, %v", token, err)
			}
			named.Store(own)
			if page, err := svc.StartSignIn(ctx, created.ID); err != nil || !strings.HasPrefix(page, own+"/authorize?") {
				t.Errorf("sign-in page once the server names its own endpoints = %q, %v", page, err)
			}
			if got := localCalls.Load(); got != 0 {
				t.Errorf("the local address got %d requests", got)
			}
		})
	}
}

func TestSignInMetadataIsNotReadFromALocalAddress(t *testing.T) {
	var localCalls atomic.Int32
	local := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { localCalls.Add(1) }))
	t.Cleanup(local.Close)
	svc := New(t.TempDir(), testBaseURL)
	header := http.Header{"Www-Authenticate": {`Bearer resource_metadata="` + local.URL + `/metadata"`}}
	address := mustParse(t, "https://example.com")
	if got, _ := svc.advertisedAddress(context.Background(), &record{URL: address.String()}, address, header); got != address {
		t.Errorf("address = %s, want it unchanged", got)
	}
	if got := localCalls.Load(); got != 0 {
		t.Errorf("the local address got %d requests", got)
	}
}

func TestOnlyAConnectorOnThisComputerSignsInAtALocalAddress(t *testing.T) {
	daemon := mustParse(t, testBaseURL)
	for _, tc := range []struct {
		address        string
		onThisComputer bool
		allowed        bool
	}{
		{"93.184.216.34:443", false, true},
		{"[2606:4700:4700::1111]:443", false, true},
		{"10.0.0.1:443", false, false},
		{"100.64.0.1:443", false, false},
		{"[fc00::1]:443", false, false},
		{"127.0.0.1:8080", false, false},
		{"[::1]:8080", false, false},
		{"[::ffff:127.0.0.1]:8080", false, false},
		{"0.0.0.0:8080", false, false},
		{"[::]:8080", false, false},
		{"[::%lo]:8080", false, false},
		{"[::1%lo]:8080", false, false},
		{"169.254.169.254:80", false, false},
		{"[fe80::1]:443", false, false},
		{"224.0.0.1:443", false, false},
		{"127.0.0.1:8080", true, true},
		{"[::1]:8080", true, true},
		{"93.184.216.34:443", true, true},
		{"169.254.169.254:80", true, false},
		{"192.168.1.1:443", true, false},
		{"0.0.0.0:8080", true, false},
		{"127.0.0.1:3001", true, false},
		{"[::1]:3001", true, false},
	} {
		if err := signInAddressAllowed(tc.address, tc.onThisComputer, daemon); (err == nil) != tc.allowed {
			t.Errorf("%s on this computer=%v: %v", tc.address, tc.onThisComputer, err)
		}
	}
}

func TestASignInStillUsesAConfiguredProxy(t *testing.T) {
	var proxied atomic.Int32
	proxy := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { proxied.Add(1) }))
	t.Cleanup(proxy.Close)
	svc := New(t.TempDir(), testBaseURL)
	svc.http = &http.Client{Transport: &http.Transport{Proxy: http.ProxyURL(mustParse(t, proxy.URL))}}
	resp, err := svc.signInClient(&record{URL: "https://example.com/mcp"}).Get("http://sign-in.example.com/token")
	if err != nil || proxied.Load() != 1 {
		t.Fatalf("through the proxy = %v, %d requests", err, proxied.Load())
	}
	_ = resp.Body.Close()
	svc.http = &http.Client{Transport: &http.Transport{Proxy: func(*http.Request) (*url.URL, error) {
		return nil, io.ErrUnexpectedEOF
	}}}
	resp, err = svc.signInClient(&record{URL: "https://example.com/mcp"}).Get("http://127.0.0.1:1/token")
	if err == nil {
		_ = resp.Body.Close()
	}
	if err == nil || !strings.Contains(err.Error(), io.ErrUnexpectedEOF.Error()) {
		t.Errorf("a proxy that cannot be chosen = %v, want its own error", err)
	}
}

func TestASignInRecognizesItsOwnServerByEffectivePort(t *testing.T) {
	for _, tc := range []struct {
		connector, endpoint string
		own                 bool
	}{
		{"https://192.168.1.20/mcp", "https://192.168.1.20/token", true},
		{"https://192.168.1.20/mcp", "https://192.168.1.20:443/token", true},
		{"https://192.168.1.20:443/mcp", "https://192.168.1.20/token", true},
		{"http://127.0.0.1/mcp", "http://127.0.0.1:80/token", true},
		{"https://[fd00::20]/mcp", "https://[fd00::20]:443/token", true},
		{"https://192.168.1.20/mcp", "https://192.168.1.20:8443/token", false},
		{"https://192.168.1.20/mcp", "http://192.168.1.20:443/token", false},
		{"https://192.168.1.20/mcp", "https://192.168.1.21/token", false},
	} {
		reached := false
		svc := New(t.TempDir(), testBaseURL)
		svc.http = &http.Client{Transport: roundTrip(func(*http.Request) (*http.Response, error) {
			reached = true
			return &http.Response{StatusCode: http.StatusOK, Body: http.NoBody}, nil
		})}
		ctx, cancel := context.WithCancel(context.Background())
		if !tc.own {
			cancel() // The other transport is real: keep it from connecting.
		}
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, tc.endpoint, http.NoBody)
		if err != nil {
			t.Fatal(err)
		}
		resp, err := svc.signInClient(&record{URL: tc.connector}).Do(req)
		cancel()
		if err == nil {
			_ = resp.Body.Close()
		}
		if reached != tc.own {
			t.Errorf("%s from %s: own server = %v, want %v (%v)", tc.endpoint, tc.connector, reached, tc.own, err)
		}
	}
}
