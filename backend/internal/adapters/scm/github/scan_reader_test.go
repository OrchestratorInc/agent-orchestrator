package github

import (
	"io"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/pkg/orchestratorfindings"
)

func newTestScanReader(t *testing.T, fake *fakeGH, token TokenSource) *ScanReader {
	t.Helper()
	r, err := NewScanReader(ProviderOptions{Token: token, RESTBase: fake.server.URL, GraphQLURL: fake.server.URL + "/graphql"})
	if err != nil {
		t.Fatal(err)
	}
	return r
}

func TestScanReaderErrors(t *testing.T) {
	for _, tc := range []struct {
		name, token string
		status      int
		header      map[string]string
		body        string
		want        error
	}{
		{name: "no token", want: orchestratorfindings.ErrSignedOut},
		{name: "expired token", token: "t", status: 401, body: `{"message":"Bad credentials"}`, want: orchestratorfindings.ErrSignedOut},
		{name: "not permitted", token: "t", status: 403, body: `{"message":"Resource not accessible"}`, want: orchestratorfindings.ErrForbidden},
		{name: "missing", token: "t", status: 404, body: `{"message":"Not Found"}`, want: orchestratorfindings.ErrNotFound},
		{name: "primary limit", token: "t", status: 403, body: `{"message":"API rate limit exceeded"}`, want: orchestratorfindings.ErrRateLimited,
			header: map[string]string{"X-RateLimit-Remaining": "0", "X-RateLimit-Reset": strconv.FormatInt(time.Now().Add(time.Hour).Unix(), 10)}},
		{name: "secondary limit", token: "t", status: 429, body: `{}`, header: map[string]string{"Retry-After": "60"}, want: orchestratorfindings.ErrRateLimited},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fake := newFakeGH(t)
			answer := func(w http.ResponseWriter, _ *http.Request) {
				for k, v := range tc.header {
					w.Header().Set(k, v)
				}
				w.WriteHeader(tc.status)
				_, _ = io.WriteString(w, tc.body)
			}
			fake.on(http.MethodGet, "/repos/acme/web", answer)
			fake.on(http.MethodPost, "/graphql", answer)
			r := newTestScanReader(t, fake, StaticTokenSource(tc.token))
			_, getErr := r.Get(t.Context(), "/repos/acme/web", nil, &struct{}{})
			queryErr := r.Query(t.Context(), "acme", "query { viewer { login } }", nil, &struct{}{})
			for call, err := range map[string]error{"get": getErr, "query": queryErr} {
				if !errors.Is(err, tc.want) {
					t.Errorf("%s: %v, want %v", call, err, tc.want)
				}
			}
			var limited *orchestratorfindings.RateLimitedError
			if errors.As(getErr, &limited) && limited.ResetAt.Before(time.Now()) {
				t.Errorf("reset at %s", limited.ResetAt)
			}
		})
	}
}

func TestScanReaderReads(t *testing.T) {
	fake := newFakeGH(t)
	fake.on(http.MethodGet, "/repos/acme/web/branches", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Link", `<https://api.github.com/x?page=2>; rel="next"`)
		_, _ = io.WriteString(w, `[{"name":"main"}]`)
	})
	answer := `{"data":{"a":{"id":"1"},"b":null},"errors":[{"type":"FORBIDDEN","path":["b","c",4],"message":"SAML enforcement"},{"path":["a"],"message":"Something went wrong"}]}`
	fake.on(http.MethodPost, "/graphql", func(w http.ResponseWriter, _ *http.Request) { _, _ = io.WriteString(w, answer) })
	r := newTestScanReader(t, fake, StaticTokenSource("t"))
	var branches []struct{ Name string }
	if more, err := r.Get(t.Context(), "/repos/acme/web/branches", nil, &branches); err != nil || !more || len(branches) != 1 || branches[0].Name != "main" {
		t.Fatalf("branches = %+v, more %t, err %v", branches, more, err)
	}
	var data struct{ A, B *struct{ ID string } }
	var partial *orchestratorfindings.PartialError
	if err := r.Query(t.Context(), "acme", "query { a b }", nil, &data); !errors.As(err, &partial) || data.A == nil || data.A.ID != "1" || data.B != nil {
		t.Fatalf("data = %+v, err %v", data, err)
	}
	if want := []orchestratorfindings.MissingPart{{Path: "b.c.4", Denied: true}, {Path: "a"}}; !slices.Equal(partial.Missing, want) {
		t.Fatalf("missing %+v, want %+v", partial.Missing, want)
	}
	for name, whole := range map[string]string{
		"an error about the whole answer": `{"data":{"a":null},"errors":[{"message":"Something went wrong"}]}`,
		"no data":                         `{"data":null,"errors":[{"path":["a"],"message":"Something went wrong"}]}`,
	} {
		answer = whole
		if err := r.Query(t.Context(), "acme", "query { a }", nil, &data); err == nil || errors.As(err, &partial) {
			t.Errorf("%s: %v", name, err)
		}
	}
	if err := r.Query(t.Context(), "acme", "mutation { x }", nil, &data); err == nil {
		t.Fatal("a scan ran a mutation")
	}
	if got := len(fake.calls()); got != 4 {
		t.Fatalf("%d requests reached GitHub", got)
	}
}

func TestScanReaderRefusesAHugeAnswer(t *testing.T) {
	fake := newFakeGH(t)
	size := maxScanAnswer
	answer := func(w http.ResponseWriter, _ *http.Request) {
		const body = `{"data":{}}`
		_, _ = io.WriteString(w, body+strings.Repeat(" ", size-len(body)))
	}
	fake.on(http.MethodGet, "/repos/acme/web/dependency-graph/sbom", answer)
	fake.on(http.MethodPost, "/graphql", answer)
	r := newTestScanReader(t, fake, StaticTokenSource("t"))
	for _, want := range []error{nil, orchestratorfindings.ErrTooLarge} {
		_, getErr := r.Get(t.Context(), "/repos/acme/web/dependency-graph/sbom", nil, &struct{}{})
		queryErr := r.Query(t.Context(), "acme", "query { a }", nil, &struct{}{})
		if !errors.Is(getErr, want) || !errors.Is(queryErr, want) {
			t.Errorf("%d bytes: get %v, query %v, want %v", size, getErr, queryErr, want)
		}
		size++
	}
}
