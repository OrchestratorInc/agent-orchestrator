package claudecode

import (
	"encoding/json"
	"strings"
	"testing"
)

func guardPayload(t *testing.T, tool string, input map[string]any) []byte {
	t.Helper()
	b, err := json.Marshal(map[string]any{"tool_name": tool, "cwd": "/home/u/.ao/worktrees/p/s1", "tool_input": input})
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func TestPreToolUseDenyReason(t *testing.T) {
	env := PreToolUseEnv{Home: "/home/u", DataDir: "/data/ao", ArtifactsDir: "/home/u/.ao/worker/artifacts/s1"}
	bash := func(cmd string, bg bool) []byte {
		return guardPayload(t, "Bash", map[string]any{"command": cmd, "run_in_background": bg})
	}
	cases := []struct {
		name    string
		payload []byte
		want    string // substring of the reason, "" to allow
	}{
		{"bg poll loop", bash("while true; do gh pr checks 1; sleep 30; done", true), "poll loop"},
		{"shell-backgrounded loop", bash("until ready; do sleep 5; done &", false), "poll loop"},
		{"bg watch", bash("watch -n 5 gh pr checks", true), "poll loop"},
		{"foreground loop allowed", bash("for i in 1 2 3; do sleep 1; done", false), ""},
		{"bg build allowed", bash("npm run build", true), ""},
		{"bg sleep without loop allowed", bash("sleep 2 && echo hi", true), ""},

		{"write tool in data dir", guardPayload(t, "Write", map[string]any{"file_path": "/data/ao/ao.db"}), "AO data folder"},
		{"edit under ~/.ao", guardPayload(t, "Edit", map[string]any{"file_path": "/home/u/.ao/config.json"}), "AO data folder"},
		{"write in workspace under ~/.ao allowed", guardPayload(t, "Write", map[string]any{"file_path": "/home/u/.ao/worktrees/p/s1/a.go"}), ""},
		{"relative write in workspace allowed", guardPayload(t, "Write", map[string]any{"file_path": "a.go"}), ""},
		{"artifact dir allowed", guardPayload(t, "Write", map[string]any{"file_path": "/home/u/.ao/worker/artifacts/s1/r.md"}), ""},
		{"other session worktree denied", guardPayload(t, "Write", map[string]any{"file_path": "/home/u/.ao/worktrees/p/s2/a.go"}), "AO data folder"},
		{"unrelated path allowed", guardPayload(t, "Write", map[string]any{"file_path": "/tmp/x"}), ""},
		{"redirect to ~/.ao", bash("echo x > ~/.ao/data/x", false), "AO data folder"},
		{"append with $HOME", bash(`echo x >>"$HOME/.ao/x"`, false), "AO data folder"},
		{"rm in data dir", bash("rm -rf /data/ao/hooks", false), "AO data folder"},
		{"rm via AO_DATA_DIR var", bash("rm -f $AO_DATA_DIR/x", false), "AO data folder"},
		{"cp into data dir", bash("cp a.txt /data/ao/a.txt", false), "AO data folder"},
		{"sed -i", bash("sed -i s/a/b/ ~/.ao/x.json", false), "AO data folder"},
		{"cp out of data dir allowed", bash("cp /data/ao/a.txt /tmp/a.txt", false), ""},
		{"read allowed", bash("cat ~/.ao/data/x && ls /data/ao", false), ""},
		{"redirect elsewhere allowed", bash("echo x > /tmp/x 2>&1", false), ""},
		{"unknown var allowed", bash("echo x > $FOO/.ao/x", false), ""},

		{"push main", bash("git push origin main", false), "default branch"},
		{"push force master", bash("git push --force origin master", false), "default branch"},
		{"push HEAD:main", bash("git push origin HEAD:main", false), "default branch"},
		{"push +refs/heads/main", bash("git -C repo push origin +refs/heads/main", false), "default branch"},
		{"chained push", bash("git commit -m x && git push origin main", false), "default branch"},
		{"push own branch allowed", bash("git push -u origin ao/abc", false), ""},
		{"push main:feature allowed", bash("git push origin main:feature", false), ""},
		{"push without refspec allowed", bash("git push", false), ""},
		{"quoted mention allowed", bash(`echo "git push origin main"`, false), ""},
		{"feature branch containing main allowed", bash("git push origin fix/main-menu", false), ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := PreToolUseDenyReason(tc.payload, env)
			if tc.want == "" && got != "" || tc.want != "" && !strings.Contains(got, tc.want) {
				t.Fatalf("reason = %q, want substring %q", got, tc.want)
			}
		})
	}
}

func TestPreToolUseDenyReasonExtraDefaultBranch(t *testing.T) {
	p := guardPayload(t, "Bash", map[string]any{"command": "git push origin trunk"})
	if got := PreToolUseDenyReason(p, PreToolUseEnv{}); got != "" {
		t.Fatalf("trunk without config: %q", got)
	}
	if got := PreToolUseDenyReason(p, PreToolUseEnv{DefaultBranch: "trunk"}); got == "" {
		t.Fatal("configured default branch not denied")
	}
}

func TestPreToolUseDenyReasonFailsOpen(t *testing.T) {
	env := PreToolUseEnv{Home: "/home/u"}
	for name, payload := range map[string][]byte{
		"empty":        nil,
		"not json":     []byte("{nope"),
		"wrong types":  []byte(`{"tool_name":"Bash","tool_input":{"command":42}}`),
		"no tool":      []byte(`{}`),
		"oversized":    guardPayload(t, "Bash", map[string]any{"command": "git push origin main; " + strings.Repeat("a", maxGuardCommandLen)}),
		"unclosed":     guardPayload(t, "Bash", map[string]any{"command": `echo "git push origin main`}),
		"relative cwd": []byte(`{"tool_name":"Write","tool_input":{"file_path":"x"}}`),
	} {
		if got := PreToolUseDenyReason(payload, env); got != "" {
			t.Errorf("%s: denied with %q", name, got)
		}
	}
}
