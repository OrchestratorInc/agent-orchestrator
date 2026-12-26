package domain

// OrchestratorNotifications is which of a V2 orchestrator's messages notify the user; every message reaches the chat either way.
type OrchestratorNotifications struct {
	NeedsYou bool
	Routines bool
}

// DefaultOrchestratorNotifications is what applies before the user chooses, or when their choice cannot be read.
func DefaultOrchestratorNotifications() OrchestratorNotifications {
	return OrchestratorNotifications{NeedsYou: true}
}

// OrchestratorNotificationsUpdate changes the switches it names and leaves the others.
type OrchestratorNotificationsUpdate struct {
	NeedsYou *bool
	Routines *bool
}
