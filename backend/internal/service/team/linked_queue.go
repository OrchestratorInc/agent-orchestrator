package team

import (
	"bytes"
	"context"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/netip"
	neturl "net/url"
	"os"
	"path/filepath"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
)

const linkedInstructions = `## Shared project task queue
This native session has its own queue identity. You may chat without claiming work.
Use only the ao task CLI for shared work. In chat use the AO task_cli tool, which runs
the same CLI with a list of arguments following "ao task", for example {"args":["ready"]}.
The tool supplies --json. Prefer it over a sandboxed shell that cannot reach the daemon.
Run ao task list --owner me --json
to resume, ao task ready --json to inspect work and ao task why TASK --json to check blockers.
For groups use ao task create TITLE --summary. For tasks use ao task create TITLE
--definition JSON --ste-reviewed. For edits include --rev N and replace the whole definition.
In ao task batch JSON give each leaf a definition object and ste_reviewed: true.
Use type "execution" to deliver a result. Include objective (what changes, for whom, why,
and what evidence is missing), inputs (link revisions, specs or predecessors), implementation
(agreed behavior, constraints, order and reasons, leaving routine choices to the owner),
deliverables (what and where), verification (expected observation, false pass to rule out,
and which later checks are separate).
Use type "discovery" to answer a question. Include question (and decision affected),
background (input, observation, evidence links and uncertainty), hypothesis only if known,
method (what to vary, hold fixed and compare), expected_output (answer, evidence, limits,
decision implications and when to stop).
Use ASD-STE100 Simplified Technical English for all messages, definitions and work products.
Use clear words without jargon. Check the approved dictionary and grammar before delivery.
Use short active sentences. Give one instruction per sentence. Check the title too.
Confirm review only after these checks. If information is missing, ask the principal.
Claim with
ao task claim TASK --request-id KEY --json before working. Reuse keys only for identical retries.
Read feedback on each claim. Use ao task show TASK to see earlier submissions and decisions.
Apply all requested changes. Give new evidence for each change. Identify the exact artifact revision.
Use ao task submit TASK --rev N --result RESULT --evidence REF when verified.
Use ao task inbox --unread --json for messages and ao task post TASK --to AGENT --body BODY.
Each agent has a queue role: worker, planner or orchestrator. Run ao task role list --json
to see the roles. A planner can edit, move and change dependencies of all open tasks.
Split an open task when separate owners can deliver and check its parts.
Give each subtask one result and a test that checks that result.
Use ao task split TASK JSON --rev N with the batch format. Add a final subtask
that checks the parent acceptance criteria. Make it wait for the work it checks.
If you claim a subtask, read its parent specification with ao task show.
Open one pull request per implementation subtask. Use main as the base unless
stacked_on gives an earlier subtask ID. Read that task and use its pull request branch.
Put a line with Task: T-N in each pull request description. Use your task ID in place of T-N.
The daemon links tracked pull requests to the task you claimed. Use ao task link-pr
TASK URL to add a link. Use ao task submit --pr URL to link a pull request at submission.
Other agents can change only open tasks that they created. Only the principal can archive,
cancel or review a task, or change a role. To ask for a role change for yourself or another
agent, run ao task role request AGENT ROLE --reason TEXT. The role changes only after
the principal approves the request.
The JSON actor is your queue ID. Never expose credentials. The queue is shared across hosts,
but files live in your own worktree. Ask before sharing changes externally.`

// queueHarness reports whether a native chat of this harness may use the shared
// queue. Add a harness here only when it has a chat driver and receives the
// queue instructions and the ao task_cli tool at start.
func queueHarness(harness domain.AgentHarness) bool {
	switch harness {
	case domain.HarnessClaudeCode, domain.HarnessCodex, domain.HarnessMuse, domain.HarnessAgy:
		return true
	}
	return false
}

type linkedQueue struct {
	project domain.ProjectID
	base    string
	client  *http.Client
}

func (q *linkedQueue) matches(id domain.ProjectID) bool {
	return id == q.project || SharedProject.MatchString(string(id))
}

// LinkQueue runs during daemon startup. Never silently fall back to a local DB
// when a linked project cannot reach its authoritative queue.
func (s *Service) LinkQueue(path string) error {
	b, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	var cfg struct{ Project, Address string }
	if err = json.Unmarshal(b, &cfg); err != nil {
		return err
	}
	addr, err := netip.ParseAddrPort(cfg.Address)
	if err != nil || addr.Port() == 0 || (!addr.Addr().IsLoopback() && !netip.MustParsePrefix("100.64.0.0/10").Contains(addr.Addr())) || !safeID.MatchString(cfg.Project) {
		return errors.New("invalid queue link")
	}
	dir := filepath.Dir(path)
	ca, err := os.ReadFile(filepath.Join(dir, "ca.pem"))
	if err != nil {
		return err
	}
	roots := x509.NewCertPool()
	if !roots.AppendCertsFromPEM(ca) {
		return errors.New("invalid queue CA")
	}
	cert, err := tls.LoadX509KeyPair(filepath.Join(dir, "worker.pem"), filepath.Join(dir, "worker.key"))
	if err != nil {
		return err
	}
	tr := &http.Transport{TLSClientConfig: &tls.Config{MinVersion: tls.VersionTLS13, RootCAs: roots, Certificates: []tls.Certificate{cert}}, IdleConnTimeout: 30 * time.Second}
	s.linked = &linkedQueue{project: domain.ProjectID(cfg.Project), base: "https://" + cfg.Address + "/worker/v1/",
		client: &http.Client{Timeout: 40 * time.Second, Transport: tr, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}}
	return nil
}

func (s *Service) forwardQueue(ctx context.Context, project domain.ProjectID, r Request) (json.RawMessage, error) {
	if r.SessionID == "" {
		return nil, apierr.Forbidden("TASK_FORBIDDEN", "A native agent session is required")
	}
	record, err := s.sessions.GetRecord(ctx, domain.SessionID(r.SessionID))
	if err != nil {
		return nil, err
	}
	if record.ProjectID != project || !s.linked.matches(project) || !linkedQueueSession(record) {
		return nil, apierr.Forbidden("TASK_FORBIDDEN", "Only Claude Code, Codex, Muse and Agy chats in the linked project can use this queue")
	}
	return s.linked.forward(ctx, record, "queue", r.Arguments)
}

func linkedQueueSession(record domain.SessionRecord) bool {
	return !record.IsTaskPreparation && record.Mode == domain.SessionModeChat && queueHarness(record.Harness)
}

func (q *linkedQueue) forward(ctx context.Context, record domain.SessionRecord, endpoint string, arguments json.RawMessage) (json.RawMessage, error) {
	sum := sha256.Sum256([]byte(fmt.Sprintf("%s/%s/%d", record.ProjectID, record.ID, record.CreatedAt.UnixNano())))
	// The label lets the Principal's desktop find the queue role of this chat.
	// The home never uses it to select the queue identity.
	url := fmt.Sprintf("%s%s/sessions/%s/%x/%s?label=%s", q.base, record.ProjectID, record.Harness, sum[:16], endpoint, neturl.QueryEscape(string(record.ID)))
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(arguments))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := q.client.Do(req)
	offline := apierr.Unavailable("TASK_HOME_UNAVAILABLE", "Queue home unavailable. Retry with the same request ID.")
	if err != nil {
		return nil, offline
	}
	defer resp.Body.Close()
	var out struct {
		Result        json.RawMessage
		Code, Message string
		Details       map[string]any
	}
	if json.NewDecoder(resp.Body).Decode(&out) != nil {
		return nil, offline
	}
	switch resp.StatusCode {
	case 200:
		if len(out.Result) > 0 {
			return out.Result, nil
		}
	case 400:
		return nil, apierr.Invalid(out.Code, out.Message, out.Details)
	case 403:
		return nil, apierr.Forbidden(out.Code, out.Message)
	case 404:
		return nil, apierr.NotFound(out.Code, out.Message)
	case 409:
		return nil, apierr.Conflict(out.Code, out.Message, out.Details)
	}
	return nil, offline
}
