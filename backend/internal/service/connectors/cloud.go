package connectors

import (
	"context"
	"maps"
	"net/netip"
	"net/url"
	"slices"
	"strings"
	"time"

	"golang.org/x/oauth2"
)

const cloudTokenFreshness = 20 * time.Minute

const (
	cloudMaxURLBytes   = 8192
	cloudMaxValueBytes = 8192
	cloudMaxHeaders    = maxSecretPairs + 1
	cloudMaxWithValues = 64
	cloudMaxConnectors = 256
)

// CloudConnector is a desktop export entry. Only eligible HTTPS entries carry values.
type CloudConnector struct {
	Key           string
	Name          string
	Transport     Transport
	URL           string
	Headers       map[string]string
	LocalAddress  bool
	ExpiresAt     time.Time
	ProjectScoped bool
	SignInMissing bool
	TooLarge      bool
}

// CloudExport rechecks connector state after refreshing any expiring access tokens.
func (s *Service) CloudExport(ctx context.Context) ([]CloudConnector, error) {
	s.mu.Lock()
	if err := s.load(); err != nil {
		s.mu.Unlock()
		return nil, err
	}
	records := slices.Clone(s.records)
	s.mu.Unlock()
	renewCtx, cancel := context.WithTimeout(ctx, 35*time.Second)
	defer cancel()
	out := []CloudConnector{}
	sources := map[string]*savingSource{}
	exported := map[string]record{}
	for i := range records {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		rec := &records[i]
		if !rec.Enabled {
			continue
		}
		one := CloudConnector{Key: rec.Key, Name: rec.Name, Transport: rec.Transport}
		switch {
		case rec.ProjectID != "" || len(rec.ProjectIDs) > 0 || len(rec.ExcludedProjectIDs) > 0:
			one.ProjectScoped = true
		case rec.Transport == TransportStdio:
		case !cloudRemote(rec.URL):
			one.LocalAddress = true
		default:
			one.URL, one.Headers = rec.URL, maps.Clone(rec.Headers)
		}
		if one.URL == "" {
			out = append(out, one)
			continue
		}
		if rec.Transport == TransportHTTP && rec.Auth == AuthOAuth {
			token, source, err := s.cloudToken(renewCtx, rec.ID)
			if err != nil || token == nil || token.AccessToken == "" || !token.Valid() {
				one.URL, one.Headers = "", nil
				if rec.OAuth != nil && !rec.OAuth.Expiry.IsZero() && !rec.OAuth.Expiry.After(s.now()) {
					one.ExpiresAt = rec.OAuth.Expiry
				} else {
					one.SignInMissing = true
				}
			} else {
				if one.Headers == nil {
					one.Headers = map[string]string{}
				}
				one.Headers["Authorization"] = token.Type() + " " + token.AccessToken
				one.ExpiresAt = token.Expiry
				sources[rec.ID] = source
			}
		}
		exported[one.Key] = *rec
		out = append(out, one)
	}
	slices.SortFunc(out, func(a, b CloudConnector) int { return strings.Compare(a.Key, b.Key) })
	if len(out) > cloudMaxConnectors {
		out = out[:cloudMaxConnectors]
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	withValues := 0
	for i := range out {
		one := &out[i]
		if one.URL == "" {
			continue
		}
		rec := exported[one.Key]
		j := s.index(rec.ID)
		if j < 0 || !s.records[j].Enabled || !sameTarget(rec, s.records[j]) || rec.Key != s.records[j].Key ||
			s.records[j].ProjectID != "" || len(s.records[j].ProjectIDs) > 0 || len(s.records[j].ExcludedProjectIDs) > 0 ||
			(rec.Auth == AuthOAuth && s.sources[rec.ID] != sources[rec.ID]) {
			one.URL, one.Headers, one.SignInMissing = "", nil, true
			continue
		}
		if withValues >= cloudMaxWithValues || len(one.URL) > cloudMaxURLBytes || len(one.Headers) > cloudMaxHeaders ||
			slices.ContainsFunc(slices.Collect(maps.Values(one.Headers)), func(value string) bool { return len(value) > cloudMaxValueBytes }) {
			one.URL, one.Headers, one.TooLarge = "", nil, true
			continue
		}
		withValues++
	}
	return out, ctx.Err()
}

func cloudRemote(raw string) bool {
	target, err := url.Parse(raw)
	if err != nil || target.Scheme != "https" || target.User != nil || target.Fragment != "" {
		return false
	}
	host := strings.TrimSuffix(strings.ToLower(target.Hostname()), ".")
	if addr, err := netip.ParseAddr(host); err == nil {
		addr = addr.Unmap()
		return addr.IsGlobalUnicast() && !addr.IsPrivate() &&
			!netip.MustParsePrefix("100.64.0.0/10").Contains(addr) &&
			!netip.MustParsePrefix("198.18.0.0/15").Contains(addr)
	}
	return strings.Contains(host, ".") && !strings.HasSuffix(host, ".local") && !strings.HasSuffix(host, ".localhost") && !strings.HasSuffix(host, ".internal")
}

func (s *Service) cloudToken(ctx context.Context, id string) (*oauth2.Token, *savingSource, error) {
	source := s.tokenSource(id)
	if source == nil {
		return nil, nil, nil
	}
	if token, renewed := source.renewBefore(ctx, s.now().Add(cloudTokenFreshness)); renewed {
		return token, source, nil
	}
	token, err := source.tokenWithContext(ctx)
	return token, source, err
}

func (t *savingSource) renewBefore(ctx context.Context, deadline time.Time) (*oauth2.Token, bool) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.token.Expiry.IsZero() || t.token.RefreshToken == "" || !t.token.Expiry.Before(deadline) || !t.token.Valid() {
		return nil, false
	}
	next, err := t.refresh(ctx, t.token.RefreshToken)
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
