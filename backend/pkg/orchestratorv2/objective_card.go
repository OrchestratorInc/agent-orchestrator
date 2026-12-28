package orchestratorv2

import (
	"slices"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/pkg/askuser"
)

const (
	acceptObjectiveLabel  = "Yes, make it your objective"
	declineObjectiveLabel = "No, just focus on today"

	objectiveQuestionStart = "Should I make this my ongoing objective: \""
	objectiveQuestionEnd   = "\"?"
)

// ObjectiveAnswer is what the user made of a suggested objective.
type ObjectiveAnswer int

const (
	// ObjectiveReworded is an answer in the user's own words: the orchestrator may suggest once more.
	ObjectiveReworded ObjectiveAnswer = iota
	// ObjectiveAccepted is the yes that saves the objective.
	ObjectiveAccepted
	// ObjectiveDeclined ends the suggestion.
	ObjectiveDeclined
)

// ObjectiveQuestion is the card that asks the user whether a suggested objective becomes the orchestrator's.
func ObjectiveQuestion(objective string, prWatch bool) askuser.Question {
	promise := "I'll check on it every morning."
	if prWatch {
		promise = "I'll check on it every morning and watch the pull requests that matter for it."
	}
	return askuser.Question{
		Header:   "Objective",
		Question: objectiveQuestionStart + objective + objectiveQuestionEnd,
		Options:  []askuser.Option{{Label: acceptObjectiveLabel, Description: promise}, {Label: declineObjectiveLabel}},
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

// ReadObjectiveAnswer reads the answer given to an ObjectiveQuestion. Only the yes on its own accepts.
func ReadObjectiveAnswer(answers []string) ObjectiveAnswer {
	switch {
	case slices.Equal(answers, []string{acceptObjectiveLabel}):
		return ObjectiveAccepted
	case slices.Equal(answers, []string{declineObjectiveLabel}):
		return ObjectiveDeclined
	default:
		return ObjectiveReworded
	}
}
