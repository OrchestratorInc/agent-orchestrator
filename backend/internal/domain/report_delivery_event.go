package domain

import "time"

type ReportDeliveryCause string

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

type ReportDeliveryEventFilter struct {
	ReportID  string
	SessionID SessionID
	ProjectID ProjectID
	Limit     int
}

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

type ReportDeliverySummary struct {
	WindowDays   int
	Total        int64
	Acknowledged int64
	Pending      int64
	Claimed      int64
	Failed       int64
	Abandoned    int64
}
