// Package receivedskills keeps the skills the user's other computers share
// with this one, under <dataDir>/received-skills/<sending computer>/<skill>.
// Nothing is written to ~/.agents, ~/.claude or ~/.codex, and a computer
// reaches only the skills it sent itself.
package receivedskills

import (
	"bytes"
	"context"
	"encoding/json"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/skillassets"
	"github.com/OrchestratorInc/agent-orchestrator/backend/pkg/skillbridge"
)

const (
	rootName     = "received-skills"
	manifestName = ".received.json"

	// MaxSkills bounds how many skills one computer may keep here.
	MaxSkills = 500
	// MaxBundleBytes bounds a packed skill: its files' limit and the archive's own headers.
	MaxBundleBytes = 40 << 20
)

// Reasons a skill is not taken.
var (
	ErrInvalidDevice = errors.New("the sending computer's id is not valid")
	ErrInvalidFolder = errors.New("the skill's folder name is not valid")
	ErrReserved      = errors.New("this name belongs to one of Orchestrator's own skills")
	ErrHashMismatch  = errors.New("the skill's contents do not match its hash")
	ErrFull          = errors.New("this computer keeps no more skills from that computer")
	ErrWithdrawn     = errors.New("the sending computer stopped before the skill was stored")
)

var (
	devicePattern = regexp.MustCompile(`^[0-9a-f]{32}$`)
	folderPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._ -]{0,127}$`)
)

// Skill is one received skill as it was stored.
type Skill struct {
	Folder      string `json:"-"`
	Name        string `json:"name"`
	Description string `json:"description"`
	// Hash is empty while the skill's files are being replaced.
	Hash  string `json:"hash"`
	Bytes int64  `json:"bytes"`
	Files int    `json:"files"`
	// Overridden reports a different skill of the same name installed on this
	// computer, which sessions use instead.
	Overridden bool `json:"-"`
}

type manifest struct {
	Skills map[string]Skill `json:"skills"`
}

// Store reads and changes the received skills.
type Store struct {
	root  string
	total int64
	mu    sync.Mutex
	// removals counts DeleteAll calls for each device.
	removals map[string]uint64
}

// NewStore keeps received skills under dataDir. Without one there is no store.
func NewStore(dataDir string) *Store {
	if strings.TrimSpace(dataDir) == "" {
		return nil
	}
	return &Store{root: filepath.Join(dataDir, rootName), total: skillbridge.DefaultLimits.TotalBytes, removals: map[string]uint64{}}
}

// Roots are the folders of received skills, one for each sending computer.
func Roots(dataDir string) []string {
	if strings.TrimSpace(dataDir) == "" {
		return nil
	}
	entries, err := os.ReadDir(filepath.Join(dataDir, rootName))
	if err != nil {
		return nil
	}
	var roots []string
	for _, entry := range entries {
		if entry.IsDir() && devicePattern.MatchString(entry.Name()) {
			roots = append(roots, filepath.Join(dataDir, rootName, entry.Name()))
		}
	}
	return roots
}

// Holds reports whether path, with its links resolved, is a received skill's.
func Holds(dataDir, path string) bool {
	resolved, err := filepath.EvalSymlinks(dataDir)
	if err != nil {
		return false
	}
	rel, err := filepath.Rel(filepath.Join(resolved, rootName), path)
	return err == nil && rel != "." && filepath.IsLocal(rel)
}

// List returns the skills device sent.
func (s *Store) List(ctx context.Context, device string) ([]Skill, error) {
	if !devicePattern.MatchString(device) {
		return nil, ErrInvalidDevice
	}
	s.mu.Lock()
	stored, err := s.read(device)
	s.mu.Unlock()
	if err != nil {
		return nil, err
	}
	installed := installedSkills(ctx)
	skills := make([]Skill, 0, len(stored.Skills))
	for folder, skill := range stored.Skills {
		skill.Folder = folder
		skill.Overridden = installed.overrides(ctx, skill)
		skills = append(skills, skill)
	}
	return skills, nil
}

// Removals is how often device took all its skills back. Read it before an
// upload's body arrives and pass it to Put.
func (s *Store) Removals(device string) uint64 {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.removals[device]
}

// Put stores one packed skill from device, replacing the one in its folder.
// The whole bundle is checked before anything is written. An upload that has
// ended, or began before device took its skills back, is not stored.
func (s *Store) Put(ctx context.Context, device, folder, hash string, bundle []byte, removals uint64) (Skill, error) {
	if !devicePattern.MatchString(device) {
		return Skill{}, ErrInvalidDevice
	}
	if !validFolder(folder) {
		return Skill{}, ErrInvalidFolder
	}
	info, err := skillbridge.ReadBundle(bytes.NewReader(bundle), skillbridge.BundleLimits)
	if err != nil {
		return Skill{}, err
	}
	if info.Hash != hash {
		return Skill{}, ErrHashMismatch
	}
	if reserved(folder) || reserved(info.Name) {
		return Skill{}, ErrReserved
	}
	skill := Skill{Folder: folder, Name: info.Name, Description: info.Description, Hash: info.Hash, Bytes: info.Bytes, Files: info.Files}
	if err := s.store(ctx, device, skill, bundle, removals); err != nil {
		return Skill{}, err
	}
	skill.Overridden = installedSkills(ctx).overrides(ctx, skill)
	return skill, nil
}

func (s *Store) store(ctx context.Context, device string, skill Skill, bundle []byte, removals uint64) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if ctx.Err() != nil || s.removals[device] != removals {
		return ErrWithdrawn
	}
	stored, err := s.read(device)
	if err != nil {
		return err
	}
	total, count := skill.Bytes, 1
	var respelled []string
	for folder, other := range stored.Skills {
		if strings.EqualFold(folder, skill.Folder) {
			if folder != skill.Folder {
				respelled = append(respelled, folder)
			}
			continue
		}
		total += other.Bytes
		count++
	}
	if total > s.total || count > MaxSkills {
		return ErrFull
	}
	dir := filepath.Join(s.root, device)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	for _, folder := range respelled {
		if err := os.RemoveAll(filepath.Join(dir, folder)); err != nil {
			return err
		}
		delete(stored.Skills, folder)
	}
	// Recorded without its hash first, so a write cut short is sent again.
	pending := skill
	pending.Hash = ""
	stored.Skills[skill.Folder] = pending
	if err := s.write(device, stored); err != nil {
		return err
	}
	if _, err := skillbridge.UnpackSkill(bytes.NewReader(bundle), filepath.Join(dir, skill.Folder), skillbridge.BundleLimits); err != nil {
		return err
	}
	stored.Skills[skill.Folder] = skill
	return s.write(device, stored)
}

// Delete removes one skill device sent. One it did not send is left alone.
func (s *Store) Delete(device, folder string) error {
	if !devicePattern.MatchString(device) {
		return ErrInvalidDevice
	}
	if !validFolder(folder) {
		return ErrInvalidFolder
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	stored, err := s.read(device)
	if err != nil {
		return err
	}
	if _, found := stored.Skills[folder]; !found {
		return nil
	}
	if err := os.RemoveAll(filepath.Join(s.root, device, folder)); err != nil {
		return err
	}
	delete(stored.Skills, folder)
	if len(stored.Skills) == 0 {
		return os.RemoveAll(filepath.Join(s.root, device))
	}
	return s.write(device, stored)
}

// DeleteAll removes every skill device sent.
func (s *Store) DeleteAll(device string) error {
	if !devicePattern.MatchString(device) {
		return ErrInvalidDevice
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.removals[device]++
	return os.RemoveAll(filepath.Join(s.root, device))
}

func (s *Store) read(device string) (manifest, error) {
	stored := manifest{Skills: map[string]Skill{}}
	data, err := os.ReadFile(filepath.Join(s.root, device, manifestName))
	if err != nil && !errors.Is(err, fs.ErrNotExist) {
		return stored, err
	}
	var saved manifest
	if err != nil || json.Unmarshal(data, &saved) != nil {
		return s.recovered(device)
	}
	for folder, skill := range saved.Skills {
		if validFolder(folder) {
			stored.Skills[folder] = skill
		}
	}
	return stored, nil
}

// recovered stands in for a missing or damaged manifest: it lists the folders
// on disk without a hash, so their computer sends each again or removes it.
func (s *Store) recovered(device string) (manifest, error) {
	stored := manifest{Skills: map[string]Skill{}}
	entries, err := os.ReadDir(filepath.Join(s.root, device))
	if errors.Is(err, fs.ErrNotExist) {
		return stored, nil
	}
	if err != nil {
		return stored, err
	}
	for _, entry := range entries {
		if entry.IsDir() && validFolder(entry.Name()) {
			stored.Skills[entry.Name()] = Skill{}
		}
	}
	return stored, nil
}

func (s *Store) write(device string, stored manifest) error {
	data, err := json.MarshalIndent(stored, "", "  ")
	if err != nil {
		return err
	}
	dir := filepath.Join(s.root, device)
	temp, err := os.CreateTemp(dir, ".write-")
	if err != nil {
		return err
	}
	_, err = temp.Write(append(data, '\n'))
	if err = errors.Join(err, temp.Close()); err == nil {
		err = os.Rename(temp.Name(), filepath.Join(dir, manifestName))
	}
	if err != nil {
		_ = os.Remove(temp.Name())
	}
	return err
}

func validFolder(folder string) bool {
	// Windows drops a trailing dot or space, which would name another folder.
	return folderPattern.MatchString(folder) && strings.TrimRight(folder, ". ") == folder && filepath.IsLocal(folder)
}

func reserved(name string) bool {
	return strings.EqualFold(name, skillassets.SkillName) || strings.EqualFold(name, skillassets.BugTriageSkillName)
}

type installedSet map[string]skillbridge.Skill

func installedSkills(ctx context.Context) installedSet {
	home, err := os.UserHomeDir()
	if err != nil {
		return nil
	}
	installed := installedSet{}
	for _, skill := range skillbridge.List(ctx, skillbridge.UserRoots(home)) {
		for _, key := range []string{strings.ToLower(skill.Folder), strings.ToLower(skill.Name)} {
			if _, taken := installed[key]; !taken {
				installed[key] = skill
			}
		}
	}
	return installed
}

// overrides reports whether this computer has another skill under the received
// one's folder or name. The same skill on both computers is no difference.
func (s installedSet) overrides(ctx context.Context, received Skill) bool {
	own, found := s[strings.ToLower(received.Folder)]
	if !found {
		own, found = s[strings.ToLower(received.Name)]
	}
	if !found {
		return false
	}
	info, err := skillbridge.DescribeSkill(ctx, own.Path, skillbridge.BundleLimits)
	return err != nil || info.Hash != received.Hash
}
