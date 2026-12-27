package usage

import (
	"bufio"
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

const jcodeTestNativeID = "session_elephant_1793375224099_dccf0b8667353cd1"

// writeJCodeSession writes a jcode v0.99.1-shaped session file: one JSON
// document on a single line, rewritten in place on every save.
func writeJCodeSession(t *testing.T, home string, messages ...string) {
	t.Helper()
	writeJCodeSessionAs(t, home, "claude-opus-5-5", "claude", messages...)
}

// writeJCodeSessionAs writes the snapshot of a session whose current model and
// provider are model and provider.
func writeJCodeSessionAs(t *testing.T, home, model, provider string, messages ...string) {
	t.Helper()
	body := `{"id":"` + jcodeTestNativeID + `","title":"t","model":"` + model + `","provider_key":"` + provider + `","working_dir":"/repo","messages":[` + strings.Join(messages, ",") + `]}`
	writeUsageFixture(t, filepath.Join(home, "sessions", jcodeTestNativeID+".json"), body)
}

const (
	jcodeUser       = `{"id":"message_1","role":"user","content":[],"timestamp":"2026-10-30T15:41:19.111Z"}`
	jcodeAssistant1 = `{"id":"message_2","role":"assistant","content":[],"timestamp":"2026-10-30T15:41:21.634Z","token_usage":{"prompt_tokens":26544,"input_tokens":423,"output_tokens":225,"cache_read_input_tokens":18804,"cache_creation_input_tokens":7317}}`
	jcodeToolResult = `{"id":"message_3","role":"user","content":[],"timestamp":"2026-10-30T15:41:21.664Z","tool_duration_ms":12}`
	jcodeAssistant2 = `{"id":"message_4","role":"assistant","content":[],"timestamp":"2026-10-30T15:41:23.277Z","token_usage":{"prompt_tokens":26830,"input_tokens":61,"output_tokens":108,"cache_read_input_tokens":26121,"cache_creation_input_tokens":648}}`
	jcodeAssistant3 = `{"id":"message_6","role":"assistant","content":[],"timestamp":"2026-10-30T15:42:00.000Z","token_usage":{"prompt_tokens":27000,"input_tokens":20,"output_tokens":9,"cache_read_input_tokens":26900,"cache_creation_input_tokens":80}}`
)

func readLedgerIDs(t *testing.T, path string) []string {
	t.Helper()
	file, err := os.Open(path) //nolint:gosec // test-owned path
	if err != nil {
		t.Fatalf("open ledger: %v", err)
	}
	defer func() { _ = file.Close() }()
	var ids []string
	scanner := bufio.NewScanner(file)
	for scanner.Scan() {
		var line struct {
			Type, ID, Model, Provider string
		}
		if err := json.Unmarshal(scanner.Bytes(), &line); err != nil || line.Type != "jcode.usage" || line.Model != "claude-opus-5-5" || line.Provider != "claude" {
			t.Fatalf("ledger line %q: %v", scanner.Text(), err)
		}
		ids = append(ids, line.ID)
	}
	return ids
}

func TestCollectorExportsJCodeMessageUsageOnceAcrossRewrites(t *testing.T) {
	store := collectorTestStore(t)
	session := collectorTestSession(t, store, domain.HarnessJCode, jcodeTestNativeID, false)
	jcodeHome := t.TempDir()
	ledgerRoot := filepath.Join(t.TempDir(), "jcode", "usage")
	writeJCodeSession(t, jcodeHome, jcodeUser, jcodeAssistant1, jcodeToolResult, jcodeAssistant2)
	collector := NewCollector(store, SourceRoots{JCodeHome: jcodeHome, JCodeLedger: ledgerRoot}, nil)
	ctx := context.Background()

	mustNoError(t, collector.RecordHook(ctx, session.ID, HookSignal{Harness: domain.HarnessJCode, Event: "stop", NativeSessionID: jcodeTestNativeID}))
	ledger := filepath.Join(ledgerRoot, jcodeTestNativeID+".jsonl")
	if got := strings.Join(readLedgerIDs(t, ledger), ","); got != "message_2,message_4" {
		t.Fatalf("ledger ids = %s", got)
	}
	bindings, err := store.ListUsageBindingsForSession(ctx, session.ID)
	if err != nil || len(bindings) != 1 {
		t.Fatalf("bindings=%+v err=%v", bindings, err)
	}
	sources, err := store.ListUsageSourcesForBinding(ctx, bindings[0].ID)
	if err != nil || len(sources) != 1 || sources[0].Kind != domain.UsageSourceJCodeLedger ||
		sources[0].ArtifactPath != canonicalUsagePath(t, ledger) || sources[0].NativeSessionID != jcodeTestNativeID {
		t.Fatalf("sources=%+v err=%v", sources, err)
	}

	// jcode rewrites the whole file each save; a resumed session lists every
	// earlier message again. Only the new message may be appended.
	writeJCodeSession(t, jcodeHome, jcodeUser, jcodeAssistant1, jcodeToolResult, jcodeAssistant2, jcodeAssistant3)
	mustNoError(t, collector.RecordHook(ctx, session.ID, HookSignal{Harness: domain.HarnessJCode, Event: "stop", NativeSessionID: jcodeTestNativeID}))
	mustNoError(t, collector.RecordHook(ctx, session.ID, HookSignal{Harness: domain.HarnessJCode, Event: "user-prompt-submit", NativeSessionID: jcodeTestNativeID}))
	if got := strings.Join(readLedgerIDs(t, ledger), ","); got != "message_2,message_4,message_6" {
		t.Fatalf("ledger ids after rewrite = %s", got)
	}
	if info, err := os.Stat(ledger); err != nil || runtime.GOOS != "windows" && info.Mode().Perm() != 0o600 {
		t.Fatalf("ledger mode = %v, %v", info, err)
	}

	// A failed append leaves half a record; the next one must not join it.
	file, err := os.OpenFile(ledger, os.O_APPEND|os.O_WRONLY, 0o600) //nolint:gosec // test-owned path
	mustNoError(t, err)
	_, err = file.WriteString(`{"type":"jcode.usage","id":"message_8","mod`)
	mustNoError(t, err)
	mustNoError(t, file.Close())
	assistant4 := strings.ReplaceAll(jcodeAssistant3, "message_6", "message_8")
	writeJCodeSession(t, jcodeHome, jcodeUser, jcodeAssistant1, jcodeToolResult, jcodeAssistant2, jcodeUser, jcodeAssistant3, assistant4)
	mustNoError(t, collector.RecordHook(ctx, session.ID, HookSignal{Harness: domain.HarnessJCode, Event: "stop", NativeSessionID: jcodeTestNativeID}))
	if got := strings.Join(readLedgerIDs(t, ledger), ","); got != "message_2,message_4,message_6,message_8" {
		t.Fatalf("ledger ids after a partial write = %s", got)
	}
}

// Between checkpoints jcode appends each save's new messages to
// sessions/<id>.journal.jsonl and leaves the snapshot alone, so a finished
// turn can exist only in the journal. A journal entry may repeat snapshot
// messages, and its last line can be half written.
func TestCollectorExportsJCodeUsageFromTheSessionJournal(t *testing.T) {
	store := collectorTestStore(t)
	session := collectorTestSession(t, store, domain.HarnessJCode, jcodeTestNativeID, false)
	jcodeHome := t.TempDir()
	ledgerRoot := filepath.Join(t.TempDir(), "jcode", "usage")
	writeJCodeSession(t, jcodeHome, jcodeUser, jcodeAssistant1)
	meta := `"meta":{"model":"claude-opus-5-5","provider_key":"claude","status":"active"}`
	journal := `{` + meta + `,"append_messages":[` + jcodeAssistant1 + `]}` + "\n" +
		`{` + meta + `,"append_messages":[` + jcodeToolResult + `,` + jcodeAssistant2 + `]}` + "\n" +
		`{` + meta + `,"append_messages":[` + jcodeAssistant3[:40]
	writeUsageFixture(t, filepath.Join(jcodeHome, "sessions", jcodeTestNativeID+".journal.jsonl"), journal)
	collector := NewCollector(store, SourceRoots{JCodeHome: jcodeHome, JCodeLedger: ledgerRoot}, nil)
	ctx := context.Background()

	mustNoError(t, collector.RecordHook(ctx, session.ID, HookSignal{Harness: domain.HarnessJCode, Event: "stop", NativeSessionID: jcodeTestNativeID}))
	ledger := filepath.Join(ledgerRoot, jcodeTestNativeID+".jsonl")
	if got := strings.Join(readLedgerIDs(t, ledger), ","); got != "message_2,message_4" {
		t.Fatalf("ledger ids = %s, want snapshot and journal messages once each", got)
	}

	// The half-written entry completes on the next save.
	writeUsageFixture(t, filepath.Join(jcodeHome, "sessions", jcodeTestNativeID+".journal.jsonl"), journal[:len(journal)-len(jcodeAssistant3[:40])]+jcodeAssistant3+"]}\n")
	mustNoError(t, collector.RecordHook(ctx, session.ID, HookSignal{Harness: domain.HarnessJCode, Event: "stop", NativeSessionID: jcodeTestNativeID}))
	if got := strings.Join(readLedgerIDs(t, ledger), ","); got != "message_2,message_4,message_6" {
		t.Fatalf("ledger ids after the entry completed = %s", got)
	}
}

func TestDiscoverJCodePathRejectsUnsafeIDsAndMissingSessions(t *testing.T) {
	jcodeHome := t.TempDir()
	ledgerRoot := filepath.Join(t.TempDir(), "usage")
	writeJCodeSession(t, jcodeHome, jcodeAssistant1)
	collector := NewCollector(collectorTestStore(t), SourceRoots{JCodeHome: jcodeHome, JCodeLedger: ledgerRoot}, nil)
	for _, id := range []string{"*", "../escape", "session_missing_1793375224099_0000000000000000", "fox"} {
		path, err := collector.discoverPath(context.Background(), domain.HarnessJCode, id, "", "", false, true)
		if err != nil || path != "" {
			t.Fatalf("discoverPath(%q) = %q, %v; want no source", id, path, err)
		}
	}
	if entries, _ := os.ReadDir(ledgerRoot); len(entries) != 0 {
		t.Fatalf("ledger created for unsafe ids: %v", entries)
	}
}

func TestJCodeUsageUsesTheProjectHomeAcrossCollectionPaths(t *testing.T) {
	for _, mode := range []string{"hook", "backfill", "finalize"} {
		t.Run(mode, func(t *testing.T) {
			ctx := context.Background()
			store := collectorTestStore(t)
			session := collectorTestSession(t, store, domain.HarnessJCode, jcodeTestNativeID, false)
			session.Metadata.RuntimeLaunchID = "launch-1"
			mustNoError(t, store.UpdateSession(ctx, session))
			home := t.TempDir()
			project, ok, err := store.GetProject(ctx, string(session.ProjectID))
			mustNoError(t, err)
			if !ok {
				t.Fatal("project missing")
			}
			project.Config.Env = map[string]string{"JCODE_HOME": home}
			mustNoError(t, store.UpsertProject(ctx, project))
			writeJCodeSession(t, home, jcodeAssistant1)
			root := t.TempDir()
			collector := NewCollector(store, SourceRoots{JCodeHome: t.TempDir(), JCodeLedger: root}, nil)
			hook := HookSignal{Harness: domain.HarnessJCode, Event: "stop", LaunchID: "launch-1", NativeSessionID: jcodeTestNativeID}
			want := "message_2"
			switch mode {
			case "hook":
				mustNoError(t, collector.RecordHook(ctx, session.ID, hook))
			case "backfill":
				mustNoError(t, collector.BackfillActive(ctx))
			case "finalize":
				mustNoError(t, collector.RecordHook(ctx, session.ID, hook))
				writeJCodeSession(t, home, jcodeAssistant1, jcodeAssistant2)
				current, _, err := store.GetSession(ctx, session.ID)
				mustNoError(t, err)
				mustNoError(t, collector.FinalizeSession(ctx, session.ID, "launch-1", current.Revision))
				want += ",message_4"
			}
			if got := strings.Join(readLedgerIDs(t, filepath.Join(root, jcodeTestNativeID+".jsonl")), ","); got != want {
				t.Fatalf("project-home usage = %s, want %s", got, want)
			}
		})
	}
}

func TestDefaultSourceRootsIncludesJCodeHomeAndLedger(t *testing.T) {
	home := t.TempDir()
	dataDir := filepath.Join(home, ".ao", "data")
	t.Setenv("HOME", home)
	t.Setenv("JCODE_HOME", "")
	nativeHome, err := os.UserHomeDir()
	mustNoError(t, err)
	got, err := DefaultSourceRoots(context.Background(), dataDir)
	mustNoError(t, err)
	if got.JCodeHome != filepath.Join(nativeHome, ".jcode") || got.JCodeLedger != filepath.Join(dataDir, "jcode", "usage") {
		t.Fatalf("roots = %+v", got)
	}
	t.Setenv("JCODE_HOME", filepath.Join(home, "custom-jcode"))
	got, err = DefaultSourceRoots(context.Background(), dataDir)
	mustNoError(t, err)
	if got.JCodeHome != filepath.Join(home, "custom-jcode") {
		t.Fatalf("JCODE_HOME ignored: %+v", got)
	}
}

// Kill finalizes without a further jcode hook; the turn saved after the last
// hook must still reach the ledger.
func TestFinalizeSessionExportsJCodeUsageSavedAfterLastHook(t *testing.T) {
	store := collectorTestStore(t)
	session := collectorTestSession(t, store, domain.HarnessJCode, jcodeTestNativeID, false)
	session.Metadata.RuntimeLaunchID = "launch-1"
	mustNoError(t, store.UpdateSession(context.Background(), session))
	jcodeHome := t.TempDir()
	ledgerRoot := filepath.Join(t.TempDir(), "usage")
	writeJCodeSession(t, jcodeHome, jcodeUser, jcodeAssistant1)
	collector := NewCollector(store, SourceRoots{JCodeHome: jcodeHome, JCodeLedger: ledgerRoot}, nil)
	ctx := context.Background()
	mustNoError(t, collector.RecordHook(ctx, session.ID, HookSignal{Harness: domain.HarnessJCode, Event: "stop", LaunchID: "launch-1", NativeSessionID: jcodeTestNativeID}))

	writeJCodeSession(t, jcodeHome, jcodeUser, jcodeAssistant1, jcodeToolResult, jcodeAssistant2)
	current, _, err := store.GetSession(ctx, session.ID)
	mustNoError(t, err)
	mustNoError(t, collector.FinalizeSession(ctx, session.ID, "launch-1", current.Revision))
	if got := strings.Join(readLedgerIDs(t, filepath.Join(ledgerRoot, jcodeTestNativeID+".jsonl")), ","); got != "message_2,message_4" {
		t.Fatalf("ledger ids after finalize = %s", got)
	}
}

func readLedgerAttribution(t *testing.T, path string) string {
	t.Helper()
	data, err := os.ReadFile(path) //nolint:gosec // test-owned path
	if err != nil {
		t.Fatalf("read ledger: %v", err)
	}
	var lines []string
	for _, raw := range strings.Split(strings.TrimSpace(string(data)), "\n") {
		var line struct {
			ID, Model, Provider string
		}
		if err := json.Unmarshal([]byte(raw), &line); err != nil {
			t.Fatalf("ledger line %q: %v", raw, err)
		}
		lines = append(lines, line.ID+"="+line.Model+"/"+line.Provider)
	}
	return strings.Join(lines, ",")
}

// A /model switch is recorded in the journal entry of the next save, so the
// messages each entry appends belong to that entry's model and provider. One
// export covering turns on two models (a missed hook, backfill, or a
// recreated ledger) must not move the earlier turns onto the later model.
func TestCollectorAttributesJCodeUsageToEachJournalEntrysModel(t *testing.T) {
	store := collectorTestStore(t)
	session := collectorTestSession(t, store, domain.HarnessJCode, jcodeTestNativeID, false)
	jcodeHome := t.TempDir()
	ledgerRoot := filepath.Join(t.TempDir(), "jcode", "usage")
	writeJCodeSession(t, jcodeHome, jcodeUser, jcodeAssistant1)
	const (
		claudeMeta    = `"meta":{"model":"claude-opus-5-5","provider_key":"claude","status":"active"}`
		openAIMeta    = `"meta":{"model":"gpt-5.5","provider_key":"openai","status":"active"}`
		unchangedMeta = `"meta":{"model":null,"provider_key":null,"status":"active"}`
		assistant4    = `{"id":"message_8","role":"assistant","content":[],"timestamp":"2026-10-30T15:43:00.000Z","token_usage":{"prompt_tokens":900,"input_tokens":900,"output_tokens":4,"cache_read_input_tokens":0}}`
		assistant5    = `{"id":"message_10","role":"assistant","content":[],"timestamp":"2026-10-30T15:44:00.000Z","token_usage":{"prompt_tokens":40,"input_tokens":40,"output_tokens":2,"cache_read_input_tokens":0}}`
	)
	journalPath := filepath.Join(jcodeHome, "sessions", jcodeTestNativeID+".journal.jsonl")
	journal := `{` + claudeMeta + `,"append_messages":[` + jcodeToolResult + `,` + jcodeAssistant2 + `]}` + "\n" +
		`{` + openAIMeta + `,"append_messages":[` + jcodeUser + `,` + jcodeAssistant3 + `]}` + "\n" +
		`{` + unchangedMeta + `,"append_messages":[` + assistant4 + `]}` + "\n"
	writeUsageFixture(t, journalPath, journal)
	collector := NewCollector(store, SourceRoots{JCodeHome: jcodeHome, JCodeLedger: ledgerRoot}, nil)
	ctx := context.Background()
	hook := HookSignal{Harness: domain.HarnessJCode, Event: "stop", NativeSessionID: jcodeTestNativeID}

	mustNoError(t, collector.RecordHook(ctx, session.ID, hook))
	ledger := filepath.Join(ledgerRoot, jcodeTestNativeID+".jsonl")
	want := "message_2=claude-opus-5-5/claude,message_4=claude-opus-5-5/claude," +
		"message_6=gpt-5.5/openai,message_8=gpt-5.5/openai"
	if got := readLedgerAttribution(t, ledger); got != want {
		t.Fatalf("ledger attribution = %s\nwant %s", got, want)
	}

	// Switching back applies only to the turn saved after the switch.
	writeUsageFixture(t, journalPath, journal+`{`+claudeMeta+`,"append_messages":[`+assistant5+`]}`+"\n")
	mustNoError(t, collector.RecordHook(ctx, session.ID, hook))
	want += ",message_10=claude-opus-5-5/claude"
	if got := readLedgerAttribution(t, ledger); got != want {
		t.Fatalf("ledger attribution after switching back = %s\nwant %s", got, want)
	}

	// A recreated ledger re-exports every message with its own attribution,
	// not the session's latest model.
	mustNoError(t, os.Remove(ledger))
	mustNoError(t, collector.RecordHook(ctx, session.ID, hook))
	if got := readLedgerAttribution(t, ledger); got != want {
		t.Fatalf("recreated ledger attribution = %s\nwant %s", got, want)
	}

	// jcode can rewrite the snapshot on the session's current model before it
	// clears the journal, so journaled messages are in both files. The journal
	// entry that saved each one still names its model; only message_2, which
	// was never journaled, has no better attribution than the snapshot's.
	writeJCodeSessionAs(t, jcodeHome, "gpt-5.5", "openai",
		jcodeUser, jcodeAssistant1, jcodeToolResult, jcodeAssistant2, jcodeUser, jcodeAssistant3, assistant4, assistant5)
	mustNoError(t, os.Remove(ledger))
	mustNoError(t, collector.RecordHook(ctx, session.ID, hook))
	want = "message_2=gpt-5.5/openai,message_4=claude-opus-5-5/claude," +
		"message_6=gpt-5.5/openai,message_8=gpt-5.5/openai,message_10=claude-opus-5-5/claude"
	if got := readLedgerAttribution(t, ledger); got != want {
		t.Fatalf("attribution with messages in both snapshot and journal = %s\nwant %s", got, want)
	}
}
