package quickreply

import (
	"slices"
	"strings"
	"testing"
)

func TestValidateShowsWhatTheChatCan(t *testing.T) {
	long := strings.Repeat("a", MaxLabelRunes+10)
	for name, c := range map[string]struct {
		in   []Reply
		want []Reply
	}{
		"moves the recommended reply first": {
			[]Reply{{Label: "Not now", Text: "Not now."}, {Label: " Merge  it ", Text: " Yes, merge it. ", Recommended: true}},
			[]Reply{{Label: "Merge it", Text: "Yes, merge it.", Recommended: true}, {Label: "Not now", Text: "Not now."}},
		},
		"keeps one recommendation": {
			[]Reply{{Label: "A", Text: "a", Recommended: true}, {Label: "B", Text: "b", Recommended: true}},
			[]Reply{{Label: "A", Text: "a", Recommended: true}, {Label: "B", Text: "b"}},
		},
		"caps at four, keeping a late recommendation": {
			[]Reply{{Label: "A", Text: "a"}, {Label: "B", Text: "b"}, {Label: "C", Text: "c"}, {Label: "D", Text: "d"}, {Label: "E", Text: "e", Recommended: true}},
			[]Reply{{Label: "E", Text: "e", Recommended: true}, {Label: "A", Text: "a"}, {Label: "B", Text: "b"}, {Label: "C", Text: "c"}},
		},
		"sends the whole label when there is no text": {
			[]Reply{{Label: long}, {Label: "No", Text: "No."}},
			[]Reply{{Label: strings.Repeat("a", MaxLabelRunes-1) + "…", Text: long}, {Label: "No", Text: "No."}},
		},
	} {
		got, err := Validate(c.in)
		if err != nil || !slices.Equal(got, c.want) {
			t.Errorf("%s: got %+v, %v; want %+v", name, got, err, c.want)
		}
	}
	for name, in := range map[string][]Reply{
		"none":           nil,
		"one":            {{Label: "Yes", Text: "Yes."}},
		"one twice":      {{Label: "Yes", Text: "Yes."}, {Label: "yes", Text: "Yes!"}},
		"no label":       {{Label: " ", Text: "Yes."}, {Label: "No", Text: "No."}},
		"text too long":  {{Label: "Yes", Text: strings.Repeat("a", MaxTextRunes+1)}, {Label: "No", Text: "No."}},
		"a command":      {{Label: "Yes", Text: " /goal Ship it"}, {Label: "No", Text: "No."}},
		"empty and more": {{}, {Label: "Yes", Text: "Yes."}, {Label: "No", Text: "No."}},
	} {
		if got, err := Validate(in); err == nil {
			t.Errorf("%s: accepted as %+v", name, got)
		}
	}
}
