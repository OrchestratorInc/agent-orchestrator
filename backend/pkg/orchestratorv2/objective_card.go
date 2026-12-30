package orchestratorv2

import (
	"strings"

	"github.com/OrchestratorInc/agent-orchestrator/backend/pkg/askuser"
)

const (
	acceptObjectiveLabel  = "Yes, make it your objective"
	declineObjectiveLabel = "No, just focus on today"
	ownObjectiveLabel     = "Give your own objective"

	objectiveQuestionStart = "Should I make this my ongoing objective: \""
	objectiveQuestionEnd   = "\"?"
)

// ObjectiveQuestion is the card that asks the user whether a suggested objective becomes the orchestrator's.
func ObjectiveQuestion(objective string, prWatch bool) askuser.Question {
	promise := "I'll check on it every morning."
	if prWatch {
		promise = "I'll check on it every morning and watch the pull requests that matter for it."
	}
	return askuser.Question{
		Header:         "Objective",
		Question:       objectiveQuestionStart + objective + objectiveQuestionEnd,
		Options:        []askuser.Option{{Label: acceptObjectiveLabel, Description: promise}, {Label: declineObjectiveLabel}},
		OwnAnswerLabel: ownObjectiveLabel,
	}
}

// QuestionObjective reads the objective back from an ObjectiveQuestion's text.
func QuestionObjective(question string) (string, bool) {
	rest, ok := strings.CutPrefix(question, objectiveQuestionStart)
	if !ok {
		return "", false
	}
	return strings.CutSuffix(rest, objectiveQuestionEnd)
}

// AgreedObjective reads the answer given to an ObjectiveQuestion: the suggested objective on a yes, the user's own when
// they wrote one, and none on a no. Own reports that they wrote it.
func AgreedObjective(answers []string, suggested string) (objective string, own bool) {
	if len(answers) == 0 {
		return "", false
	}
	switch answer := strings.TrimSpace(answers[len(answers)-1]); answer {
	case acceptObjectiveLabel:
		return suggested, false
	case declineObjectiveLabel:
		return "", false
	default:
		return answer, answer != ""
	}
}
