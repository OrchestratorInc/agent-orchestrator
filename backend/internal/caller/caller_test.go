package caller

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestMiddlewareKeepsOnlyABoundedCaller(t *testing.T) {
	for _, tc := range []struct{ name, header, want string }{
		{name: "agent", header: "proj-1", want: "proj-1"},
		{name: "none", header: "", want: ""},
		{name: "oversize", header: strings.Repeat("x", maxLen+1), want: ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var got string
			handler := Middleware(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) { got = From(r.Context()) }))
			req := httptest.NewRequest(http.MethodPost, "/api/v1/sessions", nil)
			if tc.header != "" {
				req.Header.Set(Header, tc.header)
			}
			handler.ServeHTTP(httptest.NewRecorder(), req)
			if got != tc.want {
				t.Fatalf("caller = %q, want %q", got, tc.want)
			}
		})
	}
}

func TestRefuseHostStopsACallMeantForAnotherMachine(t *testing.T) {
	ran := false
	handler := RefuseHost(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { ran = true }))
	req := httptest.NewRequest(http.MethodPost, "/api/v1/sessions/s1/send", nil)
	req.Header.Set(HostHeader, "build")
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if ran || rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), `"HOST_NOT_RESOLVED"`) || !strings.Contains(rec.Body.String(), "nothing ran") {
		t.Fatalf("ran = %v, status = %d, body = %s; want a 400 HOST_NOT_RESOLVED and nothing run", ran, rec.Code, rec.Body.String())
	}
	handler.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodGet, "/api/v1/sessions", nil))
	if !ran {
		t.Fatal("a call without --host was refused")
	}
}
