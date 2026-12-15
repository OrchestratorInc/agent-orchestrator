package connectors

import (
	"context"
	"maps"
	"net/url"
	"slices"
	"strings"
	"time"

	"golang.org/x/oauth2"
)

const cloudTokenFreshness = 20 * time.Minute

// Limits of AO Cloud's connector contract (CloudConnectorInput). A connector over them, or past the first
// cloudMaxWithValues connectors, is sent without values and marked TooLarge.
const (
	cloudMaxURLBytes   = 8192
	cloudMaxValueBytes = 8192
	cloudMaxHeaders    = maxSecretPairs + 1
	cloudMaxWithValues = 64
	cloudMaxConnectors = 256
)

// CloudConnector is one enabled connector as the desktop sends it to AO Cloud, with its secret values.
type CloudConnector struct {
	Key           string
	Name          string
	Transport     Transport
	URL           string
	Headers       map[string]string
	Command       string
	Args          []string
	Env           map[string]string
	ExpiresAt     time.Time
	ProjectScoped bool
	SignInMissing bool
	TooLarge      bool
}

// CloudExport returns the enabled connectors for AO Cloud, at most cloudMaxConnectors. A sign-in close to
// expiry is renewed first. A connector limited to some projects, whose sign-in is missing or whose target
// changed while exporting, or over Cloud's limits, is sent without values and with its URL's query values
// hidden.
func (s *Service) CloudExport(ctx context.Context) ([]CloudConnector, error) {
	s.mu.Lock()
	if err := s.load(); err != nil {
		s.mu.Unlock()
		return nil, err
	}
	records := slices.Clone(s.records)
	s.mu.Unlock()
	out := []CloudConnector{}
	for i := range records {
		rec := &records[i]
		if !rec.Enabled {
			continue
		}
		one := CloudConnector{Key: rec.Key, Name: rec.Name, Transport: rec.Transport, URL: rec.URL, Command: rec.Command}
		// Cloud sessions have no local project to match, so any project limit (one project, several, or an
		// exclusion list) keeps the values on this computer.
		if rec.ProjectID != "" || len(rec.ProjectIDs) > 0 || len(rec.ExcludedProjectIDs) > 0 {
			one.ProjectScoped = true
			one.URL = MaskedURL(rec.URL)
			out = append(out, one)
			continue
		}
		one.Args, one.Env, one.Headers = slices.Clone(rec.Args), maps.Clone(rec.Env), maps.Clone(rec.Headers)
		// A command runs in the session's sandbox, where its environment would be readable, so Cloud does not run
		// one with environment values (command_values). Only the names go, for the reason shown.
		for name := range one.Env {
			one.Env[name] = ""
		}
		if rec.Transport == TransportHTTP && rec.Auth == AuthOAuth {
			token, source, err := s.cloudToken(ctx, rec.ID)
			if err != nil || token == nil || token.AccessToken == "" || !s.sameExportTarget(*rec, source) {
				one = withoutValues(one)
				one.SignInMissing = true
			} else {
				if one.Headers == nil {
					one.Headers = map[string]string{}
				}
				one.Headers["Authorization"] = token.Type() + " " + token.AccessToken
				one.ExpiresAt = token.Expiry
			}
		}
		out = append(out, one)
	}
	slices.SortFunc(out, func(a, b CloudConnector) int { return strings.Compare(a.Key, b.Key) })
	if len(out) > cloudMaxConnectors {
		out = out[:cloudMaxConnectors]
	}
	withValues := 0
	for i := range out {
		if !out[i].usable() {
			continue
		}
		fits := out[i].fitsCloud()
		if fits && !out[i].carriesValues() {
			continue
		}
		if !fits || withValues >= cloudMaxWithValues {
			out[i] = withoutValues(out[i])
			out[i].TooLarge = true
			continue
		}
		withValues++
	}
	return out, nil
}

// usable reports whether Cloud can use the connector as far as the desktop knows: not limited to projects and
// not missing its sign-in.
func (c CloudConnector) usable() bool {
	return !c.ProjectScoped && !c.SignInMissing
}

// carriesValues reports whether the connector holds anything secret: headers, arguments, environment or
// query values in its URL. Only these count toward cloudMaxWithValues.
func (c CloudConnector) carriesValues() bool {
	if len(c.Headers) > 0 || len(c.Args) > 0 || len(c.Env) > 0 {
		return true
	}
	target, err := url.Parse(c.URL)
	return err == nil && (target.User != nil || strings.Contains(target.RawQuery, "="))
}

func (c CloudConnector) fitsCloud() bool {
	tooLong := func(value string) bool { return len(value) > cloudMaxValueBytes }
	return len(c.URL) <= cloudMaxURLBytes && len(c.Command) <= cloudMaxValueBytes && len(c.Headers) <= cloudMaxHeaders &&
		len(c.Env) <= maxSecretPairs && len(c.Args) <= maxArgs && !slices.ContainsFunc(c.Args, tooLong) &&
		!slices.ContainsFunc(slices.Collect(maps.Values(c.Headers)), tooLong) &&
		!slices.ContainsFunc(slices.Collect(maps.Values(c.Env)), tooLong)
}

// withoutValues drops a connector's secret values: headers, arguments, environment and its URL's query values.
func withoutValues(c CloudConnector) CloudConnector {
	c.Headers, c.Args, c.Env, c.ExpiresAt = nil, nil, nil, time.Time{}
	if c.URL != "" {
		c.URL = MaskedURL(c.URL)
	}
	if len(c.URL) > cloudMaxURLBytes {
		if target, err := url.Parse(c.URL); err == nil {
			c.URL = (&url.URL{Scheme: target.Scheme, Host: target.Host}).String()
		}
	}
	return c
}

// sameExportTarget reports whether rec is still the connector's target and source still its sign-in, so a
// token is never paired with an address the connector was moved away from while exporting.
func (s *Service) sameExportTarget(rec record, source *savingSource) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.load(); err != nil {
		return false
	}
	i := s.index(rec.ID)
	return i >= 0 && sameTarget(rec, s.records[i]) && s.sources[rec.ID] == source
}

func (s *Service) cloudToken(ctx context.Context, id string) (*oauth2.Token, *savingSource, error) {
	if err := ctx.Err(); err != nil {
		return nil, nil, err
	}
	source := s.tokenSource(id)
	if source == nil {
		return nil, nil, nil
	}
	if token, renewed := source.renewBefore(s.now().Add(cloudTokenFreshness)); renewed {
		return token, source, nil
	}
	token, err := source.Token()
	return token, source, err
}

func (t *savingSource) renewBefore(deadline time.Time) (*oauth2.Token, bool) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.token.Expiry.IsZero() || t.token.RefreshToken == "" || !t.token.Expiry.Before(deadline) || !t.token.Valid() {
		return nil, false
	}
	next, err := t.refresh(t.token.RefreshToken)
	if err != nil {
		current := t.token
		return &current, true
	}
	if next.RefreshToken == "" {
		next.RefreshToken = t.token.RefreshToken
	}
	t.token = *next
	t.unsaved = t.service.keepToken(t, next) != nil
	return next, true
}
