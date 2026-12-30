package claudecode

import (
	"bufio"
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"regexp"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/processenv"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	aoprocess "github.com/aoagents/agent-orchestrator/backend/internal/process"
	"github.com/aoagents/agent-orchestrator/backend/pkg/agentcreds"
)

// The CLI exits on leanControlArgs when managed-mcp.json is installed, or when it is too old to know one.
var leanControlArgs = []string{
	"--mcp-config", `{"mcpServers":{}}`, "--strict-mcp-config", "--settings", `{"disableAllHooks":true}`,
	"--no-session-persistence", "--tools", "",
}

var errNoControlAnswer = errors.New("claude ended without answering")

// ControlRequest starts Claude Code with command, sends it one stream-json
// control request, and stops it once it answers. No prompt is sent.
func ControlRequest(ctx context.Context, command func(args ...string) *exec.Cmd, request map[string]any) (json.RawMessage, error) {
	answer, err := controlRequest(ctx, command, request, leanControlArgs...)
	if errors.Is(err, errNoControlAnswer) && ctx.Err() == nil {
		return controlRequest(ctx, command, request)
	}
	return answer, err
}

func controlRequest(ctx context.Context, command func(args ...string) *exec.Cmd, request map[string]any, extra ...string) (json.RawMessage, error) {
	const requestID = "ao-control"
	line, err := json.Marshal(map[string]any{"type": "control_request", "request_id": requestID, "request": request})
	if err != nil {
		return nil, err
	}
	cmd := command(append([]string{"--output-format", "stream-json", "--verbose", "--input-format", "stream-json"}, extra...)...)
	aoprocess.ConfigureTreeCancellation(cmd)
	cmd.Env = append(cmd.Env, "ENABLE_CLAUDEAI_MCP_SERVERS=false", "CLAUDE_CODE_AUTO_CONNECT_IDE=0")
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, err
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return nil, err
	}
	if err := cmd.Start(); err != nil {
		return nil, errors.Errorf("start claude: %w", err)
	}
	defer func() {
		_ = stdin.Close()
		// The whole group: whatever the CLI started for the probe goes with it.
		_ = cmd.Cancel()
		_ = cmd.Wait()
	}()
	// A CLI that already exited ends stdout too, which is reported below.
	_, _ = stdin.Write(append(line, '\n'))
	scanner := bufio.NewScanner(stdout)
	scanner.Buffer(make([]byte, 0, 64<<10), 4<<20)
	for scanner.Scan() {
		var message struct {
			Type     string `json:"type"`
			Response struct {
				Subtype   string          `json:"subtype"`
				RequestID string          `json:"request_id"`
				Error     string          `json:"error"`
				Response  json.RawMessage `json:"response"`
			} `json:"response"`
		}
		if json.Unmarshal(scanner.Bytes(), &message) != nil || message.Type != "control_response" || message.Response.RequestID != requestID {
			continue
		}
		if message.Response.Subtype != "success" {
			return nil, errors.Errorf("claude %s: %s", request["subtype"], strings.TrimSpace(message.Response.Error))
		}
		return message.Response.Response, nil
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	return nil, errors.Errorf("%w %s", errNoControlAnswer, request["subtype"])
}

var claudePlanModels = func(ctx context.Context, binary string, env map[string]string) ([]agentcreds.Model, error) {
	answer, err := ControlRequest(ctx, func(args ...string) *exec.Cmd {
		cmd := aoprocess.CommandContext(ctx, binary, args...)
		cmd.Env = processenv.Merge(env)
		cmd.Dir = os.TempDir()
		return cmd
	}, map[string]any{"subtype": "initialize"})
	if err != nil {
		return nil, err
	}
	return planModelsFromAnswer(answer)
}

func planModelsFromAnswer(answer []byte) ([]agentcreds.Model, error) {
	var body struct {
		Models []struct {
			Value         string   `json:"value"`
			ResolvedModel string   `json:"resolvedModel"`
			DisplayName   string   `json:"displayName"`
			Efforts       []string `json:"supportedEffortLevels"`
		} `json:"models"`
	}
	if err := json.Unmarshal(answer, &body); err != nil {
		return nil, errors.Errorf("read claude models: %w", err)
	}
	seen := make(map[string]bool, len(body.Models))
	models := make([]agentcreds.Model, 0, len(body.Models))
	for _, item := range body.Models {
		id := item.ResolvedModel
		if id == "" {
			id = item.Value
		}
		if id == "" || item.Value == "default" || seen[id] {
			continue
		}
		seen[id] = true
		models = append(models, agentcreds.Model{ID: id, DisplayName: planModelLabel(id, item.DisplayName), Efforts: item.Efforts})
	}
	return models, nil
}

var planModelID = regexp.MustCompile(`^claude-([a-z]+)-(\d{1,2})(?:-(\d{1,2}))?(?:-\d{8})?$`)

func planModelLabel(id, name string) string {
	match := planModelID.FindStringSubmatch(id)
	if match == nil {
		return name
	}
	label := "Claude " + strings.ToUpper(match[1][:1]) + match[1][1:] + " " + match[2]
	if match[3] != "" {
		label += "." + match[3]
	}
	return label
}
