// Package budgettest holds the cases every place that shows a budget is tested
// on: the numbers it read, and the JSON and text they must become.
package budgettest

import (
	"embed"
	"encoding/json"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/pkg/orchestratorbudget"
)

//go:embed testdata
var files embed.FS

// Case is one set of numbers and what `ao budget` says about them. Times in
// the text are UTC. A case with a billing.json takes its plan from there.
type Case struct {
	Name      string
	Readings  orchestratorbudget.Readings
	JSON      string
	LocalText string
	CloudText string
}

// Cases reads every case.
func Cases(t testing.TB) []Case {
	t.Helper()
	dirs, err := files.ReadDir("testdata")
	if err != nil {
		t.Fatal(err)
	}
	cases := make([]Case, len(dirs))
	for i, dir := range dirs {
		read := func(file string) string {
			body, err := files.ReadFile("testdata/" + dir.Name() + "/" + file)
			if err != nil {
				t.Fatal(err)
			}
			return string(body)
		}
		c := Case{Name: dir.Name(), JSON: read("budget.json"), LocalText: read("local.txt"), CloudText: read("cloud.txt")}
		if err := json.Unmarshal([]byte(read("readings.json")), &c.Readings); err != nil {
			t.Fatalf("%s: %v", c.Name, err)
		}
		if billing, err := files.ReadFile("testdata/" + dir.Name() + "/billing.json"); err == nil {
			plan, err := orchestratorbudget.PlanFromBilling(billing, c.Readings.At)
			if err != nil {
				t.Fatalf("%s: %v", c.Name, err)
			}
			c.Readings.Cloud.Plan = &plan
		}
		cases[i] = c
	}
	return cases
}
