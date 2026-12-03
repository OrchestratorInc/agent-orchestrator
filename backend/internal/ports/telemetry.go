package ports

import (
	"context"
	"errors"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// TelemetryLevel is the severity of a telemetry event.
type TelemetryLevel string

const (
	// TelemetryLevelDebug marks verbose diagnostic events.
	TelemetryLevelDebug TelemetryLevel = "debug"
	// TelemetryLevelInfo marks normal operational events.
	TelemetryLevelInfo TelemetryLevel = "info"
	// TelemetryLevelWarn marks degraded but non-fatal events.
	TelemetryLevelWarn TelemetryLevel = "warn"
	// TelemetryLevelError marks failed operations.
	TelemetryLevelError TelemetryLevel = "error"
)

// TelemetryEvent is a structured operational/product event emitted by the
// daemon. Payload must be allowlisted at the call site; sinks may serialize it
// but must not mutate it.
type TelemetryEvent struct {
	Name       string
	Source     string
	OccurredAt time.Time
	Level      TelemetryLevel
	ProjectID  *domain.ProjectID
	SessionID  *domain.SessionID
	RequestID  string
	Payload    map[string]any
}

// EventSink consumes structured telemetry events. Implementations should be
// best-effort: a slow or failing sink must not break the user action that
// emitted the event.
type EventSink interface {
	Emit(ctx context.Context, ev TelemetryEvent)
	Close(ctx context.Context) error
}

// TelemetryIdentity is who the remote telemetry stream is attributed to. The
// user fields are only ever filled from an explicit AO Cloud sign-in or the
// operator's authenticated GitHub account, never from git config, and are
// empty once the user has opted out.
type TelemetryIdentity struct {
	InstallID   string
	AnonymousID string
	CloudUserID string
	// CloudUserKnown is true after the desktop has resolved its Cloud session.
	// An empty CloudUserID is only a known sign-out when this is true.
	CloudUserKnown bool
	GitHubLogin    string
	// OptedOut is true when export must stop: the user opted out, or the identity
	// could not be persisted. Consumers (the paired phone) reset and stop capture.
	OptedOut bool
}

// DistinctID selects the signed-in Cloud user or the anonymous install.
func (i TelemetryIdentity) DistinctID() string {
	if i.CloudUserID != "" {
		return i.CloudUserID
	}
	if i.AnonymousID != "" {
		return i.AnonymousID
	}
	return i.InstallID
}

// ErrInvalidCloudUserID is returned for an id that is not a plausible user id.
var ErrInvalidCloudUserID = errors.New("invalid cloud user id")

// ErrInvalidCloudEnvironment is returned for a cloud_environment outside its
// vocabulary (ValidCloudEnvironment).
var ErrInvalidCloudEnvironment = errors.New("invalid cloud environment")

// Cloud environments: which AO Cloud the desktop is configured for, stamped on
// telemetry events as cloud_environment so events from builds pointed at a
// non-production cloud can be filtered out. Never the URL itself.
const (
	// CloudEnvironmentProduction is the AO Cloud API base a release build
	// ships with.
	CloudEnvironmentProduction = "production"
	// CloudEnvironmentOther is any other configured AO Cloud API base.
	CloudEnvironmentOther = "other"
	// CloudEnvironmentNone means no AO Cloud is configured.
	CloudEnvironmentNone = "none"
)

// ValidCloudEnvironment reports whether env is in the cloud_environment
// vocabulary.
func ValidCloudEnvironment(env string) bool {
	switch env {
	case CloudEnvironmentProduction, CloudEnvironmentOther, CloudEnvironmentNone:
		return true
	}
	return false
}

// TelemetryIdentityStore holds the live telemetry identity for the daemon.
type TelemetryIdentityStore interface {
	Snapshot() TelemetryIdentity
	OptedOut() bool
	ExportSuppressed() bool
	// SetCloudUserID records the signed-in AO Cloud user ("" on sign-out). It
	// returns ErrInvalidCloudUserID when the id is not a plausible AO Cloud user id,
	// and another error when the identity state could not be made durable, in
	// which case remote export stays suppressed until a later call succeeds.
	SetCloudUserID(ctx context.Context, id string) error
	// SetCloudEnvironment records the cloud_environment the desktop handed
	// off, in memory (the desktop replays it to a restarted daemon). It returns
	// ErrInvalidCloudEnvironment for a value outside the vocabulary.
	SetCloudEnvironment(env string) error
	// MarkInstalledEvent reserves the one install event before queueing it.
	MarkInstalledEvent(ctx context.Context) (bool, error)
	SetGitHubLogin(login string)
}

// InstallMilestones claims install-lifetime "firsts" durably (marker files in
// the data dir), so a "first" telemetry flag fires once per install instead of
// whenever a table happens to be empty. known is false when the marker could
// not be read or written.
type InstallMilestones interface {
	Claim(name string) (first bool, known bool)
}

// FirstForInstall resolves first_for_install for a milestone. The marker alone
// would misreport an install upgraded from a build without markers, whose
// first post-upgrade session is not its first ever, so the caller's "no prior
// rows" check must agree too. ok is false when the answer is unknown and the
// property should be omitted.
func FirstForInstall(m InstallMilestones, name string, noPriorRows bool) (first, ok bool) {
	if m == nil {
		return false, false
	}
	claimed, known := m.Claim(name)
	if !known {
		return false, false
	}
	return claimed && noPriorRows, true
}
