package domain

import (
	"encoding/json"
	"strings"
	"testing"
	"time"
)

func TestReportDeliveryEnvelopeRoundTrip(t *testing.T) {
	message := WrapReportDelivery("report-batch:abc_123", "Reports since your previous turn:\ncomplete")
	if got, ok := ReportDeliveryID(message); !ok || got != "report-batch:abc_123" {
		t.Fatalf("ReportDeliveryID() = %q, %v", got, ok)
	}
	for _, invalid := range []string{
		`<ao-report-delivery id="bad value">x`,
		`<ao-report-delivery id="bad\"value">x`,
		"ordinary prompt",
	} {
		if got, ok := ReportDeliveryID(invalid); ok {
			t.Fatalf("ReportDeliveryID(%q) = %q, true", invalid, got)
		}
	}
}

func TestValidateReportContent(t *testing.T) {
	pr := "https://github.com/owner/repo/pull/42"
	tests := []struct {
		name          string
		state         ReportState
		note, message string
		outputs       []ReportOutput
		wantErr       bool
	}{
		{name: "free form", message: strings.Repeat("界", 1000)},
		{name: "output only", outputs: []ReportOutput{{Kind: ReportOutputArtifact, Reference: "opaque://anything"}, {Kind: ReportOutputPRCreated, Reference: pr}, {Kind: ReportOutputPRReviewed, Reference: pr}}},
		{name: "state only", state: ReportCheckpoint, note: "checkpoint"},
		{name: "state and outputs", state: ReportDone, note: "finished", outputs: []ReportOutput{{Kind: ReportOutputArtifact, Reference: "result"}}},
		{name: "empty", wantErr: true},
		{name: "message with output", message: "message", outputs: []ReportOutput{{Kind: ReportOutputArtifact, Reference: "result"}}, wantErr: true},
		{name: "note without state", note: "note", outputs: []ReportOutput{{Kind: ReportOutputArtifact, Reference: "result"}}, wantErr: true},
		{name: "state missing note", state: ReportDone, wantErr: true},
		{name: "unknown state", state: "working", note: "note", wantErr: true},
		{name: "waiting", state: ReportWaiting, note: "CI running"},
		{name: "silent is Orchestrator's own", state: ReportSilent, note: "stopped", wantErr: true},
		{name: "long message", message: strings.Repeat("x", 1001), wantErr: true},
		{name: "long note", state: ReportStuck, note: strings.Repeat("x", 1001), wantErr: true},
		{name: "empty artifact", outputs: []ReportOutput{{Kind: ReportOutputArtifact}}, wantErr: true},
		{name: "invalid created PR", outputs: []ReportOutput{{Kind: ReportOutputPRCreated, Reference: "https://example.com/o/r/pull/1"}}, wantErr: true},
		{name: "invalid reviewed PR", outputs: []ReportOutput{{Kind: ReportOutputPRReviewed, Reference: "git://github.com/o/r/pull/1"}}, wantErr: true},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			err := ValidateReportContent(tc.state, tc.note, tc.message, tc.outputs)
			if (err != nil) != tc.wantErr {
				t.Fatalf("err=%v wantErr=%v", err, tc.wantErr)
			}
		})
	}
}

func TestReportRecordValidatesSettlementDeadline(t *testing.T) {
	now := time.Date(2026, 9, 7, 1, 2, 3, 0, time.UTC)
	rec := ReportRecord{ID: "rpt_1", SessionID: "worker", ProjectID: "ao", State: ReportDone, Note: "done", CreatedAt: now, DeliveryState: ReportPending, AvailableAt: now.Add(ReportSettlementWindow), SettlementDeadline: now.Add(ReportSettlementWindow), RepeatCount: 1}
	if err := rec.Validate(); err != nil {
		t.Fatal(err)
	}
	rec.SettlementDeadline = time.Time{}
	if err := rec.Validate(); err == nil {
		t.Fatal("expected missing settlement deadline to fail")
	}
}

func TestIsCoordinationMessage(t *testing.T) {
	tests := []struct {
		message string
		want    bool
	}{
		{message: WrapReportDelivery("report-1", "worker finished"), want: true},
		{message: "  " + WrapSessionDelivery("send-1", "hello"), want: true},
		{message: `<ao-handoff-request id="1">`, want: true},
		{message: "AO transferred the previous agent's context in hidden system instructions. Continue.", want: true},
		{message: WrapReportDelivery("report-2", "worker finished") + "\nalso fix the login bug"},
		{message: "fix the login bug"},
		{message: "please mention <ao-handoff-request in the docs"},
		{message: ""},
	}
	for _, tt := range tests {
		if got := IsCoordinationMessage(tt.message); got != tt.want {
			t.Errorf("IsCoordinationMessage(%q) = %v, want %v", tt.message, got, tt.want)
		}
	}
}

func TestEventFromReportKindDedupeAndPayload(t *testing.T) {
	base := ReportRecord{
		ID: "rpt_1", SessionID: "worker-1", ProjectID: "proj", State: ReportCheckpoint, Note: "tests pass",
		Outputs:   []ReportOutput{{Kind: ReportOutputPRCreated, Reference: "https://github.com/o/r/pull/1"}},
		CreatedAt: time.Date(2026, 12, 12, 10, 0, 0, 0, time.UTC),
	}
	event := func(rec ReportRecord) OrchestratorEvent {
		t.Helper()
		e, err := EventFromReport(rec)
		if err != nil {
			t.Fatal(err)
		}
		return e
	}
	got := event(base)
	var payload ReportEventPayload
	if err := json.Unmarshal(got.Payload, &payload); err != nil || payload.ReportID != "rpt_1" || payload.Outputs[0].Reference != base.Outputs[0].Reference {
		t.Fatalf("payload = %s (%v)", got.Payload, err)
	}
	if got.Source != OrchestratorEventSourceWorkerReport || got.ProjectID != "proj" || !got.OccurredAt.Equal(base.CreatedAt) {
		t.Fatalf("event = %+v", got)
	}

	for state, want := range map[ReportState]OrchestratorEventKind{
		ReportCheckpoint: OrchestratorEventCheckpoint, ReportNeedsInput: OrchestratorEventNeedsInput,
		ReportStuck: OrchestratorEventStuck, ReportDone: OrchestratorEventDone, "": OrchestratorEventCheckpoint,
	} {
		if kind := ReportEventKind(state); kind != want {
			t.Errorf("ReportEventKind(%q) = %q, want %q", state, kind, want)
		}
	}

	repeat := base
	repeat.ID, repeat.CreatedAt = "rpt_2", base.CreatedAt.Add(time.Minute)
	if event(repeat).DedupeKey != got.DedupeKey {
		t.Fatal("an exact repeat got a different dedupe key")
	}
	noOutputs, stored := base, base
	noOutputs.Outputs, stored.Outputs = nil, []ReportOutput{}
	if event(noOutputs).DedupeKey != event(stored).DedupeKey {
		t.Fatal("a stored report without outputs got a different key from a new one")
	}
	for name, change := range map[string]func(*ReportRecord){
		"state":  func(r *ReportRecord) { r.State = ReportDone },
		"output": func(r *ReportRecord) { r.Outputs = nil },
		"split":  func(r *ReportRecord) { r.Note, r.Message = "tests", " pass" },
		"watch":  func(r *ReportRecord) { r.FollowUpID = "fu_1" },
	} {
		changed := base
		change(&changed)
		if event(changed).DedupeKey == got.DedupeKey {
			t.Errorf("%s: a different report got the same dedupe key", name)
		}
	}
}
