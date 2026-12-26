package cline

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

const (
	envHookOwnerSession  = "AO_CLINE_OWNER_SESSION_ID"
	envHookOwnerLaunch   = "AO_CLINE_OWNER_LAUNCH_ID"
	envHookOwnerDataDir  = "AO_CLINE_OWNER_DATA_DIR"
	envHookOwnerRunFile  = "AO_CLINE_OWNER_RUN_FILE"
	envHookOwnerNativeID = "AO_CLINE_OWNER_NATIVE_ID"
)

func conversationMarker(owner string) string {
	return "[orchestrator-conversation:" + owner + "]"
}

func reviewerMarkerOwner(workerID string) string { return "reviewer-of-" + workerID }

// MarkSystemPrompt names the session that starts a conversation. Cline saves
// the prompt with every conversation its shared hub runs.
func MarkSystemPrompt(prompt, owner string) string {
	if prompt == "" || owner == "" {
		return prompt
	}
	return prompt + "\n\n" + conversationMarker(owner)
}

// MarkReviewerPrompt is MarkSystemPrompt for the reviewer of workerID.
func MarkReviewerPrompt(prompt, workerID string) string {
	if workerID == "" {
		return prompt
	}
	return MarkSystemPrompt(prompt, reviewerMarkerOwner(workerID))
}

// HookFromManagedScript reports whether a current AO hook script made this call.
func HookFromManagedScript() bool { return os.Getenv(envHookOwnerSession) != "" }

// HookRoute decides which session a hook call from a managed script belongs to.
// It returns the environment to apply, empty when the inherited one is right,
// and false when the conversation belongs to no session.
//
// A shared hub runs every conversation's hooks with the environment of whoever
// started the hub, so there only the saved prompt, or the native ID the owner
// resumed, tells who owns the conversation. A conversation in its own process
// has no saved prompt, and its environment is its own. One whose saved file
// cannot be read may be anyone's.
func HookRoute(payload []byte) (map[string]string, bool) {
	owner := os.Getenv(envHookOwnerSession)
	inherited := ""
	switch {
	case strings.TrimSpace(os.Getenv("AO_REVIEW_SESSION_ID")) != "":
		if worker := os.Getenv("AO_REVIEW_WORKER_SESSION_ID"); worker == "" || worker == owner {
			inherited = reviewerMarkerOwner(owner)
		}
	case os.Getenv("AO_SESSION_ID") == owner, os.Getenv(ports.EnvWorkspaceOwnerSessionID) == owner:
		inherited = os.Getenv("AO_SESSION_ID")
	}
	rootID, _ := SessionIDFromHook(payload)
	prompt, hosted, err := hubSystemPrompt(rootID)
	resumed := rootID != "" && rootID == os.Getenv(envHookOwnerNativeID)
	if !resumed && err != nil {
		return nil, false
	}
	if !hosted && !resumed {
		return nil, inherited != ""
	}
	if resumed || strings.Contains(prompt, conversationMarker(owner)) {
		return map[string]string{
			"AO_SESSION_ID":               owner,
			"AO_RUNTIME_LAUNCH_ID":        os.Getenv(envHookOwnerLaunch),
			"AO_DATA_DIR":                 os.Getenv(envHookOwnerDataDir),
			"AO_RUN_FILE":                 os.Getenv(envHookOwnerRunFile),
			"AO_REVIEW_SESSION_ID":        "",
			"AO_REVIEW_WORKER_SESSION_ID": "",
		}, true
	}
	return nil, inherited != "" && inherited != owner && strings.Contains(prompt, conversationMarker(inherited))
}

func hubSystemPrompt(rootID string) (prompt string, hosted bool, err error) {
	if !clineNativeID.MatchString(rootID) {
		return "", false, nil
	}
	dir := os.Getenv("CLINE_SESSION_DATA_DIR")
	if dir == "" {
		data := os.Getenv("CLINE_DATA_DIR")
		if data == "" {
			root := os.Getenv("CLINE_DIR")
			if root == "" {
				home, err := os.UserHomeDir()
				if err != nil {
					return "", false, err
				}
				root = filepath.Join(home, ".cline")
			}
			data = filepath.Join(root, "data")
		}
		dir = filepath.Join(data, "sessions")
	}
	var saved struct {
		Metadata struct {
			SystemPrompt *string `json:"systemPrompt"`
		} `json:"metadata"`
	}
	file, err := os.Open(filepath.Join(dir, rootID, rootID+".json")) //nolint:gosec // rootID is a validated filename
	if errors.Is(err, os.ErrNotExist) {
		return "", false, nil
	}
	if err != nil {
		return "", false, err
	}
	defer func() { _ = file.Close() }()
	if err := json.NewDecoder(file).Decode(&saved); err != nil {
		return "", false, err
	}
	if saved.Metadata.SystemPrompt == nil {
		return "", false, nil
	}
	return *saved.Metadata.SystemPrompt, true, nil
}
