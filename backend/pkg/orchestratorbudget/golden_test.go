package orchestratorbudget_test

import (
	"encoding/json"
	"flag"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"
	"unicode"

	"github.com/aoagents/agent-orchestrator/backend/pkg/orchestratorbudget"
	"github.com/aoagents/agent-orchestrator/backend/pkg/orchestratorbudget/budgettest"
	"github.com/aoagents/agent-orchestrator/backend/pkg/orchestratorv2"
)

var update = flag.Bool("update", false, "rewrite the expected JSON and text in budgettest/testdata")

func TestCases(t *testing.T) {
	for _, c := range budgettest.Cases(t) {
		b := orchestratorbudget.Build(c.Readings)
		for _, out := range []struct{ file, got, want string }{
			{"budget.json", string(b.JSON()), c.JSON},
			{"local.txt", b.Text(orchestratorv2.Local, time.UTC), c.LocalText},
			{"cloud.txt", b.Text(orchestratorv2.Cloud, time.UTC), c.CloudText},
		} {
			if *update {
				if err := os.WriteFile(filepath.Join("budgettest", "testdata", c.Name, out.file), []byte(out.got), 0o600); err != nil {
					t.Fatal(err)
				}
			} else if out.got != out.want {
				t.Errorf("%s/%s changed (run with -update if it should):\n%s", c.Name, out.file, out.got)
			}
			for _, r := range out.got {
				if r != '\n' && (unicode.IsControl(r) || unicode.Is(unicode.Cf, r)) || strings.ContainsRune("`", r) {
					t.Errorf("%s/%s holds %q from a title or label", c.Name, out.file, r)
				}
			}
		}
		var read orchestratorbudget.Budget
		if err := json.Unmarshal(b.JSON(), &read); err != nil || !reflect.DeepEqual(read, b) {
			t.Errorf("%s: the JSON does not read back as the same budget (%v)", c.Name, err)
		}
	}
}
