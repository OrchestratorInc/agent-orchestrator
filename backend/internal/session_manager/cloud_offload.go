package sessionmanager

import "context"

// SetCloudOffloadEnabled supplies the cloud offload setting, read when an orchestrator's instructions are written.
func (m *Manager) SetCloudOffloadEnabled(enabled func(context.Context) bool) {
	m.cloudOffloadMu.Lock()
	defer m.cloudOffloadMu.Unlock()
	m.cloudOffload = enabled
}

func (m *Manager) cloudOffloadEnabled(ctx context.Context) bool {
	m.cloudOffloadMu.Lock()
	enabled := m.cloudOffload
	m.cloudOffloadMu.Unlock()
	return enabled != nil && enabled(ctx)
}
