package orchestratorpolicy

import (
	"strings"
	"testing"
)

const noApproval = "approving is turned off"

func TestApprovalsAreAllowedUnlessTheHostRefusesThem(t *testing.T) {
	policy, _ := blockFixture(t)
	for _, command := range []string{
		"gh pr review 4 --approve", "gh pr review 4 \"$FLAG\"", "gh api repos/o/r/pulls/4/reviews -f event=APPROVE",
		"gh api repos/o/r/pulls/4/reviews --input /tmp/r.json", "gh api -X PUT repos/o/r/pulls/4/reviews/9/dismissals -f message=x",
		"glab mr approve 4", "glab api -X POST projects/1/merge_requests/2/approve",
	} {
		if reason := policy.Command(command, ""); reason != "" {
			t.Errorf("Command(%q) is blocked by default: %s", command, reason)
		}
	}
}

func TestRefusedApprovals(t *testing.T) {
	policy, _ := blockFixture(t)
	policy.Approve = noApproval
	for _, command := range []string{
		"gh pr review 4 --approve", "gh pr review 4 -a -b lgtm", "gh pr review -ab lgtm 4", "gh -R o/r pr review --approve=true 4",
		"timeout 9 gh pr review -b 'x y' 4 -a", "bash -c 'gh pr review 4 --approve'", "for n in 1 2; do gh pr review $n --approve; done",
		"F=--approve; gh pr review 4 $F", "gh pr review 4 -b -- -a", "gh pr view 4 && gh pr review 4 -a",
		"gh api repos/o/r/pulls/4/reviews -f event=APPROVE", "gh api -X POST repos/o/r/pulls/4/reviews -fevent=APPROVE -f body=x",
		"gh api repos/o/r/pulls/4/reviews -f event=approve", "gh api 'repos/o/r/pulls/4/reviews?event=APPROVE' -X POST",
		"gh api repos/o/r/pulls/4/reviews -f event=COMMENT -f event=APPROVE",
		"gh api repos/{owner}/{repo}/pulls/4/reviews/9/events --field event=APPROVE",
		"gh api -X PUT repos/o/r/pulls/4/reviews/9/dismissals -f message=x -f event=DISMISS",
		"gh api repos/o/r/pulls/4/reviews --input - <<'EOF'\n{\"body\":\"x\", \"event\": \"APPROVE\"}\nEOF",
		"echo '{\"event\":\"APPROVE\"}' | gh api repos/o/r/pulls/4/reviews --input -",
		"gh api repos/o/r/pulls/4/reviews --input - <<'EOF'\n{\"event\":\"\\u0041PPROVE\"}\nEOF",
		"glab mr approve 4", "glab -R o/r mr approve", "glab api -X POST projects/1/merge_requests/2/approve",
		// The verdict can't be read.
		"gh pr review 4 \"$FLAG\" -b x", "gh api repos/o/r/pulls/4/reviews -f event=\"$E\"", "gh api repos/o/r/pulls/4/reviews -F event=@/tmp/e",
		"gh api repos/o/r/pulls/4/reviews -f \"$FIELD\"", "gh api repos/o/r/pulls/4/reviews --input /tmp/r.json", "gh api repos/o/r/pulls/4/reviews --input -",
		"gh api repos/o/r/pulls/4/reviews --input - <<EOF\n{\"event\":\"COMMENT\",\"body\":\"$B\"}\nEOF",
		"gh api repos/o/r/pulls/4/reviews --input - <<'EOF'\n{\"body\":\"no event\"}\nEOF",
	} {
		if reason := policy.Command(command, ""); !strings.Contains(reason, noApproval) {
			t.Errorf("Command(%q) = %q, want it refused with the host's reason", command, reason)
		}
	}
}

func TestReviewsThatDoNotApproveStillRun(t *testing.T) {
	policy, _ := blockFixture(t)
	policy.Approve = noApproval
	for _, command := range []string{
		"gh pr review 4 --comment -b 'please approve -a'", "gh pr review 4 -r -bapprove", "gh pr review 4 --request-changes --body-file /tmp/r.md",
		"gh pr review $N --comment -b \"$BODY\"", "gh pr view 4 --json reviews", "gh pr comment 4 -b 'I would approve'",
		"gh api repos/o/r/pulls/4/reviews", "gh api repos/o/r/pulls/4/reviews -f event=COMMENT -f body=APPROVE",
		"gh api repos/o/r/pulls/4/reviews -f event=REQUEST_CHANGES -f body=\"$B\"", "gh api repos/o/r/pulls/4/reviews -f body=draft",
		"gh api repos/o/r/pulls/4/reviews --input - <<'EOF'\n{\"event\":\"COMMENT\",\"body\":\"I can't APPROVE this\"}\nEOF",
		"gh api -X PUT repos/o/r/pulls/4/reviews/9 -f body=\"$B\"", "gh api repos/o/r/pulls/4/comments -f body=APPROVE",
		"glab mr revoke 4", "glab mr note 4 -m approve", "glab api -X POST projects/1/merge_requests/2/unapprove", "glab api projects/1/merge_requests/2/notes -f body=approve",
	} {
		if reason := policy.Command(command, ""); reason != "" {
			t.Errorf("Command(%q) is blocked: %s", command, reason)
		}
	}
}
