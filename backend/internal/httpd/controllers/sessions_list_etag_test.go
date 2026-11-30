package controllers_test

import (
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func getSessionList(t *testing.T, srv *httptest.Server, ifNoneMatch string) (*http.Response, string) {
	t.Helper()
	req, err := http.NewRequest(http.MethodGet, srv.URL+"/api/v1/sessions", nil)
	if err != nil {
		t.Fatal(err)
	}
	if ifNoneMatch != "" {
		req.Header.Set("If-None-Match", ifNoneMatch)
	}
	resp, err := srv.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = resp.Body.Close() }()
	body, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatal(err)
	}
	return resp, string(body)
}

// Every client polls the session list every 15 s, and most polls find it
// unchanged. Those are answered 304 with no body.
func TestSessionsListAnswersAnUnchangedListWithNotModified(t *testing.T) {
	svc := newFakeSessionService()
	srv := newSessionTestServer(t, svc)

	first, body := getSessionList(t, srv, "")
	etag := first.Header.Get("ETag")
	if first.StatusCode != http.StatusOK || !strings.Contains(body, `"ao-1"`) {
		t.Fatalf("first read = %d %q, want 200 with the list", first.StatusCode, body)
	}
	if !strings.HasPrefix(etag, `"`) || !strings.HasSuffix(etag, `"`) || len(etag) < 10 {
		t.Fatalf("ETag = %q, want a strong quoted tag", etag)
	}
	if got := first.Header.Get("Cache-Control"); got != "private, no-cache" {
		t.Fatalf("Cache-Control = %q, want private, no-cache", got)
	}
	if !strings.Contains(first.Header.Get("Access-Control-Expose-Headers"), "ETag") {
		t.Fatalf("Access-Control-Expose-Headers = %q, want ETag exposed to the renderer", first.Header.Get("Access-Control-Expose-Headers"))
	}

	for _, sent := range []string{etag, "W/" + etag, `"other", ` + etag, "*"} {
		again, body := getSessionList(t, srv, sent)
		if again.StatusCode != http.StatusNotModified || body != "" {
			t.Fatalf("If-None-Match %s: %d %q, want 304 with no body", sent, again.StatusCode, body)
		}
		if again.Header.Get("ETag") != etag {
			t.Fatalf("304 ETag = %q, want %q", again.Header.Get("ETag"), etag)
		}
	}
	if stale, _ := getSessionList(t, srv, `"not-this-list"`); stale.StatusCode != http.StatusOK {
		t.Fatalf("a different tag = %d, want 200", stale.StatusCode)
	}
	// Entity-tags may contain commas: a quoted "*" or a fragment of another tag
	// is not a match, and a tag after one with commas still is.
	for sent, want := range map[string]int{
		`"a,*,b"`:                http.StatusOK,
		`"x,` + etag[1:] + `,y"`: http.StatusOK,
		`"x,y", ` + etag:         http.StatusNotModified,
		`W/"a,b" , W/` + etag:    http.StatusNotModified,
		`"unterminated`:          http.StatusOK,
		// Only a well-formed list can match: a needless 200 is safe, a wrong 304 is not.
		`"other"*`:          http.StatusOK,
		etag + `garbage`:    http.StatusOK,
		`"a", *`:            http.StatusOK,
		etag + ` , "other"`: http.StatusNotModified,
	} {
		if resp, _ := getSessionList(t, srv, sent); resp.StatusCode != want {
			t.Fatalf("If-None-Match %s = %d, want %d", sent, resp.StatusCode, want)
		}
	}
	// The field may arrive on several lines; every line counts.
	req, err := http.NewRequest(http.MethodGet, srv.URL+"/api/v1/sessions", nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Add("If-None-Match", `"other"`)
	req.Header.Add("If-None-Match", etag)
	resp, err := srv.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusNotModified {
		t.Fatalf("the tag on a second If-None-Match line = %d, want 304", resp.StatusCode)
	}
}

func TestSessionsListSendsTheNewListWhenItChanged(t *testing.T) {
	svc := newFakeSessionService()
	srv := newSessionTestServer(t, svc)
	first, _ := getSessionList(t, srv, "")
	etag := first.Header.Get("ETag")

	s := svc.sessions["ao-1"]
	s.DisplayName = "renamed since the last poll"
	svc.sessions["ao-1"] = s

	changed, body := getSessionList(t, srv, etag)
	if changed.StatusCode != http.StatusOK || !strings.Contains(body, "renamed since the last poll") {
		t.Fatalf("changed list = %d %q, want 200 with the new list", changed.StatusCode, body)
	}
	if next := changed.Header.Get("ETag"); next == "" || next == etag {
		t.Fatalf("ETag after a change = %q, want a new tag (was %q)", next, etag)
	}
}

// The desktop renderer reads the daemon cross-origin: it must be allowed to
// send If-None-Match and to read the ETag, on the 304 as on the 200.
func TestSessionsListETagWorksFromTheRendererOrigin(t *testing.T) {
	srv := newSessionTestServer(t, newFakeSessionService())
	preflight, err := http.NewRequest(http.MethodOptions, srv.URL+"/api/v1/sessions", nil)
	if err != nil {
		t.Fatal(err)
	}
	preflight.Header.Set("Origin", "app://renderer")
	preflight.Header.Set("Access-Control-Request-Method", http.MethodGet)
	preflight.Header.Set("Access-Control-Request-Headers", "if-none-match")
	resp, err := srv.Client().Do(preflight)
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	if !strings.Contains(strings.ToLower(resp.Header.Get("Access-Control-Allow-Headers")), "if-none-match") {
		t.Fatalf("preflight Access-Control-Allow-Headers = %q, want if-none-match allowed", resp.Header.Get("Access-Control-Allow-Headers"))
	}

	get := func(ifNoneMatch string) *http.Response {
		req, err := http.NewRequest(http.MethodGet, srv.URL+"/api/v1/sessions", nil)
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Origin", "app://renderer")
		if ifNoneMatch != "" {
			req.Header.Set("If-None-Match", ifNoneMatch)
		}
		resp, err := srv.Client().Do(req)
		if err != nil {
			t.Fatal(err)
		}
		_ = resp.Body.Close()
		return resp
	}
	first := get("")
	again := get(first.Header.Get("ETag"))
	if again.StatusCode != http.StatusNotModified {
		t.Fatalf("renderer revalidation = %d, want 304", again.StatusCode)
	}
	for _, resp := range []*http.Response{first, again} {
		if resp.Header.Get("Access-Control-Allow-Origin") != "app://renderer" || !strings.Contains(resp.Header.Get("Access-Control-Expose-Headers"), "ETag") {
			t.Fatalf("status %d: ACAO=%q expose=%q, want the renderer allowed to read ETag", resp.StatusCode, resp.Header.Get("Access-Control-Allow-Origin"), resp.Header.Get("Access-Control-Expose-Headers"))
		}
	}
}
