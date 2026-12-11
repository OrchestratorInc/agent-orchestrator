package sessionmanager

import (
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

type generationEnvAgent struct{ fakeAgent }

func (generationEnvAgent) AugmentRuntimeLaunchEnv(env map[string]string, dataDir string, id domain.SessionID, launchID string) {
	env["augmentation"] = dataDir + ":" + string(id) + ":" + launchID + ":" + env[EnvRuntimeLaunchID]
}

func TestRuntimeLaunchEnvironmentAcrossSpawnAndRestore(t *testing.T) {
	for _, operation := range []string{"spawn", "restore"} {
		t.Run(operation, func(t *testing.T) {
			store := newFakeStore()
			store.projects["mer"] = domain.ProjectRecord{ID: "mer", Config: testRoleAgents()}
			runtime := &fakeRuntime{}
			dataDir := t.TempDir()
			m := New(Deps{Runtime: runtime, Agents: singleAgent{agent: generationEnvAgent{}}, Workspace: &fakeWorkspace{}, Store: store, Messenger: &fakeMessenger{}, Lifecycle: &fakeLCM{store: store}, DataDir: dataDir,
				LookPath: func(string) (string, error) { return "/bin/true", nil }, NewLaunchID: func() string { return "launch-new" }, Executable: func() (string, error) { return "/opt/ao", nil }})
			var id domain.SessionID
			if operation == "spawn" {
				rec, _, _, err := m.Spawn(ctx, ports.SpawnConfig{ProjectID: "mer", Kind: domain.KindWorker})
				if err != nil {
					t.Fatal(err)
				}
				id = rec.ID
			} else {
				seedTerminal(store, "mer-1", domain.SessionMetadata{WorkspacePath: "/ws/mer-1", Branch: "branch", AgentSessionID: "native-1", RuntimeLaunchID: "launch-old"})
				result, err := m.RestoreWithMode(ctx, "mer-1")
				if err != nil {
					t.Fatal(err)
				}
				id = result.Session.ID
			}
			if got, want := runtime.lastCfg.Env["augmentation"], dataDir+":"+string(id)+":launch-new:launch-new"; got != want {
				t.Fatalf("%s augmentation=%q, want %q", operation, got, want)
			}
		})
	}
}

// TestEnvRemoveAcrossSpawnAndRestore pins the envRemove pipeline on the launch
// paths with fixtures here: the project-configured removal list reaches the
// runtime config, strips the named key from the merged launch environment, and
// leaves project env keys the list does not name untouched. Switch and chat
// relaunch paths go through the same runtimeEnvForHarness /
// prepareChatControllerEnv functions pinned by these cases.
func TestEnvRemoveAcrossSpawnAndRestore(t *testing.T) {
	config := testRoleAgents()
	config.Env = map[string]string{"STALE": "leak", "FRESH": "1"}
	config.EnvRemove = []string{"STALE"}
	for _, operation := range []string{"spawn", "restore"} {
		t.Run(operation, func(t *testing.T) {
			store := newFakeStore()
			store.projects["mer"] = domain.ProjectRecord{ID: "mer", Config: config}
			runtime := &fakeRuntime{}
			dataDir := t.TempDir()
			m := New(Deps{Runtime: runtime, Agents: singleAgent{agent: generationEnvAgent{}}, Workspace: &fakeWorkspace{}, Store: store, Messenger: &fakeMessenger{}, Lifecycle: &fakeLCM{store: store}, DataDir: dataDir,
				LookPath: func(string) (string, error) { return "/bin/true", nil }, NewLaunchID: func() string { return "launch-new" }, Executable: func() (string, error) { return "/opt/ao", nil }})
			var id domain.SessionID
			if operation == "spawn" {
				rec, _, _, err := m.Spawn(ctx, ports.SpawnConfig{ProjectID: "mer", Kind: domain.KindWorker})
				if err != nil {
					t.Fatal(err)
				}
				id = rec.ID
			} else {
				seedTerminal(store, "mer-1", domain.SessionMetadata{WorkspacePath: "/ws/mer-1", Branch: "branch", AgentSessionID: "native-1", RuntimeLaunchID: "launch-old"})
				result, err := m.RestoreWithMode(ctx, "mer-1")
				if err != nil {
					t.Fatal(err)
				}
				id = result.Session.ID
			}
			if _, leaked := runtime.lastCfg.Env["STALE"]; leaked {
				t.Fatalf("%s: removed key STALE survived in launch env: %v", operation, runtime.lastCfg.Env)
			}
			if runtime.lastCfg.Env["FRESH"] != "1" {
				t.Fatalf("%s: FRESH = %q, want untouched project env", operation, runtime.lastCfg.Env["FRESH"])
			}
			if got, want := runtime.lastCfg.EnvRemove, []string{"STALE"}; len(got) != 1 || got[0] != want[0] {
				t.Fatalf("%s: EnvRemove = %v, want %v", operation, got, want)
			}
			_ = id
		})
	}
}

func TestRuntimeLaunchEnvironmentAugmentedAfterGeneration(t *testing.T) {
	for _, force := range []bool{false, true} {
		m := New(Deps{DataDir: "/ao-data", Executable: func() (string, error) { return "/ao", nil }})
		env := map[string]string{}
		if _, err := m.wrapAgentProcessWithLaunchID(generationEnvAgent{}, "mer-1", env, []string{"fx"}, "launch-new", force); err != nil {
			t.Fatal(err)
		}
		if env["augmentation"] != "/ao-data:mer-1:launch-new:launch-new" {
			t.Fatalf("force=%v: augmentation = %q; optional capability must run with the assigned generation", force, env["augmentation"])
		}
	}
}
