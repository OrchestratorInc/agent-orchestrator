package oacfile

import (
	"bytes"
	"encoding/json"
	"errors"
)

// DecodeSpec reads a file-shaped spec (Resource.Spec or a live spec) into one
// of the typed specs below. Absent fields stay nil.
func DecodeSpec(spec map[string]any, out any) error {
	data, err := json.Marshal(spec)
	if err != nil {
		return err
	}
	return json.Unmarshal(data, out)
}

// EncodeSpec writes a typed spec as a canonical file-shaped spec.
func EncodeSpec(t Type, spec any) (map[string]any, error) {
	data, err := json.Marshal(spec)
	if err != nil {
		return nil, err
	}
	var out map[string]any
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.UseNumber()
	if err := dec.Decode(&out); err != nil {
		return nil, err
	}
	return Canonical(t, out), nil
}

// AgentSpec is a project's orchestrator agent block.
type AgentSpec struct {
	Harness *string `json:"harness,omitempty"`
	Model   *string `json:"model,omitempty"`
	Effort  *string `json:"effort,omitempty"`
	Mode    *string `json:"mode,omitempty"`
}

// ScriptStep is a project Setup or Cleanup step: a command, or a command with
// the repository it runs in and a timeout.
type ScriptStep struct {
	Command    string `json:"command"`
	Repository string `json:"repository,omitempty"`
	Timeout    string `json:"timeout,omitempty"`
}

// MarshalJSON writes a step with only a command as a string.
func (s ScriptStep) MarshalJSON() ([]byte, error) {
	if s.Repository == "" && s.Timeout == "" {
		return json.Marshal(s.Command)
	}
	type plainStep ScriptStep
	return json.Marshal(plainStep(s))
}

// UnmarshalJSON reads a string or an object.
func (s *ScriptStep) UnmarshalJSON(data []byte) error {
	if len(data) > 0 && data[0] == '"' {
		*s = ScriptStep{}
		return json.Unmarshal(data, &s.Command)
	}
	type plainStep ScriptStep
	return json.Unmarshal(data, (*plainStep)(s))
}

// ProjectSpec is projects.<name>.
type ProjectSpec struct {
	Repo         string             `json:"repo,omitempty"`
	DisplayName  *string            `json:"display_name,omitempty"`
	Branch       *string            `json:"branch,omitempty"`
	Harness      *string            `json:"harness,omitempty"`
	Model        *string            `json:"model,omitempty"`
	Effort       *string            `json:"effort,omitempty"`
	Mode         *string            `json:"mode,omitempty"`
	Orchestrator *AgentSpec         `json:"orchestrator,omitempty"`
	Setup        *[]ScriptStep      `json:"setup,omitempty"`
	Cleanup      *[]ScriptStep      `json:"cleanup,omitempty"`
	Repos        *[]string          `json:"repos,omitempty"`
	Env          *[]string          `json:"env,omitempty"`
	Refresh      *[]ScriptStep      `json:"refresh,omitempty"`
	Services     *map[string]string `json:"services,omitempty"`
	Commands     *map[string]string `json:"commands,omitempty"`
	Snapshot     *SnapshotSpec      `json:"snapshot,omitempty"`
}

// SnapshotSpec is projects.<name>.snapshot: whether the project's sessions
// boot from a snapshot taken after its setup ran, and how often it is rebuilt.
type SnapshotSpec struct {
	Enabled      *bool  `json:"enabled,omitempty"`
	RefreshEvery string `json:"refresh_every,omitempty"`
}

// ImageStep is an image setup step: a command, or a command with a timeout
// and the user it runs as.
type ImageStep struct {
	Run     string `json:"run"`
	Timeout string `json:"timeout,omitempty"`
	User    string `json:"user,omitempty"`
}

// MarshalJSON writes a step with only a command as a string.
func (s ImageStep) MarshalJSON() ([]byte, error) {
	if s.Timeout == "" && s.User == "" {
		return json.Marshal(s.Run)
	}
	type plainStep ImageStep
	return json.Marshal(plainStep(s))
}

// UnmarshalJSON reads a string or an object.
func (s *ImageStep) UnmarshalJSON(data []byte) error {
	if len(data) > 0 && data[0] == '"' {
		*s = ImageStep{}
		return json.Unmarshal(data, &s.Run)
	}
	type plainStep ImageStep
	return json.Unmarshal(data, (*plainStep)(s))
}

// ImageSpec is images.<name>.
type ImageSpec struct {
	From    *string      `json:"from,omitempty"`
	Setup   *[]ImageStep `json:"setup,omitempty"`
	Desktop *bool        `json:"desktop,omitempty"`
}

// Shared is a shared computer's members: every member (Org) or a list.
type Shared struct {
	Org     bool
	Members []string
}

// MarshalJSON writes "org" or the list.
func (s Shared) MarshalJSON() ([]byte, error) {
	if s.Org {
		return json.Marshal("org")
	}
	return json.Marshal(s.Members)
}

// UnmarshalJSON reads "org" or a list of emails.
func (s *Shared) UnmarshalJSON(data []byte) error {
	*s = Shared{}
	if len(data) > 0 && data[0] == '"' {
		var v string
		if err := json.Unmarshal(data, &v); err != nil {
			return err
		}
		if v != "org" {
			return errors.New(`shared must be "org" or a list of emails`)
		}
		s.Org = true
		return nil
	}
	return json.Unmarshal(data, &s.Members)
}

// SleepSpec is a computer's sleep timers.
type SleepSpec struct {
	After     *string `json:"after,omitempty"`
	DeepAfter *string `json:"deep_after,omitempty"`
}

// ComputerSpec is computers.<name>.
type ComputerSpec struct {
	Image       string     `json:"image,omitempty"`
	Owner       *string    `json:"owner,omitempty"`
	Shared      *Shared    `json:"shared,omitempty"`
	Size        *string    `json:"size,omitempty"`
	Desktop     *bool      `json:"desktop,omitempty"`
	MaxSessions *int       `json:"max_sessions,omitempty"`
	Sleep       *SleepSpec `json:"sleep,omitempty"`
	Project     *string    `json:"project,omitempty"`
	Compute     *string    `json:"compute,omitempty"`
}

// OrchestratorSpec is orchestrators.<name>.
type OrchestratorSpec struct {
	Owner       *string   `json:"owner,omitempty"`
	Project     *string   `json:"project,omitempty"`
	DisplayName *string   `json:"display_name,omitempty"`
	Color       *string   `json:"color,omitempty"`
	Objective   *string   `json:"objective,omitempty"`
	Repos       *[]string `json:"repos,omitempty"`
}

// Schedule is an automation's schedule: Cron, or RRule when it does not fit
// cron.
type Schedule struct {
	Cron  string
	RRule string
}

// RRuleText is the schedule as an RRULE without DTSTART.
func (s Schedule) RRuleText() (string, error) {
	if s.RRule != "" {
		return ScheduleToRRule(s.RRule)
	}
	return ScheduleToRRule(s.Cron)
}

// MarshalJSON writes the cron string or { "rrule": ... }.
func (s Schedule) MarshalJSON() ([]byte, error) {
	if s.RRule != "" {
		return json.Marshal(map[string]string{"rrule": s.RRule})
	}
	return json.Marshal(s.Cron)
}

// UnmarshalJSON reads a cron string or { "rrule": ... }.
func (s *Schedule) UnmarshalJSON(data []byte) error {
	*s = Schedule{}
	if len(data) > 0 && data[0] == '"' {
		return json.Unmarshal(data, &s.Cron)
	}
	var v struct {
		RRule string `json:"rrule"`
	}
	if err := json.Unmarshal(data, &v); err != nil {
		return err
	}
	s.RRule = v.RRule
	return nil
}

// AutomationSpec is automations.<name>.
type AutomationSpec struct {
	Project                 string    `json:"project,omitempty"`
	Schedule                *Schedule `json:"schedule,omitempty"`
	Timezone                *string   `json:"timezone,omitempty"`
	Prompt                  *string   `json:"prompt,omitempty"`
	Harness                 *string   `json:"harness,omitempty"`
	Model                   *string   `json:"model,omitempty"`
	Effort                  *string   `json:"effort,omitempty"`
	Mode                    *string   `json:"mode,omitempty"`
	Enabled                 *bool     `json:"enabled,omitempty"`
	MaxRuntime              *string   `json:"max_runtime,omitempty"`
	DeleteSessionOnComplete *bool     `json:"delete_session_on_complete,omitempty"`
}
