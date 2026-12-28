package telemetrymeta

// The events for each step of moving a session to another agent.
const (
	AgentSwitchStartedEvent   = "ao.sessions.agent_switch_started"
	AgentSwitchSucceededEvent = "ao.sessions.agent_switched"
	AgentSwitchFailedEvent    = "ao.sessions.agent_switch_failed"
	AgentSwitchQueuedEvent    = "ao.sessions.agent_switch_queued"
)

// AgentSwitchEvents lists every agent switch event.
var AgentSwitchEvents = []string{AgentSwitchStartedEvent, AgentSwitchSucceededEvent, AgentSwitchFailedEvent, AgentSwitchQueuedEvent}

// AgentSwitchKeys are the properties every agent switch event may carry.
var AgentSwitchKeys = []string{
	"from_harness", "to_harness", "trigger", "initiated_by", "mode", "with_message",
	"error_code", "duration_ms", "kind", "project_telemetry_id", "session_telemetry_id",
}
