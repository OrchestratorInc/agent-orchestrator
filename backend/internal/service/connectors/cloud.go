package connectors

import (
	"context"
	"maps"
	"net/netip"
	"net/url"
	"slices"
	"strings"
	"sync"
	"time"

	"golang.org/x/oauth2"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

const cloudTokenFreshness = 20 * time.Minute

// CloudRenewalLimit bounds a renewal that has started, whatever happens to the export that asked for it.
const CloudRenewalLimit = 30 * time.Second

// cloudRenewalSlots bounds how many sign-ins one export renews at the same time.
const cloudRenewalSlots = 8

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
func (s *Service) CloudExport(ctx context.Context, renew bool) ([]CloudConnector, error) {
	s.mu.Lock()
	if err := s.load(); err != nil {
		s.mu.Unlock()
		return nil, err
	}
	records := slices.Clone(s.records)
	s.mu.Unlock()
	public := s.cloudTargets(ctx, records, renew)
	signIns := s.cloudSignIns(ctx, records, public, renew)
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
		case !public[rec.ID]:
			one.LocalAddress = true
		default:
			one.URL, one.Headers = rec.URL, maps.Clone(rec.Headers)
		}
		if one.URL == "" {
			out = append(out, one)
			continue
		}
		// Automatic mode also covers servers that confirmed anonymous access.
		if rec.Transport == TransportHTTP && rec.Auth == AuthOAuth && !anonymousConnection(*rec) {
			signIn := signIns[rec.ID]
			token := signIn.token
			if signIn.err != nil || token == nil || token.AccessToken == "" || !token.Valid() {
				// Cloud's clock can still place an expiry ahead, so never rely on it alone.
				one.URL, one.Headers, one.SignInMissing = "", nil, true
				if rec.OAuth != nil && !rec.OAuth.Expiry.IsZero() && !rec.OAuth.Expiry.After(s.now()) {
					one.ExpiresAt = rec.OAuth.Expiry
				}
			} else {
				if one.Headers == nil {
					one.Headers = map[string]string{}
				}
				maps.DeleteFunc(one.Headers, func(name, _ string) bool { return strings.EqualFold(name, "Authorization") })
				one.Headers["Authorization"] = token.Type() + " " + token.AccessToken
				one.ExpiresAt = token.Expiry
				sources[rec.ID] = signIn.source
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
			(rec.Auth == AuthOAuth && s.sources[rec.ID] != sources[rec.ID]) ||
			(anonymousConnection(rec) && !anonymousConnection(s.records[j])) {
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

// cloudSignIns tries the longest-waiting sign-ins first, so stalled providers cannot starve the others.
func (s *Service) cloudSignIns(ctx context.Context, records []record, public map[string]bool, renew bool) map[string]cloudRenewal {
	ctx, cancel := context.WithTimeout(ctx, 35*time.Second)
	defer cancel()
	type job struct {
		rec   record
		tried time.Time
		done  cloudRenewal
	}
	var jobs []*job
	s.mu.Lock()
	for _, rec := range records {
		if !public[rec.ID] || rec.Auth != AuthOAuth || anonymousConnection(rec) {
			continue
		}
		next := &job{rec: rec}
		if source := s.sources[rec.ID]; source != nil {
			next.tried = source.cloudTried
		}
		jobs = append(jobs, next)
	}
	s.mu.Unlock()
	slices.SortStableFunc(jobs, func(a, b *job) int { return a.tried.Compare(b.tried) })
	queue := make(chan *job, len(jobs))
	for _, next := range jobs {
		queue <- next
	}
	close(queue)
	var workers sync.WaitGroup
	for range min(cloudRenewalSlots, len(jobs)) {
		workers.Go(func() {
			for next := range queue {
				// Past the budget this still returns a token that works, without renewing it.
				next.done.token, next.done.source, next.done.err = s.cloudToken(ctx, next.rec, renew)
			}
		})
	}
	workers.Wait()
	signIns := make(map[string]cloudRenewal, len(jobs))
	for _, next := range jobs {
		signIns[next.rec.ID] = next.done
	}
	return signIns
}

func anonymousConnection(rec record) bool {
	return rec.Auth == AuthOAuth && rec.OAuth == nil && rec.Status == StatusConnected
}

// Resolve distinct hosts in parallel with a deadline per lookup and an
// overall budget, so a stalled resolver doesn't starve unrelated entries.
func (s *Service) cloudTargets(ctx context.Context, records []record, resolve bool) map[string]bool {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	public := make(map[string]bool)
	type lookup struct {
		host   string
		ids    []string
		public bool
	}
	hosts := make(map[string]*lookup)
	for _, rec := range records {
		if !rec.Enabled || rec.Transport != TransportHTTP || rec.ProjectID != "" || len(rec.ProjectIDs)+len(rec.ExcludedProjectIDs) != 0 {
			continue
		}
		target, err := url.Parse(rec.URL)
		if err != nil || target.Scheme != "https" || target.User != nil || target.Fragment != "" {
			continue
		}
		host := strings.TrimSuffix(strings.ToLower(target.Hostname()), ".")
		if addr, err := netip.ParseAddr(host); err == nil {
			public[rec.ID] = cloudAddress(addr)
			continue
		}
		if !resolve || !strings.Contains(host, ".") || strings.HasSuffix(host, ".local") || strings.HasSuffix(host, ".localhost") || strings.HasSuffix(host, ".internal") {
			continue
		}
		if hosts[host] == nil {
			hosts[host] = &lookup{host: host}
		}
		hosts[host].ids = append(hosts[host].ids, rec.ID)
	}
	jobs := make(chan *lookup, len(hosts))
	for _, job := range hosts {
		jobs <- job
	}
	close(jobs)
	var workers sync.WaitGroup
	for range min(8, len(hosts)) {
		workers.Go(func() {
			for job := range jobs {
				if ctx.Err() != nil {
					return
				}
				resolveCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
				addrs, err := s.lookupIP(resolveCtx, "ip", job.host)
				job.public = err == nil && resolveCtx.Err() == nil && len(addrs) > 0 &&
					!slices.ContainsFunc(addrs, func(a netip.Addr) bool { return !cloudAddress(a) })
				cancel()
			}
		})
	}
	workers.Wait()
	for _, job := range hosts {
		for _, id := range job.ids {
			public[id] = job.public
		}
	}
	return public
}

func cloudAddress(addr netip.Addr) bool {
	addr = addr.Unmap()
	return addr.IsGlobalUnicast() && !addr.IsPrivate() &&
		!netip.MustParsePrefix("0.0.0.0/8").Contains(addr) &&
		!netip.MustParsePrefix("100.64.0.0/10").Contains(addr) &&
		!netip.MustParsePrefix("198.18.0.0/15").Contains(addr)
}

func (s *Service) cloudEligibleLocked(rec record, source *savingSource) bool {
	i := s.index(rec.ID)
	if i < 0 || s.sources[rec.ID] != source {
		return false
	}
	current := s.records[i]
	return current.Enabled && sameTarget(rec, current) && current.OAuth != nil &&
		current.UpdatedAt.Equal(rec.UpdatedAt) && current.ProjectID == "" &&
		len(current.ProjectIDs) == 0 && len(current.ExcludedProjectIDs) == 0
}

type cloudRenewal struct {
	token  *oauth2.Token
	source *savingSource
	err    error
}

func (s *Service) cloudToken(ctx context.Context, rec record, renew bool) (*oauth2.Token, *savingSource, error) {
	source := s.tokenSource(rec.ID)
	if source == nil {
		return nil, nil, nil
	}
	if renew {
		if ctx.Err() == nil {
			s.mu.Lock()
			source.cloudTried = s.now()
			s.mu.Unlock()
		}
		if err := source.awaitCloudRenewal(ctx); err != nil {
			return nil, source, err
		}
	}
	current, renewal := s.startCloudRenewal(ctx, rec, source, renew)
	if renewal == nil {
		if current == nil {
			return nil, nil, nil
		}
		return current, source, nil
	}
	select {
	case done := <-renewal:
		return done.token, done.source, done.err
	case <-ctx.Done():
		if current.Valid() {
			return current, source, nil
		}
		return nil, source, ctx.Err()
	}
}

// awaitCloudRenewal joins a renewal an earlier export left open, unless the token still works.
func (t *savingSource) awaitCloudRenewal(ctx context.Context) error {
	t.mu.Lock()
	open := t.cloudRefresh
	valid := t.token.Valid()
	t.mu.Unlock()
	if open == nil || valid {
		return nil
	}
	select {
	case <-open:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

// startCloudRenewal returns the current token, or nil for a stale record, and
// a channel when a renewal started.
func (s *Service) startCloudRenewal(ctx context.Context, rec record, source *savingSource, renew bool) (*oauth2.Token, <-chan cloudRenewal) {
	source.mu.Lock()
	defer source.mu.Unlock()
	current := source.token
	if !renew || source.cloudRefresh != nil {
		return &current, nil
	}

	// DNS and waiting for a local token request can outlive an edit.
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.cloudEligibleLocked(rec, source) {
		return nil, nil
	}
	// Cloud may be the only consumer. Retry a failed save even when the
	// access token is fresh enough to skip another provider request.
	if source.unsaved {
		source.unsaved = s.keepTokenLocked(source, &current) != nil
	}
	s.closeMu.Lock()
	defer s.closeMu.Unlock()
	if current.RefreshToken == "" || s.closing || ctx.Err() != nil ||
		(current.Valid() && (current.Expiry.IsZero() || !current.Expiry.Before(s.now().Add(cloudTokenFreshness)))) {
		return &current, nil
	}
	source.cloudRefresh = make(chan struct{})
	result := make(chan cloudRenewal, 1)
	// The provider may spend the old grant as soon as it sees the request, so
	// the reply must be saved even if the desktop has gone.
	renewCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), CloudRenewalLimit)
	s.renewals.Go(func() {
		defer cancel()
		result <- s.finishCloudRenewal(renewCtx, rec, source, current)
	})
	return &current, result
}

func (s *Service) finishCloudRenewal(ctx context.Context, rec record, source *savingSource, current oauth2.Token) cloudRenewal {
	next, err := source.refresh(ctx, current.RefreshToken)
	source.mu.Lock()
	defer source.mu.Unlock()
	close(source.cloudRefresh)
	source.cloudRefresh = nil

	s.mu.Lock()
	defer s.mu.Unlock()
	eligible := s.cloudEligibleLocked(rec, source)
	if err != nil {
		if !eligible {
			return cloudRenewal{}
		}
		if source.token.Valid() {
			current = source.token
			return cloudRenewal{token: &current, source: source}
		}
		var refused *oauth2.RetrieveError
		if errors.As(err, &refused) && refused.ErrorCode == "invalid_grant" {
			_, _ = s.clearSignInLocked(rec.ID)
		}
		return cloudRenewal{source: source, err: err}
	}
	// A rotating provider has spent the old grant. Keep its replacement
	// for the same local sign-in even if an edit invalidated this export.
	rotated := next.RefreshToken != "" && next.RefreshToken != current.RefreshToken
	if !eligible && (!rotated || s.sources[rec.ID] != source) {
		return cloudRenewal{}
	}
	if next.RefreshToken == "" {
		next.RefreshToken = current.RefreshToken
	}
	source.token = *next
	source.unsaved = s.keepTokenLocked(source, next) != nil
	if !eligible {
		return cloudRenewal{}
	}
	return cloudRenewal{token: next, source: source}
}

// CloseCloudRenewals saves every renewed sign-in, or reports it. The connectors file never changes after it returns.
func (s *Service) CloseCloudRenewals(ctx context.Context) error {
	s.closeMu.Lock()
	s.closing = true
	s.closeMu.Unlock()
	defer s.closeFile()
	saved := make(chan error, 1)
	go func() { saved <- s.saveUnsavedTokens() }()
	select {
	case err := <-saved:
		return err
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (s *Service) saveUnsavedTokens() error {
	s.mu.Lock()
	sources := slices.Collect(maps.Values(s.sources))
	s.mu.Unlock()
	drained := make(chan struct{})
	go func() {
		s.renewals.Wait()
		for _, source := range sources {
			_ = source.saveUnsaved() // also waits for a local renewal, which holds source.mu
		}
		close(drained)
	}()
	failed := make([]error, len(sources))
	var saves sync.WaitGroup
	for i, source := range sources {
		saves.Go(func() { failed[i] = source.saveUntil(drained) })
	}
	saves.Wait()
	<-drained
	return errors.Join(failed...)
}

// saveUntil keeps retrying a failed save while renewals of other connectors hold shutdown open.
func (t *savingSource) saveUntil(drained <-chan struct{}) error {
	for {
		_ = t.saveUnsaved()
		select {
		case <-drained:
			return t.saveUnsaved()
		case <-time.After(time.Second):
		}
	}
}

func (t *savingSource) saveUnsaved() error {
	t.mu.Lock()
	defer t.mu.Unlock()
	if !t.unsaved {
		return nil
	}
	current := t.token
	if err := t.service.keepToken(t, &current); err != nil {
		return errors.Errorf("save the renewed sign-in of connector %s: %w", t.id, err)
	}
	t.unsaved = false
	return nil
}
