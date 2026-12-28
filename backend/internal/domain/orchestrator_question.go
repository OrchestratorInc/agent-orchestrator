package domain

import "github.com/aoagents/agent-orchestrator/backend/pkg/orchestratorv2"

func MentionsQuestion(reply string) bool { return orchestratorv2.MentionsQuestion(reply) }

func NotificationLine(reply string) string { return orchestratorv2.NotificationLine(reply) }
