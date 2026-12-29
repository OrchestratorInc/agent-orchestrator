package prwatch

// NeedsUserWatch is a stored watch used to decide attachment.
type NeedsUserWatch struct {
	ID             string
	Own, Open, Due bool
	Instruction    string
	Seen           Seen
}

// Attachment describes the watch and instruction to retain.
type Attachment struct {
	ExistingID, ReplaceID string
	Instruction           string
	Seen                  Seen
	Fits                  bool
}

// AttachNeedsUser joins or replaces watches ordered oldest first.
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

// NeedsUserWatchRequired decides whether a worker PR needs another watch.
func NeedsUserWatchRequired(fixing bool, lastStatus string, lastSeen Seen) bool {
	return fixing || (lastStatus == "fired" && lastSeen.Needs.Worked && lastSeen.Misses == 0)
}

// FoldNeedsUser decides whether an intermediate watch joins worker tracking.
func FoldNeedsUser(event string, own, handled, closed bool) bool {
	return own && handled && !closed && event != PRWatchNeedsUser && NeedsUserCovers(event)
}

// FollowsWorkerPR identifies automatic tracking, including after a worker leaves.
func FollowsWorkerPR(event string, own bool, seen Seen) bool {
	return event == PRWatchNeedsUser && own && seen.Needs.Worked
}
