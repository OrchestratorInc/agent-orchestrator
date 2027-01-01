package domain

import (
	"cmp"
	"slices"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/pkg/orchestratorv2"
)

// ObjectiveSetup is how an orchestrator worked toward an objective it no longer has. Saving that objective again brings it back.
type ObjectiveSetup struct {
	Objective string                `json:"objective"`
	Template  string                `json:"template,omitempty"`
	Rules     string                `json:"rules,omitempty"`
	PRWatch   bool                  `json:"prWatch,omitempty"`
	Routines  []OrchestratorRoutine `json:"routines,omitempty"`
	// WatchesEndedAt is when the PR watches set for it were canceled, zero while they are still on.
	WatchesEndedAt time.Time `json:"watchesEndedAt,omitzero"`
}

// ObjectiveReview is a change of objective the orchestrator has not been told of yet.
type ObjectiveReview struct {
	// From is the objective it last knew, empty when it had none.
	From string `json:"from,omitempty"`
	// At is the latest edit, so several quick ones are told once.
	At time.Time `json:"at"`
}

// PendingObjectiveReview is the change of objective to tell the orchestrator of, if any. A cleared objective leaves nothing to look at.
func (i *OrchestratorIdentity) PendingObjectiveReview() *ObjectiveReview {
	if i == nil || strings.TrimSpace(i.Objective) == "" {
		return nil
	}
	return i.ObjectiveReview
}

// ObjectiveReviewTold records that the orchestrator was told of an objective. An edit made since then stays pending.
func (i *OrchestratorIdentity) ObjectiveReviewTold(objective string) {
	if i.ObjectiveReview == nil {
		return
	}
	if i.Objective == objective {
		i.ObjectiveReview = nil
		return
	}
	i.ObjectiveReview = &ObjectiveReview{From: objective, At: i.ObjectiveReview.At}
}

// OrchestratorIdentityEdit changes the fields of an orchestrator's identity that are set.
type OrchestratorIdentityEdit struct {
	Name, Color, Objective *string
	// ObjectiveTemplate counts only with an objective; an unknown one is ignored.
	ObjectiveTemplate *string
	ObjectiveRules    *string
	PRWatch           *bool
	MorningBrief      *bool
	SetUp             *bool
}

// ObjectiveEffect is what an edit does to the PR watches an orchestrator set for itself.
type ObjectiveEffect struct {
	// EndWatches cancels them, with PR watch turned off or the objective cleared.
	EndWatches bool
	// ReopenCanceledAt brings back the ones canceled at that time, with the objective they were for.
	ReopenCanceledAt time.Time
}

// EditIdentity applies edit to the config's identity and the routines that came with its objective.
func (cfg *ProjectConfig) EditIdentity(edit OrchestratorIdentityEdit, now time.Time) ObjectiveEffect {
	identity := OrchestratorIdentity{}
	if cfg.Identity != nil {
		identity = *cfg.Identity
	}
	cfg.Identity = &identity
	hadWatch, wasSetUp := identity.PRWatch, identity.SetUp
	setupFor := cmp.Or(identity.ObjectiveRulesFor, identity.Objective)
	if edit.Name != nil {
		identity.Name = strings.TrimSpace(*edit.Name)
	}
	if edit.Color != nil {
		identity.Color = strings.TrimSpace(*edit.Color)
	}
	if edit.SetUp != nil {
		identity.SetUp = *edit.SetUp
	}
	var effect ObjectiveEffect
	if edit.Objective != nil {
		template := ""
		if edit.ObjectiveTemplate != nil {
			template = strings.TrimSpace(*edit.ObjectiveTemplate)
		}
		effect.ReopenCanceledAt = cfg.changeObjective(strings.TrimSpace(*edit.Objective), template, now)
	}
	if edit.ObjectiveRules != nil {
		identity.saveObjectiveRules(strings.TrimSpace(*edit.ObjectiveRules), edit.Objective != nil)
	}
	if edit.PRWatch != nil {
		identity.PRWatch = *edit.PRWatch
	}
	if !wasSetUp && identity.SetUp {
		// A new orchestrator is created already set up, so this one came from a project.
		identity.FirstFocus = FirstFocusAsk
		cfg.SeedObjectiveRoutines(identity.ObjectiveTemplate, now)
	}
	if identity.Objective != "" {
		identity.FirstFocus = ""
	}
	cfg.setMorningBrief(edit.MorningBrief, now)
	effect.EndWatches = hadWatch && !identity.PRWatch
	if left := identity.PreviousSetup; effect.EndWatches && left != nil && left.Objective == setupFor {
		kept := *left
		kept.WatchesEndedAt = now.UTC()
		identity.PreviousSetup = &kept
	}
	return effect
}

// changeObjective makes objective the orchestrator's. Its setup for the earlier one stays in force, marked as such, until
// it saves rules for this one: only a ready objective, or one it was set up for before, brings its own. Clearing the
// objective removes the setup that came with it. It returns when the watches of the setup it brought back were canceled.
func (cfg *ProjectConfig) changeObjective(objective, template string, now time.Time) time.Time {
	i := cfg.Identity
	rules, ready := OrchestratorObjectiveTemplateRules(template)
	ready = ready && objective != ""
	before := i.Objective
	if objective == before && (!ready || template == i.ObjectiveTemplate) {
		return time.Time{}
	}
	earlier := i.PreviousSetup
	if before != "" && i.ObjectiveRulesFor == "" && (i.ObjectiveRules != "" || earlier == nil || earlier.Rules == "") {
		i.PreviousSetup = &ObjectiveSetup{
			Objective: before, Template: i.ObjectiveTemplate, Rules: i.ObjectiveRules, PRWatch: i.PRWatch,
			Routines: cfg.objectiveRoutines(),
		}
	}
	i.Objective = objective
	if objective != before {
		i.noteObjectiveChange(before, now)
	}
	switch {
	case objective == "":
		i.ObjectiveTemplate, i.ObjectiveRules, i.ObjectiveRulesFor, i.PRWatch = "", "", "", false
		cfg.setObjectiveRoutines(nil)
	case earlier != nil && earlier.Objective == objective && (!ready || template == earlier.Template):
		if i.PreviousSetup == earlier {
			i.PreviousSetup = nil
		}
		i.ObjectiveTemplate, i.ObjectiveRules, i.ObjectiveRulesFor, i.PRWatch = earlier.Template, earlier.Rules, "", earlier.PRWatch
		cfg.setObjectiveRoutines(earlier.Routines)
		return earlier.WatchesEndedAt
	case ready:
		i.ObjectiveTemplate, i.ObjectiveRules, i.ObjectiveRulesFor = template, rules, ""
		i.PRWatch = OrchestratorObjectiveTemplateNeedsPRWatch(template)
		cfg.useObjectiveRoutine(before == "", now)
	default:
		if i.ObjectiveRules != "" && i.ObjectiveRulesFor == "" {
			i.ObjectiveRulesFor = before
		}
		i.ObjectiveTemplate = ""
		cfg.useObjectiveRoutine(before == "", now)
	}
	return time.Time{}
}

func (i *OrchestratorIdentity) noteObjectiveChange(before string, now time.Time) {
	from := before
	if i.ObjectiveReview != nil {
		from = i.ObjectiveReview.From
	}
	if from == i.Objective {
		i.ObjectiveReview = nil
		return
	}
	i.ObjectiveReview = &ObjectiveReview{From: from, At: now.UTC()}
}

// saveObjectiveRules replaces the rules. Ones the orchestrator wrote before it heard of the latest change are for the
// objective it knew, unless they came together with the objective.
func (i *OrchestratorIdentity) saveObjectiveRules(rules string, withObjective bool) {
	i.ObjectiveRules, i.ObjectiveRulesFor = rules, ""
	if rules == "" || withObjective || i.ObjectiveReview == nil {
		return
	}
	i.ObjectiveRulesFor = i.ObjectiveReview.From
	if previous := i.PreviousSetup; previous != nil && previous.Objective == i.ObjectiveRulesFor {
		kept := *previous
		kept.Rules = rules
		i.PreviousSetup = &kept
	}
}

func (cfg *ProjectConfig) objectiveRoutines() []OrchestratorRoutine {
	return slices.DeleteFunc(slices.Clone(cfg.Routines), func(r OrchestratorRoutine) bool { return !r.ObjectiveManaged })
}

// setObjectiveRoutines replaces the objective's routines. One paused or resumed meanwhile stays so.
func (cfg *ProjectConfig) setObjectiveRoutines(routines []OrchestratorRoutine) {
	now := map[string]OrchestratorRoutine{}
	for _, r := range cfg.objectiveRoutines() {
		now[r.ID] = r
	}
	routines = slices.Clone(routines)
	for i, r := range routines {
		if current, ok := now[r.ID]; ok {
			routines[i].Paused, routines[i].ResumedAt = current.Paused, current.ResumedAt
		}
	}
	cfg.Routines = append(slices.DeleteFunc(slices.Clone(cfg.Routines), func(r OrchestratorRoutine) bool { return r.ObjectiveManaged }), routines...)
}

// useObjectiveRoutine has the daily check do what the objective asks, when the user left it, its time and its pause in
// place. A first objective gets one unless the user has schedules of their own.
func (cfg *ProjectConfig) useObjectiveRoutine(first bool, now time.Time) {
	template := cfg.Identity.ObjectiveTemplate
	if first && cfg.Identity.SetUp {
		cfg.SeedObjectiveRoutines(template, now)
	}
	cfg.Routines = slices.Clone(cfg.Routines)
	if _, ready := orchestratorv2.TemplateBrief(template); ready {
		for i := range cfg.Routines {
			if cfg.Routines[i].ObjectiveManaged {
				cfg.Routines[i].Name, cfg.Routines[i].DeliversDigest = MorningBriefRoutineName, true
			}
		}
	}
	cfg.UseCurrentObjectiveText()
}

// UseCurrentObjectiveText gives the objective's routines, and the parts of its rules Orchestrator wrote, this version's
// text: a stored config keeps the one of the version that made it.
func (cfg *ProjectConfig) UseCurrentObjectiveText() {
	if cfg.Identity != nil {
		cfg.Identity.ObjectiveRules = orchestratorv2.CurrentRules(cfg.Identity.ObjectiveRules)
	}
	for i := range cfg.Routines {
		r := &cfg.Routines[i]
		if !r.ObjectiveManaged {
			continue
		}
		r.OnlyIfChanged = nil
		if !r.DeliversDigest {
			r.Instruction = orchestratorv2.DailyProgressInstruction
			continue
		}
		r.Instruction = orchestratorv2.MorningBriefInstruction
		if cfg.Identity != nil {
			if brief, ok := orchestratorv2.TemplateBrief(cfg.Identity.ObjectiveTemplate); ok {
				r.Instruction = brief
			}
		}
	}
}
