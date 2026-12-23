package orchestratorfindings

import (
	"context"
	"errors"
	"net/url"
	"strings"
	"sync"
	"time"
)

// GitHub reads GitHub for a scan, which can call it from several goroutines at once. It cannot change anything there.
// Each call is one request, and an error matches ErrSignedOut, ErrRateLimited, ErrForbidden, ErrNotFound or ErrTooLarge
// when that is what went wrong. Every host has its own limit to the size of an answer: GitHub's list of the packages in a
// large repository has several megabytes.
type GitHub interface {
	// Get reads one page of a REST path, such as "/repos/acme/web/branches", into out and reports whether GitHub has more.
	Get(ctx context.Context, path string, query url.Values, out any) (more bool, err error)
	// Query runs a GraphQL query about the repositories of one owner, a person or an organization, and reads its data
	// into out. A host can hold a different sign-in for every owner, so a query never asks for the viewer: Env.Person
	// says whose work the scan is about. After a *PartialError, out has what GitHub did answer,
	// with null for the rest.
	Query(ctx context.Context, owner, query string, variables map[string]any, out any) error
}

var (
	// ErrSignedOut reports that there is no account to read with, or that GitHub no longer accepts it.
	ErrSignedOut = errors.New("signed out of GitHub")
	// ErrRateLimited reports that GitHub refuses reads for a while. RateLimitedError says until when.
	ErrRateLimited = errors.New("over GitHub's rate limit")
	// ErrForbidden reports that the account may not read this.
	ErrForbidden = errors.New("not permitted on GitHub")
	// ErrNotFound reports that it does not exist, or that the account may not know of it.
	ErrNotFound = errors.New("not found on GitHub")
	// ErrTooLarge reports an answer over the host's limit.
	ErrTooLarge = errors.New("the answer from GitHub is too large to read here")
	// ErrRequestLimit reports that a scan used up its requests.
	ErrRequestLimit = errors.New("the scan's request limit is reached")
)

// RateLimitedError is ErrRateLimited with the time reads work again, zero when GitHub did not say.
type RateLimitedError struct {
	ResetAt time.Time
}

func (e *RateLimitedError) Error() string { return ErrRateLimited.Error() }

// Is matches ErrRateLimited.
func (e *RateLimitedError) Is(target error) bool { return target == ErrRateLimited }

// PartialError reports a GraphQL answer with parts missing. A host returns it only when every error GitHub gave says
// which part it is about.
type PartialError struct {
	Missing []MissingPart
}

// MissingPart is one error in a GraphQL answer.
type MissingPart struct {
	// Path is where it is in the data, such as "r1.pullRequest" or "viewer.pullRequests.nodes.4".
	Path string
	// Denied is set when GitHub said NOT_FOUND or FORBIDDEN: the account cannot read it, now or later.
	Denied bool
}

func (e *PartialError) Error() string {
	paths := make([]string, len(e.Missing))
	for i, part := range e.Missing {
		paths[i] = part.Path
	}
	return "incomplete answer from GitHub: no " + strings.Join(paths, ", ")
}

// limitedGitHub refuses requests past a scan's limit.
type limitedGitHub struct {
	next GitHub
	mu   sync.Mutex
	left int
}

func (g *limitedGitHub) requestsLeft() int {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.left
}

func (g *limitedGitHub) spend() error {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.left == 0 {
		return ErrRequestLimit
	}
	g.left--
	return nil
}

func (g *limitedGitHub) Get(ctx context.Context, path string, query url.Values, out any) (bool, error) {
	if err := g.spend(); err != nil {
		return false, err
	}
	return g.next.Get(ctx, path, query, out)
}

func (g *limitedGitHub) Query(ctx context.Context, owner, query string, variables map[string]any, out any) error {
	if err := g.spend(); err != nil {
		return err
	}
	return g.next.Query(ctx, owner, query, variables, out)
}
