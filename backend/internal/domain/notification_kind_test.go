package domain

import (
	"os"
	"path/filepath"
	"regexp"
	"testing"
)

func TestNotificationKind(t *testing.T) {
	cases := map[NotificationType]string{
		NotificationNeedsInput:             "needs_input",
		NotificationReadyToMerge:           "ready_to_merge",
		NotificationPRMerged:               "pr_merged",
		NotificationPRClosedUnmerged:       "pr_closed",
		NotificationReviewCompleted:        "review_completed",
		NotificationReviewChangesRequested: "review_changes",
		// An agent's browser action waiting for approval: "Agent needs you" in the apps.
		NotificationBrowserApproval: "needs_input",
		"added_later":               "other",
	}
	for typ, want := range cases {
		if got := typ.Kind(); got != want {
			t.Errorf("%q.Kind() = %q, want %q", typ, got, want)
		}
	}
}

// The kind ids are shared with the apps (packages/shared/notifications/kinds.ts),
// which is where a person mutes them, so each daemon type must fall under the
// kind the apps put it in.
func TestNotificationKindMatchesTheApps(t *testing.T) {
	src, err := os.ReadFile(filepath.Join("..", "..", "..", "packages", "shared", "notifications", "kinds.ts"))
	if err != nil {
		t.Fatal(err)
	}
	entry := regexp.MustCompile(`\{ id: "([a-z_]+)", label: "[^"]*", types: \[([^\]]*)\]`)
	quoted := regexp.MustCompile(`"([a-z_]+)"`)
	appKind := map[string]string{}
	kinds := map[string]bool{}
	for _, m := range entry.FindAllStringSubmatch(string(src), -1) {
		kinds[m[1]] = true
		for _, typ := range quoted.FindAllStringSubmatch(m[2], -1) {
			appKind[typ[1]] = m[1]
		}
	}
	if !kinds[NotificationKindOther] {
		t.Fatalf("no kinds read from kinds.ts: %v", kinds)
	}
	for _, typ := range []NotificationType{
		NotificationNeedsInput, NotificationReadyToMerge, NotificationPRMerged, NotificationPRClosedUnmerged,
		NotificationReviewCompleted, NotificationReviewChangesRequested, NotificationBrowserApproval,
	} {
		want, ok := appKind[string(typ)]
		if !ok {
			want = NotificationKindOther
		}
		if got := typ.Kind(); got != want {
			t.Errorf("%q.Kind() = %q, the apps say %q", typ, got, want)
		}
	}
}
