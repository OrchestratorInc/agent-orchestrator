package domain

import (
	"regexp"
	"strings"
)

// cloudPullRequestFeedback are the prompts AO Cloud sends a session for its
// pull request (the control plane's scmFeedbackCandidates, ciFailureMessage
// and fallback scanner), whole: its sentence, the event's lines, and its
// closing instruction. A session moved here from AO Cloud brings them back in
// its agent's transcript, which records no sender.
var cloudPullRequestFeedback = []*regexp.Regexp{
	regexp.MustCompile(`\AThere are merge conflicts on [^\s#]+#\d+\. Rebase onto the base branch and resolve them\.\nPR: \S+\z`),
	regexp.MustCompile(`\ACI failure detected on [^\s#]+#\d+\. Inspect the failing checks, fix the cause, and push the correction\.(?:\n- [^\n]+)*\z`),
	regexp.MustCompile(`(?s)\AAn unresolved review comment is on [^\s#]+#\d+\.\n\n.+\n\nAddress the feedback and push\.\z`),
	regexp.MustCompile(`(?s)\AA changes-requested review from @[^\n]+ is on [^\s#]+#\d+\..*\n\nAddress the requested changes and push\.\z`),
	regexp.MustCompile(`\ACI is failing on pull request #\d+ \(\S+\)\. Inspect the failing checks, fix the issue, run the relevant tests, commit, and push the branch\.\z`),
	regexp.MustCompile(`\AReview changes were requested on pull request #\d+ \(\S+\)\. Address the feedback, run the relevant tests, commit, and push the branch\.\z`),
}

// IsCloudPullRequestFeedback reports whether text is, whole, a prompt AO Cloud
// sent a session for its pull request, so an imported transcript's turn that
// carries it reads as AO's automation rather than the person's own message.
func IsCloudPullRequestFeedback(text string) bool {
	text = strings.TrimSpace(text)
	for _, pattern := range cloudPullRequestFeedback {
		if pattern.MatchString(text) {
			return true
		}
	}
	return false
}
