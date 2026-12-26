package sqliteuri

import "testing"

func TestPath(t *testing.T) {
	for in, want := range map[string]string{
		"C:/Users/x/db.sqlite": "/C:/Users/x/db.sqlite",
		"/home/x/db.sqlite":    "/home/x/db.sqlite",
		"relative/db.sqlite":   "relative/db.sqlite",
		"":                     "",
	} {
		if got := Path(in); got != want {
			t.Errorf("Path(%q) = %q, want %q", in, got, want)
		}
	}
}
