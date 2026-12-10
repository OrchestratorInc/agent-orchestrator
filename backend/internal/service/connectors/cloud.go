package connectors

import (
	"context"
	"maps"
	"slices"
	"strings"
	"time"

	"golang.org/x/oauth2"
)

const cloudTokenFreshness = 20 * time.Minute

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
}

// CloudExport returns every enabled connector for AO Cloud. A sign-in close to expiry is renewed first; a
// connector limited to one project, or whose sign-in is missing, is sent without values.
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
		if rec.ProjectID != "" {
			one.ProjectScoped = true
			one.URL = MaskedURL(rec.URL)
			out = append(out, one)
			continue
		}
		one.Args, one.Env, one.Headers = slices.Clone(rec.Args), maps.Clone(rec.Env), maps.Clone(rec.Headers)
		if rec.Transport == TransportHTTP && rec.Auth == AuthOAuth {
			token, err := s.cloudToken(ctx, rec.ID)
			if err != nil || token == nil || token.AccessToken == "" {
				one.SignInMissing, one.Headers = true, nil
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
	return out, nil
}

func (s *Service) cloudToken(ctx context.Context, id string) (*oauth2.Token, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	source := s.tokenSource(id)
	if source == nil {
		return nil, nil
	}
	if token, renewed := source.renewBefore(s.now().Add(cloudTokenFreshness)); renewed {
		return token, nil
	}
	return source.Token()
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
