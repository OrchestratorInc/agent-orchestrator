package cli

import (
	"time"

	"github.com/spf13/cobra"

	"github.com/aoagents/agent-orchestrator/backend/internal/oac"
	"github.com/aoagents/agent-orchestrator/backend/internal/telemetrymeta"
)

// oacEvent collects what one orchestrator file command reports: counts and
// codes only, never the file's names, prompts, paths or contents.
type oacEvent struct {
	command     string
	projects    int
	automations int
	recipes     int
	items       int
	on          string
	errorCode   string
}

func (e *oacEvent) counts(f *oac.File) {
	if f == nil {
		return
	}
	e.projects, e.automations, e.recipes = len(f.Projects), len(f.Automations), len(f.Recipes)
}

// oacCommand wraps a command so every run sends one ao.cli.oac_command event
// (docs/telemetry.md), through the daemon or straight to PostHog under the
// same opt-out rules as the ao cloud events.
func (c *commandContext) oacCommand(name string, run func(*cobra.Command, []string, *oacEvent) error) func(*cobra.Command, []string) error {
	return func(cmd *cobra.Command, args []string) error {
		ev := &oacEvent{command: name}
		started := c.now()
		err := run(cmd, args, ev)
		c.emitCLICloudEvent(cmd.Context(), telemetrymeta.CLIOACCommandEvent, c.oacEventProps(ev, c.now().Sub(started), err))
		if err != nil {
			return cloudReportedError{err}
		}
		return nil
	}
}

func (c *commandContext) oacEventProps(ev *oacEvent, took time.Duration, err error) map[string]any {
	outcome, code := telemetryOutcome(err)
	if ev.errorCode != "" && err != nil {
		code = ev.errorCode
	}
	props := baseTelemetryProps()
	props["command"] = ev.command
	props["outcome"] = outcome
	props["error_code"] = code
	props["projects"] = ev.projects
	props["automations"] = ev.automations
	props["recipes"] = ev.recipes
	props["items"] = ev.items
	if ev.on != "" {
		props["on"] = ev.on
	}
	props["duration_ms"] = took.Milliseconds()
	props["auth_kind"] = c.telemetryAuthKind()
	return props
}
