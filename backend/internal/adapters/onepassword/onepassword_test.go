package onepassword

import (
	"context"
	"log/slog"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"testing"
)

const fakeOp = `#!/bin/sh
[ "$1" = "--cache=false" ] || exit 9
echo "$2" >>"$OP_CALLS"
if [ "$2" = inject ]; then
	[ -n "$OP_NO_INJECT" ] && exit 1
	sed -e 's|{{ op://v/a/f }}|one|' -e 's|{{ op://v/b/f }}|two|' "$5"
	exit
fi
case "$5" in
op://v/a/f) printf one ;;
op://v/b/f) exit 1 ;;
esac
`

func TestReadSecretsKeepsEachValueWithItsReference(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("the stand-in for op is a shell script")
	}
	for _, test := range []struct {
		name, noInject string
		values         []string
		calls          string
	}{
		{"one approval for all", "", []string{"one", "two"}, "inject\n"},
		{"one bad reference does not hide the rest", "1", []string{"one", ""}, "inject\nread\nread\n"},
	} {
		t.Run(test.name, func(t *testing.T) {
			dir := t.TempDir()
			if err := os.WriteFile(filepath.Join(dir, "op"), []byte(fakeOp), 0o700); err != nil {
				t.Fatal(err)
			}
			calls := filepath.Join(dir, "calls")
			t.Setenv("PATH", dir+":/usr/bin:/bin")
			t.Setenv("OP_CALLS", calls)
			t.Setenv("OP_NO_INJECT", test.noInject)
			got, err := New(slog.New(slog.DiscardHandler)).ReadSecrets(context.Background(), "my.1password.com", []string{"op://v/a/f", "op://v/b/f"})
			if err != nil || !slices.Equal(got, test.values) {
				t.Fatalf("values = %q, %v", got, err)
			}
			if made, _ := os.ReadFile(calls); string(made) != test.calls {
				t.Fatalf("calls = %q, want %q", made, test.calls)
			}
		})
	}
}
