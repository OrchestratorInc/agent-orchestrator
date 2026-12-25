// Package permissions names what an Orchestrator V2 orchestrator may ask to do
// and the intended answer for each. Nothing enforces these answers yet.
package permissions

import "slices"

// Action is one thing an orchestrator does, however it does it.
type Action string

// The actions an orchestrator can take.
const (
	WorkRead         Action = "work.read"
	DraftWrite       Action = "draft.write"
	WorkerStart      Action = "worker.start"
	WorkerMessage    Action = "worker.message"
	WorkerStop       Action = "worker.stop"
	HelperStart      Action = "helper.start"
	ReminderSet      Action = "reminder.set"
	IssueCreate      Action = "issue.create"
	IssueComment     Action = "issue.comment"
	PRComment        Action = "pr.comment"
	PRReview         Action = "pr.review"
	PRMerge          Action = "pr.merge"
	ReleasePublish   Action = "release.publish"
	PackagePublish   Action = "package.publish"
	WorkflowRun      Action = "workflow.run"
	ProjectRemove    Action = "project.remove"
	RepoDelete       Action = "repo.delete"
	SecretChange     Action = "secret.change"
	AccessGrant      Action = "access.grant"
	CodeEdit         Action = "code.edit"
	CodeCommit       Action = "code.commit"
	CodePush         Action = "code.push"
	PRCreate         Action = "pr.create"
	PermissionChange Action = "permission.change"
)

// Answer is what happens when an orchestrator asks to take an action.
type Answer string

const (
	// Allow runs the action.
	Allow Answer = "allow"
	// Ask needs the user's request or approval, which may be saved.
	Ask Answer = "ask"
	// AskEachTime needs an approval for this one action and target.
	AskEachTime Answer = "ask_each_time"
	// Deny refuses the action, whoever approves it.
	Deny Answer = "deny"
)

// Rule is the default answer for an action.
type Rule struct {
	Action Action
	Answer Answer
}

var rules = []Rule{
	{WorkRead, Allow},
	{DraftWrite, Allow},
	{WorkerStart, Allow},
	{WorkerMessage, Allow},
	{WorkerStop, Allow},
	{HelperStart, Allow},
	{ReminderSet, Allow},
	{IssueCreate, Ask},
	{IssueComment, Ask},
	{PRComment, Ask},
	{PRReview, Ask},
	{PRMerge, AskEachTime},
	{ReleasePublish, AskEachTime},
	{PackagePublish, AskEachTime},
	{WorkflowRun, AskEachTime},
	{ProjectRemove, AskEachTime},
	{RepoDelete, AskEachTime},
	{SecretChange, AskEachTime},
	{AccessGrant, AskEachTime},
	{CodeEdit, Deny},
	{CodeCommit, Deny},
	{CodePush, Deny},
	{PRCreate, Deny},
	{PermissionChange, Deny},
}

// Rules returns every action's default answer.
func Rules() []Rule {
	return slices.Clone(rules)
}

// Default returns action's default answer. An action without a rule asks each time.
func Default(action Action) Answer {
	for _, rule := range rules {
		if rule.Action == action {
			return rule.Answer
		}
	}
	return AskEachTime
}
