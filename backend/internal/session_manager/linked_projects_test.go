package sessionmanager

import (
	"context"
	"errors"
	"strings"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// linkedWithLaptop is a project linked with Laptop. The sessions that came from
// there report to its orchestrator while that runs.
type linkedWithLaptop struct {
	parents map[domain.SessionID]*domain.SessionRef
	ended   bool
	err     error
}

var parentOnLaptop = &domain.SessionRef{Place: "h_laptop", SessionID: "web-1"}

func (*linkedWithLaptop) RunsOn(_ context.Context, project domain.ProjectID, hostID string) bool {
	return project == "mer" && hostID == toB.HostID
}

func (l *linkedWithLaptop) MovedHere(_ context.Context, id domain.SessionID, parent *domain.SessionRef) error {
	if l.err == nil {
		l.parents = map[domain.SessionID]*domain.SessionRef{id: parent}
	}
	return l.err
}

func (l *linkedWithLaptop) OrchestratorAddress(_ context.Context, worker domain.SessionRecord) (string, error) {
	if l.parents[worker.ID] == nil || l.ended {
		return "", nil
	}
	return "web-1 --place Laptop", nil
}

func (*linkedWithLaptop) NewWorkers(_ context.Context, project domain.ProjectID, runOn string) string {
	if project != "mer" {
		return ""
	}
	return "where \"" + runOn + "\" says"
}

const sendToLaptop, sendHere = "`ao send --session web-1 --place Laptop --message ", "`ao send --session web-boss --message "

func arrivingFromLaptop(m *Manager, store *moveStore, ws *moveWorkspace) (*recordingAgent, domain.SessionTransfer) {
	agent := &recordingAgent{}
	m.agents = singleAgent{agent: agent}
	origin := "https://github.com/o/r"
	store.projects["web"] = domain.ProjectRecord{ID: "web", Path: "/repo/web", RepoOriginURL: origin}
	ws.head = strings.Repeat("a", 40)
	return agent, domain.SessionTransfer{
		TransferID: "trrecv001", RepoKey: domain.RepositoryKey(origin), Branch: "feat/x", HeadSHA: ws.head,
		Harness: domain.HarnessCodex, HandoffNote: "NOTE", Parent: parentOnLaptop,
	}
}

func TestAMovedWorkersInstructionsNameTheOrchestratorItKeeps(t *testing.T) {
	for _, mode := range []domain.OrchestratorMode{domain.OrchestratorModeV1, domain.OrchestratorModeV2} {
		for name, here := range map[string]string{"one runs here too": sendHere, "none runs here": ""} {
			t.Run(string(mode)+", "+name, func(t *testing.T) {
				m, store, ws, _ := newMoveManager(t)
				setOrchestratorMode(m, mode)
				agent, transfer := arrivingFromLaptop(m, store, ws)
				if here != "" {
					store.sessions["web-boss"] = domain.SessionRecord{ID: "web-boss", ProjectID: "web", Kind: domain.KindOrchestrator}
				}
				links := &linkedWithLaptop{}
				m.SetLinkedProjects(links)
				rec, err := m.ReceiveTransfer(ctx, "web", transfer, "")
				if err != nil {
					t.Fatal(err)
				}
				if first := agent.lastLaunch.SystemPrompt; !strings.Contains(first, sendToLaptop) || strings.Contains(first, sendHere) {
					t.Fatalf("the first instructions do not name the orchestrator on Laptop alone:\n%s", first)
				}
				later := func() string {
					t.Helper()
					prompt, err := m.buildSystemPrompt(ctx, domain.KindWorker, "web", rec.ID, "", false)
					if err != nil {
						t.Fatal(err)
					}
					return prompt
				}
				if prompt := later(); !strings.Contains(prompt, sendToLaptop) || strings.Contains(prompt, sendHere) {
					t.Errorf("a later start does not name the orchestrator on Laptop alone:\n%s", prompt)
				}
				links.ended = true
				takenOver := later()
				if strings.Contains(takenOver, sendToLaptop) || !strings.Contains(takenOver, here) || strings.Contains(takenOver, "ao send --session") != (here != "") {
					t.Errorf("after the take-over: %s", takenOver)
				}
				m.linkedProjects = nil
				if unlinked := later(); unlinked != takenOver {
					t.Error("a project with no link gets other instructions than before")
				}
			})
		}
	}
}

func TestAWorkerThatACloudOrchestratorStartedIsNotTheUsersOwn(t *testing.T) {
	m, st, _, _ := newManager()
	setOrchestratorMode(m, domain.OrchestratorModeV2)
	st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", ProjectID: "mer", Kind: domain.KindWorker, StartedByUser: true}
	links := &linkedWithLaptop{}
	m.SetLinkedProjects(links)
	for _, linked := range []bool{false, true} {
		if linked {
			links.parents = map[domain.SessionID]*domain.SessionRef{"mer-1": parentOnLaptop}
		}
		prompt, err := m.buildSystemPrompt(ctx, domain.KindWorker, "mer", "mer-1", "", false)
		if err != nil {
			t.Fatal(err)
		}
		if usersOwn := strings.Contains(prompt, "The user started this task themselves"); usersOwn == linked {
			t.Errorf("linked %v: the user's own task: %v", linked, usersOwn)
		}
	}
}

func TestAMoveThatCannotKeepItsOrchestratorStartsNothing(t *testing.T) {
	m, store, ws, _ := newMoveManager(t)
	agent, transfer := arrivingFromLaptop(m, store, ws)
	failed := errors.New("disk full")
	m.SetLinkedProjects(&linkedWithLaptop{err: failed})
	before := len(store.sessions)
	if _, err := m.ReceiveTransfer(ctx, "web", transfer, ""); !errors.Is(err, failed) {
		t.Fatalf("receive = %v, want %v", err, failed)
	}
	if agent.launchCalls != 0 || len(store.sessions) != before {
		t.Fatalf("%d agents started, %d sessions left", agent.launchCalls, len(store.sessions)-before)
	}
}

func TestAnOrchestratorIsToldWhereItsWorkersRun(t *testing.T) {
	ctx := context.Background()
	for _, tc := range []struct {
		name    string
		mode    domain.OrchestratorMode
		kind    domain.SessionKind
		project domain.ProjectID
		links   LinkedProjects
		want    string
	}{
		{"its setting", domain.OrchestratorModeV2, domain.KindOrchestrator, "mer", &linkedWithLaptop{}, `New ones run where "cloud" says`},
		{"off for this project", domain.OrchestratorModeV2, domain.KindOrchestrator, "web", &linkedWithLaptop{}, ""},
		{"no linked projects", domain.OrchestratorModeV2, domain.KindOrchestrator, "mer", nil, ""},
		{"V1", domain.OrchestratorModeV1, domain.KindOrchestrator, "mer", &linkedWithLaptop{}, ""},
		{"a worker", domain.OrchestratorModeV2, domain.KindWorker, "mer", &linkedWithLaptop{}, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			m, store, _, _ := newMoveManager(t)
			setOrchestratorMode(m, tc.mode)
			store.projects["web"] = domain.ProjectRecord{ID: "web", Path: "/repo/web"}
			for id, project := range store.projects {
				project.Config.Identity = &domain.OrchestratorIdentity{WorkersRunOn: "cloud"}
				store.projects[id] = project
			}
			prompt := func() string {
				t.Helper()
				text, err := m.buildSystemPrompt(ctx, tc.kind, tc.project, domain.SessionID(tc.project)+"-1", "", true)
				if err != nil {
					t.Fatal(err)
				}
				return text
			}
			before := prompt()
			if tc.links != nil {
				m.SetLinkedProjects(tc.links)
			}
			after := prompt()
			if tc.want == "" && after != before {
				t.Errorf("the prompt changed:\n%s", after)
			}
			if tc.want != "" && (strings.Contains(before, "Where Your Workers Run") || !strings.Contains(after, tc.want)) {
				t.Errorf("prompt without %q:\n%s", tc.want, after)
			}
		})
	}
}
