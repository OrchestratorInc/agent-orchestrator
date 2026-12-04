package domain

import (
	"strings"
	"testing"
)

func TestReportCardWeakness(t *testing.T) {
	tests := []struct {
		name string
		card ReportCard
		weak bool
	}{
		{"empty card", ReportCard{}, false},
		{"links only", ReportCard{Links: []string{"https://example.com"}}, false},
		{"two options", ReportCard{Question: "Q?", Options: []string{"A", "B"}}, false},
		{"recommended any case", ReportCard{Question: "Q?", Options: []string{"A", "B"}, Recommended: "b"}, false},
		{"free-form question with reason", ReportCard{Question: "Q?", Reason: "need a name"}, false},
		{"question alone", ReportCard{Question: "Q?"}, true},
		{"blank and duplicate options", ReportCard{Question: "Q?", Options: []string{"A", " ", "a"}}, true},
		{"one option with reason", ReportCard{Question: "Q?", Options: []string{"A"}, Reason: "r"}, false},
		{"recommended not an option", ReportCard{Question: "Q?", Options: []string{"A", "B"}, Recommended: "C"}, true},
		{"options without question", ReportCard{Options: []string{"A", "B"}}, true},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			if got := tc.card.Weakness(); (got != "") != tc.weak {
				t.Fatalf("Weakness() = %q, weak = %v", got, tc.weak)
			}
		})
	}
}

func TestReportCardValidateAndSanitize(t *testing.T) {
	if err := (ReportCard{Question: strings.Repeat("x", MaxReportCardQuestionCharacters+1)}).Validate(); err == nil {
		t.Fatal("long question accepted")
	}
	if err := (ReportCard{Links: []string{"file:///etc/passwd"}}).Validate(); err == nil {
		t.Fatal("non-http link accepted")
	}
	if err := (ReportCard{Question: "Q?", Options: []string{"A", "B"}, Links: []string{"https://example.com/x"}}).Validate(); err != nil {
		t.Fatal(err)
	}
	got := ReportCard{Question: " Q? ", Options: []string{"A", "a", "B"}, Recommended: "zzz"}.Sanitized()
	if got.Question != "Q?" || len(got.Options) != 2 || got.Recommended != "" {
		t.Fatalf("Sanitized() = %+v", got)
	}
}
