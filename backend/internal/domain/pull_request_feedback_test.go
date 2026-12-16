package domain

import "testing"

// The control plane's exact wording, as it sends each kind of feedback.
func TestIsCloudPullRequestFeedbackReadsOnlyAOCloudsPrompts(t *testing.T) {
	for _, text := range []string{
		"There are merge conflicts on acme/app#8717. Rebase onto the base branch and resolve them.\nPR: https://github.com/acme/app/pull/8717",
		"CI failure detected on acme/app#9. Inspect the failing checks, fix the cause, and push the correction.\n- lint: https://github.com/acme/app/actions/runs/1\n- unit",
		"An unresolved review comment is on acme/app#9.\n\nmain.go:12 (@bob):\nrename this\n\nComment URL: https://github.com/acme/app/pull/9#discussion_r1\n\nAddress the feedback and push.",
		"A changes-requested review from @alice is on acme/app#9.\n\nReview body:\nsplit this\n\nReview URL: https://github.com/acme/app/pull/9#pullrequestreview-1\n\nAddress the requested changes and push.",
		"A changes-requested review from @unknown reviewer is on acme/app#9.\n\nAddress the requested changes and push.",
		"CI is failing on pull request #9 (https://github.com/acme/app/pull/9). Inspect the failing checks, fix the issue, run the relevant tests, commit, and push the branch.",
		"Review changes were requested on pull request #9 (https://github.com/acme/app/pull/9). Address the feedback, run the relevant tests, commit, and push the branch.",
	} {
		if !IsCloudPullRequestFeedback(text) {
			t.Errorf("not read as AO Cloud's feedback: %q", text)
		}
	}
	// A person's own words that only start like it, or quote it among others, are theirs.
	for _, text := range []string{
		"There are merge conflicts on acme/app#8717. Can you look?",
		"There are merge conflicts on acme/app#8717. Rebase onto the base branch and resolve them.\nPR: https://github.com/acme/app/pull/8717\nthen deploy",
		"please fix: CI failure detected on acme/app#9. Inspect the failing checks, fix the cause, and push the correction.",
		"An unresolved review comment is on acme/app#9. what do you think?",
		"",
	} {
		if IsCloudPullRequestFeedback(text) {
			t.Errorf("read as AO Cloud's feedback: %q", text)
		}
	}
}
