package shellterm

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestCueCommandInput(t *testing.T) {
	command := "printf '%s\\n' 'left\tright'\n# '\"雪\r\n"
	for _, shell := range []string{"bash", "zsh", "sh", "fish", "bash.exe", "sh.exe", "pwsh.exe", "powershell.exe"} {
		t.Run(shell, func(t *testing.T) {
			delivery, err := prepareCueCommand(t.TempDir(), []string{filepath.Join("shells", shell)}, command)
			if err != nil {
				t.Fatal(err)
			}
			defer delivery.cleanup()
			payload, err := os.ReadFile(delivery.file)
			if err != nil || !strings.HasSuffix(string(payload), cueEvaluationSuffix([]string{shell}, command)) {
				t.Fatalf("payload = %q, err = %v, want exact evaluated command %q", payload, err, command)
			}
			if strings.ContainsAny(delivery.input, "\t\r\n") || strings.Contains(delivery.input, "left") || !strings.Contains(delivery.input, "command") {
				t.Fatalf("input is not a single-line file dispatcher: %q", delivery.input)
			}
		})
	}
	for _, argv := range [][]string{nil, {"cmd.exe"}, {"unknown"}} {
		delivery, err := prepareCueCommand(t.TempDir(), argv, command)
		if err != nil || delivery.input != command || delivery.file != "" {
			t.Fatalf("legacy shell %v: delivery = %+v, err = %v", argv, delivery, err)
		}
	}
}

func cueEvaluationSuffix(argv []string, command string) string {
	switch strings.ToLower(filepath.Base(argv[0])) {
	case "fish":
		return "if status is-interactive-job-control\n" +
			"function _ao_cue_job_control --on-event fish_prompt\n" +
			"status job-control interactive\nfunctions --erase _ao_cue_job_control\nend\n" +
			"status job-control full\nend\n" +
			"eval " + fishSingleQuote("set -e AO_CUE_COMMAND; "+command) + "\n"
	case "pwsh.exe", "powershell.exe":
		return "Invoke-Expression " + powershellSingleQuote("Remove-Item Env:AO_CUE_COMMAND -ErrorAction SilentlyContinue; "+command) + "\n"
	default:
		return "eval " + shellSingleQuote("unset AO_CUE_COMMAND; "+command) + "\n"
	}
}

func TestPowershellSingleQuoteDoublesTypographicQuotes(t *testing.T) {
	if got, want := powershellSingleQuote(`C:\Users\O’Brien\‘a‚b‛'c`), `'C:\Users\O’’Brien\‘‘a‚‚b‛‛''c'`; got != want {
		t.Fatalf("powershellSingleQuote = %q, want %q", got, want)
	}
	delivery, err := prepareCueCommand(filepath.Join(t.TempDir(), "O’Brien"), []string{"pwsh.exe"}, "echo hi")
	if err != nil {
		t.Fatal(err)
	}
	defer delivery.cleanup()
	escape := strings.NewReplacer("'", "''", "‘", "‘‘", "’", "’’", "‚", "‚‚", "‛", "‛‛")
	if strings.Count(delivery.input, "'"+escape.Replace(delivery.file)+"'") != 2 {
		t.Fatalf("cue input does not escape the curly apostrophe: %q", delivery.input)
	}
}
