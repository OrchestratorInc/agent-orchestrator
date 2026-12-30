package gitlab

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/tracker/httpkit"
)

type responseRoundTripper func(*http.Request) (*http.Response, error)

func (f responseRoundTripper) RoundTrip(req *http.Request) (*http.Response, error) {
	return f(req)
}

type failingResponseBody struct {
	err    error
	closed bool
}

func (b *failingResponseBody) Read(p []byte) (int, error) {
	return copy(p, `{"id":42}`), b.err
}

func (b *failingResponseBody) Close() error {
	b.closed = true
	return nil
}

func testResponse(status int, etag, body string) *http.Response {
	header := make(http.Header)
	if etag != "" {
		header.Set("ETag", etag)
	}
	return &http.Response{
		StatusCode: status,
		Status:     fmt.Sprintf("%d %s", status, http.StatusText(status)),
		Header:     header,
		Body:       io.NopCloser(strings.NewReader(body)),
	}
}

// Even syntactically complete JSON is unusable when the transport reports
// that its response body was not read successfully.
func TestResponseReadFailure(t *testing.T) {
	for _, operation := range []string{"external_etag", "merge", "get", "pagination"} {
		for _, status := range []int{200, 304, 401, 403, 404, 409, 429, 500} {
			t.Run(fmt.Sprintf("%s/%d", operation, status), func(t *testing.T) {
				readErr := errors.New("response interrupted")
				body := &failingResponseBody{err: readErr}
				now := time.Date(2026, 12, 21, 10, 0, 0, 0, time.UTC)
				gate := httpkit.NewHostCooldownGateWithClock(func() time.Time { return now })
				c := NewClient(ClientOptions{
					Cooldown: gate,
					HTTPClient: &http.Client{Transport: responseRoundTripper(func(req *http.Request) (*http.Response, error) {
						wantMethod := http.MethodGet
						if operation == "merge" {
							wantMethod = http.MethodPut
						}
						if req.Method != wantMethod {
							t.Errorf("request method = %s, want %s", req.Method, wantMethod)
						}
						resp := testResponse(status, `"new"`, "")
						resp.Header.Set("Retry-After", "60")
						resp.Body = body
						return resp, nil
					})},
				})
				const path = "/projects/1/merge_requests/42"
				c.storeCacheEntry(c.restURL(path, nil), `"old"`, []byte(`{"id":1}`))
				var resp RESTResponse
				var err error
				handlerCalls := 0
				switch operation {
				case "external_etag":
					resp, err = c.doRESTWithETag(context.Background(), path, nil, `"old"`)
				case "merge":
					resp, err = c.doMERGE(context.Background(), path, nil, nil)
				case "get":
					resp, err = c.doGET(context.Background(), path, nil)
				case "pagination":
					_, err = c.doGETPaginated(context.Background(), path, nil, func([]byte) error {
						handlerCalls++
						return nil
					})
				}
				if !errors.Is(err, readErr) {
					t.Errorf("error = %v, want wrapped response read failure", err)
				}
				if operation != "pagination" && resp.StatusCode != status {
					t.Errorf("status = %d, want %d", resp.StatusCode, status)
				}
				if len(resp.Body) != 0 || resp.ETag != "" || resp.NotModified {
					t.Errorf("failed read exposed a usable response: %+v", resp)
				}
				if !body.closed {
					t.Error("response body was not closed")
				}
				if handlerCalls != 0 {
					t.Errorf("pagination handler called %d times after failed read", handlerCalls)
				}
				assertResponseErrorClass(t, status, err)
				if status == http.StatusTooManyRequests {
					now = now.Add(time.Minute)
				}
				c.http.Transport = responseRoundTripper(func(req *http.Request) (*http.Response, error) {
					if got := req.Header.Get("If-None-Match"); got != `"old"` {
						t.Errorf("validator after failed read = %q, want old", got)
					}
					return testResponse(304, `"old"`, ""), nil
				})
				cached, err := c.doGET(context.Background(), path, nil)
				if err != nil || string(cached.Body) != `{"id":1}` {
					t.Errorf("cached response after failed read = %+v, %v", cached, err)
				}
			})
		}
	}
}

func assertResponseErrorClass(t *testing.T, status int, err error) {
	t.Helper()
	var want error
	switch status {
	case 401, 403:
		want = ErrAuthFailed
	case 404:
		want = ErrNotFound
	case 429:
		want = ErrRateLimited
		var rateLimit *RateLimitError
		if !errors.As(err, &rateLimit) || rateLimit.RetryAfter != time.Minute {
			t.Errorf("rate limit hint lost: %v", err)
		}
	}
	if want != nil && !errors.Is(err, want) {
		t.Errorf("error = %v, want status classification %v", err, want)
	}
}

func TestDoGETNotModifiedUsesRequestSnapshot(t *testing.T) {
	for _, interleave := range []string{"replace", "evict"} {
		t.Run(interleave, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			started := make(chan struct{})
			release := make(chan struct{})
			const path = "/projects/1/merge_requests/42"
			c := NewClient(ClientOptions{HTTPClient: &http.Client{Transport: responseRoundTripper(func(req *http.Request) (*http.Response, error) {
				if req.Context().Value(snapshotRequestKey{}) != nil {
					if got := req.Header.Get("If-None-Match"); got != `"old"` {
						return nil, fmt.Errorf("conditional validator = %q, want old", got)
					}
					close(started)
					select {
					case <-release:
						return testResponse(304, "", ""), nil
					case <-req.Context().Done():
						return nil, req.Context().Err()
					}
				}
				return testResponse(200, `"new"`, `{"id":2}`), nil
			})}})
			c.storeCacheEntry(c.restURL(path, nil), `"old"`, []byte(`{"id":1}`))
			type result struct {
				response RESTResponse
				err      error
			}
			done := make(chan result, 1)
			go func() {
				resp, err := c.doGET(context.WithValue(ctx, snapshotRequestKey{}, true), path, nil)
				done <- result{resp, err}
			}()
			select {
			case <-started:
			case <-ctx.Done():
				t.Fatal("conditional request did not start")
			}
			if interleave == "replace" {
				if _, err := c.doGET(ctx, path, nil); err != nil {
					t.Fatal(err)
				}
			} else {
				for i := 0; i < cacheMaxEntries; i++ {
					if _, err := c.doGET(ctx, fmt.Sprintf("/projects/%d", i), nil); err != nil {
						t.Fatal(err)
					}
				}
			}
			close(release)
			select {
			case got := <-done:
				if got.err != nil {
					t.Fatal(got.err)
				}
				if got.response.StatusCode != http.StatusOK || !got.response.NotModified || got.response.ETag != `"old"` || string(got.response.Body) != `{"id":1}` {
					t.Errorf("304 response = %+v, want original conditional body and validator", got.response)
				}
			case <-ctx.Done():
				t.Fatal("conditional request did not finish")
			}
			c.http.Transport = responseRoundTripper(func(req *http.Request) (*http.Response, error) {
				want := `"new"`
				if interleave == "evict" {
					want = ""
				}
				if got := req.Header.Get("If-None-Match"); got != want {
					t.Errorf("validator after interleaved 304 = %q, want %q", got, want)
				}
				return testResponse(200, `"new"`, `{"id":2}`), nil
			})
			if _, err := c.doGET(ctx, path, nil); err != nil {
				t.Fatal(err)
			}
		})
	}
}

type snapshotRequestKey struct{}

func TestDoGETNotModifiedWithoutCachedBody(t *testing.T) {
	c := NewClient(ClientOptions{HTTPClient: &http.Client{Transport: responseRoundTripper(func(req *http.Request) (*http.Response, error) {
		if got := req.Header.Get("If-None-Match"); got != "" {
			t.Errorf("uncached request sent validator %q", got)
		}
		return testResponse(304, `"unknown"`, ""), nil
	})}})
	resp, err := c.doGET(context.Background(), "/projects/1", nil)
	if err == nil || resp.NotModified || len(resp.Body) != 0 {
		t.Errorf("uncached 304 = %+v, %v; want error", resp, err)
	}
}

func TestDoGETCacheBodyOwnership(t *testing.T) {
	calls := 0
	c := NewClient(ClientOptions{HTTPClient: &http.Client{Transport: responseRoundTripper(func(req *http.Request) (*http.Response, error) {
		calls++
		if calls == 1 {
			return testResponse(200, `"old"`, `{"id":1}`), nil
		}
		return testResponse(304, `"old"`, ""), nil
	})}})
	for i := 0; i < 3; i++ {
		resp, err := c.doGET(context.Background(), "/projects/1", nil)
		if err != nil {
			t.Fatal(err)
		}
		if string(resp.Body) != `{"id":1}` {
			t.Fatalf("response %d body = %q, cache was changed by caller", i, resp.Body)
		}
		resp.Body[0] = '!'
	}
}

func TestDoGETPaginatedReadFailureStopsNextPage(t *testing.T) {
	readErr := errors.New("second page interrupted")
	calls, handled := 0, 0
	c := NewClient(ClientOptions{HTTPClient: &http.Client{Transport: responseRoundTripper(func(req *http.Request) (*http.Response, error) {
		calls++
		resp := testResponse(200, "", `[{"id":1}]`)
		resp.Header.Set("Link", `<https://gitlab.com/api/v4/projects/1?page=2>; rel="next"`)
		if calls == 2 {
			resp.Body = &failingResponseBody{err: readErr}
		}
		return resp, nil
	})}})
	truncated, err := c.doGETPaginated(context.Background(), "/projects/1", url.Values{}, func([]byte) error {
		handled++
		return nil
	})
	if !errors.Is(err, readErr) || truncated || calls != 2 || handled != 1 {
		t.Errorf("pagination = truncated %v, error %v, requests %d, handled %d; want read error after first page", truncated, err, calls, handled)
	}
}

func TestSharedCooldownShortCircuitsAcrossClients(t *testing.T) {
	now := time.Date(2026, 12, 21, 10, 0, 0, 0, time.UTC)
	gate := httpkit.NewHostCooldownGateWithClock(func() time.Time { return now })
	calls := 0
	transport := responseRoundTripper(func(req *http.Request) (*http.Response, error) {
		calls++
		if calls == 1 {
			resp := testResponse(http.StatusTooManyRequests, "", `{"message":"rate limit"}`)
			resp.Header.Set("Retry-After", "120")
			return resp, nil
		}
		return testResponse(http.StatusOK, "", `{}`), nil
	})
	hc := &http.Client{Transport: transport}
	c1 := NewClient(ClientOptions{HTTPClient: hc, RESTBase: "https://gitlab.example/api/v4", Cooldown: gate})
	tokenLookups := 0
	tokens := &GLabTokenSource{GLab: func(context.Context) (string, error) {
		tokenLookups++
		return "tok", nil
	}}
	c2 := NewClient(ClientOptions{HTTPClient: hc, RESTBase: "https://gitlab.example/api/v4", Cooldown: gate, Token: tokens})
	other := NewClient(ClientOptions{HTTPClient: hc, RESTBase: "https://gitlab.example:8443/api/v4", Cooldown: gate})

	if _, err := c1.doGET(context.Background(), "/projects/1", nil); !errors.Is(err, ErrRateLimited) {
		t.Fatalf("c1.doGET err = %v, want ErrRateLimited", err)
	}
	if calls != 1 {
		t.Fatalf("calls after initial 429 = %d, want 1", calls)
	}

	assertLocalCooldown := func(name string, err error) {
		t.Helper()
		if !errors.Is(err, ErrHostCooldown) || !errors.Is(err, ErrRateLimited) {
			t.Fatalf("%s err = %v, want ErrHostCooldown", name, err)
		}
	}

	_, err := c2.doRESTWithETag(context.Background(), "/projects/1", nil, "")
	assertLocalCooldown("doRESTWithETag", err)
	_, err = c2.doGET(context.Background(), "/projects/1", nil)
	assertLocalCooldown("doGET", err)
	_, err = c2.doGETRaw(context.Background(), "/projects/1/jobs/1/trace")
	assertLocalCooldown("doGETRaw", err)
	_, err = c2.doWrite(context.Background(), http.MethodPut, "/projects/1/merge_requests/1/merge", nil, nil)
	assertLocalCooldown("doWrite", err)
	_, err = c2.doPOSTFile(context.Background(), "/projects/1/uploads", "a.txt", "text/plain", []byte("x"))
	assertLocalCooldown("doPOSTFile", err)
	_, err = c2.doGETPaginated(context.Background(), "/projects/1/merge_requests", nil, func([]byte) error { return nil })
	assertLocalCooldown("doGETPaginated", err)

	if calls != 1 {
		t.Fatalf("outbound calls during active cooldown = %d, want 1", calls)
	}
	// `glab auth status` queries GitLab itself, so a lookup would bypass the gate.
	if tokenLookups != 0 {
		t.Fatalf("token lookups during active cooldown = %d, want 0", tokenLookups)
	}
	if _, err := other.doGET(context.Background(), "/projects/1", nil); err != nil {
		t.Fatalf("different port should not be blocked: %v", err)
	}
	if calls != 2 {
		t.Fatalf("calls after unblocked host = %d, want 2", calls)
	}

	now = now.Add(2 * time.Minute)
	if _, err := c2.doGET(context.Background(), "/projects/1", nil); err != nil {
		t.Fatalf("c2.doGET after expiry = %v, want nil", err)
	}
	if calls != 3 {
		t.Fatalf("calls after cooldown expiry = %d, want 3", calls)
	}
}

func TestCooldownAppliesToRedirectHops(t *testing.T) {
	const origin, target = "gitlab.example", "gitlab.example:8443"
	for _, cooling := range []bool{true, false} {
		gate := httpkit.NewHostCooldownGate()
		if cooling {
			gate.Record(target, time.Minute, time.Time{})
		}
		requests := map[string]int{}
		hc := &http.Client{Transport: responseRoundTripper(func(req *http.Request) (*http.Response, error) {
			requests[req.URL.Host]++
			if req.URL.Host == target {
				return testResponse(http.StatusTooManyRequests, "", `{}`), nil
			}
			resp := testResponse(http.StatusTemporaryRedirect, "", "")
			resp.Header.Set("Location", "https://"+target+req.URL.Path)
			return resp, nil
		})}
		c := NewClient(ClientOptions{HTTPClient: hc, RESTBase: "https://" + origin + "/api/v4", Cooldown: gate})

		_, err := c.doGET(context.Background(), "/projects/1", nil)

		if !errors.Is(err, ErrRateLimited) || errors.Is(err, ErrHostCooldown) != cooling {
			t.Errorf("target cooling %v: err = %v", cooling, err)
		}
		if wantHits := map[bool]int{true: 0, false: 1}[cooling]; requests[target] != wantHits {
			t.Errorf("target cooling %v: requests to target = %d, want %d", cooling, requests[target], wantHits)
		}
		_, _, originCooling := gate.Check(origin)
		_, _, targetCooling := gate.Check(target)
		if originCooling || !targetCooling {
			t.Errorf("target cooling %v: origin cooling = %v, target cooling = %v; want only target", cooling, originCooling, targetCooling)
		}
	}
}
