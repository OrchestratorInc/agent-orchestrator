package controllers

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"

	"github.com/go-chi/chi/v5"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/apispec"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/envelope"
	"github.com/OrchestratorInc/agent-orchestrator/backend/pkg/skillbridge"
)

const (
	localSkillHashHeader = "X-AO-Skill-SHA256"
	cloudSkillDeviceFile = "cloud-skills-device"
)

func (c *SettingsController) registerSharedSkills(r chi.Router) {
	r.Get("/settings/cloud-skills/local", c.localSkills)
	r.Get("/settings/cloud-skills/local/{folder}/bundle", c.localSkillBundle)
}

func (c *SettingsController) localSkills(w http.ResponseWriter, r *http.Request) {
	if c.DataDir == "" {
		apispec.NotImplemented(w, r, "GET", "/api/v1/settings/cloud-skills/local")
		return
	}
	device, err := c.cloudSkillDevice()
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	out := LocalSkillsResponse{Device: device, Skills: []LocalSkillResponse{}, Unreadable: []UnreadableLocalSkill{}}
	skills, unreadable, err := userSkills(r.Context())
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	for folder, err := range unreadable {
		out.Unreadable = append(out.Unreadable, UnreadableLocalSkill{Folder: folder, Reason: err.Error()})
	}
	slices.SortFunc(out.Unreadable, func(a, b UnreadableLocalSkill) int { return strings.Compare(a.Folder, b.Folder) })
	for _, skill := range skills {
		info, err := skillbridge.DescribeSkill(r.Context(), skill.Path, skillbridge.BundleLimits)
		if err != nil {
			out.Unreadable = append(out.Unreadable, UnreadableLocalSkill{Folder: skill.Folder, Reason: err.Error()})
			continue
		}
		out.Skills = append(out.Skills, LocalSkillResponse{
			Folder: skill.Folder, Name: info.Name, Description: info.Description,
			Hash: info.Hash, Bytes: info.Bytes, Files: info.Files,
		})
	}
	envelope.WriteJSON(w, http.StatusOK, out)
}

func (c *SettingsController) localSkillBundle(w http.ResponseWriter, r *http.Request) {
	folder := chi.URLParam(r, "folder")
	skills, _, err := userSkills(r.Context())
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	for _, skill := range skills {
		if skill.Folder != folder {
			continue
		}
		packed, info, err := skillbridge.PackSkill(r.Context(), skill.Path, skillbridge.BundleLimits)
		if err != nil {
			envelope.WriteAPIError(w, r, http.StatusUnprocessableEntity, "unprocessable", "SKILL_NOT_PACKABLE", err.Error(), nil)
			return
		}
		w.Header().Set("Content-Type", "application/gzip")
		w.Header().Set("Content-Length", strconv.Itoa(len(packed)))
		w.Header().Set(localSkillHashHeader, info.Hash)
		// The packaged renderer calls the daemon cross-origin, so it reads the hash only if exposed.
		w.Header().Add("Access-Control-Expose-Headers", localSkillHashHeader)
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(packed)
		return
	}
	envelope.WriteAPIError(w, r, http.StatusNotFound, "not_found", "LOCAL_SKILL_NOT_FOUND", "no skill has that folder", nil)
}

// cloudSkillDevice is this computer's id for the skills it uploads, made once
// and kept in the data dir, so each computer removes only its own uploads.
func (c *SettingsController) cloudSkillDevice() (string, error) {
	cloudSkillDeviceMu.Lock()
	defer cloudSkillDeviceMu.Unlock()
	path := filepath.Join(c.DataDir, cloudSkillDeviceFile)
	if data, err := os.ReadFile(path); err == nil {
		if id := strings.TrimSpace(string(data)); len(id) == 32 {
			return id, nil
		}
	}
	raw := make([]byte, 16)
	if _, err := rand.Read(raw); err != nil {
		return "", err
	}
	id := hex.EncodeToString(raw)
	if err := os.MkdirAll(c.DataDir, 0o700); err != nil {
		return "", err
	}
	return id, os.WriteFile(path, []byte(id+"\n"), 0o600)
}

var cloudSkillDeviceMu sync.Mutex

func userSkills(ctx context.Context) ([]skillbridge.Skill, map[string]error, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return nil, nil, err
	}
	return skillbridge.ListWithUnreadable(ctx, skillbridge.UserRoots(home))
}
