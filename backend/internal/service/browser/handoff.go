package browser

import (
	"context"
	"log/slog"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// maxHandoffChars bounds browser_run's handoff reason, a one-sentence request
// to the person (HANDOFF_REASON_MAX in the desktop app).
const maxHandoffChars = 300

// handoffNotifyDelay keeps a handoff the person answers at once (the session
// is on screen) from also raising a notification.
var handoffNotifyDelay = 5 * time.Second

// HandoffNotifier writes the needs-input notification for a handoff waiting
// on the person. Only the session's name reaches it, never the agent's
// reason, which can carry anything the agent wrote.
type HandoffNotifier interface {
	Notify(ctx context.Context, intent ports.NotificationIntent) error
	Resolve(ctx context.Context, res ports.NotificationResolution) error
}

// UseHandoffNotifications makes a browser_run handoff that waits more than a
// few seconds a needs-input notification, closed when the handoff ends.
func (s *Service) UseHandoffNotifications(writer HandoffNotifier, log *slog.Logger) {
	if log == nil {
		log = slog.Default()
	}
	s.handoffs = writer
	s.handoffLog = log
}

// validateHandoff reads a "run" command's handoff reason: absent, or 1 to
// maxHandoffChars characters with neither code nor reset.
func validateHandoff(args map[string]interface{}) (string, bool, error) {
	raw, ok := args["handoff"]
	if !ok || raw == nil {
		return "", false, nil
	}
	text, isString := raw.(string)
	text = strings.TrimSpace(text)
	if !isString || text == "" || utf8.RuneCountInString(text) > maxHandoffChars {
		return "", true, apierr.Invalid("INVALID_ARGUMENT", "handoff must be text of 1 to 300 characters", nil)
	}
	if code, _ := args["code"].(string); code != "" || args["reset"] != nil {
		return "", true, apierr.Invalid("INVALID_ARGUMENT", "handoff cannot be combined with code or reset", nil)
	}
	return text, true, nil
}

// notifyHandoff raises the needs-input notification once the handoff has
// waited handoffNotifyDelay, and returns the call that closes it.
func (s *Service) notifyHandoff(session domain.Session) func() {
	if s.handoffs == nil {
		return func() {}
	}
	key := "browser_handoff:" + string(session.ID) + ":" + time.Now().UTC().Format(time.RFC3339Nano)
	raised := make(chan struct{})
	timer := time.AfterFunc(handoffNotifyDelay, func() {
		defer close(raised)
		err := s.handoffs.Notify(context.Background(), ports.NotificationIntent{
			Type:               domain.NotificationNeedsInput,
			SessionID:          session.ID,
			ProjectID:          session.ProjectID,
			SourceKey:          key,
			SessionDisplayName: session.DisplayName,
		})
		if err != nil {
			s.handoffLog.Warn("browser handoff notification failed", "session", session.ID, "err", err)
		}
	})
	return func() {
		if timer.Stop() {
			return
		}
		<-raised
		err := s.handoffs.Resolve(context.Background(), ports.NotificationResolution{
			Type:      domain.NotificationNeedsInput,
			SessionID: session.ID,
			SourceKey: key,
		})
		if err != nil {
			s.handoffLog.Warn("browser handoff notification resolve failed", "session", session.ID, "err", err)
		}
	}
}
