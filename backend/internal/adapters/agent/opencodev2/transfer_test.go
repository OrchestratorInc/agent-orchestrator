package opencodev2

import (
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

func TestResumeFindsMediaInThePreviousOpenCodeStore(t *testing.T) {
	parent := t.TempDir()
	t.Setenv("XDG_DATA_HOME", parent)
	t.Setenv("OPENCODE_DB", "")
	store := filepath.Join(parent, "opencode-v2-home", "opencode")
	if err := os.MkdirAll(filepath.Join(store, "blobs"), 0o700); err != nil {
		t.Fatal(err)
	}
	db, err := sql.Open("sqlite", filepath.Join(store, "opencode.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err := db.Exec("CREATE TABLE blob_v2 (id TEXT, hash TEXT); CREATE TABLE blob_ref_v2 (session_id TEXT, blob_id TEXT)"); err != nil {
		t.Fatal(err)
	}
	hashes := map[string]string{}
	for _, id := range []string{"damaged", "ses_old", "ses_other", "existing"} {
		hashes[id] = fmt.Sprintf("%x", sha256.Sum256([]byte(id)))
		session := "ses_old"
		if id == "ses_other" {
			session = id
		}
		if _, err := db.Exec("INSERT INTO blob_v2 VALUES (?1, ?2); INSERT INTO blob_ref_v2 VALUES (?3, ?1)", id, hashes[id], session); err != nil {
			t.Fatal(err)
		}
		content := id
		if id == "damaged" {
			content = "incomplete"
		}
		if err := os.WriteFile(filepath.Join(store, "blobs", hashes[id]), []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	missing := filepath.Join(t.TempDir(), "missing")
	if _, err := sessionDataHome(t.Context(), filepath.Join(t.TempDir(), "absent"), "ses_old", map[string]string{"XDG_DATA_HOME": missing}); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(missing); !os.IsNotExist(err) {
		t.Fatalf("resume created a session data home: %v", err)
	}
	blobs := filepath.Join(parent, "opencode", "blobs")
	if err := os.MkdirAll(blobs, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(blobs, hashes["existing"]), []byte("keep"), 0o600); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if _, err := sessionDataHome(t.Context(), "unused", "ses_old", nil); err != nil {
			t.Fatal(err)
		}
	}
	if got, err := os.ReadFile(filepath.Join(blobs, hashes["existing"])); err != nil || string(got) != "keep" {
		t.Fatalf("changed existing attachment = %q, %v", got, err)
	}
	if got, err := os.ReadFile(filepath.Join(blobs, hashes["ses_old"])); err != nil || string(got) != "ses_old" {
		t.Fatalf("resumed attachment = %q, %v", got, err)
	}
	for _, id := range []string{"ses_other", "damaged"} {
		if _, err := os.Stat(filepath.Join(blobs, hashes[id])); !os.IsNotExist(err) {
			t.Fatalf("unexpected attachment %q: %v", id, err)
		}
	}
	t.Run("transfer requires the original attachment", func(t *testing.T) {
		if runtime.GOOS == "windows" {
			t.Skip("POSIX executable fixture")
		}
		dir := t.TempDir()
		t.Setenv("PATH", dir+string(os.PathListSeparator)+"/usr/bin:/bin")
		t.Setenv("CALLS", filepath.Join(dir, "calls"))
		script := `#!/bin/sh
if [ "$1" = --version ]; then echo 2.6.6; exit; fi
if [ "$1 $2" = "debug paths" ]; then mkdir -p "$XDG_DATA_HOME/opencode"; exit; fi
echo "$2" >> "$CALLS"
if [ "$2" = export ] && [ "$3" = ses_absent ]; then echo "Session not found: $3" >&2; exit 1; fi
if [ "$2" = export ] && [ -n "$COMPLETE" ]; then printf '%s' "$COMPLETE"; exit; fi
printf '%s' '{"info":{"id":"ses_other"},"messages":[]}'
`
		if err := os.WriteFile(filepath.Join(dir, "opencode"), []byte(script), 0o755); err != nil {
			t.Fatal(err)
		}
		p := New()
		doc := []byte(`{"info":{"id":"ses_other"},"messages":[]}`)
		if _, err := p.ImportConversation(t.Context(), doc, t.TempDir(), nil); err == nil || !strings.Contains(err.Error(), "missing an attachment") {
			t.Fatalf("incomplete backup accepted: %v", err)
		}
		if content, err := os.ReadFile(filepath.Join(blobs, hashes["ses_other"])); err != nil || string(content) != "ses_other" {
			t.Fatalf("attachment not restored for backup: %q, %v", content, err)
		}
		if _, err := p.ExportConversation(t.Context(), "ses_other", nil); err == nil || !strings.Contains(err.Error(), "missing an attachment") {
			t.Fatalf("incomplete export accepted: %v", err)
		}
		if calls, err := os.ReadFile(os.Getenv("CALLS")); err != nil || string(calls) != "export\nexport\n" {
			t.Fatalf("expected only exports, got %q, %v", calls, err)
		}
		if _, err := p.ImportConversation(t.Context(), []byte(`{"info":{"id":"ses_absent"},"messages":[]}`), t.TempDir(), map[string]string{"XDG_DATA_HOME": missing}); err != nil {
			t.Fatalf("absent session required an existing media directory: %v", err)
		}
		fresh := map[string]string{"XDG_DATA_HOME": missing}
		binary := filepath.Join(dir, "opencode")
		if _, err := sessionDataHome(t.Context(), binary, "ses_absent", fresh); err != nil {
			t.Fatal(err)
		}
		if _, err := os.Stat(missing); !os.IsNotExist(err) {
			t.Fatalf("resume initialized a data home without attachment references: %v", err)
		}
		if _, err := sessionDataHome(t.Context(), binary, "ses_other", fresh); err != nil {
			t.Fatal(err)
		}
		if content, err := os.ReadFile(filepath.Join(missing, "opencode", "blobs", hashes["ses_other"])); err != nil || string(content) != "ses_other" {
			t.Fatalf("attachment on first resume in a fresh data home = %q, %v", content, err)
		}
		if err := os.Rename(filepath.Join(store, "blobs"), filepath.Join(store, "previous")); err != nil {
			t.Fatal(err)
		}
		if _, err := p.ExportConversation(t.Context(), "ses_other", nil); err == nil || !strings.Contains(err.Error(), "missing an attachment") {
			t.Fatalf("incomplete native-only export accepted: %v", err)
		}
		const complete = `{"info":{"id":"ses_other"},"messages":[{"files":[{"data":"c2VzX290aGVy"}]}]}`
		t.Setenv("COMPLETE", complete)
		if got, err := p.ExportConversation(t.Context(), "ses_other", nil); err != nil || string(got) != complete {
			t.Fatalf("complete export = %q, %v", got, err)
		}
		if _, err := p.ImportConversation(t.Context(), []byte(complete), t.TempDir(), nil); err != nil {
			t.Fatalf("complete backup rejected: %v", err)
		}
	})
}

// A moved conversation replaces the copy left here: OpenCode refuses to
// import an id it has, so the import deletes it first.
func TestConversationExportAndImport(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX executable fixture")
	}
	const id = "ses_e34d0cd52ffeMzGW05mHN4RIm7"
	doc := `{"info":{"id":"` + id + `","location":{"directory":"/w/app"}},"messages":[]}`
	dir, log := t.TempDir(), filepath.Join(t.TempDir(), "calls")
	script := "#!/bin/sh\nif [ \"$1\" = --version ]; then echo 2.0.0; exit; fi\necho \"$*\" >> " + log + "\nif [ \"$2\" = export ]; then printf '%s' '" + doc + "'; fi\n"
	if err := os.WriteFile(filepath.Join(dir, "opencode"), []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir+string(os.PathListSeparator)+"/usr/bin:/bin")
	t.Setenv("XDG_DATA_HOME", t.TempDir())
	p := New()

	got, err := p.ExportConversation(context.Background(), id, nil)
	if err != nil || string(got) != doc {
		t.Fatalf("ExportConversation = %s, %v", got, err)
	}
	if _, err := p.ExportConversation(context.Background(), "../x", nil); err == nil {
		t.Fatal("an id that is not a session id was exported")
	}
	cwd := t.TempDir()
	if got, err := p.ImportConversation(context.Background(), []byte(doc), cwd, nil); err != nil || got != id {
		t.Fatalf("ImportConversation = %q, %v", got, err)
	}
	calls, _ := os.ReadFile(log)
	lines := strings.Split(strings.TrimSpace(string(calls)), "\n")
	// The copy here is read before it is deleted, so a failed import can put it back.
	if len(lines) != 4 || lines[1] != "session export "+id+" --standalone" || lines[2] != "session delete "+id+" --standalone" ||
		!strings.HasPrefix(lines[3], "session import ") || !strings.HasSuffix(lines[3], " --directory "+cwd+" --standalone") {
		t.Fatalf("calls = %q", lines)
	}
}

// A moved conversation OpenCode will not import never costs the copy that was
// here: it is put back, where it ran, and the import reports the failure.
func TestConversationImportPutsTheEarlierCopyBack(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX executable fixture")
	}
	const id = "ses_e34d0cd52ffeMzGW05mHN4RIm7"
	earlier := `{"info":{"id":"` + id + `","location":{"directory":"/w/app-earlier"}},"messages":["earlier"]}`
	moved := `{"info":{"id":"` + id + `","location":{"directory":"/w/app"}},"messages":["BROKEN"]}`
	dir, log := t.TempDir(), filepath.Join(t.TempDir(), "calls")
	// OpenCode's store, as one file: delete removes the session, import adds it.
	store := filepath.Join(dir, "store.json")
	if err := os.WriteFile(store, []byte(earlier), 0o600); err != nil {
		t.Fatal(err)
	}
	script := "#!/bin/sh\nif [ \"$1\" = --version ]; then echo 2.0.0; exit; fi\necho \"$*\" >> " + log + "\n" +
		"if [ \"$2\" = export ]; then if [ -f " + store + " ]; then cat " + store + "; exit; fi; echo \"Session not found: $3\" >&2; exit 1; fi\n" +
		"if [ \"$2\" = delete ]; then rm -f " + store + "; fi\n" +
		"if [ \"$2\" = import ] && grep -q BROKEN \"$3\"; then echo 'invalid session' >&2; exit 1; fi\n" +
		"if [ \"$2\" = import ]; then cp \"$3\" " + filepath.Join(dir, "restored.json") + "; cp \"$3\" " + store + "; fi\n"
	if err := os.WriteFile(filepath.Join(dir, "opencode"), []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir+string(os.PathListSeparator)+"/usr/bin:/bin")
	t.Setenv("XDG_DATA_HOME", t.TempDir())
	if _, err := New().ImportConversation(context.Background(), []byte(moved), t.TempDir(), nil); err == nil {
		t.Fatal("a refused import reported success")
	}
	calls, _ := os.ReadFile(log)
	lines := strings.Split(strings.TrimSpace(string(calls)), "\n")
	// The backup, the delete, the refused import, a check that the copy is gone, then the backup put back.
	if len(lines) != 5 || lines[1] != "session delete "+id+" --standalone" || lines[3] != "session export "+id+" --standalone" ||
		!strings.HasSuffix(lines[4], " --directory /w/app-earlier --standalone") {
		t.Fatalf("calls = %q, want the earlier copy imported back where it ran", lines)
	}
	if restored, err := os.ReadFile(filepath.Join(dir, "restored.json")); err != nil || string(restored) != earlier {
		t.Fatalf("restored = %q, %v; want the earlier copy", restored, err)
	}
}

// The copy here is deleted only once it is backed up. OpenCode's own
// "Session not found" means there is none; any other failure to export it, or
// an export that is not this session, leaves it alone and refuses the import.
func TestConversationImportReplacesTheCopyHereOnlyOnceItIsBackedUp(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX executable fixture")
	}
	const id = "ses_e34d0cd52ffeMzGW05mHN4RIm7"
	moved := `{"info":{"id":"` + id + `","location":{"directory":"/w/app"}},"messages":[]}`
	for _, tc := range []struct {
		name   string
		export string // the shell body that answers `session export`
		wantOK bool
		want   []string // the calls after the export, by subcommand
	}{
		{
			name:   "absent",
			export: `echo "Session not found: ` + id + `" >&2; exit 1`,
			wantOK: true, want: []string{"import"},
		},
		{
			name:   "store unreadable",
			export: `echo "database is locked" >&2; exit 1`,
		},
		{
			name:   "another session's export",
			export: `printf '%s' '{"info":{"id":"ses_other"},"messages":[]}'`,
		},
		{
			name:   "not found for another id",
			export: `echo "Session not found: ses_other" >&2; exit 1`,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir, log := t.TempDir(), filepath.Join(t.TempDir(), "calls")
			script := "#!/bin/sh\nif [ \"$1\" = --version ]; then echo 2.0.0; exit; fi\necho \"$2\" >> " + log + "\n" +
				"if [ \"$2\" = export ]; then " + tc.export + "; fi\n"
			if err := os.WriteFile(filepath.Join(dir, "opencode"), []byte(script), 0o755); err != nil {
				t.Fatal(err)
			}
			t.Setenv("PATH", dir+string(os.PathListSeparator)+"/usr/bin:/bin")
			t.Setenv("XDG_DATA_HOME", t.TempDir())
			got, err := New().ImportConversation(context.Background(), []byte(moved), t.TempDir(), nil)
			if tc.wantOK != (err == nil) || (tc.wantOK && got != id) {
				t.Fatalf("ImportConversation = %q, %v; want ok %v", got, err, tc.wantOK)
			}
			calls, _ := os.ReadFile(log)
			lines := strings.Fields(string(calls))
			if len(lines) == 0 || lines[0] != "export" {
				t.Fatalf("calls = %q, want the export first", lines)
			}
			if after := lines[1:]; strings.Join(after, " ") != strings.Join(tc.want, " ") {
				t.Fatalf("calls after the export = %q, want %q", after, tc.want)
			}
		})
	}
}

// The copy deleted to make way for an import goes back whenever the import
// does not land: also when the move is cancelled mid-import, and when the
// delete fails after it removed the copy. A delete that removed nothing
// leaves the copy where it is.
func TestConversationImportPutsTheCopyBackWhateverStopsIt(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX executable fixture")
	}
	const id = "ses_e34d0cd52ffeMzGW05mHN4RIm7"
	earlier := `{"info":{"id":"` + id + `","location":{"directory":"/w/app-earlier"}},"messages":["earlier"]}`
	moved := `{"info":{"id":"` + id + `","location":{"directory":"/w/app"}},"messages":["moved"]}`
	for _, tc := range []struct {
		name string
		// delete and import are the shell bodies that answer those commands;
		// $S is OpenCode's store.
		delete, importMoved string
		cancelOnDelete      bool
		wantRestored        bool
	}{
		{
			name:   "cancelled during the import",
			delete: `rm -f "$S"; touch "$S.deleted"`, importMoved: `exec sleep 30`,
			cancelOnDelete: true, wantRestored: true,
		},
		{
			name:   "delete removed it, then failed",
			delete: `rm -f "$S"; echo "store closed" >&2; exit 1`, importMoved: `exit 0`,
			wantRestored: true,
		},
		{
			name:   "delete failed before removing it",
			delete: `echo "database is locked" >&2; exit 1`, importMoved: `exit 0`,
		},
		{
			name:   "import wrote the replacement, then failed",
			delete: `rm -f "$S"`, importMoved: `cp "$3" "$S"; echo "read back failed" >&2; exit 1`,
			wantRestored: true,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			store := filepath.Join(dir, "store.json")
			if err := os.WriteFile(store, []byte(earlier), 0o600); err != nil {
				t.Fatal(err)
			}
			script := "#!/bin/sh\nS=" + store + "\nif [ \"$1\" = --version ]; then echo 2.0.0; exit; fi\n" +
				"if [ \"$2\" = export ]; then if [ -f \"$S\" ]; then cat \"$S\"; exit; fi; echo \"Session not found: $3\" >&2; exit 1; fi\n" +
				"if [ \"$2\" = delete ]; then " + tc.delete + "; fi\n" +
				// The moved document's import does as the case says; the backup's import restores it.
				"if [ \"$2\" = import ] && grep -q moved \"$3\"; then " + tc.importMoved + "; fi\n" +
				"if [ \"$2\" = import ] && grep -q earlier \"$3\"; then cp \"$3\" \"$S\"; touch \"$S.restored\"; fi\n"
			if err := os.WriteFile(filepath.Join(dir, "opencode"), []byte(script), 0o755); err != nil {
				t.Fatal(err)
			}
			t.Setenv("PATH", dir+string(os.PathListSeparator)+"/usr/bin:/bin")
			t.Setenv("XDG_DATA_HOME", t.TempDir())
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			if tc.cancelOnDelete {
				// The move is cancelled once the copy is deleted, while the import runs.
				go func() {
					for range 2000 {
						if _, err := os.Stat(store + ".deleted"); err == nil {
							time.Sleep(200 * time.Millisecond)
							cancel()
							return
						}
						time.Sleep(5 * time.Millisecond)
					}
				}()
			}
			if _, err := New().ImportConversation(ctx, []byte(moved), t.TempDir(), nil); err == nil {
				t.Fatal("an import that did not land reported success")
			}
			got, err := os.ReadFile(store)
			if err != nil {
				t.Fatalf("the copy from before is gone: %v", err)
			}
			if string(got) != earlier {
				t.Fatalf("store = %q, want the copy from before", got)
			}
			_, err = os.Stat(store + ".restored")
			if restored := err == nil; restored != tc.wantRestored {
				t.Fatalf("restored = %v, want %v", restored, tc.wantRestored)
			}
		})
	}
}

// OpenCode 2 opens an unknown id as an empty chat, so a chat the OpenCode 1
// store does not hold must fail before anything is imported.
func TestImportOpenCode1(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX executable fixture")
	}
	const id = "ses_e34d0cd52ffeMzGW05mHN4RIm7"
	store, converted, staged := t.TempDir(), filepath.Join(t.TempDir(), "converted.db"), filepath.Join(t.TempDir(), "staged.db")
	for path, query := range map[string]string{
		filepath.Join(store, "opencode.db"): "CREATE TABLE session (id TEXT); INSERT INTO session VALUES ('" + id + "'), ('ses_other');" +
			"CREATE TABLE part (id TEXT, session_id TEXT); CREATE INDEX part_idx ON part (session_id);" +
			"INSERT INTO part VALUES ('kept', '" + id + "'), ('other', 'ses_other');" +
			"CREATE TABLE migration (id TEXT); INSERT INTO migration VALUES ('one'), ('two')",
		converted: "CREATE TABLE session_v2 (id TEXT); INSERT INTO session_v2 VALUES ('" + id + "')",
	} {
		db, err := sql.Open("sqlite", path)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := db.Exec(query); err != nil {
			t.Fatal(err)
		}
		if err := db.Close(); err != nil {
			t.Fatal(err)
		}
	}
	before, err := os.ReadFile(filepath.Join(store, "opencode.db"))
	if err != nil {
		t.Fatal(err)
	}
	dir, log := t.TempDir(), filepath.Join(t.TempDir(), "calls")
	script := "#!/bin/sh\nif [ \"$1\" = --version ]; then echo 2.0.0; exit; fi\necho \"$1 $2\" >> " + log + "\n" +
		"if [ \"$1\" = acp ]; then cp \"$OPENCODE_DB\" " + staged + "; cp " + converted + " \"$OPENCODE_DB\"; cat; fi\n" +
		"if [ \"$2\" = export ]; then printf '%s' '{\"info\":{\"id\":\"" + id + "\"},\"messages\":[]}'; fi\n"
	if err := os.WriteFile(filepath.Join(dir, "opencode"), []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir+string(os.PathListSeparator)+"/usr/bin:/bin")
	data := t.TempDir()
	t.Setenv("XDG_DATA_HOME", data)

	if err := New().ImportOpenCode1(context.Background(), store, "ses_missing", t.TempDir(), nil); err == nil {
		t.Fatal("a chat missing from the OpenCode 1 store was imported")
	}
	if calls, _ := os.ReadFile(log); len(calls) != 0 {
		t.Fatalf("calls for a missing chat = %q", calls)
	}
	if err := os.MkdirAll(filepath.Join(data, "opencode-v2-home", ".session-source-"+id, "opencode", "opencode.db"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := New().ImportOpenCode1(context.Background(), store, id, t.TempDir(), nil); err != nil {
		t.Fatal(err)
	}
	calls, _ := os.ReadFile(log)
	if got := strings.Join(strings.Fields(string(calls)), " "); got != "acp session export session export session delete session import" {
		t.Fatalf("calls = %q", got)
	}
	db, err := sql.Open("sqlite", staged)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = db.Close() }()
	var copied string
	if err := db.QueryRow(`SELECT (SELECT group_concat(id) FROM session) || ' ' || (SELECT group_concat(id) FROM part) || ' ' || (SELECT count(*) FROM migration)`).Scan(&copied); err != nil || copied != id+" kept 2" {
		t.Fatalf("converted store = %q, %v", copied, err)
	}
	if after, err := os.ReadFile(filepath.Join(store, "opencode.db")); err != nil || !bytes.Equal(after, before) {
		t.Fatalf("the OpenCode 1 store changed: %v", err)
	}
	if left, _ := filepath.Glob(filepath.Join(data, "opencode-v2-home", ".session-source-*")); len(left) != 0 {
		t.Fatalf("snapshot left behind: %q", left)
	}
}
