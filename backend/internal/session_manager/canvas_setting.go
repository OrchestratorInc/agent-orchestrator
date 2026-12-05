package sessionmanager

import (
	"context"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/config"
)

// envCanvas on a chat session's `ao mcp` server makes it offer the canvas tools.
const envCanvas = config.EnvCanvas

// SetCanvasEnabled supplies the design canvas setting (Developer mode). While
// it reports true, new chat sessions' tool servers offer the canvas tools;
// sessions already running keep what they started with.
func (m *Manager) SetCanvasEnabled(enabled func(context.Context) bool) {
	m.canvasMu.Lock()
	defer m.canvasMu.Unlock()
	m.canvas = enabled
}

func (m *Manager) canvasEnabled(ctx context.Context) bool {
	m.canvasMu.Lock()
	enabled := m.canvas
	m.canvasMu.Unlock()
	return enabled != nil && enabled(ctx)
}
