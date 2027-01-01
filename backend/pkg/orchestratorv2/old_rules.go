package orchestratorv2

import "regexp"

// oldRules are lines of ready objectives' earlier rules that named a PR watch limit or had the orchestrator pick PRs to
// watch itself. Orchestrators keep a copy of the rules they were made with, so these may still be stored.
var oldRules = []struct {
	line *regexp.Regexp
	now  string
}{
	{regexp.MustCompile(`, and follow them all, which raises your PR watch limit;`), ";"},
	{regexp.MustCompile(`(?m)^- Watch only PRs from that queue where you posted a review for the user.*$`), reviewAgainRule},
	{regexp.MustCompile(`(?m)^- Set no watch on a PR your workers are fixing.*\n`), ""},
	{regexp.MustCompile(`(?m)^- Watch only open PRs authored by the user in your repos\..*$`), watchRule},
	{regexp.MustCompile(`(?m)^- Watch .* set the watch again\.(?: At your watch limit, .*)?$`), watchRule},
	{regexp.MustCompile(` and no watched PR changed\.`), "."},
}

// CurrentRules is stored objective rules without what an earlier version told every orchestrator to do about PR watches.
func CurrentRules(rules string) string {
	for _, old := range oldRules {
		rules = old.line.ReplaceAllString(rules, old.now)
	}
	return rules
}
