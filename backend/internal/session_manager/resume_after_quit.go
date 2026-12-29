package sessionmanager

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// A desktop quit stops every agent but keeps its session and worktree
// (StopAgentsForQuit), and the next launch leaves each agent stopped until a
// person opens the session. One whose agent was mid-turn at the quit would
// then wait for someone to ask it to carry on. The quit records those
// sessions here, outside the database like an owed Setup, and the daemon's
// periodic sweep (ResumeAfterQuit) starts each agent again and, on a later
// pass once it is back and idle, asks it to continue. The marker then holds
// when the sweep started the agent: the ask is owed only for that launch, and
// only until a person prompts the session.

// resumeAfterQuitMessage is what an agent the quit cut off is told once it is
// running again.
const resumeAfterQuitMessage = "Orchestrator restarted while you were working, which stopped your last turn before it finished. Pick up where you left off."

// resumeAfterQuitFor bounds how long a launch keeps trying a session's resume
// or start: an agent that has not come back by then is left for a person
// rather than retried forever. It counts from the later of the quit and this
// launch, so a quit in the evening is still resumed the next morning.
const resumeAfterQuitFor = time.Hour

func (m *Manager) resumeAfterQuitDir() string {
	if m.dataDir == "" {
		return ""
	}
	return filepath.Join(m.dataDir, "resume-after-quit")
}

// resumeAfterQuitPath is the marker for a session a quit stopped mid-turn, or
// "" when the manager has no data directory or the id is not a plain name.
func (m *Manager) resumeAfterQuitPath(id domain.SessionID) string {
	name := string(id)
	dir := m.resumeAfterQuitDir()
	if dir == "" || name == "" || name != filepath.Base(name) || strings.HasPrefix(name, ".") {
		return ""
	}
	return filepath.Join(dir, name)
}

// noteResumeAfterQuit records that the quit stopped the session's agent
// mid-turn.
func (m *Manager) noteResumeAfterQuit(id domain.SessionID) error {
	path := m.resumeAfterQuitPath(id)
	if path == "" {
		return nil
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o750); err != nil {
		return errors.Errorf("record resume after quit: %w", err)
	}
	if err := os.WriteFile(path, nil, 0o600); err != nil {
		return errors.Errorf("record resume after quit: %w", err)
	}
	return nil
}

// noteResumedAfterQuit records in the marker when the sweep started the agent:
// one that stops again in the same launch is not started a second time. The
// marker keeps its time, so markerExpired still counts from the quit or this
// launch.
func (m *Manager) noteResumedAfterQuit(id domain.SessionID) error {
	path := m.resumeAfterQuitPath(id)
	if path == "" {
		return nil
	}
	info, err := os.Stat(path)
	if err != nil {
		return err
	}
	if err := os.WriteFile(path, []byte(m.clock().UTC().Format(time.RFC3339Nano)), 0o600); err != nil {
		return err
	}
	return os.Chtimes(path, info.ModTime(), info.ModTime())
}

// resumedAfterQuitAt is when the sweep started the session's agent, if it did.
func (m *Manager) resumedAfterQuitAt(id domain.SessionID) (time.Time, bool) {
	path := m.resumeAfterQuitPath(id)
	if path == "" {
		return time.Time{}, false
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return time.Time{}, false
	}
	at, err := time.Parse(time.RFC3339Nano, strings.TrimSpace(string(raw)))
	return at, err == nil
}

// removeMarker deletes a resume or start marker; one already gone is fine.
func removeMarker(path string) error {
	if path == "" {
		return nil
	}
	if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return nil
}

// cancelRestart drops both markers, so the sweep neither resumes nor starts
// the session.
func (m *Manager) cancelRestart(id domain.SessionID) error {
	return errors.Join(removeMarker(m.resumeAfterQuitPath(id)), removeMarker(m.startAfterRestartPath(id)))
}

func (m *Manager) clearResumeAfterQuit(id domain.SessionID) {
	if err := removeMarker(m.resumeAfterQuitPath(id)); err != nil && m.logger != nil {
		m.logger.Warn("clear resume after quit", "sessionID", id, "error", err)
	}
}

// interruptedFor bounds how long after its last activity a session that was
// mid-turn when the daemon last stopped, by a quit or a crash, is still
// resumed at the next start; a marker older than that is dropped too.
const interruptedFor = 24 * time.Hour

// markerExpired reports a resume or start marker written at written that the
// sweep gives up on: one over interruptedFor old, or one tried for
// resumeAfterQuitFor since the later of its writing and this launch. A marker
// keeps the quit's time, so relaunching again and again does not keep it alive.
func (m *Manager) markerExpired(written time.Time) bool {
	now := m.clock()
	if now.Sub(written) > interruptedFor {
		return true
	}
	since := written
	if at := m.launchedAt.Load(); at != 0 && time.Unix(0, at).After(since) {
		since = time.Unix(0, at)
	}
	return now.Sub(since) > resumeAfterQuitFor
}

// startAfterRestartDir holds a marker for each orchestrator that was running,
// idle or working, when the daemon last stopped: coordination resumes on its
// own instead of waiting for a report or a person to wake it.
func (m *Manager) startAfterRestartDir() string {
	if m.dataDir == "" {
		return ""
	}
	return filepath.Join(m.dataDir, "start-after-restart")
}

func (m *Manager) startAfterRestartPath(id domain.SessionID) string {
	name := string(id)
	dir := m.startAfterRestartDir()
	if dir == "" || name == "" || name != filepath.Base(name) || strings.HasPrefix(name, ".") {
		return ""
	}
	return filepath.Join(dir, name)
}

func (m *Manager) noteStartAfterRestart(id domain.SessionID) error {
	path := m.startAfterRestartPath(id)
	if path == "" {
		return nil
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o750); err != nil {
		return errors.Errorf("record start after restart: %w", err)
	}
	return os.WriteFile(path, nil, 0o600)
}

func (m *Manager) clearStartAfterRestart(id domain.SessionID) {
	if err := removeMarker(m.startAfterRestartPath(id)); err != nil && m.logger != nil {
		m.logger.Warn("clear start after restart", "sessionID", id, "error", err)
	}
}

func (m *Manager) logResume(msg string, args ...any) {
	if m.logger != nil {
		m.logger.Info(msg, args...)
	}
}

// NoteInterruptedWork records what the daemon's last run left running, read
// before anything at this start marks agents exited: a crash or power loss
// writes none of the markers a desktop quit does. A session mid-turn within
// interruptedFor is resumed like one a quit stopped, and an orchestrator that
// was running, idle or working, is started again. A session a person stopped
// (its agent already exited), or one asleep, is left as it was. Call it once,
// before the activity observer and the startup reconcile.
func (m *Manager) NoteInterruptedWork(ctx context.Context) error {
	recs, err := m.store.ListAllSessions(ctx)
	if err != nil {
		return errors.Errorf("note interrupted work: %w", err)
	}
	now := m.clock()
	m.launchedAt.Store(now.UnixNano())
	var errs []error
	for _, rec := range recs {
		if rec.IsTerminated || rec.IsTaskPreparation {
			continue
		}
		if rec.Activity.State == domain.ActivityActive {
			if since := now.Sub(rec.Activity.LastActivityAt); rec.Activity.LastActivityAt.IsZero() || since > interruptedFor {
				m.logResume("skipped: interrupted turn too old to resume", "sessionID", rec.ID, "lastActivityAt", rec.Activity.LastActivityAt)
			} else if _, statErr := os.Stat(m.resumeAfterQuitPath(rec.ID)); errors.Is(statErr, os.ErrNotExist) {
				errs = append(errs, m.noteResumeAfterQuit(rec.ID))
				m.logResume("interrupted turn found; resuming it once startup finishes", "sessionID", rec.ID)
			}
		}
		if rec.Kind == domain.KindOrchestrator && rec.ProvisionState.WithDefault() == domain.SessionProvisionReady && rec.Activity.State != domain.ActivityExited && rec.HibernatedAt == nil {
			errs = append(errs, m.noteStartAfterRestart(rec.ID))
			m.logResume("orchestrator was running; starting it once startup finishes", "sessionID", rec.ID)
		}
	}
	return errors.Join(errs...)
}

// ResumeAfterQuit brings back each session the last desktop quit stopped
// mid-turn: an exited agent is started again, and an agent that is back and
// idle is asked to continue, once. A session someone already got going, or
// that is waiting on a person, is left to them. A session that cannot be
// resumed yet keeps its marker for the next sweep, until markerExpired.
func (m *Manager) ResumeAfterQuit(ctx context.Context) error {
	dir := m.resumeAfterQuitDir()
	if dir == "" {
		return nil
	}
	// Interrupted turns first: an orchestrator mid-turn has both markers,
	// and its resume is the one that owes it the ask to continue.
	var errs []error
	entries, err := os.ReadDir(dir)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		errs = append(errs, errors.Errorf("list sessions to resume after quit: %w", err))
	}
	for _, entry := range entries {
		id := domain.SessionID(entry.Name())
		if entry.IsDir() || m.resumeAfterQuitPath(id) == "" {
			continue
		}
		if info, err := entry.Info(); err == nil && m.markerExpired(info.ModTime()) {
			m.logResume("skipped: session not resumed within an hour of this launch, or stopped over a day ago", "sessionID", id, "stoppedAt", info.ModTime())
			m.clearResumeAfterQuit(id)
			continue
		}
		if err := m.resumeAfterQuitSession(ctx, id); err != nil {
			errs = append(errs, errors.Errorf("resume %s after quit: %w", id, err))
		}
	}
	return errors.Join(append(errs, m.startOrchestratorsAfterRestart(ctx))...)
}

func (m *Manager) resumeAfterQuitSession(ctx context.Context, id domain.SessionID) error {
	rec, ok, err := m.store.GetSession(ctx, id)
	if err != nil {
		return err
	}
	if !ok || rec.IsTerminated {
		m.clearResumeAfterQuit(id)
		return nil
	}
	// A chat still reattaching reads as it was before the launch, working or
	// idle; it may yet turn out gone, so look again once the check settles.
	if m.statusRecoveryPending(id) {
		return nil
	}
	switch rec.Activity.State {
	case domain.ActivityExited:
		// A move to AO Cloud that is still pending is a person's to finish or
		// roll back; resuming here would end it.
		if rec.MoveStarted != "" {
			m.logResume("skipped: interrupted turn not resumed, its move to AO Cloud is pending", "sessionID", id)
			m.clearResumeAfterQuit(id)
			return nil
		}
		// The sweep started it already this launch and it stopped again: it
		// did not stay up, or a person quit it from its terminal. Starting it
		// on every sweep would relaunch it each minute until markerExpired.
		if resumedAt, ok := m.resumedAfterQuitAt(id); ok && !resumedAt.Before(time.Unix(0, m.launchedAt.Load())) {
			m.logResume("skipped: agent stopped again after this launch resumed it", "sessionID", id)
			m.clearResumeAfterQuit(id)
			return nil
		}
		// Start it now; the nudge waits for a later sweep, so a terminal
		// agent is up before anything is typed into it. Only with its own
		// conversation: without one the agent would start over from its first
		// prompt, which nobody asked for, so that session is left to a person.
		if _, err := m.resumeAgentWithMode(ctx, id, true, nil); err != nil {
			if errors.Is(err, ports.ErrNativeHistoryUnavailable) || errors.Is(err, ErrNotResumable) || errors.Is(err, ports.ErrChatUsageLimited) {
				m.logResume("skipped: interrupted turn not resumed", "sessionID", id, "reason", err)
				m.clearResumeAfterQuit(id)
				return nil
			}
			return err
		}
		m.logResume("resumed interrupted turn", "sessionID", id)
		m.returnMovedQueue(id)
		return m.noteResumedAfterQuit(id)
	case domain.ActivityIdle:
		// Only the launch this sweep started is owed the ask. A person who
		// started the agent, or prompted it since, has taken it over.
		resumedAt, ok := m.resumedAfterQuitAt(id)
		if ok && !rec.Metadata.LatestUserPromptAt.After(resumedAt) {
			// An unconfirmed delivery was written to the agent: sending it
			// again would ask twice.
			if err := m.Send(ctx, id, resumeAfterQuitMessage, nil); err != nil && !errors.Is(err, ErrDeliveryUnconfirmed) {
				return err
			}
			m.logResume("asked the resumed agent to pick up where it left off", "sessionID", id)
		}
		m.clearResumeAfterQuit(id)
		return nil
	case domain.ActivityActive, domain.ActivityWaitingInput, domain.ActivityBlocked:
		m.clearResumeAfterQuit(id)
		return nil
	default:
		// Not reported since the launch: look again on the next sweep.
		return nil
	}
}

// startCutOffChats begins again, once per launch, each chat start a stop cut off.
// Its prompt is still queued, or its agent has it and the sweep asks it to
// continue.
func (m *Manager) startCutOffChats(ctx context.Context, recs []domain.SessionRecord) {
	for _, rec := range recs {
		if rec.IsTerminated || rec.ProvisionState != domain.SessionProvisionFailed || rec.MoveStarted != "" ||
			os.Remove(m.startAfterRestartPath(rec.ID)) != nil {
			continue
		}
		m.runInBackground(func() {
			_, err := m.resumeAgentWithMode(ctx, rec.ID, true, nil)
			if err != nil && ctx.Err() != nil {
				err = errors.Join(err, m.noteStartAfterRestart(rec.ID))
			} else if err != nil {
				// A start by hand holds this gate and records its own result.
				if m.beginAgentResume(ctx, rec.ID) == nil {
					current, stateErr := m.getRecord(ctx, rec.ID)
					if stateErr == nil && (current.ProvisionState.IsProvisioning() || current.ProvisionError == StartCutOffMessage) {
						_, stateErr = m.setProvisionStateCause(ctx, rec.ID, domain.SessionProvisionFailed, err.Error(), err)
					}
					m.endAgentResume(rec.ID)
					err = errors.Join(err, stateErr)
				}
			} else {
				err = m.noteResumedAfterQuit(rec.ID)
			}
			if err != nil && !errors.Is(err, os.ErrNotExist) {
				m.logger.Warn("begin a chat start again", "sessionID", rec.ID, "error", err)
			}
		})
	}
}

// startOrchestratorsAfterRestart starts each orchestrator the daemon's last
// run left running and finds stopped now, so coordination resumes on its own.
// It is not asked anything: it was not mid-turn, or the interrupted-turn
// marker resumes and asks it. One a person stopped since, one asleep, one
// moving to AO Cloud, and one a usage limit holds are left alone. One that
// cannot start yet is tried again on later sweeps, until markerExpired.
func (m *Manager) startOrchestratorsAfterRestart(ctx context.Context) error {
	dir := m.startAfterRestartDir()
	if dir == "" {
		return nil
	}
	entries, err := os.ReadDir(dir)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return errors.Errorf("list orchestrators to start after restart: %w", err)
	}
	var errs []error
	for _, entry := range entries {
		id := domain.SessionID(entry.Name())
		if entry.IsDir() || m.startAfterRestartPath(id) == "" {
			continue
		}
		if info, err := entry.Info(); err == nil && m.markerExpired(info.ModTime()) {
			m.logResume("skipped: orchestrator not started within an hour of this launch, or stopped over a day ago", "sessionID", id, "stoppedAt", info.ModTime())
			m.clearStartAfterRestart(id)
			continue
		}
		if err := m.startOrchestratorAfterRestart(ctx, id); err != nil {
			errs = append(errs, errors.Errorf("start orchestrator %s after restart: %w", id, err))
		}
	}
	return errors.Join(errs...)
}

func (m *Manager) startOrchestratorAfterRestart(ctx context.Context, id domain.SessionID) error {
	rec, ok, err := m.store.GetSession(ctx, id)
	if err != nil {
		return err
	}
	// Its interrupted turn is resumed, and then asked to continue, by the
	// resume path: starting it here would take that ask away.
	if _, statErr := os.Stat(m.resumeAfterQuitPath(id)); statErr == nil {
		return nil
	}
	switch {
	case !ok || rec.IsTerminated || rec.Kind != domain.KindOrchestrator:
		m.clearStartAfterRestart(id)
		return nil
	case m.statusRecoveryPending(id):
		// Still reattaching: it may yet turn out gone.
		return nil
	case rec.Activity.State != domain.ActivityExited:
		// Running already, or not reported since the launch: nothing to start.
		if rec.Activity.State != "" {
			m.logResume("skipped: orchestrator already running", "sessionID", id)
			m.clearStartAfterRestart(id)
		}
		return nil
	case rec.MoveStarted != "":
		m.logResume("skipped: orchestrator not started, its move to AO Cloud is pending", "sessionID", id)
		m.clearStartAfterRestart(id)
		return nil
	case rec.HibernatedAt != nil:
		m.logResume("skipped: orchestrator asleep; a message wakes it", "sessionID", id)
		m.clearStartAfterRestart(id)
		return nil
	}
	if _, err := m.resumeAgentWithMode(ctx, id, true, nil); err != nil {
		if errors.Is(err, ports.ErrNativeHistoryUnavailable) || errors.Is(err, ErrNotResumable) || errors.Is(err, ports.ErrChatUsageLimited) {
			m.logResume("skipped: orchestrator not started", "sessionID", id, "reason", err)
			m.clearStartAfterRestart(id)
			return nil
		}
		return err
	}
	m.logResume("started orchestrator", "sessionID", id)
	m.returnMovedQueue(id)
	m.clearStartAfterRestart(id)
	return nil
}
