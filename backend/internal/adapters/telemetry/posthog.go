package telemetry

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"log/slog"
	"math"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/observe/failuretelemetry"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/sessionstates"
	"github.com/aoagents/agent-orchestrator/backend/internal/telemetrymeta"
)

// OfficialBuild is set from the CLI release stamp before any exporter starts.
var OfficialBuild bool

const postHogBufferSize = 128
const maxCommandShapeLength = 48

// 3 marks the {product}.{object}.{verb} names: legacy clients sent ao.cli.invoked
// and ao.app.active without a version, and 2 used the ao.v2.* names.
const remoteTelemetrySchemaVersion = 3

// legacyEventNames lists the names an event was exported under before the
// {product}.{object}.{past_tense_verb} rename. Export uses the current name only;
// these exist so a kill-switch entry written against an old name
// (AO_TELEMETRY_DISABLED_EVENTS) still silences the renamed stream.
var legacyEventNames = map[string][]string{
	"ao.sessions.spawned":            {"ao.session.spawned"},
	"ao.sessions.spawn_failed":       {"ao.session.spawn_failed"},
	"ao.sessions.input_wait_started": {"ao.session.waiting_input_entered"},
	"ao.sessions.input_wait_ended":   {"ao.session.waiting_input_exited"},
	"ao.sessions.first_spawned":      {"ao.onboarding.first_session_spawned"},
	"ao.projects.first_added":        {"ao.onboarding.first_project_added"},
	"ao.reviews.triggered":           {"ao.review.triggered"},
	"ao.reviews.submitted":           {"ao.review.submitted"},
	"ao.reviews.trigger_failed":      {"ao.review.trigger_failed"},
	"ao.reviews.cancelled":           {"ao.review.cancelled"},
	"ao.usage.cli_usage_errors":      {"ao.cli.usage_errors"},
	"ao.harnesses.updated":           {"ao.harness.update"},
	"ao.harnesses.version_switched":  {"ao.harness.version_switch"},
	// ao.app.active is the desktop heartbeat's current name, so it does not
	// silence the CLI one; the shared pre-rename ao.v2.app.active does.
	"ao.cli.active":  {"ao.v2.app.active"},
	"ao.cli.invoked": {"ao.v2.cli.invoked"},
}

var remoteCommandTokens = map[string]struct{}{
	"accept":           {},
	"act":              {},
	"actions":          {},
	"add":              {},
	"advise":           {},
	"agent":            {},
	"agent-process":    {},
	"artifact":         {},
	"automation":       {},
	"batch":            {},
	"browser":          {},
	"browser-host":     {},
	"call":             {},
	"cancel":           {},
	"check":            {},
	"chrome":           {},
	"claim-pr":         {},
	"cleanup":          {},
	"clear":            {},
	"click":            {},
	"close":            {},
	"cloud":            {},
	"completion":       {},
	"connect":          {},
	"connector":        {},
	"console":          {},
	"create":           {},
	"daemon":           {},
	"dblclick":         {},
	"delete":           {},
	"dev":              {},
	"device":           {},
	"devtools":         {},
	"dialog":           {},
	"disable":          {},
	"disconnect":       {},
	"dismiss":          {},
	"doctor":           {},
	"drag":             {},
	"enable":           {},
	"errors":           {},
	"eval":             {},
	"execute":          {},
	"exit-agent":       {},
	"fill":             {},
	"fill-secret":      {},
	"focus":            {},
	"fork":             {},
	"frame":            {},
	"get":              {},
	"help":             {},
	"highlight":        {},
	"history":          {},
	"hooks":            {},
	"hosts":            {},
	"hover":            {},
	"import":           {},
	"import-projects":  {},
	"install":          {},
	"interrupt":        {},
	"kill":             {},
	"launch":           {},
	"list":             {},
	"login":            {},
	"logout":           {},
	"ls":               {},
	"mcp":              {},
	"merge":            {},
	"network":          {},
	"new":              {},
	"off":              {},
	"on":               {},
	"open":             {},
	"orchestrator":     {},
	"pane":             {},
	"post-github":      {},
	"press":            {},
	"preview":          {},
	"pr":               {},
	"project":          {},
	"read":             {},
	"record":           {},
	"remote":           {},
	"remove":           {},
	"rename":           {},
	"render":           {},
	"report":           {},
	"resolve-comments": {},
	"restart":          {},
	"restore":          {},
	"resume-agent":     {},
	"review":           {},
	"revoke":           {},
	"rm":               {},
	"run":              {},
	"runs":             {},
	"screenshot":       {},
	"scroll":           {},
	"scrollintoview":   {},
	"search":           {},
	"select":           {},
	"send":             {},
	"session":          {},
	"set-config":       {},
	"setup":            {},
	"show":             {},
	"skills":           {},
	"snapshot":         {},
	"spawn":            {},
	"split":            {},
	"start":            {},
	"status":           {},
	"stop":             {},
	"submit":           {},
	"suggest":          {},
	"supervise":        {},
	"switch":           {},
	"tab":              {},
	"tabs":             {},
	"target":           {},
	"task":             {},
	"test":             {},
	"token":            {},
	"trigger":          {},
	"type":             {},
	"uncheck":          {},
	"ungroup":          {},
	"unhighlight":      {},
	"update":           {},
	"version":          {},
	"wait":             {},
	"whoami":           {},
}

var remotePayloadAllowlist = map[string]map[string]struct{}{
	"ao.automation.created":     {"use_case": {}, "template_id": {}},
	"ao.daemon.write_lock_held": {"caller": {}, "duration_ms": {}},

	// Artifact registrations: where they came from, their content category and
	// size band and how many, or why the daemon refused one. Never a name,
	// path or session.
	"ao.artifacts.registered": {
		"source": {}, "content_category": {}, "size_bucket": {}, "count": {},
		"video_size": {}, "video_length": {}, "video_side": {}, "video_bitrate": {},
	},
	"ao.artifacts.register_failed": {"source": {}, "reason": {}},

	// count is direct human Chat messages; steer_count and send_count are the
	// other human sends; the surface counts split all three by client.
	"ao.usage.messages_sent": {
		"project_telemetry_id": {},
		"session_telemetry_id": {},
		"count":                {},
		"steer_count":          {},
		"send_count":           {},
		"desktop_count":        {},
		"mobile_count":         {},
		"cli_count":            {},
		"kind":                 {},
		"harness":              {},
		"orchestrator_mode":    {},
	},
	// Browser tools an agent used besides Orchestrator's own browser, per
	// session and family from a fixed list. Never a tool name, server,
	// command or URL.
	"ao.usage.browser_tool_switch": {
		"project_telemetry_id": {}, "session_telemetry_id": {}, "kind": {}, "harness": {},
		"family": {}, "count": {}, "after_ao_browser": {},
	},
	// Historical backfill is grouped; new outcomes are one per PR with detail.
	"ao.usage.worker_pr_associated": {
		"project_telemetry_id": {},
		"count":                {},
		"historical":           {},
		"kind":                 {},
		"harness":              {},
		"scm_provider":         {},
		"ms_since_spawn":       {},
		"first_for_install":    {},
	},
	"ao.usage.worker_pr_merged": {
		"project_telemetry_id": {},
		"count":                {},
		"historical":           {},
		"kind":                 {},
		"harness":              {},
		"scm_provider":         {},
		"ms_since_spawn":       {},
		"ms_since_open":        {},
		"review_rounds":        {},
		"ao_review_used":       {},
		"merged_via":           {},
		"first_for_install":    {},
	},
	"ao.prs.closed": {
		"project_telemetry_id": {},
		"count":                {},
		"historical":           {},
		"kind":                 {},
		"harness":              {},
		"scm_provider":         {},
		"ms_since_spawn":       {},
		"ms_since_open":        {},
		"review_rounds":        {},
		"ao_review_used":       {},
	},
	// Reported by the LAN listener on the first authenticated request per
	// transport per day (httpd/mobile_connect_telemetry.go). "transport" is a
	// closed vocabulary — lan / tailscale / loopback / other — never an address.
	"ao.mobile.device_connected": {
		"transport": {},
	},
	"ao.cli.active": {
		"actor_type":   {},
		"channel":      {},
		"command":      {},
		"command_path": {},
	},
	"ao.cli.invoked": {
		"actor_type":   {},
		"caller":       {},
		"command":      {},
		"command_path": {},
	},
	"ao.mcp_tools.called": {
		"actor_type": {},
		"caller":     {},
		"outcome":    {},
		"tool":       {},
	},
	"ao.usage.cli_usage_errors": {
		"component":    {},
		"command":      {},
		"command_path": {},
		"error_kind":   {},
		"fingerprint":  {},
		"operation":    {},
		// Rolled up by AggregatingSink (adapters/telemetry/aggregate.go) into
		// one event per minute; without these, a rollup's whole reason for
		// existing - the true occurrence count of a burst - is silently
		// stripped before it ever reaches PostHog.
		"count":        {},
		"day":          {},
		"window_start": {},
		"window_end":   {},
	},
	"ao.daemon.panic": {
		"component":         {},
		"fingerprint":       {},
		"method":            {},
		"operation":         {},
		"path":              {},
		"panic_kind":        {},
		"stack_fingerprint": {},
		"count":             {},
		"window_start":      {},
		"window_end":        {},
	},
	// Install lifecycle anchors. Segmentation (install_source, installed_at,
	// $os, arch, is_ci, ...) rides every event as a common property; launcher
	// says whether the desktop app or the CLI started the daemon that sent it.
	"ao.app.installed": {
		"launcher": {},
	},
	"ao.daemon.started": {
		"agent": {},
		"port":  {},
	},
	// Daemon startup split into back-to-back steps, in milliseconds. The step
	// names match backend/internal/daemon/startup_timing.go.
	"ao.daemon.ready": {
		"prepare_ms":           {},
		"lock_wait_ms":         {},
		"store_open_ms":        {},
		"lifecycle_setup_ms":   {},
		"chat_setup_ms":        {},
		"session_setup_ms":     {},
		"install_recovery_ms":  {},
		"services_setup_ms":    {},
		"codex_recovery_ms":    {},
		"startup_reconcile_ms": {},
		"listen_ms":            {},
		"startup_ms":           {},
	},
	"ao.daemon.startup_reconciled": {
		"chat_hosts_ms":        {},
		"reviewer_recovery_ms": {},
		"sessions_ms":          {},
		"runtime_ms":           {},
		"reconcile_ms":         {},
	},
	"ao.http.5xx": {
		"count":        {},
		"window_start": {},
		"window_end":   {},
	},
	"ao.projects.first_added": {
		"has_git_remote": {},
		"kind":           {},
		"github_org":     {},
		"scm_provider":   {},
	},
	"ao.sessions.first_spawned": {
		"harness":                {},
		"kind":                   {},
		"since_first_project_ms": {},
	},
	"ao.app.first_opened": {},
	"ao.cli.first_used":   {},
	"ao.reviews.triggered": {
		"created_runs": {},
		"harness":      {},
		"rerun":        {},

		"trigger": {},
	},
	"ao.reviews.trigger_failed": {
		"error_kind": {},
		"error_type": {},
		"trigger":    {},
	},
	"ao.reviews.submitted": {
		"auto_inject":        {},
		"body_bytes":         {},
		"duration_ms":        {},
		"harness":            {},
		"posted_to_provider": {},
		"trigger":            {},
		"verdict":            {},
	},
	"ao.reviews.cancelled": {
		"cancelled_runs": {},
	},
	"ao.projects.created": {
		"first_for_install": {},
		"has_git_remote":    {},
		"kind":              {},
		"github_org":        {},
		"scm_provider":      {},
	},
	"ao.sessions.spawn_failed": {
		"component":         {},
		"duration_ms":       {},
		"spawn_duration_ms": {},
		"error_code":        {},
		"error_kind":        {},
		"fingerprint":       {},
		"harness":           {},
		"kind":              {},
		"operation":         {},
		"created_by":        {},
		"surface":           {},
		"failed_step":       {},
		"cause":             {},
		"model_check_ms":    {},
		"branch_fetch_ms":   {},
		"worktree_ms":       {},
		"setup_ms":          {},
		"agent_start_ms":    {},
		"mode":              {},
		"async":             {},
		"model":             {},
		"harness_defaulted": {},
		"parent_kind":       {},
		"permission_wanted": {},
		"permission_limit":  {},
	},
	// A start cancelled on purpose; same props as spawn_failed.
	"ao.sessions.spawn_cancelled": {
		"component":         {},
		"duration_ms":       {},
		"spawn_duration_ms": {},
		"error_code":        {},
		"error_kind":        {},
		"fingerprint":       {},
		"harness":           {},
		"kind":              {},
		"operation":         {},
		"created_by":        {},
		"surface":           {},
		"failed_step":       {},
		"cause":             {},
		"model_check_ms":    {},
		"branch_fetch_ms":   {},
		"worktree_ms":       {},
		"setup_ms":          {},
		"agent_start_ms":    {},
		"mode":              {},
		"async":             {},
		"model":             {},
		"harness_defaulted": {},
		"parent_kind":       {},
		"permission_wanted": {},
		"permission_limit":  {},
	},
	"ao.session.relaunch_failed": {
		"cause_type":  {},
		"component":   {},
		"error_code":  {},
		"fingerprint": {},
		"harness":     {},
		"kind":        {},
		"operation":   {},
		"step":        {},
	},
	"ao.sessions.usage_limited": {
		"harness":                {},
		"model":                  {},
		"kind":                   {},
		"mode":                   {},
		"limit_kind":             {},
		"reset_known":            {},
		"reset_in_min":           {},
		"prompt_origin":          {},
		"other_agents_ready":     {},
		"other_agents_ready_ids": {},
		"other_login_ready":      {},
		"project_telemetry_id":   {},
		"session_telemetry_id":   {},
	},
	"ao.sessions.usage_limit_resolved": {
		"harness":              {},
		"target_harness":       {},
		"resolution":           {},
		"minutes_since_limit":  {},
		"kind":                 {},
		"mode":                 {},
		"project_telemetry_id": {},
		"session_telemetry_id": {},
	},
	"ao.sessions.spawned": {
		"created_by":        {},
		"requested_output":  {},
		"duration_ms":       {},
		"spawn_duration_ms": {},
		"first_for_install": {},
		"harness":           {},
		"kind":              {},
		"github_actor":      {},
		"surface":           {},
		"model_check_ms":    {},
		"branch_fetch_ms":   {},
		"worktree_ms":       {},
		"setup_ms":          {},
		"agent_start_ms":    {},
		"mode":              {},
		"async":             {},
		"model":             {},
		"parent_kind":       {},
		"permission_wanted": {},
		"permission_limit":  {},
		"permission_mode":   {},
	},
	// Whether a session delivered: outcome is pr_opened, completed, killed,
	// failed or abandoned (internal/deliverytelemetry).
	"ao.sessions.ended": {
		"created_by":           {},
		"project_telemetry_id": {},
		"session_telemetry_id": {},
		"duration_ms":          {},
		"had_pr":               {},
		"harness":              {},
		"kind":                 {},
		"outcome":              {},
		"waiting_input_count":  {},
	},
	// SCM feedback latency (internal/deliverytelemetry/feedback.go): how long
	// after a CI failure, review or merge conflict happened on GitHub AO told
	// the worker, and for Chat sessions when the agent picked it up.
	"ao.pr_feedback.delivered": {
		"feedback_kind":         {},
		"harness":               {},
		"mode":                  {},
		"trigger":               {},
		"event_to_delivered_ms": {},
		"event_to_observed_ms":  {},
		"observed_to_sent_ms":   {},
		"held_ms":               {},
		"hold_reason":           {},
		"clock_skew_suspect":    {},
		"project_telemetry_id":  {},
		"session_telemetry_id":  {},
	},
	"ao.pr_feedback.picked_up": {
		"feedback_kind":        {},
		"harness":              {},
		"pickup_ms":            {},
		"project_telemetry_id": {},
		"session_telemetry_id": {},
	},
	// SCM observer health (internal/observe/scm/telemetry.go): one event per
	// rate-limit cooldown. Its poll summary's keys are added in init.
	"ao.scm_providers.rate_limited": {
		"provider":    {},
		"cooldown_ms": {},
	},
	"ao.sessions.input_wait_started": {
		"state": {},
	},
	"ao.harnesses.updated": {
		"failure_cause": {},
		"harness":       {},
		"level":         {},
		"live_sessions": {},
		"result":        {},
	},
	"ao.harness.update_idle_wait": {
		"harness":  {},
		"sessions": {},
		"wait_ms":  {},
	},
	"ao.harnesses.version_switched": {
		"harness":    {},
		"latency_ms": {},
		"mode":       {},
		"result":     {},
	},
	"ao.sessions.input_wait_ended": {
		"dwell_ms":  {},
		"exited_to": {},
		"state":     {},
	},
	// One per notification per channel (in_app, mobile_push; the desktop sends
	// desktop_os). notification_id_hash is sha256 of the notification ID, so it
	// joins the desktop and mobile opened events; held_out marks a holdout
	// suppression. experiment_cohort rides every event as a common property.
	"ao.notifications.sent": {
		"type":                 {},
		"channel":              {},
		"notification_id_hash": {},
		"held_out":             {},
	},
}

// The session state keys come from the recorder's closed status vocabulary
// (internal/sessionstates), so the allowlist cannot drift from what it sends.
func init() {
	allow := func(name string, keys []string) {
		if remotePayloadAllowlist[name] == nil {
			remotePayloadAllowlist[name] = map[string]struct{}{}
		}
		for _, k := range keys {
			remotePayloadAllowlist[name][k] = struct{}{}
		}
	}
	allow(sessionstates.RollupEvent, sessionstates.RollupKeys())
	allow(sessionstates.SnapshotEvent, append(sessionstates.CountKeys(), "trigger"))
	allow("ao.cli.active", sessionstates.CountKeys())
	allow(telemetrymeta.SCMPollSummaryEvent, telemetrymeta.SCMPollSummaryKeys())
	allow(telemetrymeta.BrowserRunEvent, telemetrymeta.BrowserRunKeys())
	for _, name := range telemetrymeta.AgentSwitchEvents {
		allow(name, telemetrymeta.AgentSwitchKeys)
	}
	for name, keys := range failuretelemetry.Keys {
		allow(name, keys)
	}
}

type postHogClient interface {
	Do(req *http.Request) (*http.Response, error)
}

// PostHogSink exports allowlisted telemetry events to PostHog.
type PostHogSink struct {
	officialBuild    bool
	apiKey           string
	host             string
	defaultAgent     string
	tenure           *tenureTracker
	lifetimeSessions func(context.Context) (int64, error)
	// env and install carry the segmentation context (OS, arch, CI, install
	// source, release channel) stamped on every event. See environment.go.
	env     staticEnvironment
	machine machineKey
	install *installContext
	// experimentCohort is this install's fixed 0-99 bucket (cohort.go). Unset
	// when it could not be read or assigned, which omits the property.
	experimentCohort    int
	hasExperimentCohort bool
	// firstAppVersion is the version this install first ran (firstversion.go),
	// stamped as first_app_version. Empty for installs that predate it.
	firstAppVersion string
	// ident carries the opt-out switch and the signed-in user attributes. Nil
	// (zero-value sinks in tests) behaves as anonymous and opted in.
	ident *Identity
	// setKey is the last identity whose person `$set` send succeeded, so
	// it goes out once per identity change rather than on every event. See
	// properties().
	setMu  sync.Mutex
	setKey string
	// appVersion stamps app_version/ao_version on every exported event. Empty
	// leaves the properties off entirely rather than reporting a misleading
	// "unknown" that would show up as a real version in release breakdowns.
	appVersion string
	client     postHogClient
	log        *slog.Logger
	ch         chan queuedPostHogEvent
	wg         sync.WaitGroup
	closeOnce  sync.Once
	queueMu    sync.RWMutex
	closed     bool
	// ctx bounds every in-flight send and its retry backoff. Close cancels it
	// when the caller's shutdown context is done, so pending retry work stops
	// promptly instead of outliving shutdown on an uncancellable sleep or a
	// long HTTP timeout.
	ctx    context.Context
	cancel context.CancelFunc
}

type queuedPostHogEvent struct {
	event            ports.TelemetryEvent
	lifetimeSessions *int64
}

// SetLifetimeSessions reads the durable counter when an event enters the sink.
func (s *PostHogSink) SetLifetimeSessions(read func(context.Context) (int64, error)) {
	s.lifetimeSessions = read
}

// NewPostHogSink starts a buffered PostHog exporter with a stable install ID.
func NewPostHogSink(dataDir, apiKey, host, appVersion, defaultAgent string, client postHogClient, log *slog.Logger) (*PostHogSink, error) {
	if strings.TrimSpace(apiKey) == "" {
		return nil, errors.Errorf("posthog api key is required")
	}
	if strings.TrimSpace(host) == "" {
		return nil, errors.Errorf("posthog host is required")
	}
	if client == nil {
		client = &http.Client{Timeout: 5 * time.Second}
	}
	ident, err := NewIdentity(dataDir)
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithCancel(context.Background())
	s := &PostHogSink{
		officialBuild: OfficialBuild,
		apiKey:        apiKey,
		host:          strings.TrimRight(host, "/"),
		ident:         ident,
		defaultAgent:  safeAgentSlug(defaultAgent),
		tenure:        newTenureTracker(dataDir, time.Now),
		env:           detectStaticEnvironment(),
		install:       newInstallContext("", time.Now),
		client:        client,
		log:           telemetryLogger(log),
		appVersion:    strings.TrimSpace(appVersion),
		ch:            make(chan queuedPostHogEvent, postHogBufferSize),
		ctx:           ctx,
		cancel:        cancel,
	}
	s.machine.load(s.env.isContainer, readMachineID)
	s.experimentCohort, s.hasExperimentCohort = loadOrAssignExperimentCohort(dataDir)
	s.firstAppVersion = loadOrRecordFirstVersion(dataDir, s.appVersion, time.Now())
	s.wg.Add(1)
	go s.loop()
	return s, nil
}

// SetExecutionEnvironment restores facts captured before daemon env scrubbing.
// Call only during wiring, before any events are emitted.
func (s *PostHogSink) SetExecutionEnvironment(isCI, isContainer bool) {
	s.env.isCI, s.env.isContainer = isCI, isContainer
}

// SetInstallStateDir points the sink at the directory holding the desktop
// app's app-state.json and update-settings.json (dirname of running.json).
// Unset, install_source and release_channel report "unknown".
func (s *PostHogSink) SetInstallStateDir(dir string) {
	if s.install == nil {
		return
	}
	s.install.mu.Lock()
	s.install.stateDir = dir
	s.install.loadedAt = time.Time{}
	s.install.mu.Unlock()
}

// Identity returns the live identity (install ID, signed-in user, opt-out).
func (s *PostHogSink) Identity() *Identity { return s.ident }

// suppressed reports an opt-out or an unpersistable identity: nothing is exported.
func (s *PostHogSink) suppressed() bool { return s.ident != nil && s.ident.ExportSuppressed() }

// Emit enqueues an event for best-effort export. An opted-out install exports
// nothing, so the stream stops the moment the user flips the switch.
func (s *PostHogSink) Emit(ctx context.Context, ev ports.TelemetryEvent) {
	if s.suppressed() {
		return
	}
	// Read before taking queueMu, so Close never waits on the store.
	lifetimeSessions := s.snapshotLifetimeSessions(ctx)
	s.queueMu.RLock()
	if s.closed {
		s.queueMu.RUnlock()
		return
	}
	entry := queuedPostHogEvent{event: ev, lifetimeSessions: lifetimeSessions}
	queued := false
	if strings.HasPrefix(ev.Name, "ao.usage.") || ev.Name == "ao.prs.closed" {
		// Usage summaries have already been reserved in SQLite. Wait for queue
		// capacity so a burst cannot discard them behind the caller's back.
		select {
		case s.ch <- entry:
			queued = true
		case <-ctx.Done():
		}
	} else {
		select {
		case s.ch <- entry:
			queued = true
		default:
		}
	}
	s.queueMu.RUnlock()
	if !queued {
		if ctx.Err() != nil {
			return
		}
		s.log.Warn("telemetry posthog sink buffer full; dropping event", "name", ev.Name, "source", ev.Source)
	}
}

// Close drains the exporter until completion or context cancellation.
func (s *PostHogSink) Close(ctx context.Context) error {
	s.closeOnce.Do(func() {
		s.queueMu.Lock()
		s.closed = true
		close(s.ch)
		s.queueMu.Unlock()
	})
	done := make(chan struct{})
	go func() {
		defer close(done)
		s.wg.Wait()
	}()
	select {
	case <-ctx.Done():
		// The caller's shutdown deadline elapsed: cancel in-flight sends and
		// their retry backoff so the drain goroutine exits promptly rather than
		// blocking on a sleep or a long HTTP timeout.
		s.cancel()
		<-done
		return ctx.Err()
	case <-done:
		s.cancel()
		return nil
	}
}

func (s *PostHogSink) loop() {
	defer s.wg.Done()
	for entry := range s.ch {
		s.sendQueued(s.ctx, entry)
	}
}

func (s *PostHogSink) snapshotLifetimeSessions(ctx context.Context) *int64 {
	if s.lifetimeSessions == nil {
		return nil
	}
	readCtx, cancel := context.WithTimeout(ctx, lifetimeSessionsReadTimeout)
	defer cancel()
	count, err := s.lifetimeSessions(readCtx)
	if err != nil {
		return nil
	}
	return &count
}

// lifetimeSessionsReadTimeout bounds the store read Emit makes before queueing,
// so a saturated connection pool cannot block the emitter or Close.
const lifetimeSessionsReadTimeout = 2 * time.Second

// Bounded retry for a single event. A dropped send is a permanent gap,
// because the upstream reservoir has already marked this event's dedup slot
// (ao.app.active per UTC day, ao.cli.invoked per command/day) spent before it
// ever reached this sink, so there is no second attempt from the caller. Only
// failed sends are retried, so a healthy path still makes exactly one request
// per event and adds no billable volume. A sustained outage gives up after
// postHogSendMaxAttempts rather than blocking the drain goroutine forever.
const (
	postHogSendMaxAttempts = 2
	postHogSendRetryDelay  = 200 * time.Millisecond
)

func (s *PostHogSink) send(ctx context.Context, ev ports.TelemetryEvent) {
	s.sendQueued(ctx, queuedPostHogEvent{event: ev, lifetimeSessions: s.snapshotLifetimeSessions(ctx)})
}

func (s *PostHogSink) sendQueued(ctx context.Context, entry queuedPostHogEvent) {
	ev := entry.event
	eventName := ev.Name
	// A stable per-event UUID, reused across every attempt, is PostHog's
	// idempotency key. A transport error only means AO received no response;
	// PostHog may already have ingested the first attempt, so without a shared
	// UUID a retry would land as a duplicate (inflating counts and the billed
	// volume, breaking the "retries add no volume" guarantee). PostHog dedupes
	// events that carry the same uuid.
	eventUUID := uuid.NewString()
	props := s.propertiesWithCount(ev, entry.lifetimeSessions)
	// A signed-in install reports as the AO Cloud user, so its events never
	// depend on which account the anonymous install ID was once merged into.
	// Signed out, the current anonymous install ID is used.
	cloudUserID, _ := props["ao_cloud_user_id"].(string)
	identity := ports.TelemetryIdentity{CloudUserID: cloudUserID}
	if s.ident != nil {
		identity.InstallID = s.ident.InstallID()
		identity.AnonymousID = s.ident.AnonymousID()
	}
	distinctID := identity.DistinctID()
	body := map[string]any{
		"api_key":     s.apiKey,
		"event":       eventName,
		"distinct_id": distinctID,
		"uuid":        eventUUID,
		"properties":  props,
		"timestamp":   ev.OccurredAt.UTC().Format(time.RFC3339Nano),
	}
	payload, err := json.Marshal(body)
	if err != nil {
		s.log.Warn("telemetry posthog payload marshal failed", "name", ev.Name, "error", err)
		return
	}

	for attempt := 1; attempt <= postHogSendMaxAttempts; attempt++ {
		// The payload is already built, so a retry after a failed first attempt
		// must honor an opt-out that landed during the request or the backoff.
		if s.suppressed() {
			return
		}
		retryable, err := s.sendOnce(ctx, payload)
		if err == nil {
			if _, hasSet := props["$set"]; hasSet {
				actor, _ := props["github_actor"].(string)
				uid, _ := props["ao_cloud_user_id"].(string)
				s.setMu.Lock()
				s.setKey = personSetKey(actor, uid)
				s.setMu.Unlock()
			}
			return
		}
		if !retryable || attempt == postHogSendMaxAttempts {
			s.log.Warn("telemetry posthog export failed", "name", ev.Name, "attempts", attempt, "error", err)
			return
		}
		// Cancellable backoff: shutdown must be able to stop pending retry work
		// instead of waiting out the full delay.
		timer := time.NewTimer(postHogSendRetryDelay)
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-timer.C:
		}
	}
}

// sendOnce posts a single capture attempt. retryable is true only for
// transient failures a retry might clear (connection errors, HTTP 429, and
// 5xx); a permanent rejection (any other non-2xx, e.g. a 4xx auth/shape error)
// returns retryable=false so a retry does not waste a call that will fail
// identically.
func (s *PostHogSink) sendOnce(ctx context.Context, payload []byte) (retryable bool, err error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, s.host+"/capture/", bytes.NewReader(payload))
	if err != nil {
		return false, errors.Errorf("build request: %w", err)
	}
	req.Header.Set("Content-Type", "application/json")

	resp, err := s.client.Do(req)
	if err != nil {
		return true, errors.Errorf("do request: %w", err)
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode >= 200 && resp.StatusCode < 300 {
		return false, nil
	}
	b, _ := io.ReadAll(io.LimitReader(resp.Body, 2048))
	rejected := errors.Errorf("rejected status=%d body=%s", resp.StatusCode, strings.TrimSpace(string(b)))
	return resp.StatusCode == http.StatusTooManyRequests || resp.StatusCode >= 500, rejected
}

func (s *PostHogSink) properties(ev ports.TelemetryEvent) map[string]any {
	return s.propertiesWithCount(ev, s.snapshotLifetimeSessions(context.Background()))
}

func (s *PostHogSink) propertiesWithCount(ev ports.TelemetryEvent, lifetimeSessions *int64) map[string]any {
	props := map[string]any{
		"source":                   ev.Source,
		"level":                    string(ev.Level),
		"telemetry_schema_version": remoteTelemetrySchemaVersion,
		// Classifies this install as the CLI/daemon on every event, matching the
		// desktop renderer (client="desktop") and mobile (client="mobile"), so a
		// shared event like ao.app.active splits by one property across surfaces.
		"client": "cli",
		// The distinct ID is a random install ID with no person data behind it,
		// so skip PostHog person-profile processing: identified events bill at
		// several times the anonymous rate and the profiles would hold nothing.
		"$process_person_profile": false,
		// PostHog's default; pinned so coarse geo breakdowns can't silently flip off.
		"$geoip_disable": false,
	}
	// Without this, every daemon event lands with no version at all, so a
	// failure rate cannot be attributed to a release. Renderer events already
	// carry app_version; these are the matching daemon-side values.
	if s.officialBuild {
		props["official_build"] = true
	}
	if s.appVersion != "" {
		props["app_version"] = s.appVersion
		props["ao_version"] = s.appVersion
		// Channel of the build actually running, from the version string. A
		// nightly build carries "-nightly." (CI stamps 0.11.3-nightly.5); plain
		// semver is stable. The renderer sends the same property.
		props["version_channel"] = versionChannel(s.appVersion)
	}
	// The release this install started on. Unlike app_version it does not move
	// when the install updates, so installs can be grouped by first release.
	if s.firstAppVersion != "" {
		props["first_app_version"] = s.firstAppVersion
	}
	// Which agent this install actually defaults to. Without it, "how many people
	// use Claude versus Codex" is only answerable for sessions that were spawned,
	// which silently excludes everyone who installed and never ran one.
	if s.defaultAgent != "" {
		props["default_agent"] = s.defaultAgent
	}
	// Tenure turns retention into a property rather than a cohort query, so the
	// spread of first-day versus long-standing installs is one breakdown.
	if s.tenure != nil {
		ageDays, activeDays, bucket := s.tenure.observe()
		props["install_age_days"] = ageDays
		props["active_days"] = activeDays
		props["tenure"] = string(bucket)
	}
	s.machine.stamp(props)
	if s.env.platform != "" {
		s.env.stamp(props)
	}
	s.install.stamp(props)
	if s.hasExperimentCohort {
		props["experiment_cohort"] = s.experimentCohort
	}
	if lifetimeSessions != nil {
		props["lifetime_sessions"] = *lifetimeSessions
	}
	if ev.RequestID != "" {
		props["request_id"] = ev.RequestID
	}
	if ev.ProjectID != nil && s.ident != nil {
		props["project_id_hash"] = sha256String(s.ident.InstallID() + ":" + string(*ev.ProjectID))
	}
	if ev.SessionID != nil {
		props["session_id_hash"] = sha256String(string(*ev.SessionID))
	}
	for k, v := range sanitizeRemotePayload(ev.Name, ev.Payload) {
		props[k] = v
	}
	s.stampIdentity(props)
	if s.ident != nil {
		props["install_id"] = s.ident.InstallID()
		if age, ok := s.ident.DaysSinceInstall(time.Now()); ok {
			props["days_since_install"] = age
		}
		// The durable binding (telemetry_bound_user) restores a sign-in across
		// restarts, so no binding means not signed in on this install.
		props["is_signed_in"] = s.ident.Snapshot().CloudUserID != ""
	}
	return props
}

// stampIdentity attaches who this install is to an event. The GitHub login and
// AO Cloud user ID ride every event as event properties; the person profile is
// only processed (billed as identified) once there is a login to mirror or a
// signed-in user to link, and the person `$set` is resent only when either
// changes, so a busy daemon does not multiply identified-event cost. Email is
// deliberately absent: it is set once by the signed-in desktop at identify time.
func (s *PostHogSink) stampIdentity(props map[string]any) {
	var uid string
	if s.ident != nil {
		var login string
		uid, login = s.ident.eventAttributes()
		if _, ok := props["github_actor"]; !ok && login != "" {
			props["github_actor"] = login
		}
	}
	actor, _ := props["github_actor"].(string)
	if uid != "" {
		props["ao_cloud_user_id"] = uid
		// Linked to the person the desktop identify() selected; the stable
		// installation ID remains an event property.
		props["$process_person_profile"] = true
	}
	if actor == "" && uid == "" {
		return
	}
	key := personSetKey(actor, uid)
	s.setMu.Lock()
	changed := key != s.setKey
	s.setMu.Unlock()
	if !changed {
		return
	}
	set := map[string]any{}
	if actor != "" {
		// github_actor is the long-standing person property; github_login is the
		// name the desktop identify() uses. Same value, kept in step.
		set["github_actor"], set["github_login"] = actor, actor
	}
	if uid != "" {
		set["ao_cloud_user_id"] = uid
	}
	props["$set"] = set
	if s.firstAppVersion != "" && uid != "" {
		// Set once and never overwritten, so the person keeps the release the
		// install started on. Only for AO Cloud sign-ins, like the desktop
		// identify() that sends the same.
		props["$set_once"] = map[string]any{"first_app_version": s.firstAppVersion}
	}
	props["$unset"] = stalePersonProperties
	props["$process_person_profile"] = true
}

var stalePersonProperties = []string{"ao_version", "app_version", "build_mode", "platform", "surface"}

func personSetKey(actor, uid string) string { return actor + "|" + uid }

// validArtifactValue reports whether value is allowed for the artifact
// telemetry property key: a closed vocabulary, or a count.
func validArtifactValue(key string, value any) bool {
	if key == "count" {
		count, ok := value.(int)
		return ok && count > 0
	}
	text, ok := value.(string)
	if !ok {
		return false
	}
	switch key {
	case "source":
		return domain.ValidArtifactSource(text)
	case "content_category":
		return domain.ValidArtifactContentCategory(text)
	case "size_bucket":
		return domain.ValidArtifactSizeBucket(text)
	case "reason":
		return domain.ValidArtifactRegisterFailure(text)
	case "video_size", "video_length", "video_side", "video_bitrate":
		return domain.ValidArtifactVideoBand(key, text)
	}
	return false
}

func sanitizeRemotePayload(name string, payload map[string]any) map[string]any {
	allowed := remotePayloadAllowlist[name]
	if len(allowed) == 0 || len(payload) == 0 {
		return nil
	}
	sanitized := make(map[string]any, len(allowed))
	for key := range allowed {
		value, ok := payload[key]
		if !ok {
			continue
		}
		if (name == "ao.artifacts.registered" || name == "ao.artifacts.register_failed") && !validArtifactValue(key, value) {
			continue
		}
		if name == telemetrymeta.BrowserRunEvent && !telemetrymeta.ValidBrowserRunValue(key, value) {
			continue
		}
		if name == "ao.automation.created" {
			text, ok := value.(string)
			if !ok || (key == "use_case" && !domain.ValidAutomationUseCase(text)) || (key == "template_id" && !domain.ValidAutomationTemplateID(text)) {
				continue
			}
		}
		if safe, ok := sanitizeRemoteValue(key, value); ok {
			sanitized[key] = safe
		}
	}
	return sanitized
}

func isAllowedCommandValue(key, value string) bool {
	if value == "" || len(value) > maxCommandShapeLength {
		return false
	}
	tokens := strings.Split(value, " ")
	if key == "command" {
		if len(tokens) != 1 {
			return false
		}
		if value == "ao" || value == "<unknown>" {
			return true
		}
		_, ok := remoteCommandTokens[value]
		return ok
	}
	if key == "command_path" && value == "other" {
		return true
	}
	if key != "command_path" || tokens[0] != "ao" {
		return false
	}
	for i, token := range tokens[1:] {
		if token == "<unknown>" {
			if i != len(tokens[1:])-1 {
				return false
			}
			continue
		}
		if _, ok := remoteCommandTokens[token]; !ok {
			return false
		}
	}
	return true
}

func sanitizeRemoteValue(key string, v any) (any, bool) {
	switch value := v.(type) {
	case string:
		value = strings.TrimSpace(value)
		if value == "" {
			return nil, false
		}
		if key == "merged_via" {
			switch value {
			case "desktop", "mobile", "cli", "github":
			default:
				return nil, false
			}
		}
		if key == "project_telemetry_id" && !uuidPattern.MatchString(value) {
			return nil, false
		}
		if key == "session_telemetry_id" && !sessionTelemetryIDPattern.MatchString(value) {
			return nil, false
		}
		if (key == "command" || key == "command_path") && !isAllowedCommandValue(key, value) {
			return "sha256:" + sha256String(value)[:16], true
		}
		return value, true
	case bool:
		return value, true
	case int:
		return int64(value), true
	case int8:
		return int64(value), true
	case int16:
		return int64(value), true
	case int32:
		return int64(value), true
	case int64:
		return value, true
	case uint:
		return uint64(value), true
	case uint8:
		return uint64(value), true
	case uint16:
		return uint64(value), true
	case uint32:
		return uint64(value), true
	case uint64:
		return value, true
	case float32:
		if math.IsNaN(float64(value)) || math.IsInf(float64(value), 0) {
			return nil, false
		}
		return float64(value), true
	case float64:
		if math.IsNaN(value) || math.IsInf(value, 0) {
			return nil, false
		}
		return value, true
	default:
		return nil, false
	}
}

var uuidPattern = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)
var sessionTelemetryIDPattern = regexp.MustCompile(`^[0-9a-f]{32}$`)

// agentSlugPattern is the shape of a real adapter id (claude-code, codex, ...).
// AO_AGENT is free text and cfg.Agent is only validated against the registry
// when the daemon builds its resolver, which happens after ao.daemon.started is
// already emitted. So a malformed value, including a filesystem path, could ride
// on that first event. safeAgentSlug drops anything that is not a plain slug, so
// telemetry carries a known-shape id or nothing, never a path.
var agentSlugPattern = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,39}$`)

func safeAgentSlug(agent string) string {
	trimmed := strings.TrimSpace(agent)
	if agentSlugPattern.MatchString(trimmed) {
		return trimmed
	}
	return ""
}

// versionChannel derives stable/nightly from the version string, matching the
// renderer's versionChannelFrom.
func versionChannel(appVersion string) string {
	if strings.Contains(strings.ToLower(appVersion), "-rc.") {
		return "rc"
	}
	if strings.Contains(strings.ToLower(appVersion), "-nightly.") {
		return "nightly"
	}
	return "stable"
}

func loadOrCreateInstallID(dataDir string) (string, error) {
	path := filepath.Join(dataDir, installIDFile)
	for range 5 {
		b, err := os.ReadFile(path)
		if err == nil {
			if id := strings.TrimSpace(string(b)); id != "" {
				return id, nil
			}
			return recoverEmptyInstallID(dataDir, path)
		} else if !os.IsNotExist(err) {
			return "", errors.Errorf("read telemetry install id: %w", err)
		}

		id := "ins_" + uuid.NewString()
		tmp, err := os.CreateTemp(dataDir, ".telemetry_install_id_*")
		if err != nil {
			return "", errors.Errorf("create telemetry install id: %w", err)
		}
		if _, err := tmp.WriteString(id + "\n"); err != nil {
			_ = tmp.Close()
			_ = os.Remove(tmp.Name())
			return "", errors.Errorf("write telemetry install id: %w", err)
		}
		if err := tmp.Close(); err != nil {
			_ = os.Remove(tmp.Name())
			return "", errors.Errorf("close telemetry install id: %w", err)
		}
		err = os.Link(tmp.Name(), path)
		_ = os.Remove(tmp.Name())
		if err == nil {
			return id, nil
		}
		if !os.IsExist(err) {
			return "", errors.Errorf("publish telemetry install id: %w", err)
		}
	}
	return "", errors.Errorf("telemetry install id creation did not settle")
}

// recoverEmptyInstallID serializes repair of a legacy empty file with the
// renderer. A second process must re-read after taking the lock, or it could
// delete an ID that the first process just published.
func recoverEmptyInstallID(dataDir, path string) (string, error) {
	lockPath := path + ".recovery"
	deadline := time.Now().Add(20 * time.Second)
	for {
		err := os.Mkdir(lockPath, 0o700)
		if err == nil {
			break
		}
		if !os.IsExist(err) {
			return "", errors.Errorf("lock telemetry install id recovery: %w", err)
		}
		info, err := os.Stat(lockPath)
		if os.IsNotExist(err) {
			continue
		}
		if err != nil {
			return "", errors.Errorf("inspect telemetry install id recovery: %w", err)
		}
		if time.Since(info.ModTime()) > 10*time.Second {
			_ = os.Remove(lockPath)
			continue
		}
		if time.Now().After(deadline) {
			return "", errors.Errorf("timed out waiting for telemetry install id recovery")
		}
		time.Sleep(20 * time.Millisecond)
	}
	defer func() { _ = os.Remove(lockPath) }()
	b, err := os.ReadFile(path)
	if err == nil {
		if id := strings.TrimSpace(string(b)); id != "" {
			return id, nil
		}
		if err := os.Remove(path); err != nil && !os.IsNotExist(err) {
			return "", errors.Errorf("remove empty telemetry install id: %w", err)
		}
	} else if !os.IsNotExist(err) {
		return "", errors.Errorf("read telemetry install id during recovery: %w", err)
	}
	return loadOrCreateInstallID(dataDir)
}

// writeFileAtomic swaps data in through a temp file in the same directory, so a
// concurrent reader never sees a partial file and a failure leaves the old one.
func writeFileAtomic(path string, data []byte) error {
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	if err := os.Rename(tmp, path); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}

func sha256String(raw string) string {
	sum := sha256.Sum256([]byte(raw))
	return hex.EncodeToString(sum[:])
}

func telemetryLogger(log *slog.Logger) *slog.Logger {
	if log != nil {
		return log
	}
	return slog.Default()
}
