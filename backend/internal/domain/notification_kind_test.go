package domain

import "testing"

func TestNotificationKind(t *testing.T) {
	cases := map[NotificationType]string{
		NotificationNeedsInput:             "needs_input",
		NotificationReadyToMerge:           "ready_to_merge",
		NotificationPRMerged:               "pr_merged",
		NotificationPRClosedUnmerged:       "pr_closed",
		NotificationReviewCompleted:        "review_completed",
		NotificationReviewChangesRequested: "review_changes",
		// No kind of its own on the desktop, so it is muted with "other".
		NotificationBrowserApproval: "other",
		"added_later":               "other",
	}
	for typ, want := range cases {
		if got := typ.Kind(); got != want {
			t.Errorf("%q.Kind() = %q, want %q", typ, got, want)
		}
	}
}
