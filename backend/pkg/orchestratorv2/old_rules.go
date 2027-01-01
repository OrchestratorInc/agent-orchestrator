package orchestratorv2

import "regexp"

// oldRules are lines of ready objectives' earlier rules that named a PR watch limit, had the orchestrator pick PRs to
// watch itself, or kept its daily check silent. Orchestrators keep a copy of the rules they were made with, so these may still be stored.
var oldRules = []struct {
	line *regexp.Regexp
	now  string
}{
	{regexp.MustCompile(`, and follow them all, which raises your PR watch limit;`), ";"},
	{regexp.MustCompile(`(?m)^- Watch only PRs from that queue where you posted a review for the user.*$`), reviewAgainRule},
	{regexp.MustCompile(`(?m)^- Set no watch on a PR your workers are fixing.*\n`), ""},
	{regexp.MustCompile(`(?m)^- Watch only open PRs authored by the user in your repos\..*$`), watchRule},
	{regexp.MustCompile(`(?m)^- Watch .* set the watch again\.(?: At your watch limit, .*)?$`), watchRule},
	{regexp.MustCompile(`(?m)^- Stay quiet if nothing (?:waits to be .*|changed and nothing needs the user\.)$`), dailyRule},
}

// CurrentRules is stored objective rules with the lines an earlier version gave every orchestrator brought up to date.
func CurrentRules(rules string) string {
	for _, old := range oldRules {
		rules = old.line.ReplaceAllString(rules, old.now)
	}
	return rules
}
