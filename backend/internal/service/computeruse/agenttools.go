package computeruse

import (
	"context"
	"encoding/json"
	"slices"
	"sort"
	"strings"
	"time"
)

// AgentTool is one driver tool AO offers agents as an MCP tool.
type AgentTool struct {
	Name        string         `json:"name"`
	Description string         `json:"description"`
	InputSchema map[string]any `json:"inputSchema" description:"The tool's JSON Schema input, without the arguments AO sets itself."`
}

// agentToolNames are the driver tools an agent gets as MCP tools: enough to
// find a window, read it, and act on it. Every tool's definition sits in the
// agent's context on every request, so the list stays short: click covers
// double and right clicks, run_steps runs the stepToolNames, and tools for
// zooming, menus, recording, configuration, the clipboard, whole-screen
// capture, scripts, and browsers are left out.
var agentToolNames = []string{
	"list_windows", "launch_app", "bring_to_front", "get_window_state", "click", "type_text", "press_key", "run_steps",
}

// agentToolRules are AO's rules for a tool, added to the driver's description.
var agentToolRules = map[string]string{
	"bring_to_front": "Orchestrator: this takes keyboard focus from the user and does not give it back, so ask the user before using it, unless they said they are away from the computer. Use it when a window reads blank or stuck loading because it is hidden behind others; it sends no keys or clicks.",
}

// OfferedTool reports whether Call runs tool: only the tools agents are
// offered. The step-only actions run inside the driver as run_steps steps.
func OfferedTool(tool string) bool {
	return slices.Contains(agentToolNames, tool)
}

// stepToolNames are actions an agent reaches only as run_steps steps. Their
// arguments are summarized in run_steps' description, since its schema types
// a step's args as any object.
var stepToolNames = []string{"hotkey", "scroll", "set_value", "drag"}

// hiddenArguments are inputs AO sets itself (session, screenshot files),
// refuses (desktop scope, foreground delivery), or the driver ignores
// (capture_mode).
var hiddenArguments = map[string]bool{
	"session": true, "scope": true, "screenshot_out_file": true, "debug_image_out": true, "capture_mode": true,
	"delivery_mode": true, "foreground_fallback": true,
}

// agentToolCache holds the agent tools for one driver binary and version.
type agentToolCache struct {
	key   string
	tools []AgentTool
}

// agentToolScan is one read of the driver's tools, shared by every caller
// that asks while it runs.
type agentToolScan struct {
	done  chan struct{}
	tools []AgentTool
}

// agentToolScanTimeout bounds one read of every tool's description. It runs
// apart from any one request, whose deadline (another computer's, say) can be
// shorter than a first read takes.
const agentToolScanTimeout = 2 * time.Minute

// agentDiscoveryTools are the window-lifecycle driver tools exposed directly
// to coding agents alongside AO's goal-driven computer-use layer. Low-level
// capture and input tools stay internal to AO's local-first computer-use engine.
var agentDiscoveryTools = map[string]bool{
	"list_windows": true, "launch_app": true, "bring_to_front": true,
}

func engineAgentTools() []AgentTool {
	return []AgentTool{
		{
			Name:        "computer_use_task",
			Description: "Delegate a native desktop goal to Orchestrator's local-first computer-use layer. Orchestrator observes the bound window, runs local instant shortcuts or its configured vision planner (streaming/baseline/freefall), validates coordinates and safety rules, executes actions, and verifies the final state.",
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"goal":         map[string]any{"type": "string", "description": "Concise natural-language goal to perform inside the bound window."},
					"pid":          map[string]any{"type": "integer", "description": "Process ID of the target window (from list_windows)."},
					"window_id":    map[string]any{"type": "integer", "description": "Window ID of the target window (from list_windows)."},
					"app":          map[string]any{"type": "string", "description": "App name to match or launch when pid and window_id are omitted."},
					"window_title": map[string]any{"type": "string", "description": "Optional window title substring to disambiguate windows."},
					"max_steps":    map[string]any{"type": "integer", "description": "Optional step limit (1-50)."},
					"dry_run":      map[string]any{"type": "boolean", "description": "Plan and validate without posting input."},
				},
				"required": []any{"goal"},
			},
		},
		{
			Name:        "computer_use_stop",
			Description: "Emergency-stop any active computer-use task running for this session, cancelling in-flight model calls and queued frames immediately.",
			InputSchema: map[string]any{
				"type":       "object",
				"properties": map[string]any{},
			},
		},
	}
}

// AgentTools returns AO's goal-driven computer-use tools plus window discovery
// tools from the active computer (local, remote, or lent). Low-level driver
// input tools remain internal to AO's computer-use layer.
func (s *Service) AgentTools(ctx context.Context) ([]AgentTool, error) {
	var driverTools []AgentTool
	var err error
	if _, on := s.lentScreen(); on {
		driverTools, err = s.lentAgentTools(ctx)
	} else {
		to, fwdErr := s.forwarding("")
		if fwdErr != nil {
			return nil, fwdErr
		}
		if to.target != nil {
			driverTools, err = s.remoteAgentTools(ctx, *to.target, to.credential)
		} else {
			driverTools, err = s.localAgentTools(ctx)
		}
	}
	if err != nil {
		return nil, err
	}
	if len(driverTools) == 0 || !s.computerUseEnabled(ctx) {
		return driverTools, nil
	}
	return filterAgentTools(driverTools), nil
}

func filterAgentTools(driverTools []AgentTool) []AgentTool {
	tools := engineAgentTools()
	for _, tool := range driverTools {
		if agentDiscoveryTools[tool.Name] {
			tools = append(tools, tool)
		}
	}
	return tools
}

// localAgentTools reads the tools from this computer's driver. The read runs
// on its own, so a caller that gives up does not stop it: it still completes
// and fills the cache for the next caller. Only a completed read is cached.
func (s *Service) localAgentTools(ctx context.Context) ([]AgentTool, error) {
	binary, err := s.locate(ctx)
	if err != nil {
		return nil, err
	}
	key := binary + "@" + s.version(ctx, binary)
	s.mu.Lock()
	if s.agentTools.key == key && s.agentTools.tools != nil {
		tools := s.agentTools.tools
		s.mu.Unlock()
		return tools, nil
	}
	if s.agentToolScans == nil {
		s.agentToolScans = map[string]*agentToolScan{}
	}
	scan := s.agentToolScans[key]
	if scan == nil {
		scan = &agentToolScan{done: make(chan struct{})}
		s.agentToolScans[key] = scan
		s.workers.Add(1)
		go s.scanAgentTools(key, binary, scan)
	}
	s.mu.Unlock()
	select {
	case <-scan.done:
		return scan.tools, nil
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

func (s *Service) scanAgentTools(key, binary string, scan *agentToolScan) {
	defer s.workers.Done()
	ctx, cancel := context.WithTimeout(s.background, agentToolScanTimeout)
	defer cancel()
	tools := make([]AgentTool, 0, len(agentToolNames))
	for _, name := range agentToolNames {
		tool, ok := s.describeAgentTool(ctx, binary, name)
		if !ok {
			continue
		}
		if name == "run_steps" {
			tool.Description += s.stepArguments(ctx, binary)
		}
		if rule := agentToolRules[name]; rule != "" {
			tool.Description += "\n\n" + rule
		}
		tools = append(tools, tool)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.agentToolScans, key)
	// A read that was cut off leaves out the tools it did not reach; it must
	// not stand in for the driver's list until the next version.
	if ctx.Err() == nil && len(tools) > 0 {
		s.agentTools = agentToolCache{key: key, tools: tools}
	}
	scan.tools = tools
	close(scan.done)
}

// describeAgentTool reads one tool from `cua-driver describe`:
// "name: <tool>\n\ndescription:\n<text>\n\ninput_schema:\n<JSON>". A tool the
// driver lacks, or describes in another shape, is left out.
func (s *Service) describeAgentTool(ctx context.Context, binary, name string) (AgentTool, bool) {
	ctx, cancel := context.WithTimeout(ctx, probeTimeout)
	defer cancel()
	stdout, _, err := s.driver.Run(ctx, binary, "describe", name)
	if err != nil {
		return AgentTool{}, false
	}
	text := strings.ReplaceAll(string(stdout), "\r\n", "\n")
	head, schemaText, found := strings.Cut(text, "\ninput_schema:\n")
	if !found || !strings.HasPrefix(strings.TrimSpace(head), "name: "+name) {
		return AgentTool{}, false
	}
	var schema map[string]any
	if json.Unmarshal([]byte(schemaText), &schema) != nil {
		return AgentTool{}, false
	}
	_, description, _ := strings.Cut(head, "\ndescription:\n")
	return AgentTool{Name: name, Description: cleanText(description), InputSchema: withoutHiddenArguments(schema)}, true
}

// stepArguments lists the arguments of the step-only tools, required ones
// first and marked with *, for run_steps' description.
func (s *Service) stepArguments(ctx context.Context, binary string) string {
	lines := []string{}
	for _, name := range stepToolNames {
		tool, ok := s.describeAgentTool(ctx, binary, name)
		if !ok {
			continue
		}
		properties, _ := tool.InputSchema["properties"].(map[string]any)
		required := map[string]bool{}
		requiredNames := []string{}
		for _, raw := range asSlice(tool.InputSchema["required"]) {
			if text, _ := raw.(string); text != "" {
				required[text] = true
				requiredNames = append(requiredNames, text+"*")
			}
		}
		optional := []string{}
		for property := range properties {
			if !required[property] {
				optional = append(optional, property)
			}
		}
		sort.Strings(optional)
		lines = append(lines, "- "+name+": "+strings.Join(append(requiredNames, optional...), ", "))
	}
	if len(lines) == 0 {
		return ""
	}
	return "\n\nThese actions are run_steps steps only, not separate tools; their args (* required; element_token, or pid and window_id, name the target as in click):\n" + strings.Join(lines, "\n")
}

func asSlice(value any) []any {
	items, _ := value.([]any)
	return items
}

func withoutHiddenArguments(schema map[string]any) map[string]any {
	properties, _ := schema["properties"].(map[string]any)
	for name := range properties {
		if hiddenArguments[name] {
			delete(properties, name)
		}
	}
	if required, ok := schema["required"].([]any); ok {
		kept := make([]any, 0, len(required))
		for _, name := range required {
			if text, _ := name.(string); !hiddenArguments[text] {
				kept = append(kept, name)
			}
		}
		schema["required"] = kept
	}
	return schema
}
