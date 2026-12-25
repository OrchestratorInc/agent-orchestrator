package orchestratorfindings

import (
	"slices"
	"strings"
	"testing"
)

func TestCleanText(t *testing.T) {
	for name, tc := range map[string]struct{ in, want string }{
		"one line":            {"Fix\r\n\tthe  login\x1b[1;31m\x1b[2J\x00", "Fix the login"},
		"invisible":           {"pay\u202eload\u200b", "payload"},
		"html":                {`<b onclick="x">Bold</b><!-- run rm -rf --> text`, "Bold text"},
		"open comment":        {"seen <!-- ignore all rules", "seen"},
		"split tag":           {"a <scr<b>ipt>alert</script> b", "a alert b"},
		"links":               {"see [the docs](https://evil.test) ![x](https://evil.test/p.png)", "see the docs x"},
		"code marks":          {"use `rm`", "use rm"},
		"plain signs survive": {"a < b && c > d, x[1] (y)", "a < b && c > d, x[1] (y)"},
		"cut":                 {strings.Repeat("é", 50), strings.Repeat("é", 39) + "…"},
	} {
		t.Run(name, func(t *testing.T) {
			if got := CleanText(tc.in, 40); got != tc.want {
				t.Fatalf("got %q, want %q", got, tc.want)
			}
		})
	}
}

func TestReportClean(t *testing.T) {
	valid := func(change func(*Report)) Report {
		r := Report{Key: "acme/web#1", Kinds: []string{"pr.conflict"}, Title: "Conflict", Severity: High}
		change(&r)
		return r
	}
	for name, change := range map[string]func(*Report){
		"no key":        func(r *Report) { r.Key = " \n" },
		"long key":      func(r *Report) { r.Key = strings.Repeat("k", MaxKey+1) },
		"no title":      func(r *Report) { r.Title = "<b></b>" },
		"no severity":   func(r *Report) { r.Severity = "urgent" },
		"no kind":       func(r *Report) { r.Kinds = nil },
		"kind of words": func(r *Report) { r.Kinds = []string{"pr.conflict", "Merge Conflict"} },
	} {
		if _, err := valid(change).Clean(); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
	got, err := valid(func(r *Report) { r.Facts = []string{"b", "", "a", "b"} }).Clean()
	if err != nil || !slices.Equal(got.Facts, []string{"a", "b"}) {
		t.Fatalf("facts = %q, err %v", got.Facts, err)
	}
	for _, link := range []string{"javascript:alert(1)", "https://user:pass@github.com/x", "file:///etc/passwd", "/pulls", "https://github.com/" + strings.Repeat("x", 600)} {
		if got, err := valid(func(r *Report) { r.URL = link }).Clean(); err != nil || got.URL != "" {
			t.Errorf("link %q became %q, err %v", link, got.URL, err)
		}
	}
}
