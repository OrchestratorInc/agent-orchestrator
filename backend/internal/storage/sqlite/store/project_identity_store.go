package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"reflect"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/gen"
)

// encodeConfigOver encodes cfg to replace a row's stored config, keeping the
// stored JSON fields this version does not know. A stored config that cannot be
// parsed is refused, so the write leaves it as it is.
func encodeConfigOver(stored sql.NullString, cfg domain.ProjectConfig) (sql.NullString, error) {
	encoded, err := marshalProjectConfig(cfg)
	if err != nil || !stored.Valid || strings.TrimSpace(stored.String) == "" {
		return encoded, err
	}
	var old map[string]json.RawMessage
	if err := json.Unmarshal([]byte(stored.String), &old); err != nil {
		return sql.NullString{}, errors.Errorf("%w: %v", domain.ErrProjectConfigUnreadable, err)
	}
	if _, err := unmarshalProjectConfigStrict(stored); err != nil {
		return sql.NullString{}, errors.Errorf("%w: %v", domain.ErrProjectConfigUnreadable, err)
	}
	next := map[string]json.RawMessage{}
	if encoded.Valid {
		if err := json.Unmarshal([]byte(encoded.String), &next); err != nil {
			return sql.NullString{}, errors.Errorf("re-read encoded project config: %w", err)
		}
	}
	merged, err := keepUnknownFields(old, next, reflect.TypeFor[domain.ProjectConfig]())
	if err != nil {
		return sql.NullString{}, err
	}
	if len(merged) == 0 {
		return sql.NullString{}, nil
	}
	data, err := json.Marshal(merged)
	if err != nil {
		return sql.NullString{}, errors.Errorf("marshal project config: %w", err)
	}
	return sql.NullString{String: string(data), Valid: true}, nil
}

// keepUnknownFields copies into next the fields of old that t does not
// declare, descending into the objects both hold for a struct field.
func keepUnknownFields(old, next map[string]json.RawMessage, t reflect.Type) (map[string]json.RawMessage, error) {
	fields := jsonFieldTypes(t)
	for key, value := range old {
		fieldType, known := fields[key]
		if !known {
			if _, set := next[key]; !set {
				next[key] = value
			}
			continue
		}
		nested, ok := next[key]
		inner := structType(fieldType)
		if !ok || inner == nil {
			continue
		}
		var oldObject, nextObject map[string]json.RawMessage
		if json.Unmarshal(value, &oldObject) != nil || json.Unmarshal(nested, &nextObject) != nil {
			continue
		}
		merged, err := keepUnknownFields(oldObject, nextObject, inner)
		if err != nil {
			return nil, err
		}
		data, err := json.Marshal(merged)
		if err != nil {
			return nil, errors.Errorf("marshal project config field %s: %w", key, err)
		}
		next[key] = data
	}
	return next, nil
}

var jsonMarshalerType = reflect.TypeFor[json.Marshaler]()

// structType is t, or what it points to, when it is a struct JSON encodes
// field by field; nil otherwise.
func structType(t reflect.Type) reflect.Type {
	for t.Kind() == reflect.Pointer {
		t = t.Elem()
	}
	if t.Kind() != reflect.Struct || t.Implements(jsonMarshalerType) || reflect.PointerTo(t).Implements(jsonMarshalerType) {
		return nil
	}
	return t
}

// jsonFieldTypes maps each JSON key t declares to its field's type, with
// embedded structs' keys inlined as encoding/json does.
func jsonFieldTypes(t reflect.Type) map[string]reflect.Type {
	out := map[string]reflect.Type{}
	for i := range t.NumField() {
		field := t.Field(i)
		tag := field.Tag.Get("json")
		if tag == "-" {
			continue
		}
		name, _, _ := strings.Cut(tag, ",")
		if field.Anonymous && name == "" {
			if inner := structType(field.Type); inner != nil {
				for key, value := range jsonFieldTypes(inner) {
					out[key] = value
				}
				continue
			}
		}
		if !field.IsExported() {
			continue
		}
		if name == "" {
			name = field.Name
		}
		out[name] = field.Type
	}
	return out
}

// reposSignature names a project's repos and where they live, so a write can
// tell whether it changed them.
func reposSignature(ctx context.Context, q *gen.Queries, id domain.ProjectID) ([]string, error) {
	rows, err := q.ListWorkspaceRepos(ctx, id)
	if err != nil {
		return nil, errors.Errorf("list workspace repos for %s: %w", id, err)
	}
	out := make([]string, 0, len(rows))
	for _, row := range rows {
		out = append(out, row.Name+"\x00"+row.RelativePath+"\x00"+row.SourcePath)
	}
	slices.Sort(out)
	return out, nil
}

// bumpIdentityRevisionIfReposChanged bumps the project's identity revision
// when its repos differ from before.
func bumpIdentityRevisionIfReposChanged(ctx context.Context, q *gen.Queries, id domain.ProjectID, before []string) error {
	after, err := reposSignature(ctx, q, id)
	if err != nil || slices.Equal(before, after) {
		return err
	}
	_, err = q.BumpProjectIdentityRevision(ctx, id)
	return err
}

// EnsureProjectOrchestratorID gives the project its permanent orchestrator id
// the first time it is used in Orchestrator V2, and returns it. Once set, it
// never changes.
func (s *Store) EnsureProjectOrchestratorID(ctx context.Context, id string) (string, error) {
	if row, err := s.qr.GetProject(ctx, domain.ProjectID(id)); err == nil && row.OrchestratorID != "" {
		return row.OrchestratorID, nil
	}
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	var orchestratorID string
	err := s.inTx(ctx, "ensure project orchestrator id", func(q *gen.Queries) error {
		if _, err := q.SetProjectOrchestratorIDIfUnset(ctx, gen.SetProjectOrchestratorIDIfUnsetParams{
			OrchestratorID: uuid.NewString(),
			ID:             domain.ProjectID(id),
		}); err != nil {
			return err
		}
		row, err := q.GetProject(ctx, domain.ProjectID(id))
		if err != nil {
			return err
		}
		orchestratorID = row.OrchestratorID
		return nil
	})
	return orchestratorID, err
}

// SetProjectIdentity edits the identity and its objective's schedules against the config stored at the time of the write,
// and bumps its identity revision when the prompt changed with it.
func (s *Store) SetProjectIdentity(ctx context.Context, id string, edit domain.OrchestratorIdentityEdit) (bool, error) {
	now := time.Now()
	var effect domain.ObjectiveEffect
	noColor := false
	return s.updateProjectIdentityThen(ctx, id, "set project identity", func(config *domain.ProjectConfig) (bool, error) {
		before := *config.Identity
		effect = config.EditIdentity(edit, now)
		after := *config.Identity
		noColor = after.Color == ""
		return before.Name != after.Name || before.Objective != after.Objective || before.ObjectiveRules != after.ObjectiveRules ||
			before.ObjectiveRulesFor != after.ObjectiveRulesFor || before.PRWatch != after.PRWatch, nil
	}, func(q *gen.Queries) error {
		if err := applyObjectiveEffect(ctx, q, id, effect, now); err != nil || !noColor {
			return err
		}
		return saveDefaultColors(ctx, q)
	})
}

// applyObjectiveEffect ends or brings back the PR watches the orchestrator set for itself. The user's stay as they are.
func applyObjectiveEffect(ctx context.Context, q *gen.Queries, id string, effect domain.ObjectiveEffect, now time.Time) error {
	if effect.EndWatches {
		_, err := q.CancelOpenOrchestratorPRWatchesByProject(ctx, gen.CancelOpenOrchestratorPRWatchesByProjectParams{ClosedAt: nullTime(now.UTC()), ProjectID: id})
		return err
	}
	if effect.ReopenCanceledAt.IsZero() {
		return nil
	}
	_, err := q.ReopenOrchestratorPRWatchesCanceledAt(ctx, gen.ReopenOrchestratorPRWatchesCanceledAtParams{ProjectID: id, CanceledAt: nullTime(effect.ReopenCanceledAt.UTC())})
	return err
}

// ObjectiveReviewTold records that the orchestrator was told of an objective, in the note about the change made at at. An edit made since then stays pending.
func (s *Store) ObjectiveReviewTold(ctx context.Context, id, objective string, at time.Time) error {
	_, err := s.updateProjectIdentity(ctx, id, "record objective review", func(config *domain.ProjectConfig) (bool, error) {
		config.Identity.ObjectiveReviewTold(objective, at, time.Now())
		return false, nil
	})
	return err
}

// ObjectiveReviewSettled records how the turn of the note about a change of objective ended.
func (s *Store) ObjectiveReviewSettled(ctx context.Context, id string, at time.Time, failed bool) error {
	_, err := s.updateProjectIdentity(ctx, id, "settle objective review", func(config *domain.ProjectConfig) (bool, error) {
		config.Identity.ObjectiveReviewSettled(at, failed)
		return false, nil
	})
	return err
}

// updateProjectIdentity edits a project's config, with its identity never nil, against the one stored at the time of the
// write. edit reports whether the orchestrator's prompt changed, which bumps its identity revision.
func (s *Store) updateProjectIdentity(ctx context.Context, id, what string, edit func(*domain.ProjectConfig) (bool, error)) (bool, error) {
	return s.updateProjectIdentityThen(ctx, id, what, edit, nil)
}

// updateProjectIdentityThen also runs then, when not nil, in the same transaction once the edit is saved.
func (s *Store) updateProjectIdentityThen(ctx context.Context, id, what string, edit func(*domain.ProjectConfig) (bool, error), then func(*gen.Queries) error) (bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	var updated bool
	err := s.inTx(ctx, what, func(q *gen.Queries) error {
		row, err := q.GetProject(ctx, domain.ProjectID(id))
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		config, err := unmarshalProjectConfigStrict(row.Config)
		if err != nil {
			return errors.Errorf("%w: %v", domain.ErrProjectConfigUnreadable, err)
		}
		identity := domain.OrchestratorIdentity{}
		if config.Identity != nil {
			identity = *config.Identity
		}
		config.Identity = &identity
		bump, err := edit(&config)
		if err != nil {
			return err
		}
		encoded, err := encodeConfigOver(row.Config, config)
		if err != nil {
			return err
		}
		rows, err := q.SetProjectConfig(ctx, gen.SetProjectConfigParams{Config: encoded, ID: domain.ProjectID(id)})
		updated = rows > 0
		if err == nil && updated && then != nil {
			err = then(q)
		}
		if err != nil || !updated || !bump {
			return err
		}
		_, err = q.BumpProjectIdentityRevision(ctx, domain.ProjectID(id))
		return err
	})
	return updated, err
}

// SetProjectStoppedWork records the orchestrator that is stopped in the middle of a request to be replaced.
func (s *Store) SetProjectStoppedWork(ctx context.Context, id string, work domain.StoppedOrchestratorWork) error {
	_, err := s.updateProjectIdentity(ctx, id, "set stopped orchestrator work", func(config *domain.ProjectConfig) (bool, error) {
		config.Identity.StoppedWork = &work
		return false, nil
	})
	return err
}

// ClearProjectStoppedWork records that the request the stopped session left is taken care of.
func (s *Store) ClearProjectStoppedWork(ctx context.Context, id string, stopped domain.SessionID) error {
	_, err := s.updateProjectIdentity(ctx, id, "clear stopped orchestrator work", func(config *domain.ProjectConfig) (bool, error) {
		if work := config.Identity.StoppedWork; work != nil && work.SessionID == stopped {
			config.Identity.StoppedWork = nil
		}
		return false, nil
	})
	return err
}

// MarkFirstFocusAsked records that a converted orchestrator asked what to focus on, so it never asks again.
func (s *Store) MarkFirstFocusAsked(ctx context.Context, id string) error {
	_, err := s.updateProjectIdentity(ctx, id, "mark first focus asked", func(config *domain.ProjectConfig) (bool, error) {
		if config.Identity.FirstFocus == domain.FirstFocusAsk {
			config.Identity.FirstFocus = domain.FirstFocusAsked
		}
		return false, nil
	})
	return err
}

// AskFirstFocusAgain records that a converted orchestrator's first question never reached the user.
func (s *Store) AskFirstFocusAgain(ctx context.Context, id string) error {
	_, err := s.updateProjectIdentity(ctx, id, "ask first focus again", func(config *domain.ProjectConfig) (bool, error) {
		if config.Identity.FirstFocus == domain.FirstFocusAsked && config.Identity.Objective == "" {
			config.Identity.FirstFocus = domain.FirstFocusAsk
		}
		return false, nil
	})
	return err
}

// OpeningQuestion finds the note sent under clientMessageID that asks the user something. A note whose turn failed, as
// when the app restarts, before it asked anything counts as not sent unless the user went on without it; its next id
// comes from that turn, so it too is sent once.
func (s *Store) OpeningQuestion(ctx context.Context, conversationID, clientMessageID string) (domain.OpeningQuestion, error) {
	question := domain.OpeningQuestion{MessageID: clientMessageID}
	for {
		note, found, err := s.ConversationMessageByClientID(ctx, conversationID, question.MessageID)
		if err != nil || !found {
			return question, err
		}
		turn, err := s.qr.SelectConversationTurnByID(ctx, note.TurnID)
		if err != nil {
			return question, errors.Errorf("read the turn of %s: %w", question.MessageID, err)
		}
		if turn.State.Terminal() && turn.State != domain.TurnStateFailed {
			question.Sent = true
			return question, nil
		}
		activities, err := s.ConversationActivities(ctx, conversationID)
		if err != nil {
			return question, err
		}
		messages, err := s.ConversationMessages(ctx, conversationID)
		if err != nil {
			return question, err
		}
		if slices.ContainsFunc(activities, func(a domain.ConversationActivity) bool {
			return a.TurnID == note.TurnID && a.Kind == domain.ActivityKindUserInput
		}) || slices.ContainsFunc(messages, func(m domain.ConversationMessage) bool {
			return m.Sequence > note.Sequence && m.Origin == domain.MessageOriginHuman
		}) {
			question.Sent = true
			return question, nil
		}
		if !turn.State.Terminal() {
			question.Sent, question.Running = true, true
			return question, nil
		}
		question.MessageID, question.Lost = clientMessageID+":"+note.TurnID, true
	}
}

// TakeObjectiveSuggestion uses up a converted orchestrator's one objective suggestion. It returns
// domain.ErrNoObjectiveSuggestion when there is none left to make.
func (s *Store) TakeObjectiveSuggestion(ctx context.Context, id string) error {
	return s.editObjectiveSuggestion(ctx, id, func(config *domain.ProjectConfig) (bool, error) {
		if config.Identity.FirstFocus == "" || config.Identity.Objective != "" {
			return false, domain.ErrNoObjectiveSuggestion
		}
		config.Identity.FirstFocus = ""
		return false, nil
	})
}

// ReturnObjectiveSuggestion gives the one suggestion back when the user never saw it.
func (s *Store) ReturnObjectiveSuggestion(ctx context.Context, id string) error {
	return s.editObjectiveSuggestion(ctx, id, func(config *domain.ProjectConfig) (bool, error) {
		if config.Identity.Objective == "" {
			config.Identity.FirstFocus = domain.FirstFocusAsked
		}
		return false, nil
	})
}

// AcceptObjectiveSuggestion saves the objective the user agreed to. One they set elsewhere meanwhile stays, and is
// reported as domain.ErrNoObjectiveSuggestion; accepting the same one twice is fine.
func (s *Store) AcceptObjectiveSuggestion(ctx context.Context, id, objective string, prWatch bool, timezone string) error {
	now := time.Now()
	var effect domain.ObjectiveEffect
	found, err := s.updateProjectIdentityThen(ctx, id, "objective suggestion", func(config *domain.ProjectConfig) (bool, error) {
		switch config.Identity.Objective {
		case objective:
			return false, nil
		case "":
			before := *config
			effect = config.AcceptObjective(objective, prWatch, now)
			config.SetRoutineTimezones(before, timezone)
			return true, nil
		default:
			return false, domain.ErrNoObjectiveSuggestion
		}
	}, func(q *gen.Queries) error { return applyObjectiveEffect(ctx, q, id, effect, now) })
	if err == nil && !found {
		return domain.ErrNoObjectiveSuggestion
	}
	return err
}

func (s *Store) editObjectiveSuggestion(ctx context.Context, id string, edit func(*domain.ProjectConfig) (bool, error)) error {
	found, err := s.updateProjectIdentity(ctx, id, "objective suggestion", edit)
	if err == nil && !found {
		return domain.ErrNoObjectiveSuggestion
	}
	return err
}
