package anthropicnative

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"
	"unicode"
)

var (
	ErrAsyncToolsUnknown     = errors.New("native async tool support is unknown")
	ErrAsyncToolsUnsupported = errors.New("model does not support native async tools")
)

type modelMetadata struct {
	ID           string          `json:"id"`
	Capabilities json.RawMessage `json:"capabilities"`
}

func (m modelMetadata) requireAsyncTools(model string) error {
	var capabilities struct {
		AsyncTools struct {
			Supported *bool `json:"supported"`
		} `json:"async_tools"`
	}
	if model != m.ID || json.Unmarshal(m.Capabilities, &capabilities) != nil || capabilities.AsyncTools.Supported == nil {
		return ErrAsyncToolsUnknown
	}
	if !*capabilities.AsyncTools.Supported {
		return ErrAsyncToolsUnsupported
	}
	return nil
}

func (c MessagesClient) RequireAsyncTools(ctx context.Context, apiKey, model string) error {
	endpoint, err := c.endpoint()
	if err != nil {
		return fmt.Errorf("%w: %w", ErrAsyncToolsUnknown, err)
	}
	if model == "" || strings.IndexFunc(model, func(r rune) bool { return unicode.IsSpace(r) || unicode.IsControl(r) }) >= 0 || strings.TrimSpace(apiKey) == "" {
		return fmt.Errorf("%w: model ID and origin credential required", ErrAsyncToolsUnknown)
	}
	modelsURL := strings.TrimSuffix(endpoint, "/v1/messages") + "/v1/models"
	var entry modelMetadata
	if c.Gateway == "" {
		if strings.ContainsAny(model, `/\`) || model == "." || model == ".." {
			return fmt.Errorf("%w: invalid first-party model ID", ErrAsyncToolsUnknown)
		}
		if err := c.readModelMetadata(ctx, apiKey, modelsURL+"/"+url.PathEscape(model), &entry); err != nil {
			return err
		}
		return entry.requireAsyncTools(model)
	}
	var catalog struct {
		Data []modelMetadata `json:"data"`
	}
	if err := c.readModelMetadata(ctx, apiKey, modelsURL, &catalog); err != nil {
		return err
	}
	found := false
	for _, item := range catalog.Data {
		if item.ID == model {
			if found {
				return fmt.Errorf("%w: duplicate model ID in gateway catalog", ErrAsyncToolsUnknown)
			}
			entry, found = item, true
		}
	}
	if err := entry.requireAsyncTools(model); !errors.Is(err, ErrAsyncToolsUnknown) {
		return err
	}
	var detail modelMetadata
	if err := c.readModelMetadata(ctx, apiKey, modelsURL+"/info?id="+url.QueryEscape(model), &detail); err != nil {
		return err
	}
	return detail.requireAsyncTools(model)
}

func (c MessagesClient) readModelMetadata(ctx context.Context, apiKey, endpoint string, result any) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return ErrAsyncToolsUnknown
	}
	req.Header.Set("anthropic-version", "2023-06-01")
	if c.Gateway == "" {
		req.Header.Set("x-api-key", apiKey)
	} else {
		req.Header.Set("Authorization", "Bearer "+apiKey)
	}
	client := http.Client{Transport: c.Transport, Timeout: 15 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	res, err := client.Do(req)
	if err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return fmt.Errorf("%w: Models API request failed", ErrAsyncToolsUnknown)
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return fmt.Errorf("%w: Models API returned HTTP %d", ErrAsyncToolsUnknown, res.StatusCode)
	}
	const maxMetadataBytes = 2 << 20
	body, err := io.ReadAll(io.LimitReader(res.Body, maxMetadataBytes+1))
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if err != nil || len(body) > maxMetadataBytes || json.Unmarshal(body, result) != nil {
		return fmt.Errorf("%w: invalid model metadata", ErrAsyncToolsUnknown)
	}
	return nil
}
