package team

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"log/slog"
	"net/netip"
	"os"
	"path/filepath"
	"regexp"
	"sync"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// PilotWorker is one provisioned execution slot. Only its public certificate
// fingerprint is stored at the home. The fixed worker and desktop sessions
// share this machine's placement ID but have separate queue identities.
type PilotWorker struct {
	Host               string `json:"host"`
	Agent              string `json:"agent"`
	Session            string `json:"session"`
	Peer               string `json:"peer"`
	Fingerprint        string `json:"fingerprint"`
	PlannerFingerprint string `json:"planner_fingerprint,omitempty"`
}

// SharedProject reserves a namespace for additional desktop queues.
var SharedProject = regexp.MustCompile("^aoq-[a-z0-9][a-z0-9_-]{0,58}$")

// Project resolves a queue only after the caller has authenticated. Only a
// pinned desktop planner may initialize a new database.
func (h *PilotHome) Project(ctx context.Context, id, peer, fingerprint string) (*PilotHome, error) {
	if id == h.project {
		return h, nil
	}
	if !SharedProject.MatchString(id) || h.Worker(peer, fingerprint) == nil {
		return nil, errors.New("unknown project")
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	if existing := h.projects[id]; existing != nil {
		return existing, nil
	}
	planner := false
	for _, w := range h.workers {
		if w.Peer == peer && w.PlannerFingerprint != "" && w.PlannerFingerprint == fingerprint {
			planner = true
		}
	}
	if !planner {
		if _, err := os.Stat(filepath.Join(h.dir, "teams", id, "team.sqlite3")); err != nil {
			return nil, err
		}
	}
	next, err := OpenPilot(ctx, h.dir, id, h.workers)
	if err != nil {
		return nil, err
	}
	if h.projects == nil {
		h.projects = make(map[string]*PilotHome)
	}
	h.projects[id] = next
	return next, nil
}

type PilotHome struct {
	mu           sync.Mutex
	projects     map[string]*PilotHome
	service      *Service
	project, dir string
	workers      []PilotWorker
	hosts        []string
}

func OpenPilot(ctx context.Context, dir, project string, workers []PilotWorker) (*PilotHome, error) {
	if len(workers) == 0 || !safeID.MatchString(project) {
		return nil, errors.New("pilot requires a project and workers")
	}
	home := &PilotHome{service: New(dir, nil, nil, slog.Default()), dir: dir, project: project, workers: workers}
	seen := map[string]bool{}
	for _, w := range workers {
		if _, err := netip.ParseAddr(w.Peer); err != nil || len(w.Fingerprint) != 64 || seen[w.Fingerprint] || seen[w.Host] || w.Session == "" {
			return nil, errors.New("invalid or duplicate enrollment")
		}
		seen[w.Fingerprint] = true
		if fp := w.PlannerFingerprint; fp != "" {
			if !regexp.MustCompile("^[a-f0-9]{64}$").MatchString(fp) || seen[fp] {
				return nil, errors.New("invalid or duplicate desktop enrollment")
			}
			seen[fp] = true
		}
		seen[w.Host] = true
		home.hosts = append(home.hosts, w.Host)
	}
	input := home.input()
	input["operation"] = "pilot-init"
	input["workers"] = workers
	_, err := home.service.invokeRuntime(ctx, input)
	if err != nil {
		return nil, err
	}
	return home, nil
}

func (h *PilotHome) input() map[string]any {
	state, _ := h.service.statePath(domain.ProjectID(h.project))
	return map[string]any{"project_id": h.project, "state_path": state, "project_path": filepath.Join(h.dir, "workspace")}
}

// Authenticate both the tailnet peer address and its enrolled certificate.
// The caller receives a queue capability only, never a general team operation.
func (h *PilotHome) Worker(peer, fingerprint string) func(context.Context, json.RawMessage) (json.RawMessage, error) {
	return h.worker(peer, fingerprint, "", "", "", false)
}

var nativeSession = regexp.MustCompile("^[a-f0-9]{32}$")

// NativeWorker serves one native chat. The label is the chat's AO session ID
// from the enrolled daemon. It is a display key only, so an invalid label is
// dropped instead of failing the request.
func (h *PilotHome) NativeWorker(peer, fingerprint, provider, id, label string) func(context.Context, json.RawMessage) (json.RawMessage, error) {
	return h.nativeWorker(peer, fingerprint, provider, id, label, false)
}

func (h *PilotHome) NativePullRequestSync(peer, fingerprint, provider, id, label string) func(context.Context, json.RawMessage) (json.RawMessage, error) {
	return h.nativeWorker(peer, fingerprint, provider, id, label, true)
}

func (h *PilotHome) nativeWorker(peer, fingerprint, provider, id, label string, syncPR bool) func(context.Context, json.RawMessage) (json.RawMessage, error) {
	if !queueHarness(domain.AgentHarness(provider)) || !nativeSession.MatchString(id) {
		return nil
	}
	if len(label) > 200 || !safeID.MatchString(label) {
		label = ""
	}
	return h.worker(peer, fingerprint, provider, id, label, syncPR)
}

func (h *PilotHome) worker(peer, fingerprint, provider, id, label string, syncPR bool) func(context.Context, json.RawMessage) (json.RawMessage, error) {
	for _, w := range h.workers {
		// Only a separately enrolled certificate can plan on behalf of the
		// human. Never accept it as a worker or for a provider session.
		planner := id == "" && w.PlannerFingerprint != "" && subtle.ConstantTimeCompare([]byte(fingerprint), []byte(w.PlannerFingerprint)) == 1
		if w.Peer == peer && (planner || subtle.ConstantTimeCompare([]byte(fingerprint), []byte(w.Fingerprint)) == 1) {
			return func(ctx context.Context, args json.RawMessage) (json.RawMessage, error) {
				input := h.input()
				input["operation"] = "queue"
				input["arguments"] = args
				if syncPR {
					input["queue_pr_sync"] = true
				}
				if planner {
					input["pilot_planner"] = true
				} else {
					input["session_id"] = w.Session
				}
				if id != "" {
					input["desktop_session"] = id
					input["desktop_provider"] = provider
					if label != "" {
						input["desktop_label"] = label
					}
				}
				input["execution_host"] = w.Host
				input["enrolled_hosts"] = h.hosts
				return h.service.invokeRuntime(ctx, input)
			}
		}
	}
	return nil
}
