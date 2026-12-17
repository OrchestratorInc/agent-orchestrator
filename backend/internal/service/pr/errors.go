package pr

import "github.com/aoagents/agent-orchestrator/backend/internal/errors"

// Sentinel errors returned by the PR action service.
var (
	ErrInvalidPR      = errors.New("pr: invalid identity")
	ErrPRNotFound     = errors.New("pr: not found")
	ErrPRNotMergeable = errors.New("pr: not mergeable")
	// ErrPRStacked is a plain merge of a layer with unmerged layers below it.
	ErrPRStacked     = errors.New("pr: unmerged layers below it in its stack")
	ErrPRHeadChanged = errors.New("pr: head changed")
	// ErrPRQueued is a merge of a PR already waiting in its merge queue.
	ErrPRQueued = errors.New("pr: already in the merge queue")
	// ErrPRNotQueued is a dequeue of a PR that isn't in a merge queue.
	ErrPRNotQueued      = errors.New("pr: not in a merge queue")
	ErrPRPreconditions  = errors.New("pr: merge preconditions unmet")
	ErrNothingToResolve = errors.New("pr: nothing to resolve")
	// ErrInvalidAction is an unknown merge method or state action.
	ErrInvalidAction = errors.New("pr: invalid action")
	// ErrInvalidTransition is a state action the PR's current state does not allow.
	ErrInvalidTransition = errors.New("pr: invalid state transition")
	// ErrPRRejected is the provider refusing a well-formed mutation.
	ErrPRRejected = errors.New("pr: provider rejected mutation")
	// ErrInvalidComment is an empty or oversized comment body.
	ErrInvalidComment = errors.New("pr: invalid comment")
	// ErrThreadNotFound is a review thread id that is not part of the PR.
	ErrThreadNotFound = errors.New("pr: review thread not found")
	// ErrUnsupported is a mutation the PR's SCM provider cannot express.
	ErrUnsupported = errors.New("pr: unsupported by provider")
	// ErrInvalidAttachment is an attachment with no name or no content.
	ErrInvalidAttachment = errors.New("pr: invalid attachment")
	// ErrAttachmentTooLarge is an attachment over MaxAttachmentBytes.
	ErrAttachmentTooLarge = errors.New("pr: attachment too large")
	// ErrAttachmentTypeNotAllowed is an attachment whose declared type, file
	// extension, or content is outside the allowlist or disagrees with the others.
	ErrAttachmentTypeNotAllowed = errors.New("pr: attachment type not allowed")
	// ErrInvalidEdit is an edit with no field, an empty or oversized title, or
	// a field without the text the edit started from.
	ErrInvalidEdit = errors.New("pr: invalid edit")
	// ErrPREditConflict is an edit whose title or description changed on the
	// provider after the editor read it.
	ErrPREditConflict = errors.New("pr: edited elsewhere since it was read")
	// ErrPREditForbidden is an edit by an account that is neither the PR's
	// author nor allowed to write to its repository.
	ErrPREditForbidden = errors.New("pr: no permission to edit")
	// ErrAttachmentsForbidden is a comment with files on a PR whose repository
	// the signed-in account cannot write to, where the files would be stored.
	ErrAttachmentsForbidden = errors.New("pr: no write access for attachments")
)
