package session

import (
	"context"
	"errors"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/apierr"
)

// botClaimStore is fakeStore with bot repos: a bot's worker has no project and
// claims PRs on the bot repos it works in.
type botClaimStore struct {
	*fakeStore
	repos []domain.BotRepo
	used  []domain.BotRepoID
}

func (s *botClaimStore) ListBotRepos(context.Context, domain.BotID) ([]domain.BotRepo, error) {
	return s.repos, nil
}

func (s *botClaimStore) ListSessionBotRepoIDs(context.Context, domain.SessionID) ([]domain.BotRepoID, error) {
	return s.used, nil
}

func TestClaimPRBotWorker(t *testing.T) {
	repos := []domain.BotRepo{
		{ID: "api", Name: "api", OriginURL: "git@github.com:acme/api.git"},
		{ID: "web", Name: "web", OriginURL: "https://github.com/acme/web.git"},
	}
	for _, tc := range []struct {
		name, ref, wantRepo string
		used                []domain.BotRepoID
		wantErr             error
		wantCode            string
	}{
		{name: "its repo by URL", ref: "https://github.com/acme/api/pull/7", used: []domain.BotRepoID{"api"}, wantRepo: "acme/api"},
		{name: "its only repo by number", ref: "#7", used: []domain.BotRepoID{"api"}, wantRepo: "acme/api"},
		{name: "second of its repos", ref: "https://github.com/acme/web/pull/7", used: []domain.BotRepoID{"api", "web"}, wantRepo: "acme/web"},
		{name: "a bot repo it was not started on", ref: "https://github.com/acme/web/pull/7", used: []domain.BotRepoID{"api"}, wantErr: ErrProjectMismatch},
		{name: "a repo outside the bot", ref: "https://github.com/other/api/pull/7", used: []domain.BotRepoID{"api"}, wantErr: ErrProjectMismatch},
		{name: "number with several repos", ref: "7", used: []domain.BotRepoID{"api", "web"}, wantCode: "PR_REF_NEEDS_URL"},
		{name: "scratch worker", ref: "https://github.com/acme/api/pull/7", wantErr: ErrSessionNotClaimable},
	} {
		t.Run(tc.name, func(t *testing.T) {
			st := &botClaimStore{fakeStore: newFakeStore(), repos: repos, used: tc.used}
			st.sessions["b-1"] = domain.SessionRecord{ID: "b-1", BotID: "bot-1", Kind: domain.KindWorker, Metadata: domain.SessionMetadata{WorkspacePath: "/bots/bot-1/b-1", Branch: "orchestrator/b-1/root"}}
			scm, claimer := &claimTargetSCM{}, &fakePRClaimer{}
			svc := NewWithDeps(Deps{Store: st, SCM: scm, PRClaimer: claimer})
			_, err := svc.ClaimPR(context.Background(), "b-1", tc.ref, ClaimPROptions{})
			if tc.wantCode != "" {
				var apiErr *apierr.Error
				if !errors.As(err, &apiErr) || apiErr.Code != tc.wantCode {
					t.Fatalf("ClaimPR error = %v, want code %s", err, tc.wantCode)
				}
				return
			}
			if !errors.Is(err, tc.wantErr) {
				t.Fatalf("ClaimPR error = %v, want %v", err, tc.wantErr)
			}
			if tc.wantErr != nil {
				if len(scm.refs) != 0 || claimer.called {
					t.Fatal("rejected claim reached SCM or storage")
				}
				return
			}
			if len(scm.refs) != 1 || scm.refs[0].Repo.Repo != tc.wantRepo {
				t.Fatalf("fetched refs = %+v, want %s", scm.refs, tc.wantRepo)
			}
			if !claimer.called || claimer.gotPR.SessionID != "b-1" || claimer.gotPR.Repo != tc.wantRepo {
				t.Fatalf("claimed PR = %+v", claimer.gotPR)
			}
		})
	}
}
