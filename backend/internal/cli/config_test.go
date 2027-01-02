package cli

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/controllers"
)

// TestConfigCopyDecidesEverySetting fails when a setting is added and nobody decided whether another machine gets it. Add a
// safe one to copiedSettings or copiedProjectConfig, and any other, with the reason, to the list of what is not copied.
func TestConfigCopyDecidesEverySetting(t *testing.T) {
	keys := func(v any) map[string]bool {
		out := map[string]bool{}
		jsonKeyPaths(reflect.TypeOf(v), "", out)
		return out
	}
	topLevel := func(paths map[string]bool) map[string]bool {
		out := map[string]bool{}
		for path := range paths {
			if !strings.Contains(path, ".") {
				out[path] = true
			}
		}
		return out
	}
	for _, tc := range []struct {
		name      string
		all, copy map[string]bool
		notCopied map[string]string
	}{
		{"settings", topLevel(keys(controllers.SettingsResponse{})), topLevel(keys(copiedSettings{})), settingsNotCopied},
		{"project config", topLevel(keys(domain.ProjectConfig{})), topLevel(keys(copiedProjectConfig{})), projectConfigNotCopied},
	} {
		for key := range tc.all {
			if _, left := tc.notCopied[key]; tc.copy[key] == left {
				t.Errorf("%s: decide whether %q is copied to another machine", tc.name, key)
			}
		}
		for key := range tc.copy {
			if !tc.all[key] {
				t.Errorf("%s: %q is copied but does not exist", tc.name, key)
			}
		}
	}

	// What a copied object holds is copied with it, so each new part of one is a decision too.
	nested := map[string]bool{}
	for _, v := range []any{copiedSettings{}, copiedProjectConfig{}} {
		for path := range keys(v) {
			if _, part, ok := strings.Cut(path, "."); ok {
				nested[part] = true
			}
		}
	}
	agent := []string{"agent", "agentConfig", "effort", "harness", "mode", "model", "permissions", "terminateOnPrMerge"}
	decided := slices.Concat(agent, []string{"disableCommitTrailer", "disablePRFooter", "disabled", "enabled", "needsYou", "routines"})
	for path := range nested {
		for _, key := range strings.Split(path, ".") {
			if !slices.Contains(decided, key) {
				t.Errorf("decide whether %q is copied to another machine", path)
			}
		}
	}
	if got, want := keys(copiedHarnessDefault{}), keys(domain.HarnessDefault{}); !reflect.DeepEqual(got, want) {
		t.Errorf("defaults of an agent: copied %v, have %v", got, want)
	}
	routed := map[string]bool{"harnessDefaults": true}
	for _, route := range settingRoutes {
		routed[route.key] = true
	}
	if got := topLevel(keys(copiedSettings{})); !reflect.DeepEqual(got, routed) {
		t.Errorf("copied settings %v, but settings that can be saved are %v", got, routed)
	}
}

// configDaemon is a daemon that keeps the settings and the project it is sent.
type configDaemon struct {
	settings, config map[string]any
	writes           []string
}

func (d *configDaemon) serve(t *testing.T) {
	t.Helper()
	t.Setenv(testSuiteEnv, "1")
	reply := func(w http.ResponseWriter, v any) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(v)
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		path := strings.TrimPrefix(r.URL.Path, "/api/v1/")
		if r.Method != http.MethodGet {
			raw, _ := io.ReadAll(r.Body)
			if strings.HasPrefix(r.URL.Path, "/api/") {
				d.writes = append(d.writes, r.Method+" "+path+" "+string(raw))
			}
			var body map[string]any
			_ = json.Unmarshal(raw, &body)
			switch path {
			case "projects/calc/config":
				identity := d.config["identity"]
				d.config, _ = body["config"].(map[string]any)
				d.config["identity"] = identity
			case "projects/calc/identity":
				d.config["identity"] = body
			case "settings/skill-sharing":
				d.settings["skillSharing"] = body["enabled"]
			case "settings/harness-defaults/codex":
				d.settings["harnessDefaults"] = map[string]any{"codex": body}
			case "settings/archive-on-merge":
				w.WriteHeader(http.StatusInternalServerError)
				reply(w, map[string]any{"code": "BROKEN", "message": "cannot save"})
				return
			}
			reply(w, map[string]any{})
			return
		}
		switch path {
		case "settings":
			reply(w, d.settings)
		case "projects":
			reply(w, map[string]any{"projects": []any{
				map[string]any{"id": "calc", "name": "Calc", "path": "/work/calc", "repoKey": "github.com/example/calc"},
				map[string]any{"id": "notes", "name": "Notes", "path": "/work/notes"},
			}})
		case "projects/calc":
			reply(w, map[string]any{"status": "ok", "configRevision": "1", "project": map[string]any{"id": "calc", "config": d.config}})
		case "connectors":
			reply(w, map[string]any{"connectors": []any{map[string]any{"key": "tracker", "headers": map[string]any{"X": "connector-secret"}}}})
		case "webhook":
			reply(w, map[string]any{"set": true, "host": "private.example.com", "hasKey": true})
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, setConfigEnv(t), srv)
}

func TestConfigExportLeavesSecretsOut(t *testing.T) {
	token := "ghp_" + strings.Repeat("a1B2", 9)
	d := configDaemon{
		settings: map[string]any{"skillSharing": true, "sessionRetentionDays": 7, "cloudControlPlaneUrl": "https://private.example.com",
			"harnessDefaults": map[string]any{"codex": map[string]any{"defaultModel": "gpt-5", "permissions": "auto"}}},
		config: map[string]any{
			"defaultBranch": "main", "agentRules": "Keep it small.", "env": map[string]any{"PAYMENTS_KEY": "env-secret"},
			"postCreate": []any{"npm ci", "curl -H 'Authorization: Bearer " + token + "' https://example.com"},
			"preRemove":  []any{"/Users/someone/clean.sh"}, "reviewerRules": "Sign in with pass" + "word: hunter2",
			"canonicalRepoURL": "https://user:" + "pass-secret@example.com/calc.git",
			"trackerIntake":    map[string]any{"enabled": true, "moveHostId": "host-secret"},
			"identity":         map[string]any{"name": "Ada", "objective": "objective-text"},
		},
	}
	d.serve(t)
	deps := Deps{ProcessAlive: func(int) bool { return true }}
	out, errOut, err := executeCLI(t, deps, "config", "export")
	if err != nil {
		t.Fatalf("export: %v %s", err, errOut)
	}
	for _, private := range []string{token, "env-secret", "hunter2", "pass-secret", "host-secret", "connector-secret", "private.example.com", "someone", "/work/calc", "objective-text"} {
		if strings.Contains(out, private) {
			t.Errorf("the export holds %q:\n%s", private, out)
		}
	}
	var file configCopy
	if err := json.Unmarshal([]byte(out), &file); err != nil {
		t.Fatal(err)
	}
	if len(file.Projects) != 1 || file.Projects[0].Repo != "github.com/example/calc" || file.Projects[0].Identity.Name != "Ada" ||
		file.Projects[0].Config.DefaultBranch != "main" || file.Projects[0].Config.AgentRules != "Keep it small." ||
		file.Settings.HarnessDefaults["codex"].Permissions != "auto" || !*file.Settings.SkillSharing {
		t.Errorf("plain settings are missing:\n%s", out)
	}
	left := strings.Join(file.NotCopied, "\n")
	for _, name := range []string{"PAYMENTS_KEY", "postCreate", "preRemove", "reviewerRules", "canonicalRepoURL", "issue intake", "objective", "tracker", "webhook", "Notes", "7 days", "Sign-ins"} {
		if !strings.Contains(left, name) {
			t.Errorf("the export does not say that it left out %q:\n%s", name, left)
		}
	}

	path := filepath.Join(t.TempDir(), "copy.json")
	if _, errOut, err := executeCLI(t, deps, "config", "export", path); err != nil {
		t.Fatalf("export to a file: %v %s", err, errOut)
	}
	if saved, err := os.ReadFile(path); err != nil || string(saved) != out {
		t.Errorf("the file differs from standard output: %v\n%s", err, saved)
	}
}

func TestUnsafeToCopy(t *testing.T) {
	hexKey, uuid := strings.Repeat("ab12cd34", 5), "0a1b2c3d"+strings.Repeat("-4e5f", 3)+"-0a1b2c3d4e5f"
	// Put together here, so that a secret scanner does not take the source for real ones.
	for _, private := range []string{
		"DB=postgres://app:" + "pw1@db/x", "export API_KEY=abc", "tool --pass" + "word hunter2", `{"client_secret":"abc"}`, "Authorization: Basic " + strings.Repeat("A1", 8),
		"AKIA" + strings.Repeat("A1", 8), "https://hooks.slack.com" + "/services/T0/B0/abc", "-----BEGIN " + "PRIVATE KEY-----", "/home/dev/run.sh", "sh ~/x && cp /Users/dev/.env .",
		"curl " + "--user deploy:" + "pw1 https://x", "curl " + "-u'deploy:" + "pw1' https://x",
		"curl " + "-u 123:" + "demo https://x", "curl " + "-sSu 1000:" + "1000 https://x", "curl " + "-u key1: https://x", "docker run --user 1:1 x curl " + "-u a:" + "pw1 https://x",
		"curl -fsSL https://x/docker " + "-u ci:" + "demo", "curl -o docker " + "-u ci:" + "demo https://x", "curl -fsSL https://x \\\n  " + "-uci:" + "demo", "curl https://x \\\r\n  " + "-sSu ci:" + "demo",
		"docker login x -u dev \\\n  " + "-p demo", "curl " + "-u \"ci bot:" + "demo\" https://x", "curl " + "-u'ci bot:" + "demo' https://x", "Don't run curl " + "-u 'ci bot:" + "demo' https://x",
		"curl " + "-U p:" + "pw1 https://x", "docker login " + "-u dev -p " + "pw1",
		"sudo -n docker login " + "-u ci -p " + "demo r.test", "sudo -E -u root docker login " + "-u ci -p" + "demo r.test", "timeout -k 5 30 /usr/bin/podman login " + "-u ci -p=" + "demo r.test",
		"bash -lc \"docker login " + "-u ci -p " + "demo r.test\"", "ssh -p 22 box docker login " + "-u ci -p " + "demo r.test", "helm registry login " + "-u ci -p " + "demo r.test",
		"docker login " + "-u docker -p " + "demo r.test", "docker login " + "-u run -p " + "demo r.test", "podman login " + "-u curl -p" + "demo r.test", "docker --context run login " + "-u exec -p " + "demo r.test",
		"curl -o docker x/run " + "-u ci:" + "demo https://x", "wget -O docker run " + "--user ci:" + "demo https://x", "sshpass " + "-p demo ssh box docker run x",
		"echo demo" + " | docker login -u ci --password-stdin r.test", "printf '%s' 'demo'" + " | sudo -n docker login --password-stdin r.test", "docker login -u ci --password-stdin r.test <<< " + "demo",
		"sudo -n curl " + "-u ci:" + "demo https://x", "wget -O docker " + "--user ci:" + "demo https://x", "sudo -n docker exec web curl " + "-u ci:" + "demo https://x", "sh -c 'curl " + "--user=me:" + "pw1 https://x'",
		"DB_" + "PASS=demo ./x", "export MYSQL_" + "PWD='demo'", "PG" + "PASS=demo psql", "REDIS_" + "AUTH=demo1234 ./x", "./x --db-" + "pass=demo", "./x --" + "pass demo", "db:\n  pa" + "ss: demo", `{"pa` + `ss":"demo"}`,
		"The password" + " is `demo`.", "Sign in as ada, the password" + " is demo123. Then wait.",
		"mysql -uroot " + "-pdemo < schema.sql", "docker compose exec -T db mysqldump " + "-pdemo app", "docker run --name mysql -p3306:3306 x && mysql " + "-p123456 app", "redis-cli " + "-a demo ping",
		"SIGNING_" + "KEY=" + hexKey, "curl -H 'X-Key: " + hexKey + "' https://x", "wandb login " + "--relogin " + hexKey, "snyk auth " + uuid, "az devops login <<< " + strings.Repeat("a1b2xyz4", 7),
		"curl https://discord.com/api/web" + "hooks/1/x", "curl https://a.webhook.office.com/web" + "hookb2/x",
	} {
		if unsafeToCopy(private) == "" {
			t.Errorf("%q would be copied", private)
		}
	}
	for _, plain := range []string{
		"A token must never reach the log. Ask before auth changes.", "npm ci && npm run build", "echo $GITHUB_TOKEN | wc -c", "TOKEN=$TOKEN ./x", "docs/rules.md",
		"git@github.com:example/calc.git", "https://github.com/example/calc.git", "claude-opus-5",
		"docker run -u 1000:1000 x", "docker run --user $(id -u):$(id -g) x", "curl " + "-u $NAME:" + "$PASS https://x", "systemctl --user start x",
		"echo \"$TOKEN\" | docker login -u ci --password-stdin r.test", "printf '%s' \"$TOKEN\" | docker login -u ci --password-stdin r.test", "docker login -u docker --password-stdin r.test < token.txt", "docker login --password-stdin r.test <<< \"$TOKEN\"",
		"git checkout " + hexKey, "uses: actions/checkout@" + hexKey, "docker pull x@sha256:" + hexKey + strings.Repeat("ab12cd34", 3), "echo '" + hexKey + "  x.tgz' | sha1sum -c", "The auth change is in commit " + hexKey, "xcrun simctl boot " + uuid,
		"npm test -- --pass-with-no-tests", "All tests must pass: run npm test first.", "PASS=1 BYPASS=yes ./x", "pass=$((pass+1))", "DB_PASS=$DB_PASS ./x", `{"tests":{"pass":12,"fail":0}}`, "[ \"$DB_PASS\" == \"$X\" ]", "PWD=/work ./x", "INIT_PWD=/work ./x", "AUTH=oauth2 AUTH_MODE=none ./x",
		"The password is required, and is stored in the vault.", "The password is sha256 hashed.", "docker run --name mysql -p3306:3306 mysql:8", "docker run --name mysql -p 127.0.0.1:3306:3306 mysql:8", "mysql -uroot -p app", "mysql -uroot -p\"$MYSQL\" app", "mkdir -p mysql", "redis-cli ping",
		"docker run --user app:app image", "sudo -- docker run --user app:app image", "sudo /usr/bin/docker run \\\n --user 1:1 x", "sudo -n docker run --user app:app image", "sudo -E docker compose -p shop run " + "-u node:" + "node web npm ci", "bash -c 'docker --context box exec --user app:app web ls'",
		"ssh -p 22 box docker run -p 80:80 --user app:app x", "sudo -n docker login -u ci -p \"$TOKEN\" r.test", "env A=b docker-compose run --user app:app web", "Don't forget: start it with docker run --user 1:1 x", "echo 'docker login' && docker run -p 80:80 x", "docker run -p 80:80 " + "-u app:" + "app image", "docker compose run " + "-u node:" + "node web npm ci", "curl " + "-u me https://x", "go test -run=A:B ./...", "git push -u origin work:main",
	} {
		if reason := unsafeToCopy(plain); reason != "" {
			t.Errorf("%q would stay behind: %s", plain, reason)
		}
	}
}

// One login in a setup command keeps the whole list here, and a container's
// user and group does not.
// The export cannot know every secret, so what it prints beside the file names
// no command: an agent can read it.
func TestConfigCopyDoesNotPrintSetupCommands(t *testing.T) {
	const command = "cat >.login <<END\nmarker-7c1\nEND"
	d := configDaemon{settings: map[string]any{}, config: map[string]any{"postCreate": []any{"npm ci", command}, "preRemove": []any{"make clean"}, "agentRules": "marker-7c1"}}
	d.serve(t)
	deps := Deps{ProcessAlive: func(int) bool { return true }}
	path := filepath.Join(t.TempDir(), "copy.json")
	out, errOut, err := executeCLI(t, deps, "config", "export", path)
	if err != nil {
		t.Fatalf("export: %v %s", err, errOut)
	}
	if file, _ := os.ReadFile(path); !strings.Contains(string(file), "marker-7c1") {
		t.Fatalf("the copy lacks the command:\n%s", file)
	}
	if !strings.Contains(out, "Setup commands copied") || !strings.Contains(out, "\n  Calc: 3\n") {
		t.Errorf("the export does not say that commands were copied:\n%s", out)
	}
	d.config = map[string]any{}
	imported, errOut, err := executeCLI(t, deps, "config", "import", path, "--dry-run")
	if err != nil {
		t.Fatalf("import: %v %s", err, errOut)
	}
	if !strings.Contains(imported, "Calc: postCreate\n") || !strings.Contains(imported, "Calc: agentRules\n") {
		t.Errorf("the import does not name what changes:\n%s", imported)
	}
	if strings.Contains(out+imported, "marker-7c1") || strings.Contains(out+imported, "npm ci") {
		t.Errorf("a command is printed:\n%s\n%s", out, imported)
	}
}

func TestConfigExportKnowsALoginFromAContainersUser(t *testing.T) {
	export := func(commands ...any) (string, configCopy) {
		t.Helper()
		d := configDaemon{settings: map[string]any{"localOnly": true, "localOnlyForced": true}, config: map[string]any{"postCreate": commands}}
		d.serve(t)
		out, errOut, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "config", "export")
		if err != nil {
			t.Fatalf("export: %v %s", err, errOut)
		}
		var file configCopy
		if err := json.Unmarshal([]byte(out), &file); err != nil {
			t.Fatal(err)
		}
		return out, file
	}
	out, file := export("npm ci", "curl "+"-u 123:"+"demo https://example.test/bootstrap")
	if strings.Contains(out, "demo") || len(file.Projects[0].Config.PostCreate) > 0 || !strings.Contains(strings.Join(file.NotCopied, "\n"), "postCreate") {
		t.Errorf("the login is in the export, or what is missing is not said:\n%s", out)
	}
	if strings.Contains(out, "localOnly") {
		t.Errorf("another computer would get this one's choice for privacy:\n%s", out)
	}
	for _, login := range []string{"sudo -n docker login " + "-u ci -p " + "demo registry.example.test", "docker login " + "-u docker -p " + "demo registry.example.test"} {
		if out, file = export("npm ci", login); strings.Contains(out, "demo") || len(file.Projects[0].Config.PostCreate) > 0 {
			t.Errorf("the login is in the export:\n%s", out)
		}
	}
	want := []string{"npm ci", "sudo -n docker run --user app:app image", "docker run --user app:app image"}
	if out, file = export(want[0], want[1], want[2]); !slices.Equal(file.Projects[0].Config.PostCreate, want) {
		t.Errorf("the export has not all three commands:\n%s", out)
	}
}

func TestConfigImportSetsOnlyWhatDiffers(t *testing.T) {
	d := configDaemon{
		settings: map[string]any{"skillSharing": false, "backgroundCi": true},
		config:   map[string]any{"env": map[string]any{"KEEP": "mine"}, "defaultBranch": "main", "identity": map[string]any{"color": "blue"}},
	}
	d.serve(t)
	path := filepath.Join(t.TempDir(), "copy.json")
	if err := os.WriteFile(path, []byte(`{"version":1,"settings":{"skillSharing":true,"backgroundCi":true,"futureSetting":1,"localOnly":true,"harnessDefaults":{"codex":{"defaultModel":"gpt-5"}}},
		"projects":[{"name":"Calc","repo":"github.com/example/calc","config":{"defaultBranch":"main","agentRules":"Keep it small."},"identity":{"name":"Ada"}},
			{"name":"Other","repo":"github.com/example/other","config":{}}],"notCopied":["Calc: environment variables API_KEY"]}`), 0o600); err != nil {
		t.Fatal(err)
	}
	deps := Deps{ProcessAlive: func(int) bool { return true }}
	run := func(args ...string) string {
		t.Helper()
		out, errOut, err := executeCLI(t, deps, append([]string{"config", "import", path}, args...)...)
		if err != nil {
			t.Fatalf("import %v: %v %s", args, err, errOut)
		}
		return out
	}

	out := run("--dry-run")
	if len(d.writes) != 0 {
		t.Fatalf("a dry run wrote %v", d.writes)
	}
	for _, want := range []string{"Would change:", "skillSharing: false to true", `codex defaultModel: not set to "gpt-5"`, "Calc: agentRules", "Calc: identity", "Already the same: 2", "Other", "API_KEY", "futureSetting"} {
		if !strings.Contains(out, want) {
			t.Errorf("the dry run does not mention %q:\n%s", want, out)
		}
	}

	run()
	if len(d.writes) != 4 {
		t.Errorf("writes = %v, want one for each of the 4 changes", d.writes)
	}
	if env, _ := d.config["env"].(map[string]any); env["KEEP"] != "mine" || d.config["agentRules"] != "Keep it small." {
		t.Errorf("project config after the import = %v", d.config)
	}
	d.config["identity"] = map[string]any{"name": "Ada", "color": "blue"}
	d.writes = nil
	if out := run(); len(d.writes) != 0 || !strings.Contains(out, "Nothing to change.") {
		t.Errorf("a second import wrote %v:\n%s", d.writes, out)
	}

	if err := os.WriteFile(path, []byte(`{"version":1,"settings":{"archiveOnMerge":true},"projects":[]}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if out, _, err := executeCLI(t, deps, "config", "import", path); err == nil || !strings.Contains(out, "archiveOnMerge: cannot save") {
		t.Errorf("a setting that was not saved: %v\n%s", err, out)
	}
	if err := os.WriteFile(path, []byte(`{"version":2}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, _, err := executeCLI(t, deps, "config", "import", path); err == nil || !strings.Contains(err.Error(), "update Orchestrator") {
		t.Errorf("a newer file: %v", err)
	}
}
