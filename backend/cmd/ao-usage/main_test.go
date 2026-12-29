package main

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"testing"
)

type mock func(*http.Request) (*http.Response, error)

func (m mock) RoundTrip(r *http.Request) (*http.Response, error) { return m(r) }
func TestDashboard(t *testing.T) {
	for _, status := range []int{200, 302, 401} {
		count := 0
		f := mock(func(r *http.Request) (*http.Response, error) {
			count++
			if r.Method != "GET" || r.URL.Host != "openrouter.ai" || (r.URL.Path != "/api/v1/key" && r.URL.Path != "/api/v1/credits") {
				t.Fatal("unexpected destination")
			}
			return &http.Response{StatusCode: status, Header: http.Header{"Location": []string{"https://invalid.example"}}, Body: io.NopCloser(strings.NewReader(`{"data":{"label":"PRIVATE","usage":0,"total_usage":2.5,"total_credits":10}}`))}, nil
		})
		m := balances(context.Background(), f, "fixture")
		b, _ := json.Marshal(m)
		if count != 2 || strings.Contains(string(b), "PRIVATE") || status != 200 && string(b) != "{}" || status == 200 && (m.Usage == nil || *m.Usage != 0 || *m.Total-*m.Spend != 7.5) {
			t.Fatal("bad reading")
		}
	}
}
