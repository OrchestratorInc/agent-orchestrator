package prwatch

type NeedsUserWatch struct {
	ID             string
	Own, Open, Due bool
	Instruction    string
	Seen           Seen
}

type Attachment struct {
	ExistingID, ReplaceID string
	Instruction           string
	Seen                  Seen
	Fits                  bool
}

func AttachNeedsUser(watches []NeedsUserWatch, own bool, instruction string, limit int) Attachment {
	var same, other *NeedsUserWatch
	plan := Attachment{Instruction: instruction, Fits: true}
	for i := range watches {
		w := &watches[i]
		plan.Seen = w.Seen
		if !w.Open {
			continue
		}
		if w.Own == own {
			same = w
		} else {
			other = w
		}
	}
	if same != nil {
		plan.ExistingID, plan.Seen = same.ID, same.Seen
		plan.Instruction, plan.Fits = JoinInstruction(same.Instruction, instruction, limit)
		return plan
	}
	if other != nil && own && instruction == NeedsUserInstruction {
		plan.ExistingID, plan.Instruction, plan.Seen = other.ID, other.Instruction, other.Seen
		return plan
	}
	if other != nil && !own && other.Instruction == NeedsUserInstruction && !other.Due {
		plan.ReplaceID = other.ID
	}
	return plan
}

type WorkerPR struct {
	Closed, UserStarted, Routine, Orchestrator, OpenWatch, Fixing bool
	LastStatus                                                    string
	LastSeen                                                      Seen
}

func NeedsUserWatchRequired(pr WorkerPR) bool {
	return !pr.Closed && !pr.UserStarted && !pr.Routine && pr.Orchestrator && !pr.OpenWatch &&
		(pr.Fixing || (pr.LastStatus == "fired" && pr.LastSeen.Needs.Worked && pr.LastSeen.Misses == 0))
}

func FoldNeedsUser(event string, own, handled, closed bool) bool {
	return own && handled && !closed && event != PRWatchNeedsUser && NeedsUserCovers(event)
}

func FollowsWorkerPR(event string, own bool, seen Seen) bool {
	return event == PRWatchNeedsUser && own && seen.Needs.Worked
}

func UsesPRWatchCapacity(tracked bool, event string, own bool, seen Seen) bool {
	return !tracked && !FollowsWorkerPR(event, own, seen)
}
