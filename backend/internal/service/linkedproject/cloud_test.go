package linkedproject

import (
	"cmp"
	"context"
	"encoding/json"
	"fmt"
	"maps"
	"slices"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	sessionsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/session"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/sqlitetest"
)

// cloud is AO Cloud as the contract describes it, for one Cloud project per name.
type cloud struct {
	t        *testing.T
	now      func() time.Time
	projects map[string]*cloudProject
}

type cloudProject struct {
	cards    []domain.SessionCard
	computer map[string]*cloudComputer
}

type cloudComputer struct {
	domain.ProjectComputer
	revision int64
	cards    []domain.SessionCard
	inbox    []Message
	handled  []HandledMessage
}

func (c *cloud) link(project, host string, local domain.ProjectID) {
	p := c.projects[project]
	if p == nil {
		p = &cloudProject{computer: map[string]*cloudComputer{}}
		c.projects[project] = p
	}
	p.computer[host] = &cloudComputer{ProjectComputer: domain.ProjectComputer{
		HostID: host, Label: host + " name", LocalProjectID: string(local), LinkedAt: c.now(),
	}}
}

// at is AO Cloud as one computer reaches it.
type at struct {
	*cloud
	host    string
	account string
	off     bool
	// connected is what the computer keeps across a restart.
	connected bool
	err       error
	loseNext  bool
	// status is answered instead of ok, and during runs inside each request.
	status   string
	during   func()
	requests []SyncInput
	bytes    []int
}

func (c *at) Account() (string, bool) { return c.account, !c.off }

func (c *at) Connected() bool { return c.connected }

func (c *at) Sync(_ context.Context, in SyncInput) (SyncAnswer, error) {
	body, err := json.Marshal(in)
	if err != nil {
		c.t.Fatal(err)
	}
	c.requests, c.bytes = append(c.requests, in), append(c.bytes, len(body))
	if len(in.Projects) > 20 {
		c.t.Errorf("a request names %d projects", len(in.Projects))
	}
	if c.during != nil {
		c.during()
	}
	if c.err != nil {
		return SyncAnswer{}, c.err
	}
	asked := map[domain.ProjectID]ProjectInput{}
	for _, p := range in.Projects {
		asked[p.LocalProjectID] = p
	}
	out, linked := SyncAnswer{SyncAfterSeconds: 300}, map[domain.ProjectID]bool{}
	for _, name := range slices.Sorted(maps.Keys(c.projects)) {
		project := c.projects[name]
		mine := project.computer[c.host]
		if mine == nil {
			continue
		}
		local := domain.ProjectID(mine.LocalProjectID)
		linked[local] = true
		request := asked[local]
		if request.Missing {
			delete(project.computer, c.host)
			continue
		}
		if request.Sessions != nil && request.Revision > mine.revision {
			mine.revision, mine.cards = request.Revision, *request.Sessions
		}
		now := c.now()
		mine.LastSyncedAt = &now
		for _, h := range in.Handled {
			if i := slices.IndexFunc(mine.inbox, func(m Message) bool { return m.ID == h.ID }); i >= 0 {
				mine.inbox, mine.handled = slices.Delete(mine.inbox, i, i+1), append(mine.handled, h)
			}
		}
		answer := ProjectAnswer{
			LocalProjectID: local, Status: cmp.Or(c.status, linkOK), OrgID: "org", ProjectID: name, Revision: mine.revision,
			Messages: slices.Clone(mine.inbox), Sessions: slices.Clone(project.cards),
		}
		if answer.Sessions == nil {
			answer.Sessions = []domain.SessionCard{}
		}
		for _, host := range slices.Sorted(maps.Keys(project.computer)) {
			if host != c.host {
				answer.Computers = append(answer.Computers, project.computer[host].ProjectComputer)
				answer.Sessions = append(answer.Sessions, project.computer[host].cards...)
			}
		}
		answer.Version = cardsHash(answer.Sessions)
		if answer.Version == request.Have {
			answer.Sessions = nil
		}
		out.Projects = append(out.Projects, answer)
	}
	for id := range asked {
		if !linked[id] {
			out.Projects = append(out.Projects, ProjectAnswer{LocalProjectID: id, Status: "not_linked"})
		}
	}
	if c.loseNext {
		c.loseNext = false
		return SyncAnswer{}, context.DeadlineExceeded
	}
	return out, nil
}

func (c *at) Send(_ context.Context, in MessageInput) (MessageReceipt, error) {
	if c.err != nil {
		return MessageReceipt{}, c.err
	}
	for _, project := range c.projects {
		mine := project.computer[c.host]
		if mine == nil || mine.LocalProjectID != string(in.LocalProjectID) {
			continue
		}
		to := project.computer[in.To.Place]
		if to == nil {
			return MessageReceipt{ID: "turn", State: "delivered"}, nil
		}
		m := Message{ID: "m" + in.IdempotencyKey, To: in.To.SessionID, From: MessageSender{Place: c.host, SessionID: string(in.From)}, Text: in.Text, CreatedAt: c.now()}
		if !slices.ContainsFunc(to.inbox, func(old Message) bool { return old.ID == m.ID }) {
			to.inbox = append(to.inbox, m)
		}
		return MessageReceipt{ID: m.ID, State: "waiting"}, nil
	}
	return MessageReceipt{}, apierr.NotFound("NOT_LINKED", "not linked")
}

// computer is one daemon: its own store and service, and what its agents got.
type computer struct {
	*Service
	t         *testing.T
	store     *sqlite.Store
	cloud     *at
	delivered []string
	senders   []string
	refuse    error
}

func (c *cloud) computer(host string, projects ...string) *computer {
	c.t.Helper()
	comp := &computer{t: c.t, store: sqlitetest.MustOpen(c.t), cloud: &at{cloud: c, host: host, account: "account"}}
	for _, id := range projects {
		if err := comp.store.UpsertProject(context.Background(), domain.ProjectRecord{ID: id, Path: "/Users/someone/" + id, RegisteredAt: c.now()}); err != nil {
			c.t.Fatal(err)
		}
	}
	comp.Service = New(Deps{
		Store: comp.store, Sessions: storedSessions{comp.store}, Cloud: comp.cloud, HostID: host, Now: c.now,
		Deliver: func(_ context.Context, id domain.SessionID, sender, text, messageID string) error {
			if comp.refuse != nil {
				return comp.refuse
			}
			comp.senders = append(comp.senders, sender)
			comp.delivered = append(comp.delivered, fmt.Sprintf("%s: %s", id, text))
			return nil
		},
	})
	return comp
}

func (c *computer) mustSync() {
	c.t.Helper()
	if _, _, err := c.sync(context.Background(), false); err != nil {
		c.t.Fatal(err)
	}
}

func (c *computer) session(project string, change func(*domain.SessionRecord)) domain.SessionRecord {
	c.t.Helper()
	now := c.d.Now().UTC()
	rec := domain.SessionRecord{
		ProjectID: domain.ProjectID(project), Kind: domain.KindWorker, Harness: domain.HarnessClaudeCode, DisplayName: "Fix login",
		Activity: domain.Activity{State: domain.ActivityActive, LastActivityAt: now}, CreatedAt: now, UpdatedAt: now,
	}
	if change != nil {
		change(&rec)
	}
	created, err := c.store.CreateSession(context.Background(), rec)
	if err != nil {
		c.t.Fatal(err)
	}
	return created
}

func (c *computer) update(rec domain.SessionRecord, change func(*domain.SessionRecord)) {
	c.t.Helper()
	change(&rec)
	if err := c.store.UpdateSession(context.Background(), rec); err != nil {
		c.t.Fatal(err)
	}
}

// elsewhere lists what this computer shows of a project's other places.
func (c *computer) elsewhere(project string) []string {
	c.t.Helper()
	projects, err := c.List(context.Background(), domain.ProjectID(project))
	if err != nil {
		c.t.Fatal(err)
	}
	out := []string{}
	for _, p := range projects {
		for _, sess := range p.Sessions {
			out = append(out, sess.ID+" on "+sess.PlaceName)
		}
	}
	return out
}

// storedSessions is the session list without the parts of the read model that
// need a running daemon.
type storedSessions struct{ store *sqlite.Store }

func (s storedSessions) List(ctx context.Context, filter sessionsvc.ListFilter) ([]domain.Session, error) {
	recs, err := s.store.ListSessions(ctx, filter.ProjectID)
	if err != nil {
		return nil, err
	}
	var out []domain.Session
	for _, rec := range recs {
		if rec.IsTerminated == *filter.Active {
			continue
		}
		prs, err := s.store.ListPRFactsForSession(ctx, rec.ID)
		if err != nil {
			return nil, err
		}
		out = append(out, domain.Session{SessionRecord: rec, Status: domain.StatusWorking, PRs: prs})
	}
	slices.SortFunc(out, func(a, b domain.Session) int {
		return cmp.Or(b.UpdatedAt.Compare(a.UpdatedAt), cmp.Compare(a.ID, b.ID))
	})
	if filter.Limit > 0 {
		out = out[:min(len(out), filter.Limit)]
	}
	return out, nil
}
