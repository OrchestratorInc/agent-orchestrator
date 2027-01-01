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
	// RoutinesEnded means clearing the objective removed Routines; otherwise one that is gone was removed by someone.
	RoutinesEnded bool `json:"routinesEnded,omitempty"`
}

// ObjectiveReview is a change of objective the orchestrator has not been told of yet.
type ObjectiveReview struct {
	// From is the objective it last knew, empty when it had none.
	From string `json:"from,omitempty"`
	// At is the latest edit, so several quick ones are told once.
	At time.Time `json:"at"`
	// Told means the note was sent. It is kept until its turn is over, in case that fails.
	Told bool `json:"told,omitempty"`
	// SentFrom and SentAt are the told change this one replaced before the turn of its note was over.
	SentFrom string    `json:"sentFrom,omitempty"`
	SentAt   time.Time `json:"sentAt,omitzero"`
}

// PendingObjectiveReview is the change of objective to tell the orchestrator of, if any. A cleared objective leaves nothing to look at.
func (i *OrchestratorIdentity) PendingObjectiveReview() *ObjectiveReview {
	if i == nil || strings.TrimSpace(i.Objective) == "" {
		return nil
	}
	return i.untoldReview()
}

func (i *OrchestratorIdentity) untoldReview() *ObjectiveReview {
	if i.ObjectiveReview == nil || i.ObjectiveReview.Told {
		return nil
	}
	return i.ObjectiveReview
}

// ObjectiveReviewTold records that the orchestrator was told of an objective, in the note about the change made at a time.
// An edit made since then, also one back to what it knew before, is still to be told.
func (i *OrchestratorIdentity) ObjectiveReviewTold(objective string, at, now time.Time) {
	untold := i.untoldReview()
	if i.Objective == objective {
		if untold != nil {
			i.ObjectiveReview = &ObjectiveReview{From: untold.From, At: at, Told: true}
		}
		return
	}
	changed := now.UTC()
	if untold != nil {
		changed = untold.At
	}
	i.ObjectiveReview = &ObjectiveReview{From: objective, At: changed}
	if untold != nil {
		i.ObjectiveReview.SentFrom, i.ObjectiveReview.SentAt = untold.From, at
	}
}

// ObjectiveReviewSettled records how the turn of the note about the change made at a time ended. After a failed one the
// orchestrator still has to be told.
func (i *OrchestratorIdentity) ObjectiveReviewSettled(at time.Time, failed bool) {
	review := i.ObjectiveReview
	if review == nil || !review.Told || !review.At.Equal(at) {
		return
	}
	i.ObjectiveReview = nil
	if failed {
		i.ObjectiveReview = &ObjectiveReview{From: review.From, At: review.At}
	}
}

// OrchestratorIdentityEdit changes the fields of an orchestrator's identity that are set.
type OrchestratorIdentityEdit struct {
	RoutineTimezone        string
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
	before := *cfg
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
	cfg.SetRoutineTimezones(before, edit.RoutineTimezone)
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
	} else if before != "" && earlier != nil && earlier.Objective == i.ObjectiveRulesFor {
		kept := *earlier
		kept.Routines = cfg.objectiveRoutines()
		i.PreviousSetup, earlier = &kept, &kept
	}
	i.Objective = objective
	if objective != before {
		i.noteObjectiveChange(before, now)
	}
	switch {
	case objective == "":
		i.ObjectiveTemplate, i.ObjectiveRules, i.ObjectiveRulesFor, i.PRWatch = "", "", "", false
		cfg.setObjectiveRoutines(nil)
		if i.PreviousSetup != nil && before != "" {
			kept := *i.PreviousSetup
			kept.RoutinesEnded = true
			i.PreviousSetup = &kept
		}
	case earlier != nil && earlier.Objective == objective && (!ready || template == earlier.Template):
		if i.PreviousSetup == earlier {
			i.PreviousSetup = nil
		}
		i.ObjectiveTemplate, i.ObjectiveRules, i.ObjectiveRulesFor, i.PRWatch = earlier.Template, earlier.Rules, "", earlier.PRWatch
		cfg.restoreObjectiveRoutines(*earlier)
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
	review := &ObjectiveReview{From: before, At: now.UTC()}
	if last := i.ObjectiveReview; last != nil && last.Told {
		review.SentFrom, review.SentAt = last.From, last.At
	} else if last != nil {
		review.From, review.SentFrom, review.SentAt = last.From, last.SentFrom, last.SentAt
	}
	if review.From == i.Objective {
		// Nothing new to tell, but the note it was told in may still fail.
		told := ObjectiveReview{From: review.SentFrom, At: review.SentAt, Told: true}
		review = nil
		if !told.At.IsZero() {
			review = &told
		}
	}
	i.ObjectiveReview = review
}

// saveObjectiveRules replaces the rules. Ones the orchestrator wrote before it heard of the latest change are for the
// objective it knew, unless they came together with the objective.
func (i *OrchestratorIdentity) saveObjectiveRules(rules string, withObjective bool) {
	i.ObjectiveRules, i.ObjectiveRulesFor = rules, ""
	if rules == "" || withObjective || i.ObjectiveReview == nil {
		return
	}
	if i.ObjectiveReview.Told {
		i.ObjectiveReview = nil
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

// restoreObjectiveRoutines brings an earlier setup's routines back. Ones still here keep the time and pause they have
// now, and ones removed meanwhile stay removed.
func (cfg *ProjectConfig) restoreObjectiveRoutines(setup ObjectiveSetup) {
	routines := slices.Clone(setup.Routines)
	if !setup.RoutinesEnded {
		current := cfg.objectiveRoutines()
		routines = routines[:min(len(routines), len(current))]
		for i, r := range routines {
			routines[i] = current[i]
			routines[i].Name, routines[i].DeliversDigest = r.Name, r.DeliversDigest
		}
	}
	cfg.setObjectiveRoutines(routines)
	cfg.UseCurrentObjectiveText()
}

// setObjectiveRoutines replaces the objective's routines.
func (cfg *ProjectConfig) setObjectiveRoutines(routines []OrchestratorRoutine) {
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

// setupTemplate is the ready objective the setup in force came from, which may be for an earlier objective.
func (i *OrchestratorIdentity) setupTemplate() string {
	if previous := i.PreviousSetup; i.ObjectiveRulesFor != "" && previous != nil && previous.Objective == i.ObjectiveRulesFor {
		return previous.Template
	}
	return i.ObjectiveTemplate
}

// UseCurrentObjectiveText gives the objective's routines, and the parts of its rules Orchestrator wrote, this version's
// text: a stored config keeps the one of the version that made it. An instruction someone wrote stays.
func (cfg *ProjectConfig) UseCurrentObjectiveText() {
	if cfg.Identity != nil {
		cfg.Identity.ObjectiveRules = orchestratorv2.CurrentRules(cfg.Identity.ObjectiveRules)
	}
	for i := range cfg.Routines {
		r := &cfg.Routines[i]
		if !r.ObjectiveManaged || !orchestratorv2.IsStarterInstruction(r.Instruction) {
			continue
		}
		r.OnlyIfChanged = nil
		if !r.DeliversDigest {
			r.Instruction = orchestratorv2.DailyProgressInstruction
			continue
		}
		r.Instruction = orchestratorv2.MorningBriefInstruction
		if cfg.Identity != nil {
			if brief, ok := orchestratorv2.TemplateBrief(cfg.Identity.setupTemplate()); ok {
				r.Instruction = brief
			}
		}
	}
}
