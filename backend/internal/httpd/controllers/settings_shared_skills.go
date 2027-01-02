package controllers

import (
	"archive/zip"
	"context"
	"crypto/rand"
	"encoding/hex"
	"io"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"

	"github.com/go-chi/chi/v5"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/apispec"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/envelope"
	"github.com/OrchestratorInc/agent-orchestrator/backend/pkg/skillbridge"
)

const (
	localSkillHashHeader   = "X-AO-Skill-SHA256"
	localSkillFolderHeader = "X-AO-Skill-Folder"
	cloudSkillDeviceFile   = "cloud-skills-device"
)

func (c *SettingsController) registerSharedSkills(r chi.Router) {
	r.Get("/settings/cloud-skills/local", c.localSkills)
	r.Get("/settings/cloud-skills/local/{folder}/bundle", c.localSkillBundle)
	r.Post("/settings/cloud-skills/pack", c.packChosenSkill)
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
		writeSkillBundle(w, packed, info.Hash, "")
		return
	}
	envelope.WriteAPIError(w, r, http.StatusNotFound, "not_found", "LOCAL_SKILL_NOT_FOUND", "no skill has that folder", nil)
}

func writeSkillBundle(w http.ResponseWriter, packed []byte, hash, folder string) {
	w.Header().Set("Content-Type", "application/gzip")
	w.Header().Set("Content-Length", strconv.Itoa(len(packed)))
	w.Header().Set(localSkillHashHeader, hash)
	exposed := localSkillHashHeader
	if folder != "" {
		w.Header().Set(localSkillFolderHeader, folder)
		exposed += ", " + localSkillFolderHeader
	}
	// The packaged renderer calls the daemon cross-origin, so it reads these only if exposed.
	w.Header().Add("Access-Control-Expose-Headers", exposed)
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(packed)
}

// packChosenSkill packs a skill folder or .zip the person picked to add to
// Cloud, with the same rules as the skills this computer syncs.
func (c *SettingsController) packChosenSkill(w http.ResponseWriter, r *http.Request) {
	if c.DataDir == "" {
		apispec.NotImplemented(w, r, "POST", "/api/v1/settings/cloud-skills/pack")
		return
	}
	var req PackSkillRequest
	if !decodeConversationBody(w, r, &req) {
		return
	}
	if !filepath.IsAbs(req.Path) {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation", "SKILL_PATH_INVALID", "path must be absolute", nil)
		return
	}
	dir, folder := req.Path, filepath.Base(req.Path)
	// A folder is packed as it is, even one named like an archive.
	if stat, statErr := os.Stat(req.Path); (statErr != nil || !stat.IsDir()) && strings.EqualFold(filepath.Ext(req.Path), ".zip") {
		scratch, err := os.MkdirTemp(c.DataDir, "skill-zip-")
		if err != nil {
			envelope.WriteError(w, r, err)
			return
		}
		defer func() { _ = os.RemoveAll(scratch) }()
		dir, folder, err = unzipSkill(req.Path, scratch, skillbridge.BundleLimits)
		if err != nil {
			envelope.WriteAPIError(w, r, http.StatusUnprocessableEntity, "unprocessable", "SKILL_NOT_PACKABLE", err.Error(), nil)
			return
		}
	}
	packed, info, err := skillbridge.PackSkill(r.Context(), dir, skillbridge.BundleLimits)
	if err != nil {
		envelope.WriteAPIError(w, r, http.StatusUnprocessableEntity, "unprocessable", "SKILL_NOT_PACKABLE", err.Error(), nil)
		return
	}
	writeSkillBundle(w, packed, info.Hash, folder)
}

// unzipSkill writes the regular files of archive into scratch within limits
// and returns the skill folder in it: the archive's root when SKILL.md is
// there, else its one top-level folder. Links and paths leaving the archive
// are refused.
func unzipSkill(archive, scratch string, limits skillbridge.Limits) (dir, folder string, err error) {
	reader, err := zip.OpenReader(archive)
	if err != nil {
		return "", "", errors.Errorf("%s: %w", filepath.Base(archive), zipError(err))
	}
	defer func() { _ = reader.Close() }()
	var size int64
	files := 0
	for _, entry := range reader.File {
		name := strings.TrimPrefix(filepath.ToSlash(entry.Name), "./")
		mode := entry.Mode()
		if strings.HasSuffix(name, "/") || mode.IsDir() {
			continue
		}
		if mode&fs.ModeSymlink != 0 {
			return "", "", errors.Errorf("%s is a link", name)
		}
		if !mode.IsRegular() || !filepath.IsLocal(filepath.FromSlash(name)) {
			return "", "", errors.Errorf("%s cannot be unpacked", name)
		}
		files++
		if files > limits.SkillFiles {
			return "", "", errors.Errorf("%s takes the skill over the limit of %d files", name, limits.SkillFiles)
		}
		written, err := unzipFile(entry, filepath.Join(scratch, filepath.FromSlash(name)), limits.SkillBytes-size)
		size += written
		if errors.Is(err, errSkillZipTooLarge) {
			return "", "", errors.Errorf("%s takes the skill over the limit of %d MB", name, limits.SkillBytes>>20)
		}
		if err != nil {
			return "", "", errors.Errorf("%s: %w", name, zipError(err))
		}
	}
	base := strings.TrimSuffix(filepath.Base(archive), filepath.Ext(archive))
	if _, err := os.Stat(filepath.Join(scratch, "SKILL.md")); err == nil {
		return scratch, base, nil
	}
	entries, err := os.ReadDir(scratch)
	if err != nil {
		return "", "", err
	}
	if len(entries) == 1 && entries[0].IsDir() {
		return filepath.Join(scratch, entries[0].Name()), entries[0].Name(), nil
	}
	return "", "", errors.New("no SKILL.md at the top of the archive or of its one folder")
}

var errSkillZipTooLarge = errors.New("over the size limit")

func unzipFile(entry *zip.File, target string, budget int64) (int64, error) {
	if err := os.MkdirAll(filepath.Dir(target), 0o700); err != nil {
		return 0, err
	}
	in, err := entry.Open()
	if err != nil {
		return 0, err
	}
	defer func() { _ = in.Close() }()
	perm := os.FileMode(0o600)
	if entry.Mode()&0o100 != 0 {
		perm = 0o700
	}
	out, err := os.OpenFile(target, os.O_WRONLY|os.O_CREATE|os.O_EXCL, perm)
	if err != nil {
		return 0, err
	}
	written, err := io.Copy(out, io.LimitReader(in, max(budget, 0)+1))
	if closeErr := out.Close(); err == nil {
		err = closeErr
	}
	if err == nil && written > budget {
		err = errSkillZipTooLarge
	}
	return written, err
}

// zipError keeps a reason free of the scratch path.
func zipError(err error) error {
	var pathErr *fs.PathError
	if errors.As(err, &pathErr) {
		return pathErr.Err
	}
	return err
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
