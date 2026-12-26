package controllers

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/access"
	"github.com/aoagents/agent-orchestrator/backend/internal/caller"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	settingssvc "github.com/aoagents/agent-orchestrator/backend/internal/service/settings"
	"github.com/aoagents/agent-orchestrator/backend/pkg/skillbridge"
)

type hibernationSettingsService struct {
	SettingsService
	enabled bool
	calls   int
}

func (s *hibernationSettingsService) SetChatHibernationEnabled(_ context.Context, enabled bool) (settingssvc.Snapshot, error) {
	s.enabled = enabled
	s.calls++
	return settingssvc.Snapshot{ChatHibernationEnabled: enabled}, nil
}
func (s *hibernationSettingsService) ChatHarnesses([]domain.AgentHarness) []domain.AgentHarness {
	return nil
}
func (s *hibernationSettingsService) Offering() settingssvc.Offering { return settingssvc.Offering{} }

func TestSettingsChatHibernationRequiresBoolean(t *testing.T) {
	svc := &hibernationSettingsService{}
	c := &SettingsController{Svc: svc}
	for _, body := range []string{`{}`, `{"enabled":null}`, `{"enabled":"true"}`} {
		w := httptest.NewRecorder()
		c.setChatHibernation(w, httptest.NewRequest(http.MethodPatch, "/api/v1/settings/chat-hibernation", strings.NewReader(body)))
		if w.Code != http.StatusBadRequest || svc.calls != 0 {
			t.Fatalf("body=%s status=%d calls=%d", body, w.Code, svc.calls)
		}
	}
	for _, enabled := range []bool{true, false} {
		body := `{"enabled":false}`
		if enabled {
			body = `{"enabled":true}`
		}
		w := httptest.NewRecorder()
		c.setChatHibernation(w, httptest.NewRequest(http.MethodPatch, "/api/v1/settings/chat-hibernation", strings.NewReader(body)))
		var got SettingsResponse
		if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil || w.Code != http.StatusOK || got.ChatHibernationEnabled != enabled {
			t.Fatalf("body=%s status=%d response=%+v err=%v", body, w.Code, got, err)
		}
	}
}

type skillSharingSettingsService struct {
	hibernationSettingsService
	sharing bool
}

func (s *skillSharingSettingsService) SetSkillSharing(_ context.Context, enabled bool) (settingssvc.Snapshot, error) {
	s.sharing = enabled
	s.calls++
	return settingssvc.Snapshot{}, nil
}

func TestSettingsSkillSharingRequiresBoolean(t *testing.T) {
	svc := &skillSharingSettingsService{}
	c := &SettingsController{Svc: svc}
	patch := func(body string) int {
		w := httptest.NewRecorder()
		c.setSkillSharing(w, httptest.NewRequest(http.MethodPatch, "/api/v1/settings/skill-sharing", strings.NewReader(body)))
		return w.Code
	}
	for _, body := range []string{`{}`, `{"enabled":null}`, `{"enabled":"true"}`} {
		if code := patch(body); code != http.StatusBadRequest || svc.calls != 0 {
			t.Fatalf("body=%s status=%d calls=%d", body, code, svc.calls)
		}
	}
	for _, enabled := range []bool{true, false} {
		if code := patch(`{"enabled":` + strconv.FormatBool(enabled) + `}`); code != http.StatusOK || svc.sharing != enabled {
			t.Fatalf("enabled=%v status=%d stored=%v", enabled, code, svc.sharing)
		}
	}
}

func (s *skillSharingSettingsService) Get(context.Context) (settingssvc.Snapshot, error) {
	return settingssvc.Snapshot{SkillSharing: s.sharing}, nil
}

func TestLocalSkillsListWhatTheyPackAndKeepUnreadableOnes(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	skills := filepath.Join(home, ".claude", "skills")
	for folder, doc := range map[string]string{
		"deploy": "---\nname: deploy\ndescription: Deploys.\n---\nRun it.\n",
		"broken": "no frontmatter",
	} {
		if err := os.MkdirAll(filepath.Join(skills, folder), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(skills, folder, "SKILL.md"), []byte(doc), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(skills, "deploy", ".env"), []byte("TOKEN=x"), 0o600); err != nil {
		t.Fatal(err)
	}
	linked := runtime.GOOS != "windows"
	if linked {
		plugin := filepath.Join(home, ".claude", "plugins", "cache", "aws", "skills", "aws-cdk")
		for path, body := range map[string]string{
			filepath.Join(plugin, "SKILL.md"):                             "---\nname: aws-cdk\ndescription: CDK.\n---\nSee references/cdk.md.\n",
			filepath.Join(plugin, "references", "cdk.md"):                 "cdk",
			filepath.Join(home, ".codex", "skills", "locked", "SKILL.md"): "---\nname: locked\ndescription: Locked.\n---\nRun it.\n",
			filepath.Join(home, ".codex", "skills", "locked", "run.sh"):   "#!/bin/sh\n",
		} {
			if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
				t.Fatal(err)
			}
		}
		if err := os.MkdirAll(filepath.Join(home, ".agents", "skills"), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(plugin, filepath.Join(home, ".agents", "skills", "aws-cdk")); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(filepath.Join("..", "..", ".agents", "skills", "aws-cdk"), filepath.Join(skills, "aws-cdk")); err != nil {
			t.Fatal(err)
		}
		if os.Geteuid() != 0 {
			if err := os.Chmod(filepath.Join(home, ".codex", "skills", "locked", "run.sh"), 0); err != nil {
				t.Fatal(err)
			}
		}
	}
	router := chi.NewRouter()
	(&SettingsController{Svc: &skillSharingSettingsService{}, DataDir: t.TempDir()}).Register(router)
	get := func(target string) *httptest.ResponseRecorder {
		w := httptest.NewRecorder()
		router.ServeHTTP(w, httptest.NewRequest(http.MethodGet, target, nil))
		return w
	}
	var list LocalSkillsResponse
	w := get("/settings/cloud-skills/local")
	if json.Unmarshal(w.Body.Bytes(), &list) != nil || len(list.Device) != 32 || strings.Contains(w.Body.String(), home) {
		t.Fatalf("list = %s", w.Body.String())
	}
	files, hashes := map[string]int{}, map[string]string{}
	for _, skill := range list.Skills {
		files[skill.Folder], hashes[skill.Folder] = skill.Files, skill.Hash
	}
	reasons := map[string]string{}
	for _, skill := range list.Unreadable {
		reasons[skill.Folder] = skill.Reason
	}
	if files["deploy"] != 1 || reasons["broken"] == "" {
		t.Fatalf("skills = %v, unreadable = %v", files, reasons)
	}
	if linked && files["aws-cdk"] != 2 {
		t.Fatalf("a skill linked in from a plugin folder: skills = %v, unreadable = %v", files, reasons)
	}
	if linked && os.Geteuid() != 0 && reasons["locked"] != "run.sh: permission denied" {
		t.Fatalf("locked reason = %q, want the file and why", reasons["locked"])
	}
	var again LocalSkillsResponse
	if w := get("/settings/cloud-skills/local"); json.Unmarshal(w.Body.Bytes(), &again) != nil || again.Device != list.Device {
		t.Fatalf("device changed: %s", w.Body.String())
	}
	w = get("/settings/cloud-skills/local/deploy/bundle")
	info, err := skillbridge.ReadBundle(bytes.NewReader(w.Body.Bytes()), skillbridge.BundleLimits)
	if w.Code != http.StatusOK || err != nil || info.Hash != hashes["deploy"] || w.Header().Get(localSkillHashHeader) != info.Hash {
		t.Fatalf("bundle = %d %v %+v", w.Code, err, info)
	}
	if !slices.Contains(w.Header().Values("Access-Control-Expose-Headers"), localSkillHashHeader) {
		t.Fatalf("Access-Control-Expose-Headers = %q, want the renderer allowed to read the hash", w.Header().Values("Access-Control-Expose-Headers"))
	}
	if w := get("/settings/cloud-skills/local/broken/bundle"); w.Code != http.StatusNotFound || strings.Contains(w.Body.String(), home) {
		t.Fatalf("broken bundle = %d %s", w.Code, w.Body.String())
	}
}

func TestPackChosenSkillPacksAFolderOrZipAndRefusesUnsafeArchives(t *testing.T) {
	work := t.TempDir()
	router := chi.NewRouter()
	(&SettingsController{Svc: &skillSharingSettingsService{}, DataDir: t.TempDir()}).Register(router)
	pack := func(path string) *httptest.ResponseRecorder {
		body, _ := json.Marshal(PackSkillRequest{Path: path})
		w := httptest.NewRecorder()
		router.ServeHTTP(w, httptest.NewRequest(http.MethodPost, "/settings/cloud-skills/pack", bytes.NewReader(body)))
		return w
	}
	skillDoc := "---\nname: review\ndescription: Reviews.\n---\nRun it.\n"
	folder := filepath.Join(work, "review")
	for name, body := range map[string]string{"SKILL.md": skillDoc, "notes.md": "n", ".env": "TOKEN=x"} {
		if err := os.MkdirAll(folder, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(folder, name), []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	w := pack(folder)
	info, err := skillbridge.ReadBundle(bytes.NewReader(w.Body.Bytes()), skillbridge.BundleLimits)
	if w.Code != http.StatusOK || err != nil || info.Files != 2 || w.Header().Get(localSkillHashHeader) != info.Hash || w.Header().Get(localSkillFolderHeader) != "review" {
		t.Fatalf("folder = %d %v %+v %v", w.Code, err, info, w.Header())
	}
	if exposed := strings.Join(w.Header().Values("Access-Control-Expose-Headers"), ","); !strings.Contains(exposed, localSkillFolderHeader) {
		t.Fatalf("Access-Control-Expose-Headers = %q", exposed)
	}
	zipNamed := filepath.Join(work, "review.zip")
	if err := os.Rename(folder, zipNamed); err != nil {
		t.Fatal(err)
	}
	if w := pack(zipNamed); w.Code != http.StatusOK || w.Header().Get(localSkillFolderHeader) != "review.zip" {
		t.Fatalf("folder named .zip = %d %s", w.Code, w.Body.String())
	}
	archive := func(name string, entries map[string]string) string {
		path := filepath.Join(work, name)
		file, err := os.Create(path)
		if err != nil {
			t.Fatal(err)
		}
		zw := zip.NewWriter(file)
		for entry, body := range entries {
			out, err := zw.Create(entry)
			if err != nil {
				t.Fatal(err)
			}
			_, _ = out.Write([]byte(body))
		}
		if err := errors.Join(zw.Close(), file.Close()); err != nil {
			t.Fatal(err)
		}
		return path
	}
	for name, want := range map[string]string{
		archive("flat.zip", map[string]string{"SKILL.md": skillDoc}):          "flat",
		archive("nested.zip", map[string]string{"triage/SKILL.md": skillDoc}): "triage",
	} {
		if w := pack(name); w.Code != http.StatusOK || w.Header().Get(localSkillFolderHeader) != want {
			t.Fatalf("%s = %d %s %v", filepath.Base(name), w.Code, w.Body.String(), w.Header())
		}
	}
	for name, reason := range map[string]string{
		archive("escape.zip", map[string]string{"SKILL.md": skillDoc, "../outside.md": "x"}): "../outside.md cannot be unpacked",
		archive("empty.zip", map[string]string{"README.md": "x"}):                            "no SKILL.md",
	} {
		w := pack(name)
		if w.Code != http.StatusUnprocessableEntity || !strings.Contains(w.Body.String(), reason) || strings.Contains(w.Body.String(), work) {
			t.Fatalf("%s = %d %s", filepath.Base(name), w.Code, w.Body.String())
		}
	}
	if _, err := os.Stat(filepath.Join(work, "outside.md")); err == nil {
		t.Fatal("an archive wrote outside its folder")
	}
	if w := pack("relative/review"); w.Code != http.StatusBadRequest {
		t.Fatalf("relative path = %d", w.Code)
	}
}

type canvasSettingsService struct {
	hibernationSettingsService
	canvas bool
}

func (s *canvasSettingsService) SetCanvas(_ context.Context, enabled bool) (settingssvc.Snapshot, error) {
	s.canvas = enabled
	s.calls++
	return settingssvc.Snapshot{Canvas: enabled}, nil
}

func TestSettingsCanvasRequiresBoolean(t *testing.T) {
	svc := &canvasSettingsService{}
	c := &SettingsController{Svc: svc}
	patch := func(body string) int {
		w := httptest.NewRecorder()
		c.setCanvas(w, httptest.NewRequest(http.MethodPatch, "/api/v1/settings/canvas", strings.NewReader(body)))
		return w.Code
	}
	for _, body := range []string{`{}`, `{"enabled":null}`, `{"enabled":"true"}`} {
		if code := patch(body); code != http.StatusBadRequest || svc.calls != 0 {
			t.Fatalf("body=%s status=%d calls=%d", body, code, svc.calls)
		}
	}
	for _, enabled := range []bool{true, false} {
		if code := patch(`{"enabled":` + strconv.FormatBool(enabled) + `}`); code != http.StatusOK || svc.canvas != enabled {
			t.Fatalf("enabled=%v status=%d stored=%v", enabled, code, svc.canvas)
		}
	}
}

type versionRefreshSettingsService struct {
	hibernationSettingsService
	refresh bool
}

func (s *versionRefreshSettingsService) SetVersionRefresh(_ context.Context, enabled bool) (settingssvc.Snapshot, error) {
	s.refresh = enabled
	s.calls++
	return settingssvc.Snapshot{VersionRefresh: enabled}, nil
}

func TestSettingsVersionRefreshRequiresBoolean(t *testing.T) {
	svc := &versionRefreshSettingsService{}
	c := &SettingsController{Svc: svc}
	for _, body := range []string{`{}`, `{"enabled":null}`, `{"enabled":"false"}`} {
		w := httptest.NewRecorder()
		c.setVersionRefresh(w, httptest.NewRequest(http.MethodPatch, "/api/v1/settings/version-refresh", strings.NewReader(body)))
		if w.Code != http.StatusBadRequest || svc.calls != 0 {
			t.Fatalf("body=%s status=%d calls=%d", body, w.Code, svc.calls)
		}
	}
	w := httptest.NewRecorder()
	c.setVersionRefresh(w, httptest.NewRequest(http.MethodPatch, "/api/v1/settings/version-refresh", strings.NewReader(`{"enabled":false}`)))
	var got SettingsResponse
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil || w.Code != http.StatusOK || got.VersionRefresh || svc.refresh {
		t.Fatalf("status=%d response=%+v err=%v", w.Code, got, err)
	}
}

type computerUseSettingsService struct {
	hibernationSettingsService
	computerUse bool
}

func (s *computerUseSettingsService) SetComputerUse(_ context.Context, enabled bool) (settingssvc.Snapshot, error) {
	s.computerUse = enabled
	s.calls++
	return settingssvc.Snapshot{ComputerUse: enabled}, nil
}

func TestSettingsComputerUseRequiresBoolean(t *testing.T) {
	svc := &computerUseSettingsService{}
	c := &SettingsController{Svc: svc}
	for _, body := range []string{`{}`, `{"enabled":null}`, `{"enabled":"true"}`} {
		w := httptest.NewRecorder()
		c.setComputerUse(w, httptest.NewRequest(http.MethodPatch, "/api/v1/settings/computer-use", strings.NewReader(body)))
		if w.Code != http.StatusBadRequest || svc.calls != 0 {
			t.Fatalf("body=%s status=%d calls=%d", body, w.Code, svc.calls)
		}
	}
	w := httptest.NewRecorder()
	c.setComputerUse(w, httptest.NewRequest(http.MethodPatch, "/api/v1/settings/computer-use", strings.NewReader(`{"enabled":true}`)))
	var got SettingsResponse
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil || w.Code != http.StatusOK || !got.ComputerUse || !svc.computerUse {
		t.Fatalf("status=%d response=%+v err=%v", w.Code, got, err)
	}
}

type retentionSettingsService struct {
	hibernationSettingsService
	days int
}

func (s *retentionSettingsService) SetSessionRetentionDays(_ context.Context, days int) (settingssvc.Snapshot, error) {
	s.days = days
	s.calls++
	return settingssvc.Snapshot{SessionRetentionDays: days}, nil
}

func TestSettingsSessionRetentionRequiresDays(t *testing.T) {
	svc := &retentionSettingsService{}
	c := &SettingsController{Svc: svc}
	for _, body := range []string{`{}`, `{"days":null}`, `{"days":"30"}`} {
		w := httptest.NewRecorder()
		c.setSessionRetention(w, httptest.NewRequest(http.MethodPatch, "/api/v1/settings/session-retention", strings.NewReader(body)))
		if w.Code != http.StatusBadRequest || svc.calls != 0 {
			t.Fatalf("body=%s status=%d calls=%d", body, w.Code, svc.calls)
		}
	}
	w := httptest.NewRecorder()
	c.setSessionRetention(w, httptest.NewRequest(http.MethodPatch, "/api/v1/settings/session-retention", strings.NewReader(`{"days":30}`)))
	var got SettingsResponse
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil || w.Code != http.StatusOK || got.SessionRetentionDays != 30 || svc.days != 30 {
		t.Fatalf("status=%d response=%+v err=%v", w.Code, got, err)
	}
}

type commitAttributionSettingsService struct {
	hibernationSettingsService
	commitAttribution bool
}

func (s *commitAttributionSettingsService) SetCommitAttribution(_ context.Context, enabled bool) (settingssvc.Snapshot, error) {
	s.commitAttribution = enabled
	s.calls++
	return settingssvc.Snapshot{CommitAttribution: enabled}, nil
}

func TestSettingsCommitAttributionRequiresBoolean(t *testing.T) {
	svc := &commitAttributionSettingsService{}
	c := &SettingsController{Svc: svc}
	for _, body := range []string{`{}`, `{"enabled":null}`, `{"enabled":"true"}`} {
		w := httptest.NewRecorder()
		c.setCommitAttribution(w, httptest.NewRequest(http.MethodPatch, "/api/v1/settings/commit-attribution", strings.NewReader(body)))
		if w.Code != http.StatusBadRequest || svc.calls != 0 {
			t.Fatalf("body=%s status=%d calls=%d", body, w.Code, svc.calls)
		}
	}
	w := httptest.NewRecorder()
	c.setCommitAttribution(w, httptest.NewRequest(http.MethodPatch, "/api/v1/settings/commit-attribution", strings.NewReader(`{"enabled":true}`)))
	var got SettingsResponse
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil || w.Code != http.StatusOK || !got.CommitAttribution || !svc.commitAttribution {
		t.Fatalf("status=%d response=%+v err=%v", w.Code, got, err)
	}
}

type cloudOffloadSettingsService struct {
	hibernationSettingsService
	changes []settingssvc.CloudOffloadChange
	err     error
}

func (s *cloudOffloadSettingsService) SetCloudOffload(_ context.Context, change settingssvc.CloudOffloadChange) (settingssvc.Snapshot, error) {
	s.changes = append(s.changes, change)
	if s.err != nil {
		return settingssvc.Snapshot{}, s.err
	}
	value := settingssvc.CloudOffload{Enabled: true, MaxWorkers: 2}
	if change.MaxWorkers != nil {
		value.MaxWorkers = *change.MaxWorkers
	}
	if change.ClearMaxWorkers {
		value.MaxWorkers = 0
	}
	return settingssvc.Snapshot{CloudOffload: value}, nil
}

// A null limit removes it and an absent one keeps it; the answer says null for no limit.
func TestSettingsCloudOffloadTellsANullLimitFromAnAbsentOne(t *testing.T) {
	for body, want := range map[string]struct {
		clear bool
		max   string
	}{
		`{"enabled":true}`:                           {false, `"maxCloudWorkers":2`},
		`{"enabled":true,"maxCloudWorkers":5}`:       {false, `"maxCloudWorkers":5`},
		`{"maxCloudWorkers":null}`:                   {true, `"maxCloudWorkers":null`},
		`{"maxCloudWorkers": null, "enabled": true}`: {true, `"maxCloudWorkers":null`},
	} {
		svc := &cloudOffloadSettingsService{}
		w := httptest.NewRecorder()
		(&SettingsController{Svc: svc}).setCloudOffload(w, httptest.NewRequest(http.MethodPatch, "/api/v1/settings/cloud-offload", strings.NewReader(body)))
		if w.Code != http.StatusOK || len(svc.changes) != 1 || svc.changes[0].ClearMaxWorkers != want.clear || !strings.Contains(w.Body.String(), want.max) {
			t.Fatalf("%s: status=%d changes=%+v body=%s", body, w.Code, svc.changes, w.Body.String())
		}
	}
}

// The service refuses an agent's change that turns offload on, so the route
// must mark every agent caller: a session's CLI, its browser capability, and an agent token.
func TestSettingsCloudOffloadMarksAgentCallersAndTheSource(t *testing.T) {
	for _, tc := range []struct {
		name       string
		header     string
		token      bool
		source     string
		wantAgent  bool
		wantSource string
	}{
		{name: "the app", source: "app", wantSource: "app"},
		{name: "the CLI outside a session", source: "cli", wantSource: "cli"},
		{name: "an agent session's CLI", header: caller.Header, source: "cli", wantAgent: true, wantSource: "cli"},
		{name: "an agent session's capability", header: browserCapabilityHeader, wantAgent: true, wantSource: "other"},
		{name: "an agent session on another machine", header: caller.AgentHeader, source: "cli", wantAgent: true, wantSource: "cli"},
		{name: "an agent token", token: true, source: "anything", wantAgent: true, wantSource: "other"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			svc := &cloudOffloadSettingsService{}
			c := &SettingsController{Svc: svc}
			req := httptest.NewRequest(http.MethodPatch, "/api/v1/settings/cloud-offload", strings.NewReader(`{"enabled":true,"source":"`+tc.source+`"}`))
			if tc.header != "" {
				req.Header.Set(tc.header, "aa-orchestrator")
			}
			if tc.token {
				req = req.WithContext(access.WithCaller(req.Context(), access.Caller{Kind: access.CallerToken, ID: "tok"}))
			}
			w := httptest.NewRecorder()
			c.setCloudOffload(w, req)
			var got SettingsResponse
			if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil || w.Code != http.StatusOK || !got.CloudOffload.Enabled || got.CloudOffload.MaxCloudWorkers == nil || *got.CloudOffload.MaxCloudWorkers != 2 {
				t.Fatalf("status=%d body=%s err=%v", w.Code, w.Body.String(), err)
			}
			if len(svc.changes) != 1 || svc.changes[0].FromAgent != tc.wantAgent || svc.changes[0].Source != tc.wantSource {
				t.Fatalf("changes = %+v, want fromAgent=%v source=%s", svc.changes, tc.wantAgent, tc.wantSource)
			}
		})
	}
}

func TestSettingsCloudOffloadAnswersTheRefusalAsForbidden(t *testing.T) {
	svc := &cloudOffloadSettingsService{err: apierr.Forbidden("CLOUD_OFFLOAD_REQUIRES_USER", "only the user")}
	c := &SettingsController{Svc: svc}
	w := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPatch, "/api/v1/settings/cloud-offload", strings.NewReader(`{"enabled":true}`))
	req.Header.Set(caller.Header, "aa-orchestrator")
	c.setCloudOffload(w, req)
	if w.Code != http.StatusForbidden || !strings.Contains(w.Body.String(), "CLOUD_OFFLOAD_REQUIRES_USER") {
		t.Fatalf("status=%d body=%s", w.Code, w.Body.String())
	}
}
