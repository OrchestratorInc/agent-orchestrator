package domain

// Notification kinds group the notification types that mean the same thing to
// the person; they are what a person mutes. The ids are the apps'
// (packages/shared/notifications/kinds.ts, which also groups AO Cloud's types),
// so a mute chosen there means the same thing here; a test holds the two
// together. A type no kind names is "other", so a type added later still
// notifies until "other" is muted.
const (
	NotificationKindNeedsInput      = "needs_input"
	NotificationKindReadyToMerge    = "ready_to_merge"
	NotificationKindPRMerged        = "pr_merged"
	NotificationKindPRClosed        = "pr_closed"
	NotificationKindReviewCompleted = "review_completed"
	NotificationKindReviewChanges   = "review_changes"
	// NotificationKindOrchestratorMessage is a V2 orchestrator's messages. They
	// have their own switches, which the daemon keeps and applies before a
	// notification exists, so no kind the apps offer mutes them.
	NotificationKindOrchestratorMessage = "orchestrator_message"
	// NotificationKindTurnFinished mutes a session finishing a reply to the user.
	NotificationKindTurnFinished = "turn_finished"
	NotificationKindOther        = "other"
)

// Kind returns the kind t is muted under.
func (t NotificationType) Kind() string {
	switch t {
	case NotificationNeedsInput:
		return NotificationKindNeedsInput
	case NotificationReadyToMerge:
		return NotificationKindReadyToMerge
	case NotificationPRMerged:
		return NotificationKindPRMerged
	case NotificationPRClosedUnmerged:
		return NotificationKindPRClosed
	case NotificationReviewCompleted:
		return NotificationKindReviewCompleted
	case NotificationReviewChangesRequested:
		return NotificationKindReviewChanges
	case NotificationOrchestratorMessage:
		return NotificationKindOrchestratorMessage
	case NotificationTurnFinished:
		return NotificationKindTurnFinished
	default:
		return NotificationKindOther
	}
}
