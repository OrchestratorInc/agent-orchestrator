package domain

// TaskStatus is one reading of a task: a Chat session's turn, the workers it
// started, their reports and the turns those reports caused.
type TaskStatus struct {
	Status     string
	TaskID     string
	SessionIDs []string
	Reason     string
	Fix        string
	Reply      string
	URL        string
	Phase      string
	TurnID     string
	Harness    string
}
