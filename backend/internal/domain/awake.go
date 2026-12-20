package domain

import "time"

// AwakeDocument contains durable intent and end facts, never observed native state.
type AwakeDocument struct {
	Version    int            `json:"version"`
	Settings   AwakeSettings  `json:"settings"`
	Sessions   []AwakeSession `json:"sessions"`
	Paused     bool           `json:"paused"`
	StopReason string         `json:"stopReason"`
}

// AwakeSettings configures desktop wake defaults.
type AwakeSettings struct {
	StopBatteryPercent int `json:"stopBatteryPercent"`
}

// AwakeSession records a scoped wake request and its lifetime.
type AwakeSession struct {
	ID        string     `json:"id"`
	Scope     string     `json:"scope" enum:"ao,session"`
	Label     string     `json:"label"`
	Mode      string     `json:"mode" enum:"indefinite,duration,until,app,download"`
	CreatedAt time.Time  `json:"createdAt"`
	EndedAt   *time.Time `json:"endedAt,omitempty"`
	EndReason string     `json:"endReason"`
	LidClosed bool       `json:"lidClosed"`
}

// AwakeCapability reports host operation availability.
type AwakeCapability struct {
	ID        string `json:"id"`
	Available bool   `json:"available"`
	Reason    string `json:"reason"`
}

// AwakeObservation contains transient host readings for wake policy.
type AwakeObservation struct {
	ObservedAt     time.Time `json:"observedAt"`
	BatteryPercent *int      `json:"batteryPercent,omitempty"`
	OnBattery      *bool     `json:"onBattery,omitempty"`
	Thermal        string    `json:"thermal"`
}

// AwakeState combines durable requests with current host status.
type AwakeState struct {
	Settings     AwakeSettings     `json:"settings"`
	Sessions     []AwakeSession    `json:"sessions"`
	Capabilities []AwakeCapability `json:"capabilities"`
	Observation  AwakeObservation  `json:"observation"`
	Active       bool              `json:"active"`
	LidActive    bool              `json:"lidActive"`
	Reason       string            `json:"reason"`
	Paused       bool              `json:"paused"`
	StartedAt    *time.Time        `json:"startedAt,omitempty"`
}

// StartAwakeRequest describes a new scoped wake request.
type StartAwakeRequest struct {
	Scope           string `json:"scope" enum:"ao"`
	SessionID       string `json:"sessionId,omitempty"`
	Mode            string `json:"mode" enum:"indefinite"`
	DurationSeconds int    `json:"durationSeconds,omitempty"`
	BoundID         string `json:"boundId,omitempty"`
	LidClosed       bool   `json:"lidClosed"`
}
