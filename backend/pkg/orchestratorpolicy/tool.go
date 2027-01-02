package orchestratorpolicy

import (
	"regexp"
	"strings"
)

var readableForgeTool = regexp.MustCompile(`(?i)^_?(get|list|search|read|fetch|download|find|(issue|pull_request|merge_request)_read|` +
	`(create|update|add|close|reopen|label|assign)_(an?_)?(issue|note|comment|reaction|label)|add_reply|issue_write|sub_issue_write|(create|add)_.*_comment)(_|$)`)

// Tool reports connector operations forbidden by the orchestration policy.
func (Policy) Tool(server, tool string) string {
	lower := strings.ToLower(server)
	if (!strings.Contains(lower, "github") && !strings.Contains(lower, "gitlab") && !strings.Contains(lower, "bitbucket")) || readableForgeTool.MatchString(tool) {
		return ""
	}
	return "an orchestrator can't change or publish a repo through the " + server + " connector; use gh for issues and comments, and a worker for code"
}
