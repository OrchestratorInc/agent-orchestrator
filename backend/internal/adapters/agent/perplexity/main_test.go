package perplexity

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

const (
	fakeDirEnv     = "AO_FAKE_PERPLEXITY_DIR"
	fakeCommandEnv = "AO_FAKE_PERPLEXITY_COMMAND"
)

func TestMain(m *testing.M) {
	if os.Getenv(fakeCommandEnv) != "" {
		time.Sleep(30 * time.Second)
		os.Exit(0)
	}
	if dir := os.Getenv(fakeDirEnv); dir != "" {
		os.Exit(runFakePerplexity(dir, os.Args[1:]))
	}
	os.Exit(m.Run())
}

func runFakePerplexity(dir string, args []string) int {
	call := strings.Join(args, " ")
	if f, err := os.OpenFile(filepath.Join(dir, "calls.log"), os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600); err == nil { //nolint:gosec // test-only path
		_, _ = fmt.Fprintln(f, call)
		_ = f.Close()
	}
	known, _ := os.ReadFile(filepath.Join(dir, "known-session")) //nolint:gosec // test-only path
	switch {
	case call == "--version":
		fmt.Println("perplexity 2026.12.23.1797984783+5211dfa")
	case os.Getenv(homeEnv) == "offline":
		fmt.Println(`{"error":"Couldn't reach Perplexity. Check your network connection.","code":"runtime_failed"}`)
		return 1
	case os.Getenv(homeEnv) == "refused":
		fmt.Println(`{"error":"stop was refused","code":"confirmation_required"}`)
		return 5
	case call == "account status --json":
		if os.Getenv(homeEnv) == "signed-out" {
			fmt.Println(`{"signed_in":false,"email":null,"capabilities":{"plan":null}}`)
			return 3
		}
		fmt.Println(`{"signed_in":true,"email":"dev@example.test","capabilities":{"plan":{"tier":"pro"}}}`)
	case strings.HasPrefix(call, "computer usage "):
		if _, err := os.Stat(filepath.Join(dir, "usage-fails")); err == nil {
			return 1
		}
		if hung, err := os.ReadFile(filepath.Join(dir, "usage-hangs")); err == nil && strings.HasPrefix(call, string(hung)) { //nolint:gosec // test-only path
			time.Sleep(time.Minute)
		}
		if call == "computer usage --json" {
			fmt.Println(`{"balance":{"kind":"seat","seat_used":1.0,"seat_total":5.0,"pool_used":0.0,"pool_depleted":false,"pool_cap":null},"included":null}`)
			return 0
		}
		if os.Getenv("LC_ALL") != "en_US.UTF-8" {
			fmt.Println("Dieser Platz: 1,00 Credit von insgesamt 5,00 Credits verbraucht")
			return 0
		}
		fmt.Println("This seat: 1.00 credit used of 5.00 credits\n- Organization pool: 0.00 credits used\n- Usage and billing: https://www.perplexity.ai/account/usage")
	case call == "device status --json":
		state, _ := os.ReadFile(filepath.Join(dir, "device-state")) //nolint:gosec // test-only path
		fmt.Print(string(state))
	case len(args) > 3 && args[1] == "session":
		if args[3] != string(known) {
			fmt.Printf(`{"error":"session %s: this account has no such session","code":"invalid_arguments"}`+"\n", args[3])
			return 2
		}
		fmt.Printf(`{"id":%q,"status":"completed"}`+"\n", args[3])
	}
	return 0
}
