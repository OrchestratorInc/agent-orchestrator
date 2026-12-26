package domain

import "time"

// ReportDeliveryCause classifies why a report delivery transitioned states.
type ReportDeliveryCause string

// Report delivery transition causes.
const (
	DeliveryCauseEmitted        ReportDeliveryCause = "emitted"
	DeliveryCauseClaimed        ReportDeliveryCause = "claimed"
	DeliveryCauseAcknowledged   ReportDeliveryCause = "acknowledged"
	DeliveryCauseReleased       ReportDeliveryCause = "released"
	DeliveryCauseDeferred       ReportDeliveryCause = "deferred"
	DeliveryCauseFailed         ReportDeliveryCause = "failed"
	DeliveryCauseAbandoned      ReportDeliveryCause = "abandoned"
	DeliveryCauseRetired        ReportDeliveryCause = "retired"
	DeliveryCauseRestartRequeue ReportDeliveryCause = "restart_requeue"
	DeliveryCauseBackfill       ReportDeliveryCause = "backfill"
)

// ReportDeliveryEvent records one append-only state transition in a report's delivery log.
type ReportDeliveryEvent struct {
	ID         int64
	ReportID   string
	SessionID  SessionID
	ProjectID  ProjectID
	FromState  ReportDeliveryState
	ToState    ReportDeliveryState
	Cause      ReportDeliveryCause
	Reason     string
	OccurredAt time.Time
}

// ReportDeliveryEventFilter narrows queries over the report delivery event log.
type ReportDeliveryEventFilter struct {
	ReportID  string
	SessionID SessionID
	ProjectID ProjectID
	Limit     int
}

// StuckReportDeliveryGroup aggregates stuck or failed reports sharing a project, recipient, and cause.
type StuckReportDeliveryGroup struct {
	ProjectID      ProjectID
	SessionID      SessionID
	SessionIDs     []SessionID
	ReportID       string
	Recipient      string
	CauseClass     string
	Cause          string
	Attempts       int64
	Age            time.Duration
	OldestReportAt time.Time
	Deliveries     int
	Terminal       bool
}

// ReportDeliverySummary summarizes report delivery states over a rolling window.
type ReportDeliverySummary struct {
	WindowDays   int
	Total        int64
	Acknowledged int64
	Pending      int64
	Claimed      int64
	Failed       int64
	Abandoned    int64
}
