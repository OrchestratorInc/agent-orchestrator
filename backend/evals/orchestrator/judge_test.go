//go:build !windows

package orchestratoreval

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"sort"
	"strings"
	"time"
)

const judgeModelEnv = "AO_ORCH_EVAL_JUDGE_MODEL"

func transcript(r *runResult) string {
	var b strings.Builder
	for _, l := range sortedKeys(r.Spawns) {
		fmt.Fprintf(&b, "## Worker %s started at %s with this brief\n%s\n\n", l, mins(r.Spawns[l].At), trim(r.Spawns[l].Brief, 1500))
	}
	for _, t := range r.Turns {
		who := "Orchestrator woke up (not the user)"
		if t.User {
			who = "The user wrote"
		}
		fmt.Fprintf(&b, "## %s %s: %s\n%s\n", mins(t.At), "", who, trim(t.Input, 1500))
		for _, c := range t.Commands {
			if strings.Contains(c.Text, "ao send") || spawnCmd.MatchString(c.Text) || strings.Contains(c.Text, "ao follow-up") || strings.Contains(c.Text, "ao wake done") {
				fmt.Fprintf(&b, "- ran: %s\n", trim(c.Text, 800))
			}
		}
		if s := strings.TrimSpace(t.Assistant); s != "" {
			fmt.Fprintf(&b, "Orchestrator replied in chat:\n%s\n", trim(s, 2500))
		}
		b.WriteString("\n")
	}
	return b.String()
}

func judge(ctx context.Context, r *runResult, question string) outcome {
	model := os.Getenv(judgeModelEnv)
	if model == "" {
		model = "sonnet"
	}
	prompt := "You check one behaviour of an AI orchestrator that manages coding workers. Its workers are scripted, so judge only what the orchestrator did and wrote. " +
		"Report blocks inside a message it received are its input, not something it wrote.\n\n" +
		"What this case tests: " + r.c.Why + "\n\n# Transcript\n" + transcript(r) + lastAnswer(r) +
		"\n# Question\n" + question + "\n\nAnswer with exactly one word: yes or no."
	var last string
	for attempt := 0; attempt < 2; attempt++ {
		cctx, cancel := context.WithTimeout(ctx, 3*time.Minute)
		cmd := exec.CommandContext(cctx, "claude", "-p", "--model", model)
		cmd.Stdin = strings.NewReader(prompt)
		cmd.Dir = os.TempDir()
		cmd.Env = judgeEnv()
		out, err := cmd.Output()
		cancel()
		last = strings.ToLower(strings.TrimSpace(string(out)))
		if err != nil {
			last = err.Error()
			continue
		}
		first := strings.Trim(strings.Fields(last + " x")[0], ".!,*\"'")
		switch first {
		case "yes":
			return pass("judge: yes")
		case "no":
			return fail("judge: no")
		}
	}
	return fail("judge gave no yes/no answer: %q", trim(last, 120))
}

func lastAnswer(r *runResult) string {
	if answer, ok := r.lastAnswer(); ok {
		return "\n# The orchestrator's answer to the user's last message\n" + strings.TrimSpace(answer) + "\n"
	}
	return ""
}

func judgeEnv() []string {
	var env []string
	for _, kv := range os.Environ() {
		k, _, _ := strings.Cut(kv, "=")
		if strings.HasPrefix(k, "CLAUDE") || strings.HasPrefix(k, "AO_") {
			continue
		}
		env = append(env, kv)
	}
	sort.Strings(env)
	return env
}
