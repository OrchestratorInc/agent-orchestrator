package connectors

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
)

func httpInput(name string) Input {
	return Input{Name: name, Transport: TransportHTTP, URL: "https://mcp.example.com/mcp", Auth: AuthOAuth}
}

func errCode(err error) string {
	var api *apierr.Error
	if errors.As(err, &api) {
		return api.Code
	}
	return ""
}

func TestCreateSavesAPrivateFileAndHidesValues(t *testing.T) {
	dir := t.TempDir()
	svc := New(dir, "http://127.0.0.1:3001")
	created, err := svc.Create(context.Background(), Input{
		Name: "Docs API", Transport: TransportHTTP, URL: "https://docs.example.com/mcp#frag",
		Auth: AuthHeader, Headers: map[string]string{"Authorization": "Bearer secret-value"},
	})
	if err != nil {
		t.Fatal(err)
	}
	if created.Key != "docs-api" || created.URL != "https://docs.example.com/mcp" || !created.Enabled || created.Status != StatusUnchecked {
		t.Fatalf("created = %+v", created)
	}
	if len(created.HeaderKeys) != 1 || created.HeaderKeys[0] != "Authorization" {
		t.Fatalf("header keys = %v", created.HeaderKeys)
	}
	info, err := os.Stat(filepath.Join(dir, fileName))
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode().Perm() != 0o600 {
		t.Fatalf("file mode = %v, want 0600", info.Mode().Perm())
	}
	again, err := New(dir, "http://127.0.0.1:3001").Get(context.Background(), "docs-api")
	if err != nil || again.ID != created.ID {
		t.Fatalf("reload = %+v, %v", again, err)
	}
}

func TestCreateRefusesBadDefinitions(t *testing.T) {
	tests := []struct {
		name string
		in   Input
		code string
	}{
		{"reserved key", Input{Key: "ao", Transport: TransportHTTP, URL: "https://x.example/mcp"}, "INVALID_CONNECTOR_KEY"},
		{"plain http", Input{Name: "x", Transport: TransportHTTP, URL: "http://x.example/mcp"}, "INVALID_CONNECTOR_URL"},
		{"login in url", Input{Name: "x", Transport: TransportHTTP, URL: "https://u:p@x.example/mcp"}, "INVALID_CONNECTOR_URL"},
		{"header without value", Input{Name: "x", Transport: TransportHTTP, URL: "https://x.example/mcp", Auth: AuthHeader}, "INVALID_CONNECTOR_HEADERS"},
		{"header with newline", Input{Name: "x", Transport: TransportHTTP, URL: "https://x.example/mcp", Auth: AuthHeader, Headers: map[string]string{"X-Key": "a\nb"}}, "INVALID_CONNECTOR_VALUES"},
		{"command with url", Input{Name: "x", Transport: TransportStdio, Command: "npx", URL: "https://x.example/mcp"}, "INVALID_CONNECTOR"},
		{"command missing", Input{Name: "x", Transport: TransportStdio}, "INVALID_CONNECTOR_COMMAND"},
		{"bad env name", Input{Name: "x", Transport: TransportStdio, Command: "npx", Env: map[string]string{"1BAD": "v"}}, "INVALID_CONNECTOR_VALUES"},
		{"no transport", Input{Name: "x"}, "INVALID_CONNECTOR_TRANSPORT"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			_, err := New(t.TempDir(), "http://127.0.0.1:3001").Create(context.Background(), tt.in)
			if errCode(err) != tt.code {
				t.Fatalf("err = %v (%s), want %s", err, errCode(err), tt.code)
			}
		})
	}
}

func TestLoopbackHTTPAndDuplicateKeys(t *testing.T) {
	svc := New(t.TempDir(), "http://127.0.0.1:3001")
	ctx := context.Background()
	if _, err := svc.Create(ctx, Input{Name: "local", Transport: TransportHTTP, URL: "http://127.0.0.1:8000/mcp"}); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.Create(ctx, Input{Key: "local", Name: "other", Transport: TransportStdio, Command: "npx"}); errCode(err) != "CONNECTOR_KEY_EXISTS" {
		t.Fatalf("err = %v", err)
	}
}

func TestUpdateKeepsEmptyValuesAndResetsStatusOnANewTarget(t *testing.T) {
	dir := t.TempDir()
	svc := New(dir, "http://127.0.0.1:3001")
	ctx := context.Background()
	created, err := svc.Create(ctx, Input{Name: "db", Transport: TransportStdio, Command: "uvx", Args: []string{"db-mcp"}, Env: map[string]string{"DATABASE_URI": "postgres://secret", "MODE": "ro"}})
	if err != nil {
		t.Fatal(err)
	}
	svc.records[0].Status = StatusConnected
	off := false
	updated, err := svc.Update(ctx, created.ID, Input{Name: "db", Transport: TransportStdio, Command: "uvx", Args: []string{"db-mcp"}, Env: map[string]string{"DATABASE_URI": "", "MODE": "ro"}, Enabled: &off})
	if err != nil {
		t.Fatal(err)
	}
	if updated.Status != StatusConnected || updated.Enabled || len(updated.EnvKeys) != 2 {
		t.Fatalf("updated = %+v", updated)
	}
	raw, err := os.ReadFile(filepath.Join(dir, fileName))
	if err != nil || !strings.Contains(string(raw), "postgres://secret") {
		t.Fatalf("the kept value is missing from the file: %v", err)
	}
	moved, err := svc.Update(ctx, created.Key, Input{Name: "db", Transport: TransportStdio, Command: "uvx", Args: []string{"other"}})
	if err != nil || moved.Status != StatusUnchecked {
		t.Fatalf("moved = %+v, %v", moved, err)
	}
}

func TestEnableDeleteAndUnknown(t *testing.T) {
	svc := New(t.TempDir(), "http://127.0.0.1:3001")
	ctx := context.Background()
	created, err := svc.Create(ctx, httpInput("Linear"))
	if err != nil {
		t.Fatal(err)
	}
	if off, err := svc.SetEnabled(ctx, "linear", false); err != nil || off.Enabled {
		t.Fatalf("off = %+v, %v", off, err)
	}
	if err := svc.Delete(ctx, created.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.Get(ctx, created.ID); errCode(err) != "CONNECTOR_NOT_FOUND" {
		t.Fatalf("err = %v", err)
	}
	if list, err := svc.List(ctx); err != nil || len(list) != 0 {
		t.Fatalf("list = %v, %v", list, err)
	}
}

func TestAnEditKeepsTheHiddenQueryAndDropsAHeaderThatIsNoLongerTheSignIn(t *testing.T) {
	svc := New(t.TempDir(), "http://127.0.0.1:1")
	ctx := context.Background()
	created, err := svc.Create(ctx, Input{
		Name: "docs", Transport: TransportHTTP, URL: "https://docs.example.com/mcp?api_key=secret", Auth: AuthHeader,
		Headers: map[string]string{"Authorization": "Bearer a", "X-Org": "acme"},
	})
	if err != nil {
		t.Fatal(err)
	}
	shown := MaskedURL(created.URL)
	if shown != "https://docs.example.com/mcp?api_key=***" {
		t.Fatalf("shown address = %q", shown)
	}
	if _, err := svc.Update(ctx, created.ID, Input{Name: "docs", Transport: TransportHTTP, URL: shown, Auth: AuthHeader, Headers: map[string]string{"Authorization": "", "X-Org": ""}, ProjectID: "p1"}); err != nil {
		t.Fatal(err)
	}
	records, _ := readFile(svc.path)
	if records[0].URL != "https://docs.example.com/mcp?api_key=secret" || records[0].Headers["Authorization"] != "Bearer a" || records[0].Headers["X-Org"] != "acme" || records[0].ProjectID != "p1" {
		t.Fatalf("after an edit of the project only = %+v", records[0])
	}
	if _, err := svc.Update(ctx, created.ID, Input{Name: "docs", Transport: TransportHTTP, URL: shown, Auth: AuthNone}); err != nil {
		t.Fatal(err)
	}
	records, _ = readFile(svc.path)
	if len(records[0].Headers) != 0 || records[0].Auth != AuthNone {
		t.Fatalf("after a change to no sign-in = %+v", records[0])
	}
	if _, err := svc.Update(ctx, created.ID, Input{Name: "docs", Transport: TransportHTTP, URL: "https://docs.example.com/mcp?other=1", Auth: AuthNone}); err != nil {
		t.Fatal(err)
	}
	if records, _ = readFile(svc.path); records[0].URL != "https://docs.example.com/mcp?other=1" {
		t.Fatalf("a new address was not saved: %+v", records[0])
	}
}

func TestAnEditOfTheAddressKeepsOrRemovesItsHiddenValuesByName(t *testing.T) {
	svc := New(t.TempDir(), "http://127.0.0.1:1")
	ctx := context.Background()
	created, err := svc.Create(ctx, Input{Name: "docs", Transport: TransportHTTP, URL: "https://docs.example.com/mcp?api_key=secret&team=7"})
	if err != nil {
		t.Fatal(err)
	}
	edit := func(address string) (string, error) {
		_, err := svc.Update(ctx, created.ID, Input{Name: "docs", Transport: TransportHTTP, URL: address})
		records, _ := readFile(svc.path)
		return records[0].URL, err
	}
	if got, err := edit("https://docs.example.com/mcp/v2?api_key=***&team=***"); err != nil || got != "https://docs.example.com/mcp/v2?api_key=secret&team=7" {
		t.Fatalf("a new path = %q, %v", got, err)
	}
	if got, err := edit("https://docs.example.com/mcp/v2?team=8&api_key=***"); err != nil || got != "https://docs.example.com/mcp/v2?team=8&api_key=secret" {
		t.Fatalf("one new value = %q, %v", got, err)
	}
	for _, address := range []string{"https://other.example.com/mcp?api_key=***", "https://docs.example.com/mcp?token=***"} {
		if got, err := edit(address); errCode(err) != "INVALID_CONNECTOR_URL" || !strings.Contains(got, "api_key=secret") {
			t.Fatalf("a hidden value for %s = %q, %v", address, got, err)
		}
	}
	if got, err := edit("https://docs.example.com/mcp/v2"); err != nil || got != "https://docs.example.com/mcp/v2" {
		t.Fatalf("the query removed = %q, %v", got, err)
	}
	if _, err := svc.Create(ctx, Input{Name: "typed", Transport: TransportHTTP, URL: "https://docs.example.com/mcp?api_key=***"}); errCode(err) != "INVALID_CONNECTOR_URL" {
		t.Fatalf("a new connector with a hidden value = %v", err)
	}
}

func TestTheKeyOfAConnectorDoesNotChange(t *testing.T) {
	svc := New(t.TempDir(), "http://127.0.0.1:1")
	ctx := context.Background()
	created, err := svc.Create(ctx, httpInput("Linear"))
	if err != nil {
		t.Fatal(err)
	}
	renamed := httpInput("Linear Work")
	if got, err := svc.Update(ctx, created.ID, renamed); err != nil || got.Key != "linear" || got.Name != "Linear Work" {
		t.Fatalf("a new name = %+v, %v", got, err)
	}
	renamed.Key = "linear-work"
	if _, err := svc.Update(ctx, created.ID, renamed); errCode(err) != "CONNECTOR_KEY_FIXED" {
		t.Fatalf("a new key = %v", err)
	}
}

func TestAResultIsNotSavedOnATargetThatWasNotProbed(t *testing.T) {
	svc := New(t.TempDir(), "http://127.0.0.1:1")
	ctx := context.Background()
	created, err := svc.Create(ctx, httpInput("docs"))
	if err != nil {
		t.Fatal(err)
	}
	probed, _ := svc.snapshot(created.ID)
	moved := httpInput("docs")
	moved.URL = "https://new.example.com/mcp"
	if _, err := svc.Update(ctx, created.ID, moved); err != nil {
		t.Fatal(err)
	}
	if got, err := svc.setStatusOf(created.ID, &probed, StatusConnected, "", "", []string{"old-tool"}); err != nil || got.Status != StatusUnchecked || len(got.Tools) != 0 {
		t.Fatalf("a result for the old address = %+v, %v", got, err)
	}
	current, _ := svc.snapshot(created.ID)
	if got, err := svc.setStatusOf(created.ID, &current, StatusConnected, "", "", []string{"new-tool"}); err != nil || got.Status != StatusConnected {
		t.Fatalf("a result for the current address = %+v, %v", got, err)
	}
}

func TestStoredSecretsDoNotFollowAnAddressToAnotherHost(t *testing.T) {
	svc := New(t.TempDir(), "http://127.0.0.1:1")
	ctx := context.Background()
	created, err := svc.Create(ctx, Input{
		Name: "docs", Transport: TransportHTTP, URL: "https://docs.example.com/mcp", Auth: AuthHeader, Headers: map[string]string{"Authorization": "Bearer a"},
	})
	if err != nil {
		t.Fatal(err)
	}
	moved := Input{Name: "docs", Transport: TransportHTTP, URL: "https://other.example.com/mcp", Auth: AuthHeader}
	for _, headers := range []map[string]string{nil, {"Authorization": ""}} {
		moved.Headers = headers
		if _, err := svc.Update(ctx, created.ID, moved); errCode(err) != "INVALID_CONNECTOR_HEADERS" {
			t.Fatalf("a new host with headers %v = %v", headers, err)
		}
	}
	moved.Headers = map[string]string{"Authorization": "Bearer b"}
	if _, err := svc.Update(ctx, created.ID, moved); err != nil {
		t.Fatal(err)
	}
	if records, _ := readFile(svc.path); records[0].URL != moved.URL || records[0].Headers["Authorization"] != "Bearer b" {
		t.Fatalf("records = %+v", records)
	}
}

func TestAQueryNameWithoutAValueStaysAsItIs(t *testing.T) {
	svc := New(t.TempDir(), "http://127.0.0.1:1")
	ctx := context.Background()
	created, err := svc.Create(ctx, Input{Name: "docs", Transport: TransportHTTP, URL: "https://docs.example.com/mcp?beta&team=acme"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := svc.setStatus(created.ID, StatusConnected, "", ""); err != nil {
		t.Fatal(err)
	}
	shown := MaskedURL(created.URL)
	got, err := svc.Update(ctx, created.ID, Input{Name: "docs", Transport: TransportHTTP, URL: shown, ProjectID: "p1"})
	if err != nil || shown != "https://docs.example.com/mcp?beta&team=***" || got.URL != created.URL || got.Status != StatusConnected {
		t.Fatalf("shown %q, after an edit of the project = %+v, %v", shown, got, err)
	}
}

func TestAKeyMadeFromALongNameIsCutToFit(t *testing.T) {
	svc := New(t.TempDir(), "http://127.0.0.1:1")
	created, err := svc.Create(context.Background(), httpInput("Internal Documentation Search Server"))
	if err != nil || len(created.Key) > 32 || !strings.HasPrefix(created.Key, "internal-documentation-search") {
		t.Fatalf("created = %+v, %v", created, err)
	}
}

func TestATestDoesNotCarryStoredValuesToAnotherHost(t *testing.T) {
	var seen atomic.Int32
	other := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seen.Add(1)
		if r.Header.Get("X-Api-Key") != "" || r.Header.Get("Authorization") != "" {
			t.Errorf("another host got the stored values: %v", r.Header)
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	defer other.Close()
	moved := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, other.URL+"/mcp", http.StatusTemporaryRedirect)
	}))
	defer moved.Close()
	svc := New(t.TempDir(), "http://127.0.0.1:1")
	ctx := context.Background()
	created, err := svc.Create(ctx, Input{
		Name: "docs", Transport: TransportHTTP, URL: moved.URL + "/mcp", Auth: AuthHeader,
		Headers: map[string]string{"X-Api-Key": "secret", "Authorization": "Bearer secret"},
	})
	if err != nil {
		t.Fatal(err)
	}
	if tested, err := svc.Test(ctx, created.ID); err != nil || tested.Status != StatusUnavailable || seen.Load() != 0 {
		t.Fatalf("test of a moved server = %+v, %v, requests to the other host %d", tested, err, seen.Load())
	}
}

func TestEveryNameOfTheMachineItselfIsLoopback(t *testing.T) {
	for _, address := range []string{
		"http://localhost:1/mcp", "http://LOCALHOST:1/mcp", "https://localhost.:8443/mcp", "https://api.localhost/mcp",
		"http://127.0.0.1:1/mcp", "https://127.0.0.2:8443/mcp", "http://[::1]:1/mcp", "https://[::ffff:127.0.0.1]:8443/mcp", "http://0.0.0.0:1/mcp",
		" http://127.0.0.1:9222/mcp", "\thttp://localhost:1/mcp\n",
	} {
		if !LoopbackURL(address) {
			t.Errorf("%s does not read as the machine itself", address)
		}
	}
	for _, address := range []string{"https://mcp.example.com/mcp", "https://localhost.example.com/mcp", "https://10.0.0.5/mcp"} {
		if LoopbackURL(address) {
			t.Errorf("%s reads as the machine itself", address)
		}
	}
}

func TestAKeyCannotHoldTheSeparatorOfToolNames(t *testing.T) {
	svc := New(t.TempDir(), "http://127.0.0.1:1")
	ctx := context.Background()
	in := httpInput("docs")
	in.Key = "my__docs"
	if _, err := svc.Create(ctx, in); errCode(err) != "INVALID_CONNECTOR_KEY" {
		t.Fatalf("a key with two underscores together = %v", err)
	}
	if got := importKey("My__Docs  Server"); got != "my-docs-server" {
		t.Fatalf("a key made from a name = %q", got)
	}
}

func syntheticLookup(_ context.Context, _, host string) ([]netip.Addr, error) {
	addrs := []netip.Addr{netip.MustParseAddr("192.0.2.1")}
	if host == "zero.example.test" {
		addrs = append(addrs, netip.MustParseAddr("0.1.2.3"))
	}
	if host == "mixed.example.test" {
		addrs = append(addrs, netip.MustParseAddr("10.0.0.1"))
	}
	return addrs, nil
}

func TestCloudExportSendsValuesOnlyForConnectorsCloudCanUse(t *testing.T) {
	ctx := context.Background()
	svc := New(t.TempDir(), "http://127.0.0.1:3001")
	svc.lookupIP = syntheticLookup
	off := false
	inputs := []Input{
		{Name: "mixed", Transport: TransportHTTP, URL: "https://mixed.example.test/mcp", Auth: AuthHeader, Headers: map[string]string{"X-Fixture": "test"}},
		{Name: "docs", Transport: TransportHTTP, URL: "https://docs.example.com/mcp?key=k1", Auth: AuthHeader, Headers: map[string]string{"Authorization": "Bearer h1"}},
		{Name: "files", Transport: TransportStdio, Command: "npx", Args: []string{"-y", "server"}, Env: map[string]string{"TOKEN": "e1"}},
		{Name: "scoped", Transport: TransportStdio, Command: "npx", Env: map[string]string{"TOKEN": "e2"}, ProjectID: "demo"},
		{Name: "several", Transport: TransportStdio, Command: "npx", Env: map[string]string{"TOKEN": "e3"}, ProjectIDs: []string{"demo", "other"}},
		{Name: "excluding", Transport: TransportStdio, Command: "npx", Env: map[string]string{"TOKEN": "e4"}, ExcludedProjectIDs: []string{"demo"}},
		{Name: "linear", Transport: TransportHTTP, URL: "https://mcp.linear.app/mcp?api_key=q1", Auth: AuthOAuth},
		{Name: "paused", Transport: TransportStdio, Command: "npx", Enabled: &off},
	}
	for i, host := range []string{"0.0.0.1", "[::ffff:0.1.2.3]", "zero.example.test", "intranet", "100.64.0.1", "100.127.255.255", "198.18.0.1", "198.19.255.255", "[::ffff:100.64.0.1]"} {
		inputs = append(inputs, Input{Name: fmt.Sprintf("private-%d", i), Transport: TransportHTTP, URL: "https://" + host + "/mcp", Auth: AuthHeader, Headers: map[string]string{"X-Fixture": "test"}})
	}
	for _, in := range inputs {
		if _, err := svc.Create(ctx, in); err != nil {
			t.Fatal(err)
		}
	}
	got, err := svc.CloudExport(ctx, true)
	if err != nil {
		t.Fatal(err)
	}
	byKey := map[string]CloudConnector{}
	for _, one := range got {
		byKey[one.Key] = one
	}
	if mixed := byKey["mixed"]; !mixed.LocalAddress || mixed.URL != "" || mixed.Headers != nil {
		t.Fatal("mixed DNS result included private connector values")
	}
	for _, one := range got {
		if strings.HasPrefix(one.Key, "private-") && (!one.LocalAddress || one.URL != "" || one.Headers != nil) {
			t.Errorf("%s has private connector values", one.Key)
		}
	}
	if len(got) != len(inputs)-1 || byKey["paused"].Key != "" {
		t.Fatalf("export = %+v", got)
	}
	if docs := byKey["docs"]; docs.Headers["Authorization"] != "Bearer h1" || docs.URL != "https://docs.example.com/mcp?key=k1" {
		t.Fatalf("docs = %+v", docs)
	}
	if files := byKey["files"]; files.URL != "" || files.Headers != nil {
		t.Fatalf("files = %+v", files)
	}
	for _, key := range []string{"scoped", "several", "excluding"} {
		if scoped := byKey[key]; !scoped.ProjectScoped || scoped.URL != "" || scoped.Headers != nil {
			t.Fatalf("%s = %+v", key, scoped)
		}
	}
	if linear := byKey["linear"]; !linear.SignInMissing || linear.Headers != nil || strings.Contains(linear.URL, "q1") {
		t.Fatalf("linear = %+v", linear)
	}
}

func TestCloudExportDoesNotRenewAConnectorDisabledDuringLookup(t *testing.T) {
	svc := New(t.TempDir(), "http://127.0.0.1:3001")
	created, err := svc.Create(t.Context(), httpInput("docs"))
	if err != nil {
		t.Fatal(err)
	}
	var requests atomic.Int32
	tokens := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		requests.Add(1)
		http.Error(w, "unavailable", http.StatusServiceUnavailable)
	}))
	defer tokens.Close()
	svc.records[0].OAuth = &oauthToken{ClientID: "c", TokenURL: tokens.URL, AccessToken: "fixture", RefreshToken: "r", Expiry: time.Now().Add(time.Minute)}
	svc.lookupIP = func(ctx context.Context, network, host string) ([]netip.Addr, error) {
		svc.mu.Lock()
		svc.records[svc.index(created.ID)].Enabled = false
		svc.mu.Unlock()
		return syntheticLookup(ctx, network, host)
	}
	got, err := svc.CloudExport(t.Context(), true)
	if err != nil || len(got) != 1 || got[0].URL != "" || got[0].Headers != nil || requests.Load() != 0 {
		t.Fatalf("disabled connector had %d refresh attempts, error %v", requests.Load(), err)
	}
}

func TestLocalTokenStaysUsableDuringCloudRenewalAndDisable(t *testing.T) {
	svc := New(t.TempDir(), testBaseURL)
	svc.lookupIP = syntheticLookup
	created, err := svc.Create(t.Context(), httpInput("docs"))
	if err != nil {
		t.Fatal(err)
	}
	started := make(chan struct{})
	release := make(chan struct{})
	tokens := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		close(started)
		<-release
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"access_token":"renewed","token_type":"Bearer","expires_in":3600}`))
	}))
	defer tokens.Close()
	svc.records[0].OAuth = &oauthToken{ClientID: "c", TokenURL: tokens.URL, AccessToken: "old", RefreshToken: "r", Expiry: time.Now().Add(5 * time.Minute)}
	source := svc.tokenSource(created.ID)
	done := make(chan error, 1)
	go func() { _, err := svc.CloudExport(t.Context(), true); done <- err }()
	select {
	case <-started:
	case <-time.After(3 * time.Second):
		close(release)
		t.Fatal("renewal not started")
	}
	read := make(chan bool, 1)
	go func() { token, err := source.Token(); read <- err == nil && token.AccessToken == "old" }()
	select {
	case ok := <-read:
		if !ok {
			t.Error("valid token unavailable")
		}
	case <-time.After(time.Second):
		t.Error("local request blocked by background renewal")
	}
	svc.mu.Lock()
	svc.records[0].Enabled = false
	svc.mu.Unlock()
	close(release)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	if svc.records[0].OAuth.AccessToken != "old" {
		t.Error("renewal changed the disabled sign-in")
	}
}

func TestCloudExportRenewsASignInCloseToExpiryAndKeepsItWhenRenewalFails(t *testing.T) {
	ctx := context.Background()
	var refused atomic.Bool
	tokens := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if refused.Load() {
			http.Error(w, "down", http.StatusBadGateway)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"access_token":"renewed","token_type":"Bearer","expires_in":3600}`))
	}))
	defer tokens.Close()
	svc := New(t.TempDir(), "http://127.0.0.1:3001")
	svc.lookupIP = syntheticLookup
	created, err := svc.Create(ctx, httpInput("linear"))
	if err != nil {
		t.Fatal(err)
	}
	soon := time.Now().Add(5 * time.Minute)
	svc.mu.Lock()
	svc.records[0].OAuth = &oauthToken{ClientID: "c", TokenURL: tokens.URL, AccessToken: "old", TokenType: "Bearer", RefreshToken: "r", Expiry: soon}
	svc.mu.Unlock()
	snapshot, err := svc.CloudExport(ctx, false)
	if err != nil || snapshot[0].Headers != nil {
		t.Fatalf("read-only export renewed the sign-in: %v", err)
	}
	expired, cancel := context.WithCancel(ctx)
	cancel()
	fallback, _, err := svc.cloudToken(expired, svc.records[0], true)
	if err != nil || fallback == nil || fallback.AccessToken != "old" {
		t.Fatalf("refresh deadline lost the valid token: %v", err)
	}
	refused.Store(true)
	got, err := svc.CloudExport(ctx, true)
	if err != nil || got[0].Headers["Authorization"] != "Bearer old" {
		t.Fatalf("export with renewal down = %+v, %v", got, err)
	}
	if token, err := svc.tokenSource(created.ID).Token(); err != nil || token.AccessToken != "old" {
		t.Fatalf("local token after failed renewal = %+v, %v", token, err)
	}
	refused.Store(false)
	got, err = svc.CloudExport(ctx, true)
	if err != nil || got[0].Headers["Authorization"] != "Bearer renewed" || !got[0].ExpiresAt.After(soon) {
		t.Fatalf("export = %+v, %v", got, err)
	}
	if again, _ := svc.snapshot(created.ID); again.OAuth.AccessToken != "renewed" {
		t.Fatalf("saved token = %+v", again.OAuth)
	}
}

func TestCloudExportNeverPairsATokenWithATargetChangedWhileExporting(t *testing.T) {
	ctx := context.Background()
	svc := New(t.TempDir(), "http://127.0.0.1:3001")
	svc.lookupIP = syntheticLookup
	var id string
	tokens := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		moved := httpInput("linear")
		moved.URL = "https://elsewhere.example.com/mcp"
		if _, err := svc.Update(ctx, id, moved); err != nil {
			t.Error(err)
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"access_token":"renewed","token_type":"Bearer","expires_in":3600}`))
	}))
	defer tokens.Close()
	created, err := svc.Create(ctx, httpInput("linear"))
	if err != nil {
		t.Fatal(err)
	}
	id = created.ID
	svc.mu.Lock()
	svc.records[0].OAuth = &oauthToken{ClientID: "c", TokenURL: tokens.URL, AccessToken: "old", TokenType: "Bearer", RefreshToken: "r", Expiry: time.Now().Add(5 * time.Minute)}
	svc.mu.Unlock()
	got, err := svc.CloudExport(ctx, true)
	if err != nil || len(got) != 1 || got[0].Headers != nil || !got[0].SignInMissing {
		t.Fatalf("export = %+v, %v", got, err)
	}
}

func TestCloudExportSendsConnectorsOverCloudLimitsWithoutValues(t *testing.T) {
	ctx := context.Background()
	svc := New(t.TempDir(), "http://127.0.0.1:3001")
	svc.lookupIP = syntheticLookup
	for i := range 65 {
		in := Input{Name: fmt.Sprintf("files %02d", i), Key: fmt.Sprintf("files-%02d", i), Transport: TransportHTTP, URL: "https://files.example.org/mcp", Auth: AuthHeader, Headers: map[string]string{"X-Token": "e"}}
		if _, err := svc.Create(ctx, in); err != nil {
			t.Fatal(err)
		}
	}
	created, err := svc.Create(ctx, Input{Name: "big", Key: "a-big", Transport: TransportHTTP, URL: "https://mcp.example.com/mcp", Auth: AuthOAuth})
	if err != nil {
		t.Fatal(err)
	}
	svc.mu.Lock()
	i := svc.index(created.ID)
	svc.records[i].OAuth = &oauthToken{AccessToken: strings.Repeat("t", cloudMaxValueBytes-3), TokenType: "Bearer", Expiry: time.Now().Add(time.Hour)}
	svc.mu.Unlock()
	got, err := svc.CloudExport(ctx, true)
	if err != nil || len(got) != 66 {
		t.Fatalf("export = %d, %v", len(got), err)
	}
	if big := got[0]; big.Key != "a-big" || !big.TooLarge || big.Headers != nil {
		t.Fatalf("big = %+v", big)
	}
	withValues := 0
	for _, one := range got {
		switch {
		case one.Headers != nil:
			withValues++
		case !one.TooLarge:
			t.Fatalf("%s has no values and is not marked too large", one.Key)
		}
	}
	if withValues != cloudMaxWithValues || !got[65].TooLarge {
		t.Fatalf("with values = %d, last = %+v", withValues, got[65])
	}
}

type fixtureTransport struct {
	server *httptest.Server
}

func (f fixtureTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	local := req.Clone(req.Context())
	local.URL.Host = f.server.Listener.Addr().String()
	local.Host = local.URL.Host
	return f.server.Client().Transport.RoundTrip(local)
}

func TestCloudExportOnlyAllowsAnonymousAutomaticAfterSuccessfulProbe(t *testing.T) {
	svc := New(t.TempDir(), testBaseURL)
	svc.lookupIP = syntheticLookup
	for key, status := range map[string]Status{"anonymous": StatusConnected, "required": StatusNeedsSignIn} {
		// Probe the actual MCP handler over TLS. Route example.com only to
		// this fixture, keeping both the provider and DNS entirely local.
		fixture := newFakeServer(t, status == StatusNeedsSignIn)
		server := httptest.NewTLSServer(fixture.Config.Handler)
		t.Cleanup(server.Close)
		svc.http.Transport = fixtureTransport{server}
		in := httpInput(key)
		in.URL = "https://example.com/mcp"
		c, err := svc.Create(t.Context(), in)
		if err != nil {
			t.Fatal(err)
		}
		probed, err := svc.Test(t.Context(), c.ID)
		if err != nil || probed.Status != status || probed.SignedIn {
			t.Fatalf("anonymous probe %s = %s, %s, %v", key, probed.Status, probed.StatusError, err)
		}
		if status == StatusConnected && (len(probed.Tools) != 1 || probed.Tools[0] != "echo") {
			t.Error("anonymous probe did not discover the fixture tool")
		}
	}
	got, err := svc.CloudExport(t.Context(), true)
	if err != nil || len(got) != 2 {
		t.Fatalf("export: %v", err)
	}
	if got[0].URL != "https://example.com/mcp" || got[0].SignInMissing || len(got[0].Headers) != 0 {
		t.Error("anonymous connection was not available")
	}
	if !got[1].SignInMissing || got[1].URL != "" || got[1].Headers != nil {
		t.Error("connector requiring sign-in exposed values")
	}
}

func TestCloudExportIsolatesSlowDNSAndResolvesEachHostOnce(t *testing.T) {
	svc := New(t.TempDir(), testBaseURL)
	for _, name := range []string{"slow", "healthy", "healthy-copy"} {
		host := strings.TrimSuffix(name, "-copy")
		_, err := svc.Create(t.Context(), Input{Name: name, Transport: TransportHTTP, URL: "https://" + host + ".example.test/mcp", Auth: AuthHeader, Headers: map[string]string{"X-Fixture": "example"}})
		if err != nil {
			t.Fatal(err)
		}
	}
	var calls atomic.Int32
	started := make(chan struct{})
	svc.lookupIP = func(ctx context.Context, network, host string) ([]netip.Addr, error) {
		if host == "slow.example.test" {
			select {
			case <-started:
			case <-ctx.Done():
				t.Error("slow host blocked the healthy lookup")
			}
			return nil, context.DeadlineExceeded
		}
		if calls.Add(1) == 1 {
			close(started)
		}
		return syntheticLookup(ctx, network, host)
	}
	ctx, cancel := context.WithTimeout(t.Context(), time.Second)
	defer cancel()
	got, err := svc.CloudExport(ctx, true)
	if err != nil || len(got) != 3 || calls.Load() != 1 {
		t.Fatalf("healthy lookups %d, export error %v", calls.Load(), err)
	}
	for _, c := range got {
		if c.Key == "slow" {
			if !c.LocalAddress || c.URL != "" || c.Headers != nil {
				t.Error("failed lookup exposed values")
			}
		} else if c.LocalAddress || c.URL == "" || c.Headers["X-Fixture"] != "example" {
			t.Error("healthy connector lost its values")
		}
	}
}
