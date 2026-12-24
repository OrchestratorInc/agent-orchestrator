package ports

import "context"

// AgentStartupGuard holds any shared native launch preferences until the new process has loaded and pinned its own selection.
type AgentStartupGuard interface {
	BeginStartup(context.Context, LaunchConfig) (release func(), err error)
}

// AgentStartRefuser is implemented by adapters that cannot carry AO's standing instructions in terminal mode.
type AgentStartRefuser interface {
	RefuseTerminalStart() error
}

// AgentStartupTerminal is the current terminal surface of one newly started agent process.
type AgentStartupTerminal interface {
	Output(context.Context) (string, error)
	SendInput(context.Context, string) error
}

// AgentStartupInitializer selects process-local native state before AO exposes a successful launch or delivers its initial task.
type AgentStartupInitializer interface {
	InitializeTerminal(context.Context, LaunchConfig, AgentStartupTerminal) error
}
