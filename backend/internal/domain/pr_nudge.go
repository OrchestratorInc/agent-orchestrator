package domain

import (
	"encoding/json"
	"time"
)

// NudgeLog is the per-PR record of the nudges Lifecycle sent an agent about the
// PR, persisted as JSON in the PR row's last_nudge_signature. Seen holds the
// signature each nudge key was last sent for, Attempts how often, and SentAt
// when it last was. Lifecycle writes it; the board reads when a merge
// conflict was raised with the agent.
type NudgeLog struct {
	Seen     map[string]string    `json:"seen,omitempty"`
	Attempts map[string]int       `json:"attempts,omitempty"`
	SentAt   map[string]time.Time `json:"sentAt,omitempty"`
}

// ParseNudgeLog reads a persisted NudgeLog. A missing or corrupt record reads
// as empty: the worst case is one extra nudge.
func ParseNudgeLog(raw string) NudgeLog {
	var log NudgeLog
	if raw != "" {
		_ = json.Unmarshal([]byte(raw), &log)
	}
	return log
}

// MergeConflictNudgeKey is the NudgeLog key of a PR's merge-conflict nudge.
func MergeConflictNudgeKey(prURL string) string { return "merge-conflict:" + prURL }

// MergeConflictNudgeSignature is what the merge-conflict nudge dedups on: the
// conflict on the PR's current head, so a conflict on a head the agent was
// never told about is raised again even if the PR was never read mergeable in
// between. With no known head it is the state alone.
func MergeConflictNudgeSignature(state Mergeability, headSHA string) string {
	if headSHA == "" {
		return string(state)
	}
	return string(state) + ":" + headSHA
}

// MergeConflictNudgedAt is when the agent was told about the conflict on the
// PR's head, or zero when it has not been (or the time was not recorded).
func (l NudgeLog) MergeConflictNudgedAt(prURL, headSHA string) time.Time {
	key := MergeConflictNudgeKey(prURL)
	if l.Seen[key] != MergeConflictNudgeSignature(MergeConflicting, headSHA) {
		return time.Time{}
	}
	return l.SentAt[key]
}
