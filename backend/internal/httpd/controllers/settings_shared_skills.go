package controllers

import (
	"context"
	"net/http"
	"os"
	"strconv"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apispec"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/envelope"
	"github.com/aoagents/agent-orchestrator/backend/pkg/skillbridge"
)

const sharedSkillHashHeader = "X-AO-Skill-SHA256"

func (c *SettingsController) registerSharedSkills(r chi.Router) {
	r.Get("/settings/skill-sharing/skills", c.sharedSkills)
	r.Get("/settings/skill-sharing/skills/{folder}/bundle", c.sharedSkillBundle)
}

func (c *SettingsController) sharedSkills(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "GET", "/api/v1/settings/skill-sharing/skills")
		return
	}
	snapshot, err := c.Svc.Get(r.Context())
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	out := SharedSkillsResponse{Enabled: snapshot.SkillSharing, Skills: []SharedSkillResponse{}}
	if !snapshot.SkillSharing {
		envelope.WriteJSON(w, http.StatusOK, out)
		return
	}
	for _, skill := range userSkills(r.Context()) {
		packed, info, err := skillbridge.PackSkill(r.Context(), skill.Path, skillbridge.BundleLimits)
		if err != nil {
			continue
		}
		out.Skills = append(out.Skills, SharedSkillResponse{
			Folder: skill.Folder, Name: info.Name, Description: info.Description,
			Hash: info.Hash, PackedBytes: int64(len(packed)), Files: info.Files,
		})
	}
	envelope.WriteJSON(w, http.StatusOK, out)
}

func (c *SettingsController) sharedSkillBundle(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "GET", "/api/v1/settings/skill-sharing/skills/{folder}/bundle")
		return
	}
	snapshot, err := c.Svc.Get(r.Context())
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	folder := chi.URLParam(r, "folder")
	for _, skill := range userSkills(r.Context()) {
		if !snapshot.SkillSharing || skill.Folder != folder {
			continue
		}
		packed, info, err := skillbridge.PackSkill(r.Context(), skill.Path, skillbridge.BundleLimits)
		if err != nil {
			envelope.WriteAPIError(w, r, http.StatusUnprocessableEntity, "unprocessable", "SKILL_NOT_PACKABLE", err.Error(), nil)
			return
		}
		w.Header().Set("Content-Type", "application/gzip")
		w.Header().Set("Content-Length", strconv.Itoa(len(packed)))
		w.Header().Set(sharedSkillHashHeader, info.Hash)
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(packed)
		return
	}
	envelope.WriteAPIError(w, r, http.StatusNotFound, "not_found", "SHARED_SKILL_NOT_FOUND", "no shared skill has that folder", nil)
}

func userSkills(ctx context.Context) []skillbridge.Skill {
	home, err := os.UserHomeDir()
	if err != nil {
		return nil
	}
	return skillbridge.List(ctx, skillbridge.UserRoots(home))
}
