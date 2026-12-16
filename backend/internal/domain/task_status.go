package domain

// TaskStatus is one reading of a task and the workers it started.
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
