package github

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/pkg/orchestratorfindings"
)

var _ orchestratorfindings.GitHub = (*ScanReader)(nil)

// ScanReader reads GitHub for the scans of an Orchestrator V2 orchestrator.
type ScanReader struct {
	client *Client
}

// NewScanReader returns a ScanReader that signs in as opts says.
func NewScanReader(opts ProviderOptions) (*ScanReader, error) {
	opts.SkipTokenPreflight = true
	provider, err := NewProvider(opts)
	if err != nil {
		return nil, err
	}
	limited := *provider.client.http
	limited.Transport = limitedAnswers{limited.Transport}
	provider.client.http = &limited
	return &ScanReader{client: provider.client}, nil
}

// maxScanAnswer is the most a scan reads of one answer from GitHub, in bytes.
const maxScanAnswer = 16 << 20

// limitedAnswers fails to read an answer past maxScanAnswer.
type limitedAnswers struct {
	next http.RoundTripper
}

func (t limitedAnswers) RoundTrip(req *http.Request) (*http.Response, error) {
	next := t.next
	if next == nil {
		next = http.DefaultTransport
	}
	resp, err := next.RoundTrip(req)
	if err != nil {
		return nil, err
	}
	resp.Body = http.MaxBytesReader(nil, resp.Body, maxScanAnswer)
	return resp, nil
}

// Get implements orchestratorfindings.GitHub.
func (r *ScanReader) Get(ctx context.Context, path string, query url.Values, out any) (bool, error) {
	resp, err := r.client.doRESTWithETag(ctx, http.MethodGet, path, query, "")
	if err != nil {
		return false, scanReadError(err)
	}
	if err := json.Unmarshal(resp.Body, out); err != nil {
		return false, errors.Errorf("github scm: decode %s: %w", path, err)
	}
	return resp.HasNextPage, nil
}

// Query implements orchestratorfindings.GitHub. This computer has one sign-in for every owner.
func (r *ScanReader) Query(ctx context.Context, _, query string, variables map[string]any, out any) error {
	if query = strings.TrimSpace(query); !strings.HasPrefix(query, "query") {
		return errors.New("github scm: a scan can only run a GraphQL query")
	}
	data, err := r.client.doGraphQL(ctx, query, variables)
	if err != nil {
		partial := missingParts(err)
		if data == nil || partial == nil {
			return scanReadError(err)
		}
		err = partial
	}
	b, encodeErr := json.Marshal(data)
	if encodeErr != nil {
		return errors.Errorf("github scm: encode graphql data: %w", encodeErr)
	}
	if decodeErr := json.Unmarshal(b, out); decodeErr != nil {
		return errors.Errorf("github scm: decode graphql data: %w", decodeErr)
	}
	return err
}

// missingParts returns nil when an error is not about one part of the answer.
func missingParts(err error) error {
	var answer *graphQLErrors
	if !errors.As(err, &answer) {
		return nil
	}
	partial := &orchestratorfindings.PartialError{}
	for _, e := range answer.all {
		if len(e.Path) == 0 {
			return nil
		}
		path := make([]string, len(e.Path))
		for i, part := range e.Path {
			path[i] = fmt.Sprint(part)
		}
		partial.Missing = append(partial.Missing, orchestratorfindings.MissingPart{
			Path: strings.Join(path, "."), Denied: e.Type == "NOT_FOUND" || e.Type == "FORBIDDEN",
		})
	}
	return partial
}

func scanReadError(err error) error {
	var limited *RateLimitError
	var tooLarge *http.MaxBytesError
	switch {
	case errors.As(err, &tooLarge):
		return errors.Errorf("%w: %w", orchestratorfindings.ErrTooLarge, err)
	case errors.As(err, &limited):
		reset := limited.ResetAt
		if limited.RetryAfter > 0 {
			reset = time.Now().Add(limited.RetryAfter)
		}
		return &orchestratorfindings.RateLimitedError{ResetAt: reset}
	case errors.Is(err, errForbidden):
		return errors.Errorf("%w: %w", orchestratorfindings.ErrForbidden, err)
	case errors.Is(err, ErrAuthFailed):
		return errors.Errorf("%w: %w", orchestratorfindings.ErrSignedOut, err)
	case errors.Is(err, ErrNotFound):
		return errors.Errorf("%w: %w", orchestratorfindings.ErrNotFound, err)
	}
	return err
}
