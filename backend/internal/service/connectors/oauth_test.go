package connectors

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"maps"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"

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
	t.Run("local", func(t *testing.T) { testRenewalSaveRetry(t, false, false) })
	t.Run("cloud only", func(t *testing.T) { testRenewalSaveRetry(t, true, false) })
	t.Run("cloud then shutdown", func(t *testing.T) { testRenewalSaveRetry(t, true, true) })
}

func testRenewalSaveRetry(t *testing.T, cloud, shutdown bool) {
	dir := t.TempDir()
	fake := newFakeServer(t, true)
	svc := New(dir, testBaseURL)
	created := signInFake(t, svc, fake, Input{Name: "fake"})
	if !svc.renew(created.ID, "Bearer access-1") {
		t.Fatal("no renewal was started")
	}
	if cloud {
		// Only the synthetic connector is public. The token provider stays on loopback.
		svc.lookupIP = syntheticLookup
		svc.records[0].URL = "https://docs.example.test/mcp"
	}
	checkToken := func() {
		t.Helper()
		if cloud {
			export, err := svc.CloudExport(t.Context(), true)
			if err != nil || len(export) != 1 || export[0].Headers["Authorization"] != "Bearer access-2" {
				t.Fatalf("cloud renewal failed: %v", err)
			}
			return
		}
		if token, err := svc.tokenSource(created.ID).Token(); err != nil || token.AccessToken != "access-2" {
			t.Fatalf("local renewal failed: %v", err)
		}
	}
	blocked := filepath.Join(t.TempDir(), "a-file")
	if err := os.WriteFile(blocked, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	svc.mu.Lock()
	good := svc.path
	svc.path = filepath.Join(blocked, "connectors.json")
	svc.mu.Unlock()
	checkToken()
	if got := svc.records[0].OAuth; got.RefreshToken != "refresh-1" {
		t.Fatalf("the file state changed while it could not be written: %+v", got)
	}
	svc.mu.Lock()
	svc.path = good
	svc.mu.Unlock()
	if !shutdown {
		checkToken()
	} else if err := svc.CloseCloudRenewals(t.Context()); err != nil {
		t.Fatal(err)
	}
	saved, err := New(dir, testBaseURL).snapshot(created.ID)
	if err != nil || saved.OAuth == nil || saved.OAuth.AccessToken != "access-2" || saved.OAuth.RefreshToken != "refresh-2" || fake.tokenCalls.Load() != 2 {
		t.Fatalf("the next call or shutdown must persist the rotation without renewing again, token calls %d, reload error %v", fake.tokenCalls.Load(), err)
	}
}

func unsavedRotation(t *testing.T) (*Service, *savingSource) {
	t.Helper()
	svc := New(t.TempDir(), testBaseURL)
	created, err := svc.Create(t.Context(), httpInput("docs"))
	if err != nil {
		t.Fatal(err)
	}
	if err := svc.saveToken(&svc.records[0], &oauth2.Config{}, &oauth2.Token{AccessToken: "old", RefreshToken: "spent"}); err != nil {
		t.Fatal(err)
	}
	source := svc.tokenSource(created.ID)
	source.token.RefreshToken, source.unsaved = "rotated", true
	return svc, source
}

func TestShutdownReportsARenewedTokenItCannotSave(t *testing.T) {
	svc, _ := unsavedRotation(t)
	svc.path = filepath.Join(svc.path, "connectors.json")
	if err := svc.CloseCloudRenewals(t.Context()); err == nil {
		t.Error("shutdown did not report a sign-in it could not save")
	}
}

func TestShutdownNeverSavesARenewedTokenAfterItReturns(t *testing.T) {
	svc, source := unsavedRotation(t)
	before, err := os.ReadFile(svc.path)
	if err != nil {
		t.Fatal(err)
	}
	ctx, expire := context.WithCancel(t.Context())
	closed := make(chan error, 1)
	source.mu.Lock()
	go func() { closed <- svc.CloseCloudRenewals(ctx) }()
	time.Sleep(20 * time.Millisecond)
	svc.mu.Lock()
	source.mu.Unlock()
	time.Sleep(20 * time.Millisecond)
	expire()
	if err := <-closed; !errors.Is(err, context.Canceled) {
		t.Errorf("shutdown past its deadline returned %v", err)
	}
	svc.mu.Unlock()
	source.mu.Lock()
	defer source.mu.Unlock()
	after, err := os.ReadFile(svc.path)
	if err != nil || !bytes.Equal(before, after) {
		t.Errorf("the file changed after shutdown returned: %v", err)
	}
}

func TestNoRenewalSpendsAGrantOnceShutdownBegins(t *testing.T) {
	svc, source := unsavedRotation(t)
	source.token.Expiry, source.unsaved = time.Now().Add(-time.Minute), false
	var calls atomic.Int32
	svc.http.Transport = roundTrip(func(*http.Request) (*http.Response, error) {
		calls.Add(1)
		return nil, errors.New("contacted")
	})
	rec := svc.records[0]
	ctx, expire := context.WithCancel(t.Context())
	closed := make(chan error, 1)
	admitted := make(chan bool, 1)
	svc.mu.Lock()
	go func() {
		_, renewal := svc.startCloudRenewal(t.Context(), rec, source, true)
		if renewal != nil {
			<-renewal
		}
		admitted <- renewal != nil
	}()
	time.Sleep(20 * time.Millisecond)
	go func() { closed <- svc.CloseCloudRenewals(ctx) }()
	time.Sleep(20 * time.Millisecond)
	expire()
	if err := <-closed; !errors.Is(err, context.Canceled) {
		t.Errorf("shutdown past its deadline returned %v", err)
	}
	svc.mu.Unlock()
	if <-admitted {
		t.Error("a Cloud renewal started after shutdown returned")
	}
	if token, err := source.Token(); err == nil {
		t.Errorf("a local renewal after shutdown returned %+v", token)
	}
	if calls.Load() != 0 {
		t.Errorf("the provider was contacted %d times after shutdown", calls.Load())
	}
}

func rotatingRecord(svc *Service, id string) record {
	svc.mu.Lock()
	defer svc.mu.Unlock()
	i := svc.index(id)
	svc.records[i].OAuth = &oauthToken{ClientID: "c", TokenURL: "https://provider.example.test/token", AuthStyle: int(oauth2.AuthStyleInParams),
		AccessToken: "old", RefreshToken: "single-use", Expiry: time.Now().Add(-time.Minute)}
	return svc.records[i]
}

func setFilePath(svc *Service, path string) {
	svc.mu.Lock()
	defer svc.mu.Unlock()
	svc.path = path
}

func savedGrant(t *testing.T, dir, id string) string {
	t.Helper()
	rec, err := New(dir, testBaseURL).snapshot(id)
	if err != nil || rec.OAuth == nil {
		t.Fatalf("no saved sign-in: %v", err)
	}
	return rec.OAuth.RefreshToken
}

func TestARotatedGrantSurvivesAReplacementThatCouldNotBeSaved(t *testing.T) {
	for _, change := range []string{"retarget", "sign in again"} {
		t.Run(change, func(t *testing.T) {
			dir := t.TempDir()
			svc := New(dir, testBaseURL)
			created, err := svc.Create(t.Context(), httpInput("docs"))
			if err != nil {
				t.Fatal(err)
			}
			rec := rotatingRecord(svc, created.ID)
			var grant atomic.Value
			grant.Store("single-use")
			arrived, answer := make(chan struct{}), make(chan struct{})
			provider := rotatingProvider(&grant, nil, 0)
			svc.http.Transport = roundTrip(func(req *http.Request) (*http.Response, error) {
				close(arrived)
				<-answer
				return provider(req)
			})
			_, renewal := svc.startCloudRenewal(t.Context(), rec, svc.tokenSource(created.ID), true)
			<-arrived
			good := svc.path
			setFilePath(svc, filepath.Join(good, "connectors.json"))
			if change == "retarget" {
				moved := httpInput("docs")
				moved.URL = "https://moved.example.test/mcp"
				_, err = svc.Update(t.Context(), created.ID, moved)
			} else {
				err = svc.saveToken(&rec, &oauth2.Config{}, &oauth2.Token{AccessToken: "replacement", RefreshToken: "new-grant"})
			}
			if err == nil {
				t.Fatal("the edit was saved")
			}
			setFilePath(svc, good)
			close(answer)
			<-renewal
			if err := svc.CloseCloudRenewals(t.Context()); err != nil {
				t.Fatal(err)
			}
			if got := savedGrant(t, dir, created.ID); got != "rotated" {
				t.Errorf("saved grant = %q", got)
			}
		})
	}
}

func TestShutdownSavesARotatedGrantWhileAnotherProviderStalls(t *testing.T) {
	for _, stalled := range []string{"cloud", "local"} {
		t.Run(stalled, func(t *testing.T) {
			svc, source := unsavedRotation(t)
			dir, good := filepath.Dir(svc.path), svc.path
			created, err := svc.Create(t.Context(), httpInput("stalled"))
			if err != nil {
				t.Fatal(err)
			}
			rec := rotatingRecord(svc, created.ID)
			arrived, answer := make(chan struct{}), make(chan struct{})
			svc.http.Transport = roundTrip(func(*http.Request) (*http.Response, error) {
				close(arrived)
				<-answer
				return nil, errors.New("stalled")
			})
			finished := make(chan struct{})
			go func() {
				defer close(finished)
				other := svc.tokenSource(created.ID)
				if stalled == "local" {
					_, _ = other.Token()
				} else if _, renewal := svc.startCloudRenewal(t.Context(), rec, other, true); renewal != nil {
					<-renewal
				}
			}()
			<-arrived
			setFilePath(svc, filepath.Join(good, "connectors.json"))
			ctx, expire := context.WithCancel(t.Context())
			closed := make(chan error, 1)
			go func() { closed <- svc.CloseCloudRenewals(ctx) }()
			time.Sleep(20 * time.Millisecond)
			setFilePath(svc, good)
			for range 500 {
				if savedGrant(t, dir, source.id) == "rotated" {
					break
				}
				time.Sleep(10 * time.Millisecond)
			}
			expire()
			if err := <-closed; !errors.Is(err, context.Canceled) {
				t.Errorf("shutdown past its deadline returned %v", err)
			}
			if got := savedGrant(t, dir, source.id); got != "rotated" {
				t.Errorf("saved grant = %q", got)
			}
			close(answer)
			<-finished
		})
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

func TestCloudRenewalPreservesRotationAcrossEditsOnlyForSameSignIn(t *testing.T) {
	for _, change := range []string{"rename", "disable", "scope", "replace"} {
		t.Run(change, func(t *testing.T) {
			dir := t.TempDir()
			svc := New(dir, testBaseURL)
			svc.lookupIP = syntheticLookup
			created, err := svc.Create(t.Context(), httpInput("docs"))
			if err != nil {
				t.Fatal(err)
			}
			// Hold the provider response until the edit commits.
			provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				edit := httpInput("renamed")
				var err error
				switch change {
				case "disable":
					_, err = svc.SetEnabled(t.Context(), created.ID, false)
				case "replace":
					rec, _ := svc.snapshot(created.ID)
					err = svc.saveToken(&rec, &oauth2.Config{}, &oauth2.Token{AccessToken: "replacement", RefreshToken: "new-grant"})
				default:
					if change == "scope" {
						edit.ProjectIDs = []string{"one"}
					}
					_, err = svc.Update(t.Context(), created.ID, edit)
				}
				if err != nil {
					t.Error(err)
				}
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"access_token":"renewed","refresh_token":"rotated","token_type":"Bearer","expires_in":3600}`))
			}))
			defer provider.Close()
			svc.records[0].OAuth = &oauthToken{ClientID: "c", TokenURL: provider.URL, AccessToken: "old", RefreshToken: "r", Expiry: time.Now().Add(5 * time.Minute)}
			got, err := svc.CloudExport(t.Context(), true)
			if err != nil || len(got) != 1 || got[0].URL != "" || got[0].Headers != nil {
				t.Fatalf("stale export after edit: %v", err)
			}
			want := "rotated"
			if change == "replace" {
				want = "new-grant"
			}
			for _, service := range []*Service{svc, New(dir, testBaseURL)} {
				rec, err := service.snapshot(created.ID)
				if err != nil || rec.OAuth == nil || rec.OAuth.RefreshToken != want || service.tokenSource(created.ID).token.RefreshToken != want {
					t.Fatalf("lost current grant after %s: %v", change, err)
				}
				if (change == "rename" && rec.Name != "renamed") || (change == "disable" && rec.Enabled) || (change == "scope" && rec.ProjectID != "one") {
					t.Fatalf("renewal undid %s", change)
				}
			}
		})
	}
}

// rotatingProvider spends a single-use grant when the request arrives and answers after a delay.
func rotatingProvider(grant *atomic.Value, arrived chan<- struct{}, delay time.Duration) roundTrip {
	return func(req *http.Request) (*http.Response, error) {
		_ = req.ParseForm()
		status, body := http.StatusOK, `{"access_token":"renewed","refresh_token":"rotated","token_type":"Bearer","expires_in":3600}`
		if !grant.CompareAndSwap(req.Form.Get("refresh_token"), "rotated") {
			status, body = http.StatusBadRequest, `{"error":"invalid_grant"}`
		}
		select {
		case arrived <- struct{}{}:
		default:
		}
		select {
		case <-req.Context().Done():
			return nil, req.Context().Err()
		case <-time.After(delay):
		}
		return &http.Response{StatusCode: status, Header: http.Header{"Content-Type": {"application/json"}}, Body: io.NopCloser(strings.NewReader(body)), Request: req}, nil
	}
}

func stalledNames(count int) []string {
	names := make([]string, count)
	for i := range names {
		names[i] = "stalled-" + strconv.Itoa(i)
	}
	return names
}

func TestStalledProvidersDoNotKeepAHealthyConnectorFromRenewing(t *testing.T) {
	for _, stalled := range []int{2, 2 * cloudRenewalSlots} {
		t.Run(strconv.Itoa(stalled), func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				svc := New(t.TempDir(), testBaseURL)
				svc.lookupIP = syntheticLookup
				var grant atomic.Value
				grant.Store("single-use")
				healthy := rotatingProvider(&grant, nil, time.Second)
				svc.http.Transport = roundTrip(func(req *http.Request) (*http.Response, error) {
					if strings.HasPrefix(req.URL.Host, "stalled") {
						<-req.Context().Done()
						return nil, req.Context().Err()
					}
					return healthy(req)
				})
				for i, name := range append(stalledNames(stalled), "healthy") {
					if _, err := svc.Create(t.Context(), httpInput(name)); err != nil {
						t.Fatal(err)
					}
					svc.records[i].OAuth = &oauthToken{ClientID: "c", TokenURL: "https://" + name + ".example.test/token", AuthStyle: int(oauth2.AuthStyleInParams),
						AccessToken: "old", RefreshToken: "single-use", Expiry: time.Now().Add(-time.Minute)}
				}
				var got []CloudConnector
				for range 2 {
					var err error
					if got, err = svc.CloudExport(t.Context(), true); err != nil {
						t.Fatal(err)
					}
					time.Sleep(10 * time.Minute)
				}
				if got[0].Key != "healthy" || got[0].Headers["Authorization"] != "Bearer renewed" {
					t.Errorf("the healthy connector was never renewed: %+v", got[0])
				}
			})
		})
	}
}

func TestACloudRenewalOutlivesItsExport(t *testing.T) {
	for _, cause := range []string{"disconnect", "budget", "sign out"} {
		t.Run(cause, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				dir := t.TempDir()
				svc := New(dir, testBaseURL)
				svc.lookupIP = syntheticLookup
				var grant atomic.Value
				grant.Store("single-use")
				arrived := make(chan struct{}, 1)
				provider := rotatingProvider(&grant, arrived, 6*time.Second)
				svc.http.Transport = roundTrip(func(req *http.Request) (*http.Response, error) {
					if strings.HasPrefix(req.URL.Host, "stalled") {
						<-req.Context().Done()
						return nil, req.Context().Err()
					}
					return provider(req)
				})
				names := []string{"rotating"}
				if cause == "budget" {
					// Every slot is taken until just before the budget ends.
					names = append(stalledNames(cloudRenewalSlots), "rotating")
				}
				for i, name := range names {
					if _, err := svc.Create(t.Context(), httpInput(name)); err != nil {
						t.Fatal(err)
					}
					svc.records[i].OAuth = &oauthToken{ClientID: "c", TokenURL: "https://" + name + ".example.test/token", AuthStyle: int(oauth2.AuthStyleInParams),
						AccessToken: "old", RefreshToken: "single-use", Expiry: time.Now().Add(-time.Minute)}
				}
				ctx, disconnect := context.WithCancel(t.Context())
				defer disconnect()
				if cause != "budget" {
					go func() { <-arrived; disconnect() }()
				}
				began := time.Now()
				got, err := svc.CloudExport(ctx, true)
				if cause == "budget" {
					if err != nil || len(got) != len(names) || slices.ContainsFunc(got, func(c CloudConnector) bool { return c.URL != "" }) || time.Since(began) != 35*time.Second {
						t.Errorf("export after %s = %+v, %v", time.Since(began), got, err)
					}
				} else if !errors.Is(err, context.Canceled) {
					t.Errorf("a disconnected export returned %+v, %v", got, err)
				}
				if cause == "sign out" {
					if _, err := svc.SignOut(t.Context(), "rotating"); err != nil {
						t.Fatal(err)
					}
				}
				if cause == "disconnect" {
					got, err := svc.CloudExport(t.Context(), true)
					if err != nil || len(got) != 1 || got[0].Headers["Authorization"] != "Bearer renewed" {
						t.Errorf("a new export did not wait for the open renewal: %+v, %v", got, err)
					}
				}
				if err := svc.CloseCloudRenewals(t.Context()); err != nil {
					t.Fatal(err)
				}
				reloaded := New(dir, testBaseURL)
				reloaded.http.Transport = svc.http.Transport
				for _, service := range []*Service{svc, reloaded} {
					rec, err := service.snapshot("rotating")
					if err != nil {
						t.Fatal(err)
					}
					if cause == "sign out" {
						if rec.OAuth != nil {
							t.Error("a late renewal undid the sign-out")
						}
						continue
					}
					if rec.OAuth == nil {
						t.Error("the sign-in was cleared")
						continue
					}
					token, err := service.tokenSource(rec.ID).Token()
					if err != nil || token.AccessToken != "renewed" || token.RefreshToken != "rotated" {
						t.Errorf("the rotated sign-in was lost: %+v, %v", token, err)
					}
				}
			})
		})
	}
}

func TestCloudExportKeepsAConnectorRenewedLocallyDuringLookup(t *testing.T) {
	svc := New(t.TempDir(), testBaseURL)
	in := httpInput("docs")
	in.Headers = map[string]string{"authorization": "Bearer custom", "X-Fixture": "kept"}
	created, err := svc.Create(t.Context(), in)
	if err != nil {
		t.Fatal(err)
	}
	var grant atomic.Value
	grant.Store("single-use")
	svc.http.Transport = rotatingProvider(&grant, nil, 0)
	svc.records[0].OAuth = &oauthToken{ClientID: "c", TokenURL: "https://provider.example.test/token", AuthStyle: int(oauth2.AuthStyleInParams),
		AccessToken: "old", RefreshToken: "single-use", Expiry: time.Now().Add(-time.Minute)}
	svc.lookupIP = func(ctx context.Context, network, host string) ([]netip.Addr, error) {
		if _, err := svc.tokenSource(created.ID).Token(); err != nil {
			t.Error(err)
		}
		return syntheticLookup(ctx, network, host)
	}
	got, err := svc.CloudExport(t.Context(), true)
	if err != nil || len(got) != 1 || !maps.Equal(got[0].Headers, map[string]string{"Authorization": "Bearer renewed", "X-Fixture": "kept"}) {
		t.Fatalf("export after a local renewal = %+v, %v", got, err)
	}
}

func TestCloudExportMarksAnExpiredSignInWithoutRelyingOnClocks(t *testing.T) {
	svc := New(t.TempDir(), testBaseURL)
	svc.lookupIP = syntheticLookup
	if _, err := svc.Create(t.Context(), httpInput("docs")); err != nil {
		t.Fatal(err)
	}
	expired := time.Now().Add(-time.Minute)
	svc.records[0].OAuth = &oauthToken{AccessToken: "old", Expiry: expired}
	got, err := svc.CloudExport(t.Context(), true)
	if err != nil || len(got) != 1 || got[0].URL != "" || !got[0].SignInMissing || !got[0].ExpiresAt.Equal(expired) {
		t.Fatalf("export of an expired sign-in = %+v, %v", got, err)
	}
}
