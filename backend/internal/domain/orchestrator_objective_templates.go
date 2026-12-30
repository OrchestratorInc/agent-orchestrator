package domain

import (
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/OrchestratorInc/agent-orchestrator/backend/pkg/orchestratorv2"
)

// OrchestratorPRWatchGreeting is what a ready objective with PR watch says word for word in its first message.
const OrchestratorPRWatchGreeting = orchestratorv2.PRWatchGreeting

// OrchestratorObjectiveTemplateNeedsPRWatch reports whether a ready objective starts with the PR watch tool.
func OrchestratorObjectiveTemplateNeedsPRWatch(template string) bool {
	return orchestratorv2.TemplateNeedsPRWatch(template)
}

// OrchestratorObjectiveTemplateRules is the rules a ready objective starts with; ok is false for an unknown template.
func OrchestratorObjectiveTemplateRules(template string) (rules string, ok bool) {
	return orchestratorv2.TemplateRules(template)
}

// MorningBriefRoutineName identifies the default daily briefing.
const MorningBriefRoutineName = orchestratorv2.MorningBriefRoutineName

const dailyProgressName = orchestratorv2.DailyProgressRoutineName

// UpdateObjectiveRoutines reconciles only schedules added by the objective.
// A nil brief leaves the current choice alone unless the objective changed.
func (cfg *ProjectConfig) UpdateObjectiveRoutines(changed bool, brief *bool, now time.Time) {
	if changed {
		hadManaged := slices.ContainsFunc(cfg.Routines, func(r OrchestratorRoutine) bool { return r.ObjectiveManaged })
		cfg.Routines = slices.DeleteFunc(cfg.Routines, func(r OrchestratorRoutine) bool { return r.ObjectiveManaged })
		if cfg.Identity != nil && cfg.Identity.SetUp && (hadManaged || len(cfg.Routines) == 0) {
			cfg.addObjectiveRoutine(cfg.Identity.ObjectiveTemplate, now)
		}
	}
	if brief == nil {
		return
	}
	if !*brief {
		before := len(cfg.Routines)
		cfg.Routines = slices.DeleteFunc(cfg.Routines, func(r OrchestratorRoutine) bool { return r.ObjectiveManaged && r.DeliversDigest })
		if before > 0 && len(cfg.Routines) == 0 && cfg.Identity != nil && cfg.Identity.SetUp && cfg.Identity.ObjectiveTemplate == "" {
			cfg.SeedObjectiveRoutines("", now)
		}
		return
	}
	for _, r := range cfg.Routines {
		if r.DeliversDigest || strings.EqualFold(r.Name, MorningBriefRoutineName) {
			return
		}
	}
	// A custom objective uses either the starter daily check or a daily brief.
	cfg.Routines = slices.DeleteFunc(cfg.Routines, func(r OrchestratorRoutine) bool { return r.ObjectiveManaged && r.Name == dailyProgressName })
	cfg.Routines = append(cfg.Routines, objectiveRoutine(now, MorningBriefRoutineName, orchestratorv2.ObjectiveRoutineSchedule, orchestratorv2.MorningBriefInstruction, true))
}

// SeedObjectiveRoutines applies defaults once at creation, or when the objective changes. Respect supplied schedules.
// Without an objective there is nothing to check on, so it adds nothing.
func (cfg *ProjectConfig) SeedObjectiveRoutines(template string, now time.Time) {
	if len(cfg.Routines) == 0 {
		cfg.addObjectiveRoutine(template, now)
	}
}

func (cfg *ProjectConfig) addObjectiveRoutine(template string, now time.Time) {
	if cfg.Identity == nil || strings.TrimSpace(cfg.Identity.Objective) == "" {
		return
	}
	if brief, ok := orchestratorv2.TemplateBrief(template); ok {
		cfg.Routines = append(cfg.Routines, objectiveRoutine(now, MorningBriefRoutineName, orchestratorv2.ObjectiveRoutineSchedule, brief, true))
		return
	}
	cfg.Routines = append(cfg.Routines, objectiveRoutine(now, dailyProgressName, orchestratorv2.ObjectiveRoutineSchedule, orchestratorv2.DailyProgressInstruction, false))
}

// AcceptObjective makes an objective the user agreed to in chat the orchestrator's own, with the daily check and PR watch
// it was offered with. The check is added next to schedules the project already has.
func (cfg *ProjectConfig) AcceptObjective(objective string, prWatch bool, now time.Time) {
	identity := OrchestratorIdentity{}
	if cfg.Identity != nil {
		identity = *cfg.Identity
	}
	identity.SetObjective(objective)
	identity.PRWatch, identity.FirstFocus = prWatch, ""
	cfg.Identity = &identity
	if !slices.ContainsFunc(cfg.Routines, func(r OrchestratorRoutine) bool { return r.ObjectiveManaged }) {
		cfg.addObjectiveRoutine("", now)
	}
}

func objectiveRoutine(now time.Time, name, schedule, instruction string, digest bool) OrchestratorRoutine {
	return OrchestratorRoutine{
		ID: "rt_" + strings.ReplaceAll(uuid.NewString(), "-", ""), Name: name, Schedule: schedule, Instruction: instruction,
		ObjectiveManaged: true, RunAs: RoutineRunAsOrchestrator, DeliversDigest: digest, CreatedAt: now.UTC(),
	}
}
