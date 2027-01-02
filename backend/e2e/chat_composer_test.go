//go:build !windows

package e2e

import (
	"bytes"
	"encoding/base64"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"testing"
	"time"
)

// Scenarios for the composer's completions.
//
// The composer draws a slash menu from what the provider reports and an attachment
// chip from what actually reached the worktree. Both are claims about the outside
// world, so the failure these look for is a menu or a chip that promises something
// the provider or the filesystem will not honour.

// The skill catalog has to come from the provider, because it is assembled from the
// user's own config and the repo's own files — neither of which AO is told about.
func TestChatSkillsComeFromTheProvider(t *testing.T) {
	requireE2E(t)
	d := startDaemon(t, t.TempDir())
	project := seedProject(t, d, "skills")
	session := chatSession(t, d, project, "Reply with exactly: READY")

	var catalog struct {
		Skills []struct {
			Name        string `json:"name"`
			DisplayName string `json:"displayName"`
			Description string `json:"description"`
			Source      string `json:"source"`
		} `json:"skills"`
	}
	d.mustCall("GET", "/sessions/"+session+"/conversation/skills", http.StatusOK, nil, &catalog)

	// An empty catalog is a legitimate answer on a machine with no skills installed,
	// and the composer treats it as "leave `/` alone". What must never happen is a
	// row that cannot be rendered or invoked.
	if len(catalog.Skills) == 0 {
		t.Skip("provider reported no skills on this machine; nothing to assert about rows")
	}

	seen := map[string]bool{}
	for _, skill := range catalog.Skills {
		if skill.Name == "" {
			t.Errorf("skill %+v has no name, so nothing could be inserted for it", skill)
		}
		if skill.DisplayName == "" {
			t.Errorf("skill %q has no label, so its menu row would render blank", skill.Name)
		}
		// The menu keys on name. A duplicate would put the same command in the list
		// twice with no way for the user to tell them apart.
		if seen[skill.Name] {
			t.Errorf("skill %q reported twice", skill.Name)
		}
		seen[skill.Name] = true
		if strings.ContainsAny(skill.Name, " \t\n") {
			// The composer inserts `/<name>`; whitespace in it would split into an
			// argument the provider never receives as part of the command.
			t.Errorf("skill name %q contains whitespace", skill.Name)
		}
	}
}

// The endpoint has to answer for a session whose controller is running, and refuse
// in a way a client can branch on for one whose mode has no conversation at all.
func TestChatSkillsAreRefusedForATUISession(t *testing.T) {
	requireE2E(t)
	d := startDaemon(t, t.TempDir())
	project := seedProject(t, d, "skillstui")

	tui := spawn(t, d, map[string]any{
		"projectId": project, "kind": "worker", "harness": "codex", "mode": "tui",
		"prompt": "do nothing",
	}).Session.ID

	status, body := d.callExpectingError("GET", "/sessions/"+tui+"/conversation/skills", nil)
	if status != http.StatusConflict {
		t.Fatalf("status = %d, want 409 (%+v)", status, body)
	}
	if body.Code != "SESSION_MODE_MISMATCH" {
		t.Errorf("code = %q, want SESSION_MODE_MISMATCH", body.Code)
	}
}

// An attachment chip claims the image is somewhere the agent can open. That is only
// true if staging wrote it into the worktree AND the agent can actually read it, so
// this drives the whole path rather than only the endpoint.
func TestChatAttachmentIsStagedIntoTheWorktreeAndReadableByTheAgent(t *testing.T) {
	requireE2E(t)
	d := startDaemon(t, t.TempDir())
	project := seedProject(t, d, "attachments")
	session := chatSession(t, d, project, "Reply with exactly: READY")

	// A 1x1 PNG. Small enough to inline, real enough to be a valid image.
	const onePixelPNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg=="

	var staged struct {
		SessionID string   `json:"sessionId"`
		Paths     []string `json:"paths"`
	}
	d.mustCall("POST", "/sessions/"+session+"/attachments", http.StatusCreated,
		map[string]any{"attachments": []map[string]any{{"mimeType": "image/png", "data": onePixelPNG}}},
		&staged)

	if len(staged.Paths) != 1 {
		t.Fatalf("staged %d paths, want 1: %+v", len(staged.Paths), staged.Paths)
	}
	path := staged.Paths[0]
	if !strings.HasPrefix(path, ".ao/attachments/") || !strings.HasSuffix(path, ".png") {
		t.Errorf("staged path = %q, want a .png under .ao/attachments/", path)
	}

	// Names must not collide across messages: a chat session attaches repeatedly, and
	// reusing a name would rewrite the image an earlier message still points at.
	var second struct {
		Paths []string `json:"paths"`
	}
	d.mustCall("POST", "/sessions/"+session+"/attachments", http.StatusCreated,
		map[string]any{"attachments": []map[string]any{{"mimeType": "image/png", "data": onePixelPNG}}},
		&second)
	if len(second.Paths) != 1 || second.Paths[0] == path {
		t.Errorf("second staging reused the path %q, overwriting the first image", path)
	}

	// The claim the chip makes, tested against the agent rather than the filesystem.
	send(t, d, session,
		"Run `test -f "+path+" && echo FOUND || echo MISSING` and reply with its exact output.",
		"attach-read")
	snap := d.awaitConversation(session, 3*time.Minute, "the agent to look for the image",
		func(s snapshot) bool { return terminal(s.Turns[len(s.Turns)-1].State) })
	if !contains(snap.assistantText(), "FOUND") {
		t.Fatalf("the agent could not see the staged image at %s:\n%s", path, describe(snap))
	}

	// The images must not dirty the worktree: AO derives session state from durable
	// git facts, and an attachment that reads as an uncommitted change would make a
	// clean session look like it has work in it.
	var files struct {
		Files []struct {
			Path   string `json:"path"`
			Status string `json:"status"`
		} `json:"files"`
	}
	d.mustCall("GET", "/sessions/"+session+"/workspace/files", http.StatusOK, nil, &files)
	for _, file := range files.Files {
		if strings.HasPrefix(file.Path, ".ao/attachments/") {
			t.Errorf("staged attachment %q shows up as a workspace change (%s)", file.Path, file.Status)
		}
	}
}

func TestChatAttachmentSurvivesDaemonRestartRecovery(t *testing.T) {
	requireE2E(t)
	dataDir := t.TempDir()
	d := startDaemon(t, dataDir)
	project := seedProject(t, d, "attachmentrestart")
	session := chatSession(t, d, project, "Reply with exactly: READY")

	const onePixelPNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg=="
	want, err := base64.StdEncoding.DecodeString(onePixelPNG)
	if err != nil {
		t.Fatal(err)
	}
	var staged struct {
		Paths []string `json:"paths"`
	}
	d.mustCall("POST", "/sessions/"+session+"/attachments", http.StatusCreated,
		map[string]any{"attachments": []map[string]any{{"mimeType": "image/png", "data": onePixelPNG}}},
		&staged)
	if len(staged.Paths) != 1 {
		t.Fatalf("staged paths = %v, want one", staged.Paths)
	}
	attachmentPath := staged.Paths[0]
	if got := readAttachmentPreview(t, d, session, attachmentPath, "before-restart"); !bytes.Equal(got, want) {
		t.Fatalf("preview before restart = %x, want %x", got, want)
	}

	d.stop()
	restarted := startDaemon(t, dataDir)
	restarted.awaitLiveController(session, 90*time.Second)
	if got := readAttachmentPreview(t, restarted, session, attachmentPath, "after-restart"); !bytes.Equal(got, want) {
		t.Fatalf("preview after restart = %x, want %x", got, want)
	}

	send(t, restarted, session,
		"Run `wc -c < "+attachmentPath+"` and reply with exactly the number it prints.",
		"attachment-after-restart")
	snap := restarted.awaitConversation(session, 3*time.Minute, "the restored agent to read the attachment",
		func(s snapshot) bool { return terminal(s.Turns[len(s.Turns)-1].State) })
	if !contains(snap.assistantText(), strconv.Itoa(len(want))) {
		t.Fatalf("resumed agent could not read %s:\n%s", attachmentPath, describe(snap))
	}
}

func readAttachmentPreview(t *testing.T, d *daemon, session, attachmentPath, cacheBust string) []byte {
	t.Helper()
	req, err := http.NewRequest(http.MethodGet,
		d.baseURL+"/sessions/"+session+"/preview/files/"+attachmentPath+"?cache-bust="+cacheBust, nil)
	if err != nil {
		t.Fatal(err)
	}
	res, err := httpClient.Do(req)
	if err != nil {
		t.Fatalf("preview %s: %v", attachmentPath, err)
	}
	defer func() { _ = res.Body.Close() }()
	body, err := io.ReadAll(res.Body)
	if err != nil {
		t.Fatal(err)
	}
	if res.StatusCode != http.StatusOK {
		t.Fatalf("preview %s = %d, %s\n%s", attachmentPath, res.StatusCode, body, d.tailLog())
	}
	return body
}

func TestAgentFileDelivery(t *testing.T) {
	nativeInput := filepath.Join(t.TempDir(), "codex-image")
	t.Setenv("AO_E2E_IMAGE_INPUT", nativeInput)
	f := newUsageLimitDaemonFixture(t)
	d, sender, receiver := f.daemon, f.sessions["claude-code"], f.sessions["codex"]
	dir := t.TempDir()
	image, note := filepath.Join(dir, "sample.png"), filepath.Join(dir, "release, notes.txt")
	png, err := base64.StdEncoding.DecodeString("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(image, png, 0600); err != nil {
		t.Fatal(err)
	}
	args := []string{"send", receiver, "Check the sample and launch notes", "--attach", image, "--attach", note, "--client-message-id", "sample-files"}
	if out, err := d.ao(sender, "", args...); err == nil || !strings.Contains(out, "release, notes.txt") {
		t.Fatalf("missing file: %v %s", err, out)
	}
	if err := os.WriteFile(note, []byte("Launch on Friday"), 0600); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		d.mustAO(sender, "", args...)
	}
	snap := d.awaitConversation(receiver, 30*time.Second, "a single relay with both files", func(s snapshot) bool { return len(s.Turns) >= 2 && s.Turns[1].State == "completed" })
	checkName := func(text string) {
		t.Helper()
		if !strings.Contains(text, `.txt (name "release, notes.txt")`) || strings.Contains(text, dir) {
			t.Fatalf("want the basename alongside the workspace path: %q", text)
		}
	}
	var paths []string
	fileRef := regexp.MustCompile(`\.ao/attachments/attachment-[a-zA-Z0-9]+\.[a-z]+`)
	for _, m := range snap.Messages {
		if m.Role == "user" && strings.Contains(m.Text, "Check the sample") {
			if m.Origin != "automation" || !strings.Contains(m.Text, sender) {
				t.Fatalf("sender missing: %+v", m)
			}
			checkName(m.Text)
			paths = append(paths, fileRef.FindAllString(m.Text, -1)...)
		}
	}
	if len(snap.Turns) != 2 || len(paths) != 2 {
		t.Fatalf("unexpected delivery: %s", describe(snap))
	}
	for i, want := range [][]byte{png, []byte("Launch on Friday")} {
		if got := readAttachmentPreview(t, d, receiver, paths[i], "relay"); !bytes.Equal(got, want) {
			t.Fatalf("preview %d differs", i)
		}
	}
	got, err := os.ReadFile(nativeInput)
	if err != nil || string(got) != "data:image/png;base64,"+base64.StdEncoding.EncodeToString(png) {
		t.Fatalf("native image input = %q, %v", got, err)
	}
	for range 2 {
		d.mustAO(sender, "", "send", receiver, "Check the notes again", "--attach", note, "--steer", "--client-message-id", "steer-files")
	}
	snap = d.awaitConversation(receiver, 30*time.Second, "a single steer with the note", func(s snapshot) bool { return len(s.Turns) >= 3 && s.Turns[2].State == "completed" })
	if len(snap.Turns) != 3 || !strings.Contains(describe(snap), "Check the notes again") {
		t.Fatalf("steer: %s", describe(snap))
	}
	for _, m := range snap.Messages {
		if m.Role == "user" && strings.Contains(m.Text, "Check the notes again") {
			checkName(m.Text)
		}
	}
	project := strings.TrimSuffix(sender, "-1")
	spawnArgs := []string{"spawn", "--name", "Orbit", "--project", project, "--mode", "chat", "--harness", "codex", "--prompt", "Check launch", "--attach", image, "--attach", note, "--client-message-id", "spawn-files"}
	child := ""
	for range 2 {
		out := d.mustAO(sender, project, spawnArgs...)
		parts := strings.Fields(out)
		if len(parts) < 3 || parts[0] != "spawned" || child != "" && parts[2] != child {
			t.Fatalf("spawn: %s", out)
		}
		child = parts[2]
	}
	snap = d.awaitConversation(child, 30*time.Second, "a single opening turn with both files", func(s snapshot) bool { return len(s.Turns) >= 1 && s.Turns[0].State == "completed" })
	if len(snap.Turns) != 1 || strings.Count(snap.Messages[0].Text, ".ao/attachments/") != 2 {
		t.Fatalf("spawn: %s", describe(snap))
	}
	checkName(snap.Messages[0].Text)
	// Reusing the same local handle for another recipient stages a separate pair.
	args[1] = child
	d.mustAO(sender, "", args...)
	snap = d.awaitConversation(child, 30*time.Second, "another recipient's copy", func(s snapshot) bool { return len(s.Turns) >= 2 && s.Turns[1].State == "completed" })
	var childPaths []string
	for _, msg := range snap.Messages {
		if msg.Role == "user" && strings.Contains(msg.Text, "Check the sample") {
			childPaths = append(childPaths, fileRef.FindAllString(msg.Text, -1)...)
		}
	}
	if len(childPaths) != 2 || childPaths[0] == paths[0] || childPaths[1] == paths[1] {
		t.Fatalf("recipient paths %v, %v", paths, childPaths)
	}
	if uploads, err := os.ReadDir(filepath.Join(d.dataDir, "attachment-uploads")); err != nil || len(uploads) != 0 {
		t.Fatalf("pending files after send, steer and spawn replays: %v, %v", uploads, err)
	}
}
