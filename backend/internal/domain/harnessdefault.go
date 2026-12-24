package domain

// HarnessDefault is a daemon-owned preference for one harness.
// Permissions is the mode new sessions start in when nothing closer sets one.
// DisabledModels lists the models clients leave out of their pickers; empty
// means every catalog model, and models a catalog adds later are offered.
// DefaultModel and DefaultEffort are what a session on this harness starts
// with when the spawn names no model (or effort) and the project role names
// none either. Rows saved by earlier builds may carry model, effort, and
// enabledModels keys; they are ignored, so a stale value from those builds
// never becomes a default.
type HarnessDefault struct {
	DisabledModels []string       `json:"disabledModels,omitempty" maxItems:"20000"`
	Permissions    PermissionMode `json:"permissions,omitempty" enum:"default,accept-edits,auto,bypass-permissions"`
	DefaultModel   string         `json:"defaultModel,omitempty" maxLength:"256"`
	DefaultEffort  string         `json:"defaultEffort,omitempty" maxLength:"64"`
}

// IsZero reports whether the preference holds nothing worth storing.
func (d HarnessDefault) IsZero() bool {
	return len(d.DisabledModels) == 0 && d.Permissions == "" && d.DefaultModel == "" && d.DefaultEffort == ""
}

// StandaloneDefault is the agent, model, and effort a session without a
// project starts with when its spawn names none. An empty Agent leaves the
// client's own choice (the last agent used) in place.
type StandaloneDefault struct {
	Agent  AgentHarness `json:"agent,omitempty"`
	Model  string       `json:"model,omitempty" maxLength:"256"`
	Effort string       `json:"effort,omitempty" maxLength:"64"`
}
