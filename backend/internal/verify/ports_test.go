//go:build !windows

package verify

import (
	"fmt"
	"os"
	"slices"
	"strings"
	"testing"
)

func TestPublishedToAll(t *testing.T) {
	listed := "127.0.0.1:3000->80/tcp, [::1]:3001->80/tcp\n" +
		"0.0.0.0:5432->5432/tcp, [::]:5432->5432/tcp, 6379/tcp\n10.0.0.4:8080-8081->80-81/tcp\n\n"
	if got, want := publishedToAll(listed), []string{"5432", "5432", "8080-8081"}; !slices.Equal(got, want) {
		t.Fatalf("got %q, want %q", got, want)
	}
}

func openRecipe() Recipe {
	recipe := portRecipe()
	recipe.Start = fmt.Sprintf("VERIFY_TEST_APP=0.0.0.0:$AO_VERIFY_PORT exec '%s' -test.run='^TestHelperApp$'", os.Args[0])
	return recipe
}

func TestARunWarnsOfAPortOtherComputersReach(t *testing.T) {
	for name, recipe := range map[string]Recipe{"open": openRecipe(), "kept to this machine": portRecipe()} {
		t.Run(name, func(t *testing.T) {
			var log strings.Builder
			result := &Result{}
			if err := Run(t.Context(), Options{Root: t.TempDir(), OutDir: t.TempDir(), LockDir: t.TempDir(), Recipe: recipe, Log: &log}, result); err != nil {
				t.Fatal(err)
			}
			if !result.OK {
				t.Fatalf("the run failed: %s", log.String())
			}
			open := name == "open"
			if (len(result.OpenPorts) == 1) != open || strings.Contains(log.String(), "other computers") != open {
				t.Fatalf("open ports %q, log %s", result.OpenPorts, log.String())
			}
		})
	}
}
