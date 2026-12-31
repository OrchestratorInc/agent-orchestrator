// Package cloudsignin signs this machine's ao back in to the account the machine is linked to, when that
// account's owner asks for it from another device. The link and code go only to the caller that asked.
package cloudsignin

import (
	"bufio"
	"context"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"sync"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	aoprocess "github.com/aoagents/agent-orchestrator/backend/internal/process"
)

const (
	// linkWait bounds how long the sign-in provider may take to issue a link.
	linkWait = 30 * time.Second
	// linkLeft is how long a link must still work to be given out again.
	linkLeft = time.Minute
)

// Errors Start returns.
var (
	ErrSignedIn     = errors.New("this machine is already signed in")
	ErrOtherAccount = errors.New("this machine is signed in to another account")
	ErrUnknownOwner = errors.New("this machine doesn't know which account it is linked to")
	ErrNoLink       = errors.New("the sign-in provider gave no link")
)

// Service reports and restores this machine's sign-in.
type Service struct {
	DataDir string
	// Owner is the account this machine is linked to, or "".
	Owner func() string
	// DesktopUser is the account the desktop app is signed in to, or "".
	DesktopUser func() string
	// Executable is the ao to run.
	Executable func() (string, error)

	// starting lets one caller at a time get a link, so a second one gets the same.
	starting sync.Mutex

	mu      sync.Mutex
	attempt int
	stop    context.CancelFunc
	outcome domain.CloudSignInOutcome
	link    domain.CloudSignInLink
}

// event is one line of `ao login --events`.
type event struct {
	Event            string `json:"event"`
	Link             string `json:"link"`
	Code             string `json:"code"`
	ExpiresInSeconds int    `json:"expiresInSeconds"`
	Reason           string `json:"reason"`
}

// State is whether this machine is signed in to the account it is linked to, and how the newest sign-in went.
func (s *Service) State() (domain.CloudSignInState, domain.CloudSignInOutcome) {
	s.mu.Lock()
	outcome := s.outcome
	s.mu.Unlock()
	owner, desktop := s.Owner(), s.DesktopUser()
	saved, expired := s.savedUser()
	if expired && saved == owner {
		saved = ""
	}
	switch {
	case owner == "":
		return domain.CloudSignInUnknown, outcome
	case desktop == owner || saved == owner:
		return domain.CloudSignInSignedIn, outcome
	case desktop != "" || saved != "":
		return domain.CloudSignInOtherAccount, outcome
	}
	return domain.CloudSignInSignedOut, outcome
}

// savedUser is the account ao login saved, and whether that sign-in expired.
func (s *Service) savedUser() (string, bool) {
	data, err := os.ReadFile(filepath.Join(s.DataDir, "cli-login.json")) //nolint:gosec // fixed file under the AO data dir.
	if err != nil {
		return "", false
	}
	var login struct {
		UserID       string `json:"userId"`
		RefreshToken string `json:"refreshToken"`
	}
	_ = json.Unmarshal(data, &login)
	return login.UserID, login.RefreshToken == ""
}

// Start gives the link and code of the sign-in still waiting, so two devices can show the same one, or asks the
// sign-in provider for a new one. The sign-in is kept only if it is for the account this machine is linked to.
func (s *Service) Start(ctx context.Context) (domain.CloudSignInLink, error) {
	s.starting.Lock()
	defer s.starting.Unlock()
	switch state, _ := s.State(); state {
	case domain.CloudSignInSignedIn:
		return domain.CloudSignInLink{}, ErrSignedIn
	case domain.CloudSignInOtherAccount:
		return domain.CloudSignInLink{}, ErrOtherAccount
	case domain.CloudSignInUnknown:
		return domain.CloudSignInLink{}, ErrUnknownOwner
	case domain.CloudSignInSignedOut:
	}
	executable, err := s.Executable()
	if err != nil {
		return domain.CloudSignInLink{}, errors.Errorf("find ao: %w", err)
	}
	run, stop := context.WithCancel(context.WithoutCancel(ctx))
	s.mu.Lock()
	if s.stop != nil && time.Until(s.link.ExpiresAt) > linkLeft {
		link := s.link
		s.mu.Unlock()
		stop()
		return link, nil
	}
	if s.stop != nil {
		s.stop()
	}
	s.attempt++
	attempt := s.attempt
	s.stop, s.outcome, s.link = stop, domain.CloudSignInPending, domain.CloudSignInLink{}
	s.mu.Unlock()

	cmd := aoprocess.CommandContext(run, executable, "login", "--events", "--for-account", s.Owner())
	cmd.Stderr = io.Discard
	out, err := cmd.StdoutPipe()
	if err == nil {
		err = cmd.Start()
	}
	if err != nil {
		stop()
		s.finish(attempt, domain.CloudSignInFailed)
		return domain.CloudSignInLink{}, errors.Errorf("start ao login: %w", err)
	}
	links := make(chan domain.CloudSignInLink, 1)
	go func() {
		defer stop()
		outcome := domain.CloudSignInFailed
		lines := bufio.NewScanner(out)
		for lines.Scan() {
			var got event
			if json.Unmarshal(lines.Bytes(), &got) != nil {
				continue
			}
			switch got.Event {
			case "link":
				select {
				case links <- domain.CloudSignInLink{URL: got.Link, Code: got.Code, ExpiresAt: time.Now().UTC().Add(time.Duration(got.ExpiresInSeconds) * time.Second)}:
				default:
				}
			case "done":
				outcome = domain.CloudSignInDone
			case "failed":
				outcome = domain.CloudSignInFailed
				if got.Reason == string(domain.CloudSignInWrongAccount) || got.Reason == string(domain.CloudSignInExpired) {
					outcome = domain.CloudSignInOutcome(got.Reason)
				}
			}
		}
		_ = cmd.Wait()
		s.finish(attempt, outcome)
		close(links)
	}()
	timer := time.NewTimer(linkWait)
	defer timer.Stop()
	select {
	case link, ok := <-links:
		if ok && link.URL != "" && link.Code != "" {
			s.mu.Lock()
			if s.stop != nil {
				s.link = link
			}
			s.mu.Unlock()
			return link, nil
		}
		err = ErrNoLink
	case <-timer.C:
		err = ErrNoLink
	case <-ctx.Done():
		err = ctx.Err()
	}
	stop()
	return domain.CloudSignInLink{}, err
}

func (s *Service) finish(attempt int, outcome domain.CloudSignInOutcome) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.attempt == attempt {
		s.outcome, s.stop, s.link = outcome, nil, domain.CloudSignInLink{}
	}
}

// Close ends a sign-in still waiting.
func (s *Service) Close() {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.stop != nil {
		s.stop()
	}
}
