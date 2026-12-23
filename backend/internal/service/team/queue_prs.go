package team

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/hookutil"
	"github.com/aoagents/agent-orchestrator/backend/internal/cdc"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
)

type pullRequestSource interface {
	cdc.Source
	GetPR(context.Context, string) (domain.PullRequest, bool, error)
}

type queuePRObservation struct {
	Action       string     `json:"action"`
	URL          string     `json:"url"`
	State        string     `json:"state"`
	CI           string     `json:"ci"`
	ObservedAt   time.Time  `json:"observed_at"`
	AssociatedAt *time.Time `json:"associated_at,omitempty"`
}

func (s *Service) syncPRChange(ctx context.Context, source pullRequestSource, event cdc.Event) error {
	if event.Type != cdc.EventPRCreated && event.Type != cdc.EventPRUpdated && event.Type != cdc.EventPRSessionChanged {
		return nil
	}
	project := domain.ProjectID(event.ProjectID)
	remote := s.linked != nil && s.linked.matches(project)
	if event.SessionID == "" || (!remote && !s.enabled(project)) {
		return nil
	}
	var facts struct {
		URL   string
		State string
		CI    string
	}
	if err := json.Unmarshal(event.Payload, &facts); err != nil {
		return nil
	}
	ref, err := domain.ParseChangeRequestURL(facts.URL)
	if err != nil || !strings.HasPrefix(ref.URL, "https://") {
		return nil
	}
	observation := queuePRObservation{Action: "sync_pr", URL: ref.URL, State: facts.State, CI: facts.CI, ObservedAt: event.CreatedAt}
	if event.Type == cdc.EventPRSessionChanged {
		pr, found, err := source.GetPR(ctx, facts.URL)
		if err != nil || !found {
			return err
		}
		observation.State = string(domain.PRStateOpen)
		switch {
		case pr.Merged:
			observation.State = string(domain.PRStateMerged)
		case pr.Closed:
			observation.State = string(domain.PRStateClosed)
		case pr.Draft:
			observation.State = string(domain.PRStateDraft)
		}
		observation.CI, observation.ObservedAt = string(pr.CI), pr.UpdatedAt
	}
	if observation.CI == "" {
		observation.CI = string(domain.CIUnknown)
	}
	if event.Type != cdc.EventPRUpdated {
		observation.AssociatedAt = &event.CreatedAt
	}
	if !remote {
		_, err := s.call(ctx, project, event.SessionID, "queue-pr-sync", observation)
		return err
	}
	record, err := s.sessions.GetRecord(ctx, domain.SessionID(event.SessionID))
	if err != nil {
		return err
	}
	if record.ProjectID != project || !linkedQueueSession(record) {
		return nil
	}
	args, err := json.Marshal(observation)
	if err != nil {
		return err
	}
	_, err = s.linked.forward(ctx, record, "prs", args)
	return err
}

// StartPullRequestSync reads the durable PR events. A failed delivery leaves its
// event pending so a temporary outage cannot lose the link.
func (s *Service) StartPullRequestSync(ctx context.Context, source pullRequestSource) <-chan struct{} {
	done := make(chan struct{})
	go func() {
		defer close(done)
		cursorPath := filepath.Join(s.dataDir, "queue-pr-cursor")
		var after int64
		saved, err := os.ReadFile(cursorPath)
		if errors.Is(err, os.ErrNotExist) {
			after, err = source.LatestSeq(ctx)
			if err == nil {
				err = hookutil.AtomicWriteFile(cursorPath, strconv.AppendInt(nil, after, 10), 0600)
			}
		} else if err == nil {
			after, err = strconv.ParseInt(string(saved), 10, 64)
		}
		if err != nil {
			s.log.Warn("task pull request cursor", "error", err)
			return
		}
		tick := time.NewTicker(2 * time.Second)
		defer tick.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-tick.C:
				next, err := s.pollPRChanges(ctx, source, after)
				if next != after {
					if saveErr := hookutil.AtomicWriteFile(cursorPath, strconv.AppendInt(nil, next, 10), 0600); saveErr == nil {
						after = next
					} else {
						err = errors.Join(err, saveErr)
					}
				}
				if err != nil && ctx.Err() == nil {
					s.log.Warn("task pull request sync deferred", "error", err)
				}
			}
		}
	}()
	return done
}

func (s *Service) pollPRChanges(ctx context.Context, source pullRequestSource, after int64) (int64, error) {
	events, err := source.EventsAfter(ctx, after, 256)
	if err != nil {
		return after, err
	}
	for _, event := range events {
		if err := s.syncPRChange(ctx, source, event); err != nil {
			var rejected *apierr.Error
			if !errors.As(err, &rejected) || (rejected.Kind != apierr.KindNotFound &&
				rejected.Kind != apierr.KindForbidden && rejected.Kind != apierr.KindInvalid) {
				return after, fmt.Errorf("send PR event %d: %w", event.Seq, err)
			}
			s.log.Debug("task pull request event rejected", "seq", event.Seq, "error", err)
		}
		after = event.Seq
	}
	return after, nil
}
