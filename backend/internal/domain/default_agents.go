package domain

// Where a role's model or effort comes from.
const (
	DefaultSourceRole     = "role"
	DefaultSourceProject  = "project"
	DefaultSourceSettings = "settings"
	DefaultSourceWorker   = "worker"
	DefaultSourceAgent    = "agent"
)

// DefaultAgent is what the next session of a role runs on. An empty Agent means
// the project names none, so the first session picks one. An empty model or
// effort with the source "agent" is the agent's own default, not known here.
type DefaultAgent struct {
	Agent        string `json:"agent,omitempty"`
	Model        string `json:"model,omitempty"`
	ModelSource  string `json:"modelSource,omitempty" enum:"role,project,settings,worker,agent"`
	Effort       string `json:"effort,omitempty"`
	EffortSource string `json:"effortSource,omitempty" enum:"role,project,settings,worker,agent"`
	// Problem says why this choice cannot run as saved.
	Problem string `json:"problem,omitempty"`
}

// DefaultAgents are a project's three roles with every inherited value filled in.
type DefaultAgents struct {
	Worker       DefaultAgent `json:"worker"`
	Orchestrator DefaultAgent `json:"orchestrator"`
	Reviewer     DefaultAgent `json:"reviewer"`
}
