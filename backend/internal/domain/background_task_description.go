package domain

import "github.com/OrchestratorInc/agent-orchestrator/backend/pkg/tasktext"

// SanitizeTaskDescription bounds and redacts an untrusted task label (tasktext.SanitizeDescription).
func SanitizeTaskDescription(text string) string { return tasktext.SanitizeDescription(text) }

// SanitizeTaskCommand redacts an untrusted command line (tasktext.SanitizeCommand).
func SanitizeTaskCommand(text string) string { return tasktext.SanitizeCommand(text) }
