package agy

import "testing"

func TestSupportsPrintUsage(t *testing.T) {
	for _, tc := range []struct {
		version string
		want    bool
	}{
		{"1.1.10", false},
		{"1.0.99", false},
		{"0.9.0", false},
		{"", false},
		{"unknown", false},
		{"1.1.11", true},
		{"1.1.12", true},
		{"1.2.0", true},
		{"1.5.20", true},
		{"agy 1.5.20", true},
	} {
		if got := SupportsPrintUsage(tc.version); got != tc.want {
			t.Errorf("SupportsPrintUsage(%q) = %v, want %v", tc.version, got, tc.want)
		}
	}
}
