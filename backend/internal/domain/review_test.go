package domain

import "testing"

// Only a whole marker is AO's: a person's review that quotes the prefix is not.
func TestHasReviewRunMarkerNeedsTheWholeMarker(t *testing.T) {
	for body, want := range map[string]bool{
		"findings\n\n" + ReviewRunMarker("run-9"):       true,
		"why does AO write `<!-- ao-review-run:` here?": false,
		"no marker": false,
	} {
		if got := HasReviewRunMarker(body); got != want {
			t.Errorf("HasReviewRunMarker(%q) = %v, want %v", body, got, want)
		}
	}
}
