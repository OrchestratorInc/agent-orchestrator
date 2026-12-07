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

// AgentTools returns the MCP tools AO offers agents, with each tool's
// description and input schema read from the installed driver, so they match
// its release. They are read once per driver version. With "Run computer use
// on" set to another computer, they are that computer's tools.
func (s *Service) AgentTools(ctx context.Context) ([]AgentTool, error) {
	if _, on := s.lentScreen(); on {
		return s.lentAgentTools(ctx)
	}
	to, err := s.forwarding("")
	if err != nil {
		return nil, err
	}
	if to.target != nil {
		return s.remoteAgentTools(ctx, *to.target, to.credential)
	}
	return s.localAgentTools(ctx)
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
