package oacfile

import (
	"encoding/json"
	"slices"
	"time"
)

// KindPlan and KindApply are the kinds of plan and apply documents.
const (
	KindPlan  = "Plan"
	KindApply = "Apply"
)

// Action is what a change does to a resource.
type Action string

// Change actions.
const (
	ActionCreate  Action = "create"
	ActionUpdate  Action = "update"
	ActionReplace Action = "replace"
	ActionDelete  Action = "delete"
	ActionAdopt   Action = "adopt"
	ActionRelease Action = "release"
	ActionNoop    Action = "noop"
)

// PlanStatus is a plan's state.
type PlanStatus string

// Plan states.
const (
	PlanReady    PlanStatus = "ready"
	PlanInvalid  PlanStatus = "invalid"
	PlanBlocked  PlanStatus = "blocked"
	PlanApplying PlanStatus = "applying"
	PlanApplied  PlanStatus = "applied"
	PlanStale    PlanStatus = "stale"
	PlanExpired  PlanStatus = "expired"
)

// Actor is who made a plan or started an apply.
type Actor struct {
	// Kind is user or service_key.
	Kind string `json:"kind"`
	ID   string `json:"id"`
	Name string `json:"name"`
	// Via is cli, mcp, app, worker or ci.
	Via string `json:"via,omitempty"`
}

// PlanOptions are the switches a plan was made with.
type PlanOptions struct {
	Prune        bool `json:"prune"`
	AllowDestroy bool `json:"allowDestroy"`
	RefreshOnly  bool `json:"refreshOnly"`
}

// Summary counts a plan's changes by action, drifted resources and errors.
type Summary struct {
	Create  int `json:"create"`
	Update  int `json:"update"`
	Replace int `json:"replace"`
	Delete  int `json:"delete"`
	Adopt   int `json:"adopt"`
	Release int `json:"release"`
	Noop    int `json:"noop"`
	Drift   int `json:"drift"`
	Blocked int `json:"blocked"`
}

// DriftField is one field changed outside the file since the last apply.
type DriftField struct {
	Path      string     `json:"path"`
	Applied   any        `json:"applied"`
	Live      any        `json:"live"`
	ChangedBy string     `json:"changedBy,omitempty"`
	ChangedAt *time.Time `json:"changedAt,omitempty"`
	Via       string     `json:"via,omitempty"`
}

// Drift is a managed resource changed outside the file.
type Drift struct {
	Address Address      `json:"address"`
	Fields  []DriftField `json:"fields"`
}

// Unmanaged is a resource of a type the file declares that no set manages
// and the file does not name.
type Unmanaged struct {
	Address   Address   `json:"address"`
	CreatedBy string    `json:"createdBy,omitempty"`
	CreatedAt time.Time `json:"createdAt"`
	Hint      string    `json:"hint,omitempty"`
}

// FieldDiff is one field a change sets.
type FieldDiff struct {
	Path string `json:"path"`
	// Op is add, remove or replace.
	Op     string `json:"op"`
	Before any    `json:"before,omitempty"`
	After  any    `json:"after,omitempty"`
}

// Field diff operations.
const (
	OpAdd     = "add"
	OpRemove  = "remove"
	OpReplace = "replace"
)

// Change is one step of a plan.
type Change struct {
	ID      string  `json:"id"`
	Address Address `json:"address"`
	Type    Type    `json:"type"`
	Name    string  `json:"name"`
	Action  Action  `json:"action"`
	// Reason is file_changed, drift, missing, removed_from_file or adopt,
	// comma-separated when more than one holds.
	Reason string         `json:"reason,omitempty"`
	Before map[string]any `json:"before,omitempty"`
	After  map[string]any `json:"after,omitempty"`
	// BeforeVersion is the live resource's Version when the plan was made;
	// the apply refuses the step when it moved.
	BeforeVersion     string      `json:"beforeVersion,omitempty"`
	Diff              []FieldDiff `json:"diff"`
	ForcesReplacement []string    `json:"forcesReplacement"`
	Protected         bool        `json:"protected"`
	Requires          []string    `json:"requires"`
	Note              string      `json:"note,omitempty"`
}

// SecretState is whether a project environment variable the file lists has a
// value in AO Cloud (present or missing). Values never appear.
type SecretState struct {
	Address Address `json:"address"`
	State   string  `json:"state"`
	Hint    string  `json:"hint,omitempty"`
}

// Secret states.
const (
	SecretPresent = "present"
	SecretMissing = "missing"
)

// Plan is what AO Cloud would change to make it match a file. A plan is
// applied exactly, once, by id.
type Plan struct {
	APIVersion   string        `json:"apiVersion"`
	Kind         string        `json:"kind"`
	ID           string        `json:"id"`
	OrgID        string        `json:"orgId"`
	Set          string        `json:"set"`
	FileHash     string        `json:"fileHash"`
	BaseRevision int64         `json:"baseRevision"`
	StateDigest  string        `json:"stateDigest"`
	ETag         string        `json:"etag"`
	Status       PlanStatus    `json:"status"`
	CreatedAt    time.Time     `json:"createdAt"`
	ExpiresAt    time.Time     `json:"expiresAt"`
	CreatedBy    Actor         `json:"createdBy"`
	Options      PlanOptions   `json:"options"`
	Summary      Summary       `json:"summary"`
	Drift        []Drift       `json:"drift"`
	Unmanaged    []Unmanaged   `json:"unmanaged"`
	Changes      []Change      `json:"changes"`
	Secrets      []SecretState `json:"secrets"`
	Warnings     Problems      `json:"warnings"`
	Errors       Problems      `json:"errors"`
}

// Changing reports whether a change alters AO Cloud beyond ownership: every
// action but noop, and adopt only when it also changes fields.
func (c Change) Changing() bool {
	switch c.Action {
	case ActionNoop:
		return false
	case ActionAdopt:
		return len(c.Diff) > 0
	}
	return true
}

// HasChanges reports whether applying the plan changes anything beyond
// marking adopted resources as managed. A plan without changes exits 0 in
// the CLI; one with changes exits 6.
func (p *Plan) HasChanges() bool {
	return slices.ContainsFunc(p.Changes, Change.Changing)
}

// Applicable reports whether the plan can be applied now (ignoring staleness,
// which only the server knows).
func (p *Plan) Applicable() bool {
	return p.Status == PlanReady && !p.Options.RefreshOnly && p.Errors.Errors() == 0
}

// Count fills Summary.Create through Summary.Noop from the changes, Drift from
// the drift list and Blocked from the errors.
func (p *Plan) Count() {
	s := Summary{Drift: len(p.Drift), Blocked: p.Errors.Errors()}
	for _, c := range p.Changes {
		switch c.Action {
		case ActionCreate:
			s.Create++
		case ActionUpdate:
			s.Update++
		case ActionReplace:
			s.Replace++
		case ActionDelete:
			s.Delete++
		case ActionAdopt:
			s.Adopt++
		case ActionRelease:
			s.Release++
		case ActionNoop:
			s.Noop++
		}
	}
	p.Summary = s
}

// ApplyStatus is an apply's state.
type ApplyStatus string

// Apply states.
const (
	ApplyRunning   ApplyStatus = "running"
	ApplySucceeded ApplyStatus = "succeeded"
	ApplyFailed    ApplyStatus = "failed"
)

// StepStatus is the state of one change during an apply.
type StepStatus string

// Step states.
const (
	StepPending   StepStatus = "pending"
	StepRunning   StepStatus = "running"
	StepSucceeded StepStatus = "succeeded"
	StepFailed    StepStatus = "failed"
	StepStale     StepStatus = "stale"
	StepSkipped   StepStatus = "skipped"
)

// ApplyStep is one change of an apply.
type ApplyStep struct {
	ChangeID string     `json:"changeId"`
	Address  Address    `json:"address"`
	Action   Action     `json:"action"`
	Status   StepStatus `json:"status"`
	// Progress is a short note on a running step, such as "building (large)".
	Progress   string     `json:"progress,omitempty"`
	ErrorCode  string     `json:"errorCode,omitempty"`
	Message    string     `json:"message,omitempty"`
	StartedAt  *time.Time `json:"startedAt,omitempty"`
	FinishedAt *time.Time `json:"finishedAt,omitempty"`
}

// Apply is the execution of one plan.
type Apply struct {
	ID         string      `json:"id"`
	PlanID     string      `json:"planId"`
	Set        string      `json:"set"`
	Status     ApplyStatus `json:"status"`
	Revision   int64       `json:"revision"`
	Steps      []ApplyStep `json:"steps"`
	CreatedBy  *Actor      `json:"createdBy,omitempty"`
	StartedAt  time.Time   `json:"startedAt"`
	FinishedAt *time.Time  `json:"finishedAt,omitempty"`
}

// Done reports whether the apply has finished.
func (a *Apply) Done() bool { return a.Status != ApplyRunning }

func orEmpty[T any](s []T) []T {
	if s == nil {
		return []T{}
	}
	return s
}

// MarshalJSON writes empty lists as [] rather than null.
func (c Change) MarshalJSON() ([]byte, error) {
	type plainChange Change
	c.Diff, c.ForcesReplacement, c.Requires = orEmpty(c.Diff), orEmpty(c.ForcesReplacement), orEmpty(c.Requires)
	return json.Marshal(plainChange(c))
}

// MarshalJSON writes empty lists as [] rather than null.
func (p Plan) MarshalJSON() ([]byte, error) {
	type plainPlan Plan
	p.Drift, p.Unmanaged, p.Changes, p.Secrets = orEmpty(p.Drift), orEmpty(p.Unmanaged), orEmpty(p.Changes), orEmpty(p.Secrets)
	p.Warnings, p.Errors = orEmpty(p.Warnings), orEmpty(p.Errors)
	return json.Marshal(plainPlan(p))
}

// MarshalJSON writes empty lists as [] rather than null.
func (d Drift) MarshalJSON() ([]byte, error) {
	type plainDrift Drift
	d.Fields = orEmpty(d.Fields)
	return json.Marshal(plainDrift(d))
}

// MarshalJSON writes empty lists as [] rather than null.
func (a Apply) MarshalJSON() ([]byte, error) {
	type plainApply Apply
	a.Steps = orEmpty(a.Steps)
	return json.Marshal(plainApply(a))
}
