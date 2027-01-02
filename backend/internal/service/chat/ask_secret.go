package chat

import (
	"context"
	"encoding/json"
	"os"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/access"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/pkg/askuser"
	"github.com/aoagents/agent-orchestrator/backend/pkg/secretrequest"
)

// SecretFiles saves the values a user gives an agent in private files.
type SecretFiles interface {
	SaveFile(ctx context.Context, value string, reference *domain.SecretReference) (string, error)
}

type secretCard struct {
	request secretrequest.Request
	files   SecretFiles
	saving  bool
}

// SetSecretFiles turns on request_secret.
func (s *Service) SetSecretFiles(files SecretFiles) { s.secretFiles = files }

// RequestSecret shows an agent's request_secret card in the session's chat and
// waits for the user. The value itself never reaches the chat or its history.
func (s *Service) RequestSecret(ctx context.Context, id domain.SessionID, request secretrequest.Request) (secretrequest.Response, error) {
	if s.secretFiles == nil {
		return secretrequest.Response{}, apierr.NotImplemented("SECRET_REQUEST_UNAVAILABLE", "Secret requests are not available here.")
	}
	record, err := s.requireChatSession(ctx, id)
	if err != nil {
		return secretrequest.Response{}, err
	}
	if request.Value != "" {
		path, err := s.secretFiles.SaveFile(ctx, request.Value, nil)
		if err != nil {
			return secretrequest.Response{}, err
		}
		return secretrequest.Response{Status: secretrequest.StatusSaved, Files: []secretrequest.File{{Path: path}}}, nil
	}
	controller, err := s.Controller(id)
	if err != nil {
		return secretrequest.Response{}, err
	}
	return controller.RequestSecret(ctx, request, s.secretFiles, askuser.Wait(string(record.Harness)))
}

// RequestSecret draws the card and waits up to wait. A card still open after
// that stays in the chat, and its files reach the agent in the user's next message.
func (c *Controller) RequestSecret(ctx context.Context, request secretrequest.Request, files SecretFiles, wait time.Duration) (secretrequest.Response, error) {
	question := &askQuestion{secret: &secretCard{request: request, files: files}, answered: make(chan askuser.Response, 1), waiting: true}
	requestID := askRequestPrefix + c.newID()
	if err := c.showAskQuestion(ctx, requestID, question); err != nil {
		return secretrequest.Response{}, err
	}
	answer := c.awaitAnswer(ctx, requestID, question, wait)
	response := secretrequest.Response{Status: answer.Status, RequestID: answer.RequestID}
	switch answer.Status {
	case askuser.StatusAnswered:
		response.Status = secretrequest.StatusSaved
		for _, saved := range answer.Answers {
			response.Files = append(response.Files, secretrequest.File{Name: saved.Question, Path: saved.Answers[0]})
		}
	case askuser.StatusSkipped:
		response.Status = secretrequest.StatusCancelled
	}
	return response, nil
}

func (c *Controller) resolveSecretCard(ctx context.Context, requestID string, question *askQuestion, response ports.ChatInputResponse) error {
	if caller := access.CallerFrom(ctx).Kind; response.Action == ports.ChatInputActionAccept && (caller == access.CallerSession || caller == access.CallerToken) {
		return apierr.Forbidden("SECRET_ANSWER_FORBIDDEN", "Only the user can fill in a secret card. Tell them it waits in that session's chat, and never ask for the value. "+
			"If they cannot open that chat, decline the card, call request_secret yourself and send that session the file's path.")
	}
	card := question.secret
	c.mu.Lock()
	if card.saving {
		c.mu.Unlock()
		return apierr.Conflict("SECRET_REQUEST_BUSY", "This secret is already being saved.", nil)
	}
	card.saving = true
	c.mu.Unlock()

	result := askuser.Response{Status: secretrequest.StatusDeclined, RequestID: requestID}
	var files []secretrequest.File
	var err error
	if response.Action == ports.ChatInputActionAccept {
		files, err = card.save(ctx, response.Content)
		result.Status = askuser.StatusAnswered
		for _, file := range files {
			result.Answers = append(result.Answers, askuser.Answer{Question: file.Name, Answers: []string{file.Path}})
		}
	}
	c.mu.Lock()
	card.saving = false
	if err == nil && c.askQuestions[requestID] != question {
		err = apierr.Conflict("SECRET_REQUEST_CLOSED", "The agent's request has ended, so the secret was not saved.", nil)
	}
	if err == nil {
		delete(c.askQuestions, requestID)
	}
	c.mu.Unlock()
	if err != nil {
		removeFiles(files)
		return err
	}
	message := ""
	if len(files) > 0 {
		message = secretrequest.MessageText(card.request, files)
	}
	detail, _ := json.Marshal(map[string]any{"action": response.Action})
	return c.answerQuestion(ctx, requestID, question, string(detail), result, message)
}

func (card *secretCard) save(ctx context.Context, content map[string]any) ([]secretrequest.File, error) {
	values, err := secretrequest.Values(card.request, content)
	if err != nil {
		return nil, apierr.Invalid("SECRET_VALUE_INVALID", err.Error(), nil)
	}
	files := make([]secretrequest.File, 0, len(values))
	for _, value := range values {
		path, err := card.files.SaveFile(ctx, value.Text, value.Reference)
		if err != nil {
			removeFiles(files)
			return nil, err
		}
		files = append(files, secretrequest.File{Name: value.Name, Path: path})
	}
	return files, nil
}

func removeFiles(files []secretrequest.File) {
	for _, file := range files {
		_ = os.Remove(file.Path)
	}
}
