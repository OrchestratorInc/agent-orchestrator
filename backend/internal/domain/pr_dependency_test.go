package domain

import (
	"reflect"
	"testing"
)

func TestPRDependenciesReadsTheBodyAndTheAgentsNote(t *testing.T) {
	for _, tc := range []struct {
		name, body, note string
		want             []int
	}{
		{"a body heading (immybot #11960)", "## Depends on #11855\n\nRetrieval reuses #11855's path.", "", []int{11855}},
		{"our fork PRs' line", "Depends on #10010 (and so #10009) and #10011. This branch merges them.", "", []int{10010, 10009, 10011}},
		{"stops where prose starts", "Depends on #10011, which carries #9550's commits.", "", []int{10011}},
		{"a list", "Depends on #1, #2 and #3", "", []int{1, 2, 3}},
		{"a checkpoint waiting on a merge", "", "Two threads stay open on purpose, waiting on #11855's merge. Next: once #11855 merges, rebase.", []int{11855}},
		{"blocked by, until it merges", "", "blocked by #7; nothing to do until #8 merges", []int{7, 8}},
		{"body and note together, no repeats", "Depends on #5", "still waiting for #5 and #6", []int{5, 6}},
		{"a body quoting the card is not waiting", "Cards read \"Waiting on #11484 to land\".", "", nil},
		{"a stack described in the body", "Depends on #11966 at `29e16d61`, which depends on #11964 at `0fcceaeb`.", "", []int{11966, 11964}},
		{"a mention is not a dependency", "Reuses #11855's endpoint; see #42.", "Fixed what #9 reported.", nil},
		{"never itself", "Depends on #12", "waiting on #12", nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := PRDependencies(tc.body, tc.note, 12); !reflect.DeepEqual(got, tc.want) {
				t.Fatalf("PRDependencies = %v, want %v", got, tc.want)
			}
		})
	}
}

func TestSiblingPRURL(t *testing.T) {
	for in, want := range map[string]string{
		"https://github.com/immense/immybot/pull/11960":          "https://github.com/immense/immybot/pull/11855",
		"https://gitlab.com/team/app/-/merge_requests/4":         "https://gitlab.com/team/app/-/merge_requests/11855",
		"https://github.com/immense/immybot/pull/11960/":         "",
		"https://github.com/immense/immybot/compare/main...head": "",
	} {
		if got := SiblingPRURL(in, 11855); got != want {
			t.Fatalf("SiblingPRURL(%q) = %q, want %q", in, got, want)
		}
	}
}
