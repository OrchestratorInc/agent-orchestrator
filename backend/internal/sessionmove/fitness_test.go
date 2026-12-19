package sessionmove

import (
	"slices"
	"strings"
	"testing"
)

const (
	fitHome     = "/Users/dev"
	fitWorktree = "/Users/dev/.ao/worktrees/app/app-3"
)

func fitScan(texts ...FitnessText) FitnessScan {
	return FitnessScan{
		Worktree: fitWorktree,
		Roots:    []string{"/Users/dev/code/app"},
		Home:     fitHome,
		DataDir:  "/Users/dev/.ao",
		TempDirs: []string{"/var/folders/xy/T"},
		Texts:    texts,
	}
}

func task(text string) FitnessText    { return FitnessText{Source: FitnessFromTask, Text: text} }
func command(text string) FitnessText { return FitnessText{Source: FitnessFromCommand, Text: text} }

func tool(name, text string) FitnessText {
	return FitnessText{Source: FitnessFromTool, Tool: name, Text: text}
}

func codes(f Fitness) []string {
	out := make([]string, 0, len(f.Findings))
	for _, finding := range f.Findings {
		out = append(out, finding.Code+":"+string(finding.Severity))
	}
	return out
}

func samples(f Fitness, code string) []string {
	for _, finding := range f.Findings {
		if finding.Code == code {
			out := make([]string, 0, len(finding.Evidence))
			for _, e := range finding.Evidence {
				out = append(out, e.Sample)
			}
			return out
		}
	}
	return nil
}

func TestScanFitness(t *testing.T) {
	for _, tc := range []struct {
		name    string
		scan    FitnessScan
		verdict FitnessVerdict
		codes   []string
		code    string
		samples []string
	}{
		{name: "nothing outside the worktree", scan: fitScan(task("Fix the login redirect"), command("go test ./... && git status")), verdict: FitnessOK},
		{name: "a script run from the home folder", scan: fitScan(command("bash ~/x/scripts/run.sh --all")), verdict: FitnessBlock,
			codes: []string{"outside_run:block"}, code: FindingOutsideRun, samples: []string{"~/x/scripts/run.sh"}},
		{name: "a script run by its path", scan: fitScan(command("cd /Users/dev/ops && /Users/dev/ops/deploy.sh")), verdict: FitnessBlock,
			codes: []string{"outside_run:block"}, code: FindingOutsideRun, samples: []string{"~/ops", "~/ops/deploy.sh"}},
		{name: "temporary files", scan: fitScan(command("mkdir -p /tmp/x && cp out.json /tmp/x/ && ls /var/folders/xy/T/y 2>/dev/null")), verdict: FitnessOK},
		{name: "paths inside the worktree, relative or absolute", scan: fitScan(task("Edit src/app.ts and "+fitWorktree+"/README.md"), command("cat ./src/app.ts > "+fitWorktree+"/out.txt")), verdict: FitnessOK},
		{name: "the project's own checkout", scan: fitScan(task("Compare with /Users/dev/code/app/src/old.ts")), verdict: FitnessOK},
		{name: "AO's data folder and artifacts", scan: fitScan(command("cp report.html /Users/dev/.ao/artifacts/app-3/report.html"), task("See ~/.ao/artifacts/app-3/plan.md")), verdict: FitnessOK},
		{name: "agents' own state and toolchains", scan: fitScan(tool("Read", "/Users/dev/.claude/skills/x/SKILL.md"), command("ls ~/.cache/go-build ~/go/pkg/mod")), verdict: FitnessOK},
		{name: "a key named by the task", scan: fitScan(task("Read the key at $HOME/.config/app/key and call the API")), verdict: FitnessBlock,
			codes: []string{"local_key_file:block"}, code: FindingLocalKeyFile, samples: []string{"~/.config/app/key"}},
		{name: "a file the task names in the home folder", scan: fitScan(task("Follow the plan in ~/notes/plan.md")), verdict: FitnessBlock,
			codes: []string{"outside_task:block"}, code: FindingOutsideTask, samples: []string{"~/notes/plan.md"}},
		{name: "a file the task names on another disk", scan: fitScan(task("Import /Volumes/Backup/export.csv")), verdict: FitnessWarn,
			codes: []string{"outside_task:warn"}},
		{name: "API routes and URLs are not files", scan: fitScan(task("Add GET /api/v1/users and link https://example.com/docs/setup")), verdict: FitnessOK},
		{name: "a file read outside the repository", scan: fitScan(command("cat ~/code/shared/schema.sql")), verdict: FitnessWarn,
			codes: []string{"outside_read:warn"}, code: FindingOutsideRead, samples: []string{"~/code/shared/schema.sql"}},
		{name: "files written outside the repository", scan: fitScan(command("pg_dump app > ~/backups/app.sql"), command("tar -czf /Volumes/Backup/app.tgz dist")), verdict: FitnessBlock,
			codes: []string{"outside_write:block"}, code: FindingOutsideWrite, samples: []string{"~/backups/app.sql", "/Volumes/Backup/app.tgz"}},
		{name: "a database on localhost", scan: fitScan(task("The database runs at localhost:5432")), verdict: FitnessWarn,
			codes: []string{"local_service:warn"}, code: FindingLocalService, samples: []string{"localhost:5432"}},
		{name: "a database client against localhost", scan: fitScan(command("psql -h localhost -U app -c 'select 1'")), verdict: FitnessWarn, codes: []string{"local_service:warn"}},
		{name: "a machine on the local network", scan: fitScan(command("ssh deploy@192.168.1.20 uptime"), task("Copy it to smb://nas.local/share")), verdict: FitnessWarn,
			codes: []string{"local_service:warn"}, code: FindingLocalService, samples: []string{"192.168.1.20", "nas.local"}},
		{name: "its own development server", scan: fitScan(command("npm run dev & sleep 3; curl -s http://localhost:3000/health"), task("Open http://localhost:5173 and check .env.local loads")), verdict: FitnessOK},
		{name: "a key from the environment", scan: fitScan(command(`curl -H "Authorization: Bearer $BACKUP_API_KEY" https://api.example.com`)), verdict: FitnessWarn,
			codes: []string{"key_env:warn"}, code: FindingKeyEnv, samples: []string{"BACKUP_API_KEY"}},
		{name: "keys AO Cloud supplies", scan: fitScan(command(`gh api -H "Authorization: token $GITHUB_TOKEN" /user`)), verdict: FitnessOK},
		{name: "a key from the environment with a secret env file", scan: func() FitnessScan {
			s := fitScan(task("Use STRIPE_SECRET_KEY for the test charge"))
			s.SecretEnvFiles = []string{".env.local"}
			return s
		}(), verdict: FitnessBlock, codes: []string{"key_env:block", "secret_env_file:warn"}},
		{name: "project environment and links", scan: func() FitnessScan {
			s := fitScan(command("npm test"))
			s.ProjectEnv = []string{"DATABASE_URL", "AO_PROJECT_ID"}
			s.Symlinks = []string{"node_modules"}
			return s
		}(), verdict: FitnessWarn, codes: []string{"project_env:warn", "project_symlink:warn"}, code: FindingProjectEnv, samples: []string{"DATABASE_URL"}},
		{name: "a key the project's environment holds", scan: func() FitnessScan {
			s := fitScan(command(`node sync.js --token "$SYNC_TOKEN"`))
			s.ProjectEnv = []string{"SYNC_TOKEN"}
			return s
		}(), verdict: FitnessBlock, codes: []string{"key_env:block", "project_env:warn"}},
		{name: "a scheduled step in the task", scan: fitScan(task("Run the sync every night and report")), verdict: FitnessWarn,
			codes: []string{"scheduled_step:warn"}, code: FindingScheduledStep, samples: []string{"every night"}},
		{name: "a scheduler and a background loop", scan: fitScan(command("crontab -l"), command("nohup ./watch.sh &"), command("while true; do make check; sleep 60; done")), verdict: FitnessWarn,
			codes: []string{"scheduled_step:warn"}, code: FindingScheduledStep, samples: []string{"crontab", "nohup", "while true … sleep"}},
		{name: "terminal tool calls", scan: fitScan(tool("Read", "/Users/dev/notes/todo.md"), tool("Edit", "/Users/dev/notes/todo.md"), tool("Bash", "python3 ~/tools/gen.py")), verdict: FitnessBlock,
			codes: []string{"outside_run:block", "outside_write:block", "outside_read:warn"}},
		{name: "a file change outside the repository", scan: fitScan(FitnessText{Source: FitnessFromFileChange, Text: "src/a.ts\n/Users/dev/Desktop/out.txt"}), verdict: FitnessBlock,
			codes: []string{"outside_write:block"}, code: FindingOutsideWrite, samples: []string{"~/Desktop/out.txt"}},
		{name: "redirections to the null device", scan: fitScan(command("make 2>&1 | tee build.log >/dev/null")), verdict: FitnessOK},
		{name: "a runner handing off to a script", scan: fitScan(command("npx tsx ~/scripts/seed.ts --dry-run")), verdict: FitnessBlock,
			codes: []string{"outside_run:block"}, code: FindingOutsideRun, samples: []string{"~/scripts/seed.ts"}},
		{name: "a shell running a command string", scan: fitScan(command(`bash -lc "cd ~/ops && ./run.sh"`)), verdict: FitnessBlock,
			codes: []string{"outside_run:block"}, code: FindingOutsideRun, samples: []string{"~/ops"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got := ScanFitness(tc.scan)
			if got.Verdict != tc.verdict {
				t.Fatalf("verdict = %s, want %s; findings %v", got.Verdict, tc.verdict, got.Findings)
			}
			if tc.codes != nil && !slices.Equal(codes(got), tc.codes) {
				t.Fatalf("findings = %v, want %v", codes(got), tc.codes)
			}
			if tc.code != "" && !slices.Equal(samples(got, tc.code), tc.samples) {
				t.Fatalf("%s evidence = %q, want %q", tc.code, samples(got, tc.code), tc.samples)
			}
		})
	}
}

// The incident this check exists for: a worker that runs scripts in a
// project folder in the home folder, reads an API key stored there and
// writes backups outside its repository must never look fit for the cloud.
func TestScanFitnessBlocksAWorkerThatNeedsThisComputer(t *testing.T) {
	got := ScanFitness(fitScan(
		task("Back up the production database every night: run ~/ops/backup/run-backup.sh with the API key in ~/ops/backup/.api_key, then copy the dumps to ~/backups/db."),
		command("bash ~/ops/backup/run-backup.sh --target prod"),
		command("export BACKUP_API_KEY=$(cat ~/ops/backup/.api_key)"),
		command("cp /tmp/prod-2026-12-17.sql.gz ~/backups/db/"),
	))
	if got.Verdict != FitnessBlock {
		t.Fatalf("verdict = %s, want block: %v", got.Verdict, got.Findings)
	}
	want := map[string][]string{
		FindingOutsideRun:   {"~/ops/backup/run-backup.sh"},
		FindingLocalKeyFile: {"~/ops/backup/.api_key"},
		FindingOutsideWrite: {"~/backups/db"},
	}
	for code, evidence := range want {
		got := samples(got, code)
		for _, sample := range evidence {
			if !slices.Contains(got, sample) {
				t.Errorf("%s evidence = %q, want it to name %q", code, got, sample)
			}
		}
	}
	for _, finding := range got.Findings {
		if finding.Summary == "" || finding.Remedy == "" {
			t.Errorf("finding %s has no summary or remedy", finding.Code)
		}
	}
	if got.Touches < 3 {
		t.Errorf("touches = %d, want the three places it used", got.Touches)
	}
}

func TestScanFitnessReadsWindowsPaths(t *testing.T) {
	got := ScanFitness(FitnessScan{
		Worktree: `C:\Users\Dev\.ao\worktrees\app\app-3`,
		Home:     `C:\Users\Dev`,
		Texts: []FitnessText{
			command(`powershell -File C:\Users\Dev\ops\backup.ps1`),
			command(`type c:\users\dev\.ao\worktrees\app\app-3\README.md`),
			task(`Read %USERPROFILE%\Documents\spec.docx and C:\Windows\System32\drivers\etc\hosts`),
		},
	})
	if got.Verdict != FitnessBlock {
		t.Fatalf("verdict = %s: %v", got.Verdict, got.Findings)
	}
	if run := samples(got, FindingOutsideRun); !slices.Equal(run, []string{`~\ops\backup.ps1`}) {
		t.Fatalf("outside_run evidence = %q", run)
	}
	if named := samples(got, FindingOutsideTask); !slices.Equal(named, []string{`~\Documents\spec.docx`}) {
		t.Fatalf("outside_task evidence = %q", named)
	}
}

// Evidence goes to the app, telemetry-free, and into agents' output: it
// writes the home folder as ~, never the account's real path.
func TestScanFitnessNeverShowsTheHomeFolder(t *testing.T) {
	got := ScanFitness(fitScan(
		task("Use /Users/dev/ops/x.sh, $HOME/ops/y.sh, ${HOME}/keys/api.pem and ~/ops/z.sh"),
		command("/Users/dev/ops/x.sh > /Users/dev/out/log.txt"),
		tool("Write", "/Users/dev/Desktop/notes.md"),
	))
	if len(got.Findings) == 0 {
		t.Fatal("no findings")
	}
	for _, finding := range got.Findings {
		for _, e := range finding.Evidence {
			if strings.Contains(e.Sample, fitHome) || strings.Contains(e.Sample, homePlaceholder) {
				t.Errorf("%s evidence %q shows the home folder", finding.Code, e.Sample)
			}
			if !strings.HasPrefix(e.Sample, "~/") {
				t.Errorf("%s evidence %q does not start at ~", finding.Code, e.Sample)
			}
		}
	}
	if placeholder := ScanFitness(FitnessScan{Worktree: fitWorktree, Texts: []FitnessText{task("Run ~/ops/x.sh")}}); !slices.Equal(samples(placeholder, FindingOutsideTask), []string{"~/ops/x.sh"}) {
		t.Fatalf("without a home folder, evidence = %v", placeholder.Findings)
	}
}

func TestScanFitnessBoundsItsEvidence(t *testing.T) {
	var texts []FitnessText
	for i := range 20 {
		texts = append(texts, command("cat ~/data/"+string(rune('a'+i))+"-"+strings.Repeat("x", 200)))
	}
	got := ScanFitness(fitScan(texts...))
	evidence := samples(got, FindingOutsideRead)
	if len(evidence) != maxFitnessSamples {
		t.Fatalf("evidence = %d samples, want %d", len(evidence), maxFitnessSamples)
	}
	for _, sample := range evidence {
		if len(sample) > maxFitnessSampleChars+len("…") {
			t.Fatalf("sample of %d bytes", len(sample))
		}
	}
	if got.Touches != 20 {
		t.Fatalf("touches = %d, want 20", got.Touches)
	}
}
