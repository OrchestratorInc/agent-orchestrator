package scm

import (
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

func TestMaxPRSnapshotAge(t *testing.T) {
	obs := &Observer{}
	tests := []struct {
		name string
		s    *subject
		want time.Duration
	}{
		{
			name: "nil subject",
			s:    nil,
			want: DefaultPRMaxAge,
		},
		{
			name: "github idle passing stays 5m",
			s: &subject{
				repo:    ports.SCMRepo{Provider: "github"},
				session: domain.SessionRecord{Activity: domain.Activity{State: domain.ActivityIdle}},
				known:   domain.PullRequest{CI: domain.CIPassing},
			},
			want: DefaultPRMaxAge,
		},
		{
			name: "gitlab active session passing stays 5m",
			s: &subject{
				repo:    ports.SCMRepo{Provider: "gitlab"},
				session: domain.SessionRecord{Activity: domain.Activity{State: domain.ActivityActive}},
				known:   domain.PullRequest{CI: domain.CIPassing},
			},
			want: DefaultPRMaxAge,
		},
		{
			name: "gitlab idle pending CI stays 5m",
			s: &subject{
				repo:    ports.SCMRepo{Provider: "gitlab"},
				session: domain.SessionRecord{Activity: domain.Activity{State: domain.ActivityIdle}},
				known:   domain.PullRequest{CI: domain.CIPending},
			},
			want: DefaultPRMaxAge,
		},
		{
			name: "gitlab idle empty CI stays 5m",
			s: &subject{
				repo:    ports.SCMRepo{Provider: "gitlab"},
				session: domain.SessionRecord{Activity: domain.Activity{State: domain.ActivityIdle}},
				known:   domain.PullRequest{CI: ""},
			},
			want: DefaultPRMaxAge,
		},
		{
			name: "gitlab idle passing CI backs off",
			s: &subject{
				repo:    ports.SCMRepo{Provider: "gitlab"},
				session: domain.SessionRecord{Activity: domain.Activity{State: domain.ActivityIdle}},
				known:   domain.PullRequest{CI: domain.CIPassing},
			},
			want: gitlabIdlePRMaxAge,
		},
		{
			name: "gitlab waiting input failing CI backs off",
			s: &subject{
				repo:    ports.SCMRepo{Provider: "gitlab"},
				session: domain.SessionRecord{Activity: domain.Activity{State: domain.ActivityWaitingInput}},
				known:   domain.PullRequest{CI: domain.CIFailing},
			},
			want: gitlabIdlePRMaxAge,
		},
		{
			name: "gitlab exited unknown CI backs off",
			s: &subject{
				repo:    ports.SCMRepo{Provider: "gitlab"},
				session: domain.SessionRecord{Activity: domain.Activity{State: domain.ActivityExited}},
				known:   domain.PullRequest{CI: domain.CIUnknown},
			},
			want: gitlabIdlePRMaxAge,
		},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			if got := obs.maxPRSnapshotAge(tc.s); got != tc.want {
				t.Fatalf("maxPRSnapshotAge() = %s, want %s", got, tc.want)
			}
		})
	}
}
