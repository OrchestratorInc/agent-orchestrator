package domain

import "time"

// BotReport is a worker's `ao report` to the bot that started it. Bot reports
// are kept apart from project reports: they go to the bot's home session, not
// to a project's orchestrator, and are removed with the bot.
type BotReport struct {
	ID        string
	BotID     BotID
	SessionID SessionID
	State     ReportState
	Note      string
	Message   string
	Outputs   []ReportOutput
	CreatedAt time.Time
	// AvailableAt is when the report may be delivered: at once for a report
	// that needs the bot, later for one that can wait to be batched.
	AvailableAt time.Time
	// DeliveredAt is zero until the home session has the report.
	DeliveredAt time.Time
	Attempts    int64
	LastError   string
}
