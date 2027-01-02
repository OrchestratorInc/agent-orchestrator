package orchestratorv2

import "strings"

// starterInstructions are what this and earlier versions gave an objective's own routines.
var starterInstructions = func() map[string]bool {
	texts := map[string]bool{
		MorningBriefInstruction: true, DailyProgressInstruction: true,
		"Follow your objective rules for the morning check. Review open follow-ups and start allowed work. Give a brief of up to five lines with links, decisions needed first, then what finished or started. Stay quiet if nothing changed and nothing needs attention.": true,
		"Review progress toward your objective and open follow-ups. Summarize changes, blockers and the next step. Stay quiet if nothing changed or there is no objective.":                                                                                                true,
	}
	for _, brief := range templateBriefs {
		texts[brief] = true
		old := strings.Replace(brief, DailyAnswer, "Stay quiet if there is nothing new to tell.", 1)
		texts[old] = true
	}
	reviewer, _, _ := strings.Cut(templateBriefs["pr-reviewer"], "Add any PR")
	const quiet = "Stay quiet if nothing waits on them and nothing changed."
	texts[reviewer+"Add any PR you follow whose comments were answered. "+quiet] = true
	texts[reviewer+"Add any PR you follow whose comments were answered, and any where their review was requested again without changes since they reviewed it. "+quiet] = true
	return texts
}()

// IsStarterInstruction reports an objective routine's instruction that Orchestrator wrote, not one someone changed.
func IsStarterInstruction(instruction string) bool {
	return starterInstructions[strings.TrimSpace(instruction)]
}
