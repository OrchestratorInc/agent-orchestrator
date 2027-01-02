package shellterm

import (
	"context"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"

	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

const cueBashRC = `if [ -f ~/.bashrc ]; then . ~/.bashrc || :; fi
case "${PROMPT_COMMAND[*]-}" in
*AO_CUE_READY_SENT*) ;;
*)
if [[ "$(declare -p PROMPT_COMMAND 2>/dev/null)" == "declare -a"* ]] && (( BASH_VERSINFO[0] * 100 + BASH_VERSINFO[1] >= 501 )); then
PROMPT_COMMAND+=("${AO_CUE_HOOK-}")
else
PROMPT_COMMAND="${PROMPT_COMMAND:+$PROMPT_COMMAND
}${AO_CUE_HOOK-}"
fi ;;
esac
unset AO_CUE_HOOK
`

func writeCueBashRC(dir string) (string, error) {
	f, err := os.CreateTemp(dir, "bashrc-*")
	if err != nil {
		return "", err
	}
	defer func() { _ = os.Remove(f.Name()) }()
	_, err = f.WriteString(cueBashRC)
	if err := errors.Join(err, f.Close()); err != nil {
		return "", err
	}
	path := filepath.Join(dir, "bashrc")
	return path, os.Rename(f.Name(), path)
}

// cueShellReadiness installs a one-shot startup signal. It never sends input
// before the shell itself has reached its first prompt.
type cueShellReadiness struct {
	argv    []string
	env     map[string]string
	file    string
	autorun bool
	cleanup func()
}

func shellSingleQuote(value string) string {
	return "'" + strings.ReplaceAll(value, "'", "'\\''") + "'"
}

var powershellQuoteEscaper = strings.NewReplacer("'", "''", "‘", "‘‘", "’", "’’", "‚", "‚‚", "‛", "‛‛")

func powershellSingleQuote(value string) string {
	return "'" + powershellQuoteEscaper.Replace(value) + "'"
}

func prepareCueShellReadiness(dataDir string, argv []string, env map[string]string) (cueShellReadiness, error) {
	return prepareCueShell(dataDir, argv, env, "")
}

// prepareCueShell also runs commandFile from the first-prompt hook in fish,
// bash and zsh, so the command starts with nothing typed at the prompt.
func prepareCueShell(dataDir string, argv []string, env map[string]string, commandFile string) (cueShellReadiness, error) {
	getenv := func(key string) string {
		if value, ok := env[key]; ok {
			return value
		}
		return os.Getenv(key)
	}
	result := cueShellReadiness{argv: append([]string(nil), argv...), env: map[string]string{}, cleanup: func() {}}
	if len(argv) == 0 {
		return result, nil
	}
	name := strings.ToLower(filepath.Base(argv[0]))
	if runtime.GOOS == "windows" {
		switch name {
		case "bash.exe", "sh.exe", "pwsh.exe", "powershell.exe", "cmd.exe":
		default:
			return result, nil
		}
	} else {
		switch name {
		case "bash", "zsh", "sh", "fish":
		default:
			return result, nil
		}
	}
	dir := filepath.Join(dataDir, "cue-readiness")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return result, errors.Errorf("prepare cue shell readiness: %w", err)
	}
	f, err := os.CreateTemp(dir, "ready-*")
	if err != nil {
		return result, errors.Errorf("prepare cue shell readiness: %w", err)
	}
	result.file = f.Name()
	result.env["AO_CUE_READY_FILE"] = result.file
	_ = f.Close()
	result.cleanup = func() { _ = os.Remove(result.file) }
	switch name {
	case "fish":
		// Fish evaluates init commands after the user's configuration. Register
		// a one-shot prompt event without replacing their prompt or startup files.
		script := "function _ao_cue_ready --on-event fish_prompt; " +
			"printf ready > \"$AO_CUE_READY_FILE\"; functions --erase _ao_cue_ready; end"
		if commandFile != "" {
			// A job started from a fish event cannot take the terminal, so run it from the init command itself.
			script = "set -g fish_greeting; printf ready > \"$AO_CUE_READY_FILE\"; " +
				"test -f " + fishSingleQuote(commandFile) + "; and source " + fishSingleQuote(commandFile)
			result.autorun = true
		}
		result.argv = append(result.argv, "--init-command", script)
	case "bash", "bash.exe":
		// Bash runs PROMPT_COMMAND immediately before rendering the first prompt.
		// The rcfile restores the hook when ~/.bashrc replaces it.
		run := ""
		if commandFile != "" && runtime.GOOS != "windows" {
			run = " if [ -f " + shellSingleQuote(commandFile) + " ]; then . " + shellSingleQuote(commandFile) + "; fi;"
			result.autorun = true
		}
		hook := "if [ -z \"${AO_CUE_READY_SENT-}\" ]; then printf ready > " + shellSingleQuote(result.file) + "; AO_CUE_READY_SENT=1;" + run + " fi"
		if runtime.GOOS != "windows" {
			rcfile, err := writeCueBashRC(dir)
			if err != nil {
				result.cleanup()
				return cueShellReadiness{}, errors.Errorf("prepare cue shell readiness: %w", err)
			}
			result.argv = append([]string{argv[0], "--rcfile", rcfile}, argv[1:]...)
			result.env["AO_CUE_HOOK"] = hook
		}
		if previous := getenv("PROMPT_COMMAND"); previous != "" {
			hook = previous + "; " + hook
		}
		result.env["PROMPT_COMMAND"] = hook
	case "sh", "sh.exe":
		// An interactive POSIX sh reads ENV before its first prompt.
		profile := result.file + ".env"
		content := ""
		if previous := getenv("ENV"); previous != "" {
			content = ". " + shellSingleQuote(previous) + "\n"
		}
		content += "printf ready > " + shellSingleQuote(result.file) + "\n"
		if err := os.WriteFile(profile, []byte(content), 0o600); err != nil {
			result.cleanup()
			return cueShellReadiness{}, err
		}
		result.env["ENV"] = profile
		result.cleanup = func() { _ = os.Remove(result.file); _ = os.Remove(profile) }
	case "zsh":
		// Source the user's original startup files before installing a one-shot
		// precmd hook. Restore ZDOTDIR for subsequent shells.
		wrapper := result.file + ".zsh"
		if err := os.Mkdir(wrapper, 0o700); err != nil {
			result.cleanup()
			return cueShellReadiness{}, err
		}
		original := getenv("ZDOTDIR")
		if original == "" {
			original = getenv("HOME")
		}
		// ZDOTDIR may hold AO's login-shell wrappers, which run the user's own
		// files and keep AO's ao first. The shell still ends on the user's own:
		// the one the wrappers saw last, since a ~/.zshenv may set it.
		handBack := "ZDOTDIR=\"$AO_USER_ZDOTDIR\"\n"
		if _, wrapped := env["AO_USER_ZDOTDIR"]; !wrapped {
			if user := getenv("ZDOTDIR"); user == "" {
				handBack = "unset ZDOTDIR\n"
			} else {
				handBack = "export ZDOTDIR=" + shellSingleQuote(user) + "\n"
			}
		}
		for _, file := range []string{".zshenv", ".zshrc"} {
			content := "if [[ -f " + shellSingleQuote(filepath.Join(original, file)) + " ]]; then source " + shellSingleQuote(filepath.Join(original, file)) + "; fi\n"
			if file == ".zshenv" {
				content += "export ZDOTDIR=" + shellSingleQuote(wrapper) + "\n"
			}
			if file == ".zshrc" {
				run := ""
				if commandFile != "" {
					run = " [[ -f " + shellSingleQuote(commandFile) + " ]] && . " + shellSingleQuote(commandFile) + ";"
					result.autorun = true
				}
				content += "function _ao_cue_ready { print -rn -- ready > " + shellSingleQuote(result.file) + "; precmd_functions=(${precmd_functions:#_ao_cue_ready});" + run + " }\n"
				content += "precmd_functions+=(_ao_cue_ready)\n"
				content += handBack
			}
			if err := os.WriteFile(filepath.Join(wrapper, file), []byte(content), 0o600); err != nil {
				_ = os.RemoveAll(wrapper)
				result.cleanup()
				return cueShellReadiness{}, err
			}
		}
		result.env["ZDOTDIR"] = wrapper
		result.cleanup = func() { _ = os.Remove(result.file); _ = os.RemoveAll(wrapper) }
	case "pwsh.exe", "powershell.exe":
		// -Command runs after the profile; preserve the user's prompt function.
		file := powershellSingleQuote(result.file)
		script := "$global:aoCueOriginalPrompt = (Get-Command prompt -CommandType Function).ScriptBlock; " +
			"function global:prompt { if (-not $global:aoCueReadySent) { " +
			"Set-Content -LiteralPath " + file + " -Value ready -NoNewline; $global:aoCueReadySent = $true }; " +
			"& $global:aoCueOriginalPrompt }"
		result.argv = append(result.argv, "-NoExit", "-Command", script)
	case "cmd.exe":
		// /K runs a tiny script after cmd AutoRun and remains interactive. Keep
		// the redirection inside the script so go-pty need only quote its path.
		script := result.file + ".cmd"
		if err := os.WriteFile(script, []byte("@echo off\r\necho ready>\""+result.file+"\"\r\n"), 0o600); err != nil {
			result.cleanup()
			return cueShellReadiness{}, err
		}
		result.argv = append(result.argv, "/K", script)
		result.cleanup = func() { _ = os.Remove(result.file); _ = os.Remove(script) }
	}
	return result, nil
}

var cueShellReadyTimeout = 10 * time.Second

func (s *Service) waitForCueShellReady(ctx context.Context, handle ports.RuntimeHandle, file string) error {
	if file == "" {
		return apierr.Conflict("CUE_SHELL_NOT_READY", "Orchestrator cannot verify that this shell is ready; the terminal remains open for manual use", nil)
	}
	waitCtx, cancel := context.WithTimeout(ctx, cueShellReadyTimeout)
	defer cancel()
	ticker := time.NewTicker(initialInputPollInterval)
	defer ticker.Stop()
	for {
		if data, err := os.ReadFile(file); err == nil && strings.TrimSpace(string(data)) == "ready" {
			return nil
		}
		alive, err := s.runtime.IsChildAlive(waitCtx, handle)
		if err == nil && !alive {
			return apierr.Conflict("CUE_SHELL_NOT_READY", "The shell exited before it was ready; the terminal remains open for inspection", nil)
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-waitCtx.Done():
			// Parent cancellation also closes waitCtx; preserve the caller's error.
			if err := ctx.Err(); err != nil {
				return err
			}
			return apierr.Conflict("CUE_SHELL_NOT_READY", "The shell did not become ready; the terminal remains open for manual use", nil)
		case <-ticker.C:
		}
	}
}
