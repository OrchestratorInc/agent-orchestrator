package claudeacp

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// minifiedRule is the shape of Claude Code 2.1's compiled rule. The names are
// those of one build; every build renames them.
const minifiedRule = `var Re=0.7;function izr({status:e,utilization:n,surpassedThreshold:r}){return e!=="allowed"&&!(e==="allowed_warning"&&r===void 0&&n!==void 0&&n<Re)}` +
	`;var yP=F.str();` +
	`var Ays=200000,d4n=1e5,Pys=0.9,xys=60000,Evt=` + "`turn off with \"idleCompaction\": false in settings.json`" +
	`;function FVn(){return Math.max(d4n,s.CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS??Ays)}` +
	`function Lps(e,n){if(rne()!==yP)return"not_one_hour";if(!AY().warm||n>xys)return"lapsed";return null}` +
	`class X{#t(){let g=AY();let h=g.lastActivityAt+(g.expiresAt-g.lastActivityAt)*Pys;return h}}`

func writeExecutable(t *testing.T, parts ...string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "claude")
	if err := os.WriteFile(path, []byte(strings.Join(parts, "\n")), 0o755); err != nil {
		t.Fatal(err)
	}
	return path
}

func TestIdleRuleIsReadFromTheExecutable(t *testing.T) {
	// The TTL constant is imported from another module: it is taken because
	// the executable assigns that name exactly one number.
	path := writeExecutable(t, "\x00binary header\x00", minifiedRule, "var yP=3600000,Q=1;", strings.Repeat("x", 4096))
	rule, found, err := readClaudeIdleRule(path)
	want := claudeIdleRule{DefaultMinTokens: 200_000, MinTokensFloor: 100_000, CacheTTL: time.Hour, FireAt: 0.9, Lapse: time.Minute, WarningUtilizationBelow: 0.7}
	if err != nil || !found || rule != want {
		t.Fatalf("rule = %+v, %v, %v, want %+v", rule, found, err, want)
	}
}

func TestIdleRuleReadsAcrossScanChunks(t *testing.T) {
	// Put the anchor across a chunk boundary.
	prefix := strings.Repeat("x", scanChunk-len(minifiedRule)+len(`return"not_on`)-strings.Index(minifiedRule, `return"not_one_hour"`)-len(`return"not_on`))
	path := writeExecutable(t, prefix+minifiedRule, "var yP=3600000;")
	if rule, found, err := readClaudeIdleRule(path); err != nil || !found || rule.CacheTTL != time.Hour {
		t.Fatalf("rule = %+v, %v, %v", rule, found, err)
	}
}

func TestIdleRuleIsNotGuessed(t *testing.T) {
	for name, executable := range map[string][]string{
		// Claude Code before idle compaction.
		"no rule": {"var a=1;function b(){}"},
		// The TTL constant is assigned two numbers: which one is meant is unknown.
		"ambiguous constant":    {minifiedRule, "var yP=3600000;", "var yP=300000;"},
		"unresolved constant":   {strings.Replace(minifiedRule, "Pys=0.9,", "", 1), "var yP=3600000;"},
		"fraction out of range": {strings.Replace(minifiedRule, "Pys=0.9", "Pys=9", 1), "var yP=3600000;"},
	} {
		t.Run(name, func(t *testing.T) {
			if rule, found, err := readClaudeIdleRule(writeExecutable(t, executable...)); err != nil || found {
				t.Fatalf("rule = %+v, %v, %v, want none", rule, found, err)
			}
		})
	}
}

func TestIdleRuleWithoutTheWarningCutoffSkipsEveryWarning(t *testing.T) {
	executable := strings.Replace(minifiedRule, "n<Re)", "n<Re.x)", 1)
	rule, found, err := readClaudeIdleRule(writeExecutable(t, executable, "var yP=3600000;"))
	if err != nil || !found || rule.WarningUtilizationBelow != 0 {
		t.Fatalf("rule = %+v, %v, %v", rule, found, err)
	}
}

func TestIdleRuleIsReadOncePerBuild(t *testing.T) {
	path := writeExecutable(t, minifiedRule, "var yP=3600000;")
	if _, found, _ := readClaudeIdleRule(path); !found {
		t.Fatal("not found")
	}
	// Same size and time: the cached rule.
	data, _ := os.ReadFile(path)
	broken := bytes.Replace(data, []byte(`return"not_one_hour"`), []byte(`return"not_one_hoxr"`), 1)
	info, _ := os.Stat(path)
	if err := os.WriteFile(path, broken, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(path, info.ModTime(), info.ModTime()); err != nil {
		t.Fatal(err)
	}
	if _, found, _ := readClaudeIdleRule(path); !found {
		t.Fatal("re-read an unchanged build")
	}
	// An update changes the time: read again.
	if err := os.Chtimes(path, info.ModTime().Add(time.Second), info.ModTime().Add(time.Second)); err != nil {
		t.Fatal(err)
	}
	if _, found, _ := readClaudeIdleRule(path); found {
		t.Fatal("kept the old build's rule")
	}
}
