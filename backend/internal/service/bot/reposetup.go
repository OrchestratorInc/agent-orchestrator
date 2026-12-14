package bot

import (
	"context"
	"fmt"
	"strings"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/service/reposetup"
)

// Folder setup lives in package reposetup, shared with projects. The bot
// service keeps these names so its API stays as it was until bots are
// retired, and re-reads its repos when a folder gets a remote.

type (
	// RepoGapID is reposetup.RepoGapID.
	RepoGapID = reposetup.RepoGapID
	// RepoOptionID is reposetup.RepoOptionID.
	RepoOptionID = reposetup.RepoOptionID
	// RepoInputField is reposetup.RepoInputField.
	RepoInputField = reposetup.RepoInputField
	// RepoOption is reposetup.RepoOption.
	RepoOption = reposetup.RepoOption
	// RepoGap is reposetup.RepoGap.
	RepoGap = reposetup.RepoGap
	// RepoCheck is reposetup.RepoCheck.
	RepoCheck = reposetup.RepoCheck
	// RepoSetupInput is reposetup.RepoSetupInput.
	RepoSetupInput = reposetup.RepoSetupInput
	// RepoFileGroup is reposetup.RepoFileGroup.
	RepoFileGroup = reposetup.RepoFileGroup
	// RepoPlan is reposetup.RepoPlan.
	RepoPlan = reposetup.RepoPlan
	// RepoSetupProgress is reposetup.RepoSetupProgress.
	RepoSetupProgress = reposetup.RepoSetupProgress
	// RepoSetupStep is reposetup.RepoSetupStep.
	RepoSetupStep = reposetup.RepoSetupStep
	// RepoSetupResult is reposetup.RepoSetupResult.
	RepoSetupResult = reposetup.RepoSetupResult
	// RepoSecretsError is reposetup.RepoSecretsError.
	RepoSecretsError = reposetup.RepoSecretsError
	// FolderKind is reposetup.FolderKind.
	FolderKind = reposetup.FolderKind
	// FolderFacts is reposetup.FolderFacts.
	FolderFacts = reposetup.FolderFacts
	// InitFolderInput is reposetup.InitFolderInput.
	InitFolderInput = reposetup.InitFolderInput
	// RemoteInput is reposetup.RemoteInput.
	RemoteInput = reposetup.RemoteInput
	// GitHubRemote is reposetup.GitHubRemote.
	GitHubRemote = reposetup.GitHubRemote
)

const (
	// GapNotGit is reposetup.GapNotGit.
	GapNotGit = reposetup.GapNotGit
	// GapNoRemote is reposetup.GapNoRemote.
	GapNoRemote = reposetup.GapNoRemote
	// OptionCreateGitHub is reposetup.OptionCreateGitHub.
	OptionCreateGitHub = reposetup.OptionCreateGitHub
	// OptionPickOther is reposetup.OptionPickOther.
	OptionPickOther = reposetup.OptionPickOther
	// FolderRepo is reposetup.FolderRepo.
	FolderRepo = reposetup.FolderRepo
	// FolderEmpty is reposetup.FolderEmpty.
	FolderEmpty = reposetup.FolderEmpty
	// FolderFiles is reposetup.FolderFiles.
	FolderFiles = reposetup.FolderFiles
	// FolderUnborn is reposetup.FolderUnborn.
	FolderUnborn = reposetup.FolderUnborn
	// FolderInsideRepo is reposetup.FolderInsideRepo.
	FolderInsideRepo = reposetup.FolderInsideRepo
	// FolderUnsupported is reposetup.FolderUnsupported.
	FolderUnsupported = reposetup.FolderUnsupported
)

var (
	// ErrRepoHasSecrets is reposetup.ErrRepoHasSecrets.
	ErrRepoHasSecrets = reposetup.ErrRepoHasSecrets
	// ErrRepoOptionInvalid is reposetup.ErrRepoOptionInvalid.
	ErrRepoOptionInvalid = reposetup.ErrRepoOptionInvalid
	// ErrFolderUnsafe is reposetup.ErrFolderUnsafe.
	ErrFolderUnsafe = reposetup.ErrFolderUnsafe
	// ErrFolderNotReadable is reposetup.ErrFolderNotReadable.
	ErrFolderNotReadable = reposetup.ErrFolderNotReadable
	// ErrFolderNeedsConfirm is reposetup.ErrFolderNeedsConfirm.
	ErrFolderNeedsConfirm = reposetup.ErrFolderNeedsConfirm
	// ErrFolderNotInitable is reposetup.ErrFolderNotInitable.
	ErrFolderNotInitable = reposetup.ErrFolderNotInitable
	// ErrFolderHasGitignore is reposetup.ErrFolderHasGitignore.
	ErrFolderHasGitignore = reposetup.ErrFolderHasGitignore
	// ErrFolderNestedRepos is reposetup.ErrFolderNestedRepos.
	ErrFolderNestedRepos = reposetup.ErrFolderNestedRepos
	// ErrFolderTooLarge is reposetup.ErrFolderTooLarge.
	ErrFolderTooLarge = reposetup.ErrFolderTooLarge
	// ErrFolderPath is reposetup.ErrFolderPath.
	ErrFolderPath = reposetup.ErrFolderPath
	// ErrRemoteInvalid is reposetup.ErrRemoteInvalid.
	ErrRemoteInvalid = reposetup.ErrRemoteInvalid
	// ErrRemoteExists is reposetup.ErrRemoteExists.
	ErrRemoteExists = reposetup.ErrRemoteExists
	// ErrRemoteNeedsCommit is reposetup.ErrRemoteNeedsCommit.
	ErrRemoteNeedsCommit = reposetup.ErrRemoteNeedsCommit
	// ErrRemoteCreateFailed is reposetup.ErrRemoteCreateFailed.
	ErrRemoteCreateFailed = reposetup.ErrRemoteCreateFailed
	// ErrRemotePushFailed is reposetup.ErrRemotePushFailed.
	ErrRemotePushFailed = reposetup.ErrRemotePushFailed
)

// ErrBotRepoNotReady refuses adding a folder that still has gaps.
var ErrBotRepoNotReady = errors.New("this folder isn't ready for a bot yet")

// RepoNotReadyError is ErrBotRepoNotReady with the folder's gaps.
type RepoNotReadyError struct {
	Path string
	Gaps []RepoGapID
}

func (e *RepoNotReadyError) Error() string {
	gaps := make([]string, 0, len(e.Gaps))
	for _, gap := range e.Gaps {
		gaps = append(gaps, string(gap))
	}
	return fmt.Sprintf("%s: %s (%s)", ErrBotRepoNotReady, e.Path, strings.Join(gaps, ", "))
}

func (e *RepoNotReadyError) Unwrap() error { return ErrBotRepoNotReady }

// RepoGaps is the add-time check the bot service runs on a folder it does not
// hold yet: nil when the folder is ready.
func (GitRepos) RepoGaps(ctx context.Context, path string) ([]RepoGapID, error) {
	return reposetup.Gaps(ctx, path)
}

// InspectFolder says what a picked folder is. It never changes the folder.
func (s *Service) InspectFolder(ctx context.Context, path string) (FolderFacts, error) {
	return s.setup.InspectFolder(ctx, path)
}

// InitFolder makes a picked folder a repo a bot can add.
func (s *Service) InitFolder(ctx context.Context, in InitFolderInput) (FolderFacts, error) {
	return s.setup.InitFolder(ctx, in)
}

// SetRemote gives a repo an origin remote; bot repos at that path pick it up.
func (s *Service) SetRemote(ctx context.Context, in RemoteInput) (FolderFacts, error) {
	return s.setup.SetRemote(ctx, in)
}

// CheckRepo says what a picked folder needs before it can be added.
func (s *Service) CheckRepo(ctx context.Context, path string) (RepoCheck, error) {
	return s.setup.CheckRepo(ctx, path)
}

// PlanRepoSetup previews an option for a folder. It changes nothing.
func (s *Service) PlanRepoSetup(ctx context.Context, in RepoSetupInput) (RepoPlan, error) {
	return s.setup.PlanRepoSetup(ctx, in)
}

// ApplyRepoSetup runs an option for a folder.
func (s *Service) ApplyRepoSetup(ctx context.Context, in RepoSetupInput) (RepoSetupResult, error) {
	return s.setup.ApplyRepoSetup(ctx, in)
}

// ApplyRepoSetupWithProgress is ApplyRepoSetup reporting each step.
func (s *Service) ApplyRepoSetupWithProgress(ctx context.Context, in RepoSetupInput, onProgress func(RepoSetupProgress)) (RepoSetupResult, error) {
	return s.setup.ApplyRepoSetupWithProgress(ctx, in, onProgress)
}

// refreshOrigins re-reads the repo at path for every bot that has it, so a
// remote added after the repo joined a bot is the repo's identity from then
// on. A failure is only logged: the next repo change reads it again.
func (s *Service) refreshOrigins(ctx context.Context, path string) {
	bots, err := s.List(ctx)
	if err != nil {
		s.logger.Warn("bot remote: list bots", "error", err)
		return
	}
	for _, bot := range bots {
		repos, err := s.store.ListBotRepos(ctx, bot.ID)
		if err != nil {
			s.logger.Warn("bot remote: list repos", "bot", bot.ID, "error", err)
			continue
		}
		changed := false
		inputs := make([]RepoInput, 0, len(repos))
		for _, repo := range repos {
			inputs = append(inputs, RepoInput{Name: repo.Name, Path: repo.Path, Setup: repo.Setup})
			if samePath(repo.Path, path) {
				changed = true
			}
		}
		if !changed {
			continue
		}
		if _, err := s.ReplaceRepos(ctx, bot.ID, inputs); err != nil {
			s.logger.Warn("bot remote: refresh repos", "bot", bot.ID, "error", err)
		}
	}
}
