package domain

// OrchestratorMode is which interface the app shows over the same projects:
// V1 (projects) or V2 (bots). V2 also changes the orchestrator prompt and report routing.
type OrchestratorMode string

const (
	// OrchestratorModeV1 is the projects interface.
	OrchestratorModeV1 OrchestratorMode = "v1"
	// OrchestratorModeV2 is the bots interface.
	OrchestratorModeV2 OrchestratorMode = "v2"
)

// Valid reports a known mode.
func (m OrchestratorMode) Valid() bool {
	return m == OrchestratorModeV1 || m == OrchestratorModeV2
}

// WithDefault returns V1 for an unknown or empty mode.
func (m OrchestratorMode) WithDefault() OrchestratorMode {
	if m.Valid() {
		return m
	}
	return OrchestratorModeV1
}
