package orchestratorpolicy

import (
	"encoding/json"
	"regexp"
	"slices"
	"strings"
)

// ghVerdict matches the REST endpoints that submit or dismiss a pull request
// review. Editing a review's text (reviews/ID) is not one.
var ghVerdict = regexp.MustCompile(`^/repos/[^/]+/[^/]+/pulls/[^/]+/reviews(/[^/]+/(events|dismissals))?$`)

// glabApproval is GitLab's approval endpoint.
var glabApproval = regexp.MustCompile(`^/projects/[^/]+/merge_requests/[^/]+/approve$`)

// reviewCommand checks gh pr review and glab mr approve while the host refuses
// approvals, and reports whether it blocked one.
func (s *scan) reviewCommand(name, group, action string, args []value) bool {
	switch {
	case s.policy.Approve == "":
		return false
	case name == "glab" && group == "mr" && action == "approve":
		s.block(s.policy.Approve)
		return true
	case name != "gh" || group != "pr" || action != "review":
		return false
	}
	options := grammar{short: "bFR", long: []string{"--body", "--body-file", "--repo"}}
	other, unread := false, false
	for len(args) > 0 {
		given, rest := options.read(args)
		for _, o := range given {
			switch o.name {
			case "-a", "--approve":
				s.block(s.policy.Approve)
				return true
			case "-c", "--comment", "-r", "--request-changes":
				other = true
			}
		}
		if len(rest) == 0 {
			break
		}
		unread = unread || !rest[0].known
		args = rest[1:]
	}
	// gh refuses --approve together with another verdict, so one of those settles it.
	if unread && !other {
		s.block("can't tell whether this approves the pull request; write --comment or --request-changes out" + s.approveNote())
		return true
	}
	return false
}

// reviewCall is the same for gh api and glab api calls that change something.
// events are the event fields the call sends; opaque is set when it also sends
// input, which is what it reads on stdin, or "" when that can't be read.
func (s *scan) reviewCall(name, endpoint string, events []value, opaque bool, input string) bool {
	if s.policy.Approve == "" {
		return false
	}
	if name == "glab" {
		if glabApproval.MatchString(endpoint) {
			s.block(s.policy.Approve)
			return true
		}
		return false
	}
	if !ghVerdict.MatchString(endpoint) {
		return false
	}
	// Dismissing a review can clear the one that holds a pull request back.
	if strings.HasSuffix(endpoint, "/dismissals") {
		s.block(s.policy.Approve)
		return true
	}
	if opaque {
		events = append(slices.Clone(events), writtenEvent(input))
	}
	for _, event := range events {
		switch {
		case event.known && (strings.EqualFold(event.text, "COMMENT") || strings.EqualFold(event.text, "REQUEST_CHANGES")):
		case event.known && strings.EqualFold(event.text, "APPROVE"):
			s.block(s.policy.Approve)
			return true
		default:
			s.block("can't tell whether this review approves the pull request; write the event out with -f event=COMMENT, or in JSON given to --input - in a quoted heredoc" + s.approveNote())
			return true
		}
	}
	return false
}

// writtenEvent is the event in a review's JSON. A review without one is a draft
// nobody sees, but its text may also have been cut short, so that is unread too.
func writtenEvent(input string) value {
	var review map[string]any
	if strings.Contains(input, unreadPart) || json.Unmarshal([]byte(input), &review) != nil {
		return value{}
	}
	event, ok := review["event"].(string)
	return value{event, ok}
}

func (s *scan) approveNote() string { return " (" + s.policy.Approve + ")" }
