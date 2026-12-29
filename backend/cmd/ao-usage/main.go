// Read-only numeric dashboard adapter for the local desktop build.
// No caller-supplied URL, credentials, profile or model request.
package main

import (
	"context"
	"encoding/json"
	"github.com/aoagents/agent-orchestrator/backend/internal/providerkeys"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"time"
)

type metrics struct {
	Total *float64 `json:"total_credits,omitempty"`
	Spend *float64 `json:"total_usage,omitempty"`
	Usage *float64 `json:"usage,omitempty"`
	Limit *float64 `json:"limit,omitempty"`
	Left  *float64 `json:"limit_remaining,omitempty"`
}

func read(ctx context.Context, client *http.Client, key, path string) metrics {
	if key == "" || (path != "key" && path != "credits") {
		return metrics{}
	}
	req, err := http.NewRequestWithContext(ctx, "GET", "https://openrouter.ai/api/v1/"+path, nil)
	if err != nil {
		return metrics{}
	}
	req.Header.Set("Authorization", "Bearer "+key)
	res, err := client.Do(req)
	if err != nil {
		return metrics{}
	}
	defer res.Body.Close()
	if res.StatusCode != 200 {
		return metrics{}
	}
	var response struct {
		Data metrics `json:"data"`
	}
	if json.NewDecoder(io.LimitReader(res.Body, 65536)).Decode(&response) != nil {
		return metrics{}
	}
	return response.Data
}
func balances(ctx context.Context, rt http.RoundTripper, key string) metrics {
	c := &http.Client{Transport: rt, Timeout: 8 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	k := read(ctx, c, key, "key")
	a := read(ctx, c, key, "credits")
	return metrics{Total: a.Total, Spend: a.Spend, Usage: k.Usage, Limit: k.Limit, Left: k.Left}
}
func main() {
	h, e := os.UserHomeDir()
	if e != nil || h == "" || os.Getenv("AO_DATA_DIR") != "" {
		return
	}
	m, err := providerkeys.Load(filepath.Join(h, ".ao", "data"))
	if err != nil {
		return
	}
	_ = json.NewEncoder(os.Stdout).Encode(balances(context.Background(), nil, m["OPENROUTER_API_KEY"]))
}
