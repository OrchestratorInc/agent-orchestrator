package session

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/sessionmove"
)

// MoveFitnessBatchMax is the most sessions one batch check reads.
const MoveFitnessBatchMax = 100

const (
	// moveFitnessTranscriptLimit bounds the transcript documents a check reads
	// for a terminal session: the newest, where its current work is.
	moveFitnessTranscriptLimit = 2000
	moveFitnessTextBytes       = 8 << 10
	moveFitnessEnvDirs         = 64
)

// MoveFitness says whether a session can continue in AO Cloud without
// anything only this computer has, as of CheckedAt.
type MoveFitness struct {
	sessionmove.Fitness
	CheckedAt time.Time
}

// moveFitnessSources are the conversation and transcript reads a check
// needs. A store without them is checked from its task and project alone.
type moveFitnessSources interface {
	ConversationForSession(ctx context.Context, session domain.SessionID) (domain.ConversationRecord, error)
	SessionSearchVisibleMessages(ctx context.Context, conversationID string) ([]domain.SessionSearchMessage, error)
	SessionSearchActivities(ctx context.Context, conversationID string) ([]domain.SessionSearchActivity, error)
	ListTerminalTurns(ctx context.Context, id domain.SessionID) ([]domain.HandoffTurn, error)
	GetSessionSearchSource(ctx context.Context, sourceKey string) (domain.SessionSearchSource, bool, error)
	SessionSearchNativeTexts(ctx context.Context, sessionID string, limit int) ([]domain.SessionSearchNativeText, error)
}

type moveFitnessEntry struct {
	stamp   string
	fitness MoveFitness
}

// MoveFitness checks whether a session can continue in AO Cloud: what its
// task, the messages it was sent and the commands and file changes it made
// need from this computer. A check is kept until the session, its
// conversation, its transcript or its project's settings change.
func (s *Service) MoveFitness(ctx context.Context, id domain.SessionID) (MoveFitness, error) {
	rec, found, err := s.store.GetSession(ctx, id)
	if err != nil {
		return MoveFitness{}, err
	}
	if !found {
		return MoveFitness{}, apierr.NotFound("SESSION_NOT_FOUND", "Session not found")
	}
	return s.moveFitness(ctx, rec)
}

// MoveFitnessBatch checks several sessions. One that cannot be read, or has
// no worktree, is unknown.
func (s *Service) MoveFitnessBatch(ctx context.Context, ids []domain.SessionID) map[domain.SessionID]MoveFitness {
	out := make(map[domain.SessionID]MoveFitness, len(ids))
	for _, id := range ids {
		if _, done := out[id]; done {
			continue
		}
		fitness, err := s.MoveFitness(ctx, id)
		if err != nil {
			if s.logger != nil {
				s.logger.Debug("move fitness", "session", id, "error", err)
			}
			fitness = s.unknownFitness()
		}
		out[id] = fitness
	}
	return out
}

func (s *Service) unknownFitness() MoveFitness {
	return MoveFitness{Fitness: sessionmove.Fitness{Verdict: sessionmove.FitnessUnknown}, CheckedAt: s.now()}
}

func (s *Service) moveFitness(ctx context.Context, rec domain.SessionRecord) (MoveFitness, error) {
	wt := rec.Metadata.WorkspacePath
	if wt == "" {
		return s.unknownFitness(), nil
	}
	project, _, err := s.store.GetProject(ctx, string(rec.ProjectID))
	if err != nil {
		return MoveFitness{}, err
	}
	sources, _ := s.store.(moveFitnessSources)
	envFiles := worktreeSecretEnvFiles(wt)
	projectEnv := make([]string, 0, len(project.Config.Env))
	for name := range project.Config.Env {
		projectEnv = append(projectEnv, name)
	}
	slices.Sort(projectEnv)
	stamp, conversationID := moveFitnessStamp(ctx, rec, project, sources, envFiles, projectEnv)
	if cached, ok := s.moveFitnessCache.Load(rec.ID); ok {
		if entry, ok := cached.(moveFitnessEntry); ok && entry.stamp == stamp {
			return entry.fitness, nil
		}
	}
	texts, err := s.moveFitnessTexts(ctx, rec, sources, conversationID)
	if err != nil {
		return MoveFitness{}, err
	}
	home, _ := os.UserHomeDir()
	scan := sessionmove.FitnessScan{
		Worktree: wt, Home: home, DataDir: s.dataDir, TempDirs: []string{os.TempDir()}, Texts: texts,
		SecretEnvFiles: envFiles, ProjectEnv: projectEnv, Symlinks: project.Config.Symlinks,
	}
	if project.Path != "" {
		scan.Roots = []string{project.Path}
	}
	out := MoveFitness{Fitness: sessionmove.ScanFitness(scan), CheckedAt: s.now()}
	s.moveFitnessCache.Store(rec.ID, moveFitnessEntry{stamp: stamp, fitness: out})
	return out, nil
}

// moveFitnessStamp names everything a check reads, from reads that cost a
// row each: a check is reused while it stays the same.
func moveFitnessStamp(ctx context.Context, rec domain.SessionRecord, project domain.ProjectRecord, sources moveFitnessSources, envFiles, projectEnv []string) (string, string) {
	parts := []string{
		rec.Metadata.WorkspacePath, rec.Activity.LastActivityAt.UTC().Format(time.RFC3339Nano), strconv.Itoa(len(rec.Metadata.Prompt)),
		project.Path, strings.Join(projectEnv, ","), strings.Join(project.Config.Symlinks, ","), strings.Join(envFiles, ","),
	}
	conversationID := ""
	if sources == nil {
		return strings.Join(parts, "\x00"), conversationID
	}
	if conversation, err := sources.ConversationForSession(ctx, rec.ID); err == nil {
		conversationID = conversation.ID
		parts = append(parts, conversation.ID, strconv.FormatInt(conversation.LatestSequence, 10))
	}
	if source, found, err := sources.GetSessionSearchSource(ctx, "native:"+string(rec.Harness)+":"+string(rec.ID)); err == nil && found {
		parts = append(parts, strconv.FormatInt(source.CursorValue, 10), strconv.FormatInt(source.DocCount, 10))
	}
	return strings.Join(parts, "\x00"), conversationID
}

// moveFitnessTexts gathers what a session was told and did: its task, the
// messages delivered to it, and its commands and file changes from its Chat
// timeline and its terminal transcript.
func (s *Service) moveFitnessTexts(ctx context.Context, rec domain.SessionRecord, sources moveFitnessSources, conversationID string) ([]sessionmove.FitnessText, error) {
	texts := []sessionmove.FitnessText{{Source: sessionmove.FitnessFromTask, Text: clipFitnessText(rec.Metadata.Prompt)}}
	if sources == nil {
		return texts, nil
	}
	if conversationID != "" {
		messages, err := sources.SessionSearchVisibleMessages(ctx, conversationID)
		if err != nil {
			return nil, errors.Errorf("read messages for move fitness: %w", err)
		}
		for _, message := range messages {
			if message.Role == domain.MessageRoleUser {
				texts = append(texts, sessionmove.FitnessText{Source: sessionmove.FitnessFromMessage, Text: clipFitnessText(message.Text)})
			}
		}
		activities, err := sources.SessionSearchActivities(ctx, conversationID)
		if err != nil {
			return nil, errors.Errorf("read activities for move fitness: %w", err)
		}
		for _, activity := range activities {
			if text, ok := activityFitnessText(activity); ok {
				texts = append(texts, text)
			}
		}
	}
	turns, err := sources.ListTerminalTurns(ctx, rec.ID)
	if err != nil {
		return nil, errors.Errorf("read terminal turns for move fitness: %w", err)
	}
	for _, turn := range turns {
		texts = append(texts, sessionmove.FitnessText{Source: sessionmove.FitnessFromMessage, Text: clipFitnessText(turn.UserRequest)})
	}
	native, err := sources.SessionSearchNativeTexts(ctx, string(rec.ID), moveFitnessTranscriptLimit)
	if err != nil {
		// The index can be missing or rebuilding; the rest still counts.
		if s.logger != nil {
			s.logger.Debug("move fitness transcript", "session", rec.ID, "error", err)
		}
		return texts, nil
	}
	for _, doc := range native {
		texts = append(texts, nativeFitnessText(doc))
	}
	return texts, nil
}

// activityFitnessText is a Chat command or file change as a check reads it:
// the command that ran, or the paths that changed.
func activityFitnessText(activity domain.SessionSearchActivity) (sessionmove.FitnessText, bool) {
	switch activity.Kind {
	case domain.ActivityKindCommand:
		var detail struct {
			Command json.RawMessage `json:"command"`
		}
		command := activity.Summary
		if json.Unmarshal([]byte(activity.Detail), &detail) == nil {
			if text := commandText(detail.Command); text != "" {
				command = text
			}
		}
		return sessionmove.FitnessText{Source: sessionmove.FitnessFromCommand, Text: clipFitnessText(command)}, strings.TrimSpace(command) != ""
	case domain.ActivityKindFileChange:
		var detail struct {
			Files []struct {
				Path string `json:"path"`
			} `json:"files"`
		}
		_ = json.Unmarshal([]byte(activity.Detail), &detail)
		paths := make([]string, 0, len(detail.Files))
		for _, file := range detail.Files {
			paths = append(paths, file.Path)
		}
		text := strings.Join(paths, "\n")
		if text == "" {
			text = activity.Detail
		}
		return sessionmove.FitnessText{Source: sessionmove.FitnessFromFileChange, Text: clipFitnessText(text)}, strings.TrimSpace(text) != ""
	}
	return sessionmove.FitnessText{}, false
}

// commandText is a command detail's command: its text, or its argv, of
// which a shell's script is what the agent wrote.
func commandText(raw json.RawMessage) string {
	var text string
	if json.Unmarshal(raw, &text) == nil {
		return text
	}
	var argv []string
	if json.Unmarshal(raw, &argv) != nil || len(argv) == 0 {
		return ""
	}
	if len(argv) >= 3 && (argv[len(argv)-2] == "-c" || argv[len(argv)-2] == "-lc") {
		return argv[len(argv)-1]
	}
	return strings.Join(argv, " ")
}

// nativeFitnessText is one transcript document as a check reads it. A tool
// call is indexed as "name: argument"; a command, as its text, a blank line,
// then the start of its output.
func nativeFitnessText(doc domain.SessionSearchNativeText) sessionmove.FitnessText {
	switch doc.Kind {
	case domain.SessionSearchKindUser:
		return sessionmove.FitnessText{Source: sessionmove.FitnessFromMessage, Text: clipFitnessText(doc.Text)}
	case domain.SessionSearchKindCommand:
		command, _, _ := strings.Cut(doc.Text, "\n\n")
		return sessionmove.FitnessText{Source: sessionmove.FitnessFromCommand, Text: clipFitnessText(command)}
	case domain.SessionSearchKindPath:
		_, paths, _ := strings.Cut(doc.Text, ": ")
		return sessionmove.FitnessText{Source: sessionmove.FitnessFromFileChange, Text: clipFitnessText(paths)}
	}
	name, argument, ok := strings.Cut(doc.Text, ": ")
	if !ok || strings.ContainsAny(name, " \n") {
		return sessionmove.FitnessText{Source: sessionmove.FitnessFromTool, Text: clipFitnessText(doc.Text)}
	}
	return sessionmove.FitnessText{Source: sessionmove.FitnessFromTool, Tool: name, Text: clipFitnessText(argument)}
}

func clipFitnessText(text string) string {
	if len(text) <= moveFitnessTextBytes {
		return text
	}
	return text[:moveFitnessTextBytes]
}

// worktreeSecretEnvFiles lists the secret environment files at the top of a
// worktree and one folder down, ignored ones included: none of them moves.
func worktreeSecretEnvFiles(wt string) []string {
	entries, err := os.ReadDir(wt)
	if err != nil {
		return nil
	}
	out := make([]string, 0, 2)
	dirs := 0
	for _, entry := range entries {
		name := entry.Name()
		if !entry.IsDir() {
			if sessionmove.IsSecretEnvFileName(name) {
				out = append(out, name)
			}
			continue
		}
		if strings.HasPrefix(name, ".") || name == "node_modules" || name == "vendor" || dirs >= moveFitnessEnvDirs {
			continue
		}
		dirs++
		children, err := os.ReadDir(filepath.Join(wt, name))
		if err != nil {
			continue
		}
		for _, child := range children {
			if !child.IsDir() && sessionmove.IsSecretEnvFileName(child.Name()) {
				out = append(out, name+"/"+child.Name())
			}
		}
	}
	slices.Sort(out)
	return out
}
