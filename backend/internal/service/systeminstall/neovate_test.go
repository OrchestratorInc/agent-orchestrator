package systeminstall

import (
	"reflect"
	"testing"
)

func TestNeovateUsesPinnedOfficialPackage(t *testing.T) {
	plan := newTestService("darwin", "npm").planAgent(TargetNeovate)
	want := []string{"npm", "install", "-g", "@neovate/code@0.28.5"}
	if plan.Unsupported || plan.Method != "npm" || !reflect.DeepEqual(plan.Command, want) {
		t.Fatalf("install plan = %#v", plan)
	}
}

func TestNeovateStaysOnThePinnedRelease(t *testing.T) {
	s := newTestService("darwin", "npm")
	planner := requestPlanner{Service: s}
	install := s.planAgent(TargetNeovate)
	if update := planner.planForOperation(install, AgentOperationUpdate); !update.Unsupported || update.Command != nil {
		t.Fatalf("update would move past the pin: %#v", update)
	}
	reinstall := planner.planForOperation(install, AgentOperationReinstall)
	want := []string{"npm", "install", "-g", "@neovate/code@0.28.5", "--force"}
	if reinstall.Unsupported || !reflect.DeepEqual(reinstall.Command, want) || install.Package != "@neovate/code" {
		t.Fatalf("reinstall plan = %#v", reinstall)
	}
}
